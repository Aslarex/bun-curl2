import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GlobalInit, RequestInit } from '../types';
import { CURL, type CurlSupport } from '../models/constants';
import { CurlExit, abortError, runSingle } from './exec';

// Connection reuse for the cURL binary. Requests to one origin that are
// issued together run in a single process (`--next` + `--parallel`), and TLS
// sessions are kept in a file (`--ssl-sessions`) for later processes.

// Keeps a batch well below the OS limit on total argument size.
const MAX_ARG_CHARS = 256 * 1024;
const MAX_BATCH = 300;
const STDERR_CAP = 65536;

export type ReuseConfig = {
  /** Whether same-origin requests are batched into one cURL process. */
  batch: boolean;
  window: number;
  maxBatch: number;
  maxParallel: number;
  /** Path of the TLS session cache file, if enabled and supported. */
  tlsSessions: string | null;
};

let scratch: string | undefined;

/** Private (0700) directory for batch output and the TLS session cache. */
function scratchDir(): string {
  if (!scratch || !existsSync(scratch)) {
    const dir = (scratch = mkdtempSync(join(tmpdir(), 'bun-curl2-')));
    process.once('exit', () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    });
  }
  return scratch;
}

const positiveInt = (value: unknown, fallback: number, max: number) =>
  typeof value === 'number' && value >= 1
    ? Math.min(Math.floor(value), max)
    : fallback;

export function resolveReuse(
  init: GlobalInit,
  supports: CurlSupport,
): ReuseConfig | null {
  const reuse = init.reuse;
  if (!reuse) return null;
  const opts = reuse === true ? {} : reuse;

  const maxBatch = positiveInt(opts.maxBatch, 50, MAX_BATCH);
  const sessions = opts.tlsSessions ?? true;

  const config: ReuseConfig = {
    batch: supports.BATCH && maxBatch > 1,
    window:
      typeof opts.window === 'number' && opts.window > 0 ? opts.window : 0,
    maxBatch,
    maxParallel: positiveInt(opts.maxParallel, maxBatch, maxBatch),
    tlsSessions:
      sessions && supports.SSL_SESSIONS
        ? typeof sessions === 'string'
          ? sessions
          : join(scratchDir(), 'tls-sessions')
        : null,
  };

  return config.batch || config.tlsSessions ? config : null;
}

type Entry = {
  cmd: string[];
  signal?: AbortSignal;
  /** Settled, either by cURL or by the caller aborting. */
  done: boolean;
  /** cURL reported an outcome for this transfer. */
  reported: boolean;
  resolve: (raw: string) => void;
  reject: (err: unknown) => void;
  onAbort?: () => void;
};

type Batch = {
  key: string;
  config: ReuseConfig;
  env?: Record<string, string | undefined>;
  entries: Entry[];
  size: number;
  flushed: boolean;
  cancelTimer: () => void;
};

const open = new Map<string, Batch>();
let sequence = 0;

/**
 * Queues a built command to run with the other requests for its origin.
 * Resolves with the raw output of its own transfer.
 */
export function enqueue<T, U extends boolean>(
  config: ReuseConfig,
  build: { url: URL; cmd: string[] },
  options: RequestInit<T, U>,
): Promise<string> {
  const { signal, env } = options;

  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());

    const abort = () => {
      entry.reject(abortError());
      entry.onAbort?.();
    };
    const settle = () => {
      entry.done = true;
      signal?.removeEventListener('abort', abort);
    };
    const entry: Entry = {
      cmd: build.cmd,
      signal,
      done: false,
      reported: false,
      resolve: (raw) => {
        if (entry.done) return;
        settle();
        resolve(raw);
      },
      reject: (err) => {
        if (entry.done) return;
        settle();
        reject(err);
      },
    };
    signal?.addEventListener('abort', abort, { once: true });

    // Only requests that can share a connection, and a process, are grouped.
    const key = [
      build.cmd[0],
      build.url.protocol,
      build.url.host,
      options.proxy ?? '',
      options.interface ?? '',
      env ? JSON.stringify(env) : '',
      config.window,
      config.maxBatch,
      config.maxParallel,
    ].join('\n');

    let size = 0;
    for (let i = 0; i < build.cmd.length; i++) size += build.cmd[i].length + 1;

    let batch = open.get(key);
    if (batch && batch.size + size > MAX_ARG_CHARS) {
      flush(batch);
      batch = undefined;
    }

    if (!batch) {
      const created: Batch = (batch = {
        key,
        config,
        env,
        entries: [],
        size: 0,
        flushed: false,
        cancelTimer: () => {},
      });
      // Without a window, collect what is queued in this event loop turn.
      if (config.window > 0) {
        const timer = setTimeout(() => flush(created), config.window);
        created.cancelTimer = () => clearTimeout(timer);
      } else {
        const timer = setImmediate(() => flush(created));
        created.cancelTimer = () => clearImmediate(timer);
      }
      open.set(key, created);
    }

    batch.entries.push(entry);
    batch.size += size;
    if (batch.entries.length >= config.maxBatch) flush(batch);
  });
}

