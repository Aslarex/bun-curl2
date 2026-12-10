import { dlopen } from 'bun:ffi';
import { Worker } from 'node:worker_threads';
import type { GlobalInit, LibcurlOptions } from '../types';
import { CurlExit, abortError } from './exec';

// Opt-in backend that runs requests through a libcurl shared library inside
// the Bun process, so connections stay open between requests.

export type WorkerRequest =
  | { type: 'request'; id: number; cmd: string[]; body?: Uint8Array }
  | { type: 'abort'; id: number }
  | { type: 'close' };

export type WorkerReply =
  | { type: 'ready'; multi: number }
  | { type: 'done'; id: number; body: ArrayBuffer }
  | { type: 'error'; id: number; code: number; message: string }
  | { type: 'closed' };

export type Backend = {
  /** Resolves with the raw output, like the stdout of `curl -i`. */
  request(cmd: string[], signal?: AbortSignal, body?: Buffer): Promise<string>;
  close(): Promise<void>;
};

type Pending = {
  resolve: (raw: string) => void;
  reject: (err: unknown) => void;
};

export function resolveLibcurl(init: GlobalInit): LibcurlOptions | null {
  const lib = init.libcurl;
  if (!lib) return null;
  if (typeof lib === 'string') return { path: lib };
  return lib.path ? lib : null;
}

const backends = new Map<string, Promise<Backend | null>>();

/**
 * Backend for a library path, started on first use. Resolves with `null`
 * when the library cannot be used, so the caller falls back to the binary.
 */
export function libcurlBackend(
  options: LibcurlOptions,
): Promise<Backend | null> {
  const maxStreams =
    typeof options.maxStreams === 'number' && options.maxStreams >= 1
      ? Math.floor(options.maxStreams)
      : undefined;
  // The stream limit belongs to the connection pool, so each value gets
  // its own backend.
  const path = options.path;
  const key = `${path}\n${maxStreams ?? ''}`;

  let backend = backends.get(key);
  if (!backend) {
    // A backend that stops later is dropped, so the next request starts a
    // new one. A library that fails to load stays disabled.
    const forget = () => {
      if (backends.get(key) === created) backends.delete(key);
    };
    const created: Promise<Backend | null> = start(
      path,
      maxStreams,
      forget,
    ).catch((err) => {
      console.warn(
        `⚠️ [BunCurl2] - libcurl backend is unavailable (${err?.message ?? err}), using the cURL binary`,
      );
      return null;
    });
    backends.set(key, (backend = created));
  }
  return backend;
}

export async function closeLibcurl() {
  const open = [...backends.values()];
  await Promise.all(open.map(async (backend) => (await backend)?.close()));
}

async function start(
  path: string,
  maxStreams: number | undefined,
  forget: () => void,
): Promise<Backend> {
  // curl_easy_setopt is variadic, and bun:ffi cannot pass variadic arguments
  // the way Apple's arm64 ABI expects them.
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    throw new Error('not supported on Apple Silicon');
  }

  const { symbols } = dlopen(path, {
    curl_multi_wakeup: { args: ['ptr'], returns: 'i32' },
  });

  // Count of messages posted to the worker, see the loop in the worker.
  const posted = new Int32Array(new SharedArrayBuffer(4));
  const pending = new Map<number, Pending>();
  let multi = 0;
  let sequence = 0;
  let started = false;
  let closed: (() => void) | undefined;

  const file = import.meta.url.endsWith('.ts')
    ? './libcurl.worker.ts'
    : './libcurl.worker.js';
  const worker = new Worker(new URL(file, import.meta.url), {
    workerData: { path, sent: posted.buffer, maxStreams },
  });

  // Messages queued in the same tick are posted together, so a burst of
  // requests reaches libcurl as one batch.
  let outbox: WorkerRequest[] = [];

  const flush = () => {
    const messages = outbox;
    outbox = [];
    Atomics.add(posted, 0, 1);
    // Interrupts the worker if it is waiting on sockets. Called before the
    // messages are posted, so the handle cannot be gone yet.
    if (multi) symbols.curl_multi_wakeup(multi as any);
    worker.postMessage(messages);
  };

  const send = (message: WorkerRequest) => {
    if (outbox.push(message) === 1) queueMicrotask(flush);
  };

  const settle = (id: number) => {
    const entry = pending.get(id);
    pending.delete(id);
    // Only keeps the process alive while requests are in flight.
    if (pending.size === 0) worker.unref();
    return entry;
  };

  const fail = (err: Error) => {
    multi = 0;
    if (started) forget();
    for (const id of [...pending.keys()]) settle(id)?.reject(err);
    closed?.();
  };

  const ready = new Promise<void>((resolve, reject) => {
    const receive = (message: WorkerReply) => {
      if (message.type === 'ready') {
        multi = message.multi;
        worker.unref();
        resolve();
      } else if (message.type === 'done') {
        settle(message.id)?.resolve(
          Buffer.from(message.body).toString('binary'),
        );
      } else if (message.type === 'error') {
        settle(message.id)?.reject(new CurlExit(message.message, message.code));
      } else {
        fail(new Error('[BunCurl2] - libcurl backend was closed'));
      }
    };
    worker.on('message', (messages: WorkerReply[]) => {
      for (const message of messages) receive(message);
    });
    worker.on('error', (err) => {
      reject(err);
      fail(err instanceof Error ? err : new Error(String(err)));
    });
    worker.on('exit', () => {
      const err = new Error('[BunCurl2] - libcurl worker exited');
      reject(err);
      fail(err);
    });
  });

  const backend: Backend = {
    request(cmd, signal, body) {
      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        if (!multi) {
          return reject(new Error('[BunCurl2] - libcurl backend is closed'));
        }

        const id = ++sequence;
        const abort = () => {
          if (!settle(id)) return;
          send({ type: 'abort', id });
          reject(abortError());
        };

        if (pending.size === 0) worker.ref();
        pending.set(id, {
          resolve: (raw) => {
            signal?.removeEventListener('abort', abort);
            resolve(raw);
          },
          reject: (err) => {
            signal?.removeEventListener('abort', abort);
            reject(err);
          },
        });
        signal?.addEventListener('abort', abort, { once: true });
        send({ type: 'request', id, cmd, body });
      });
    },

    async close() {
      if (!multi) return;
      const done = new Promise<void>((resolve) => (closed = resolve));
      send({ type: 'close' });
      await done;
      await worker.terminate();
    },
  };

  await ready;
  started = true;
  return backend;
}
