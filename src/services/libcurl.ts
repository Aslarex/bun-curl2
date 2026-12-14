import { dlopen } from 'bun:ffi';
import { Worker } from 'node:worker_threads';
import type { GlobalInit, LibcurlOptions } from '../types';
import type { CurlSupport } from '../models/constants';
import { CurlExit, abortError } from './exec';

// Opt-in backend that runs requests through a libcurl shared library inside
// the Bun process, so connections stay open between requests.

export type WorkerRequest =
  | {
      type: 'request';
      id: number;
      cmd: string[];
      body?: Uint8Array;
      /** Use a connection that no other request has used or will use. */
      fresh?: boolean;
    }
  | { type: 'abort'; id: number }
  | { type: 'close' };

export type WorkerReply =
  // `wake` is the descriptor that wakes the worker, 0 when it has to be
  // woken through curl_multi_wakeup. The rest is from curl_version_info.
  | {
      type: 'ready';
      multi: number;
      wake: number;
      version: number;
      features: number;
      ares: boolean;
    }
  | { type: 'done'; id: number; body: ArrayBuffer }
  | { type: 'error'; id: number; code: number; message: string }
  | { type: 'closed' };

export type Backend = {
  /** What the library supports, like `curlSupport` for a binary. */
  supports: CurlSupport;
  /** Resolves with the raw output, like the stdout of `curl -i`. */
  request(
    cmd: string[],
    signal?: AbortSignal,
    body?: Buffer,
    fresh?: boolean,
  ): Promise<string>;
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

// The worker takes epoll from libc. glibc first, then musl.
const LIBC = ['libc.so.6', 'libc.musl-x86_64.so.1', 'libc.musl-aarch64.so.1'];

type Libc = {
  path: string;
  write(fd: number, data: Uint8Array, length: number): unknown;
};

let libc: Libc | null | undefined;

/**
 * libc, on Linux. `BUN_CURL2_LIBCURL_POLL=1` makes the worker wait through
 * curl_multi_poll instead, like it does on other systems.
 */
function loadLibc(): Libc | null {
  if (libc !== undefined) return libc;
  libc = null;
  if (process.platform !== 'linux' || process.env.BUN_CURL2_LIBCURL_POLL) {
    return libc;
  }
  for (const path of LIBC) {
    try {
      const { symbols } = dlopen(path, {
        write: { args: ['i32', 'ptr', 'usize'], returns: 'i64' },
      });
      return (libc = { path, write: symbols.write });
    } catch {}
  }
  return libc;
}

const WAKE = new Uint8Array(new BigUint64Array([1n]).buffer);

const CURL_VERSION_HTTP2 = 1 << 16;
const CURL_VERSION_HTTP3 = 1 << 25;

// The options without a check are older than the 7.73.0 the backend needs.
// Batching and the session file belong to the binary.
const librarySupport = (
  version: number,
  features: number,
  ares: boolean,
): CurlSupport => ({
  HTTP2: (features & CURL_VERSION_HTTP2) !== 0,
  HTTP3: (features & CURL_VERSION_HTTP3) !== 0,
  DNS_SERVERS: ares,
  DNS_RESOLVE: true,
  TCP_FASTOPEN: true,
  TCP_NODELAY: true,
  KEEPALIVE_CNT: version >= 0x080900,
  SUPPRESS_CONNECT_HEADERS: true,
  BATCH: false,
  SSL_SESSIONS: false,
});

/**
 * Backend for a library path, started on first use. Resolves with `null`
 * when the library cannot be used, so the caller falls back to the binary.
 */
export function libcurlBackend(
  options: LibcurlOptions,
): Promise<Backend | null> {
  const limit = (value: unknown) =>
    typeof value === 'number' && value >= 1 ? Math.floor(value) : undefined;
  const maxStreams = limit(options.maxStreams);
  const maxConnections = limit(options.maxConnections);
  // The limits belong to the connection pool, so each combination gets its
  // own backend.
  const path = options.path;
  const key = `${path}\n${maxStreams ?? ''}\n${maxConnections ?? ''}`;

  let backend = backends.get(key);
  if (!backend) {
    // A backend that stops later is dropped, so the next request starts a
    // new one. A library that fails to load stays disabled.
    const forget = () => {
      if (backends.get(key) === created) backends.delete(key);
    };
    const created: Promise<Backend | null> = start(
      path,
      { maxStreams, maxConnections },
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
  limits: { maxStreams?: number; maxConnections?: number },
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

  const sys = loadLibc();
  // [0] counts the messages posted to the worker, [1] is set by the worker
  // while it sleeps. See the loops in the worker.
  const state = new Int32Array(new SharedArrayBuffer(8));
  const pending = new Map<number, Pending>();
  let multi = 0;
  let wake = 0;
  let sequence = 0;
  let started = false;
  let closing: Promise<void> | undefined;
  let closed: (() => void) | undefined;

  const file = import.meta.url.endsWith('.ts')
    ? './libcurl.worker.ts'
    : './libcurl.worker.js';
  const worker = new Worker(new URL(file, import.meta.url), {
    workerData: { path, shared: state.buffer, ...limits, libc: sys?.path },
  });

  // Messages queued in the same tick are posted together, so a burst of
  // requests reaches libcurl as one batch.
  let outbox: WorkerRequest[] = [];

  const flush = () => {
    const messages = outbox;
    outbox = [];
    Atomics.add(state, 0, 1);
    // Interrupts the worker if it is waiting on sockets. Nothing is sent
    // after the message that closes the worker, so the descriptor and the
    // handle cannot be gone yet.
    if (wake) {
      if (Atomics.load(state, 1)) sys!.write(wake, WAKE, 8);
    } else if (multi) {
      symbols.curl_multi_wakeup(multi as any);
    }
    worker.postMessage(messages);
  };

  const send = (message: WorkerRequest) => {
    if (closing && message.type !== 'close') return;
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
    wake = 0;
    if (started) forget();
    for (const id of [...pending.keys()]) settle(id)?.reject(err);
    closed?.();
  };

  const ready = new Promise<void>((resolve, reject) => {
    const receive = (message: WorkerReply) => {
      if (message.type === 'ready') {
        multi = message.multi;
        wake = message.wake;
        backend.supports = librarySupport(
          message.version,
          message.features,
          message.ares,
        );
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
    supports: librarySupport(0, 0, false),
    request(cmd, signal, body, fresh) {
      return new Promise<string>((resolve, reject) => {
        if (signal?.aborted) return reject(abortError());
        if (!multi || closing) {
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
        send(
          fresh
            ? { type: 'request', id, cmd, body, fresh }
            : { type: 'request', id, cmd, body },
        );
      });
    },

    close() {
      if (closing || !multi) return closing ?? Promise.resolve();
      // The next request starts a new backend.
      forget();
      const done = new Promise<void>((resolve) => (closed = resolve));
      send({ type: 'close' });
      return (closing = done.then(async () => {
        await worker.terminate();
      }));
    },
  };

  await ready;
  started = true;
  return backend;
}