function flush(batch: Batch) {
  if (batch.flushed) return;
  batch.flushed = true;
  batch.cancelTimer();
  if (open.get(batch.key) === batch) open.delete(batch.key);

  const entries = batch.entries.filter((e) => !e.done);
  if (entries.length === 0) return;

  if (entries.length === 1) {
    const [entry] = entries;
    runSingle(entry.cmd, batch.env, entry.signal).then(
      entry.resolve,
      entry.reject,
    );
    return;
  }

  runBatch(entries, batch).catch((err) => {
    for (const entry of entries) entry.reject(err);
  });
}

async function runBatch(entries: Entry[], batch: Batch) {
  const dir = scratchDir();
  const id = (sequence++).toString(36);
  // Prefix of the line cURL prints on stderr when a transfer finishes.
  const mark = `bc2:${Math.random().toString(36).slice(2)}`;

  const files: string[] = [];
  const cmd: string[] = [
    entries[0].cmd[0],
    CURL.PARALLEL,
    CURL.PARALLEL_MAX,
    String(Math.min(batch.config.maxParallel, entries.length)),
  ];

  for (let i = 0; i < entries.length; i++) {
    const own = entries[i].cmd;
    const file = join(dir, `${id}-${i}`);
    files.push(file);
    if (i > 0) cmd.push(CURL.NEXT);
    for (let j = 1; j < own.length; j++) cmd.push(own[j]);
    cmd.push(
      CURL.OUTPUT,
      file,
      CURL.WRITE_OUT,
      `%{stderr}\n${mark} ${i} %{exitcode} %{errormsg}\n`,
    );
  }

  const spawn = () =>
    Bun.spawn(cmd, { stdout: 'ignore', stderr: 'pipe', env: batch.env });
  let proc: ReturnType<typeof spawn>;
  try {
    proc = spawn();
  } catch {
    // The combined command line could not be started, for example because
    // one argument is too long. Run each request on its own.
    for (const entry of entries) {
      runSingle(entry.cmd, batch.env, entry.signal).then(
        entry.resolve,
        entry.reject,
      );
    }
    return;
  }

  // Aborted transfers keep running unless every request was aborted.
  const killIfUnused = () => {
    if (entries.every((e) => e.done)) proc.kill();
  };
  for (const entry of entries) entry.onAbort = killIfUnused;

  const reads: Promise<void>[] = [];
  let other = '';

  // The output file is complete once cURL reports the transfer.
  const onLine = (line: string) => {
    if (!line.startsWith(mark)) {
      if (line && other.length < STDERR_CAP) other += line + '\n';
      return;
    }
    const [index, code, ...message] = line.slice(mark.length + 1).split(' ');
    const entry = entries[Number(index)];
    if (!entry) return;
    entry.reported = true;
    if (entry.done) return;

    const exitCode = Number(code);
    if (exitCode !== 0) {
      entry.reject(new CurlExit(message.join(' ').trim(), exitCode));
      return;
    }
    reads.push(
      readFile(files[Number(index)]).then(
        (buf) => entry.resolve(buf.toString('binary')),
        (err) =>
          entry.reject(
            new CurlExit(`Failed to read cURL output (${err?.message})`, null),
          ),
      ),
    );
  };

  try {
    const reader = proc.stderr.getReader();
    const decoder = new TextDecoder('utf-8');
    let pending = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = pending.indexOf('\n')) !== -1) {
        onLine(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
      }
    }
    if (pending) onLine(pending);

    await proc.exited;
    await Promise.all(reads);

    const missing = entries.filter((e) => !e.reported && !e.done);
    if (missing.length === 0) return;

    // cURL rejected the command line and sent nothing. Run each request
    // on its own so that only the invalid one fails.
    if (proc.exitCode === 2 && !entries.some((e) => e.reported)) {
      for (const entry of missing) {
        runSingle(entry.cmd, batch.env, entry.signal).then(
          entry.resolve,
          entry.reject,
        );
      }
      return;
    }

    const message =
      other.trim().replace(/^curl:\s*(\(\d+\)\s*)?/, '') ||
      'cURL exited before the request finished';
    for (const entry of missing) {
      entry.reject(new CurlExit(message, proc.exitCode));
    }
  } catch (err) {
    proc.kill();
    throw err;
  } finally {
    await Promise.all(files.map((file) => unlink(file).catch(() => {})));
  }
}
