import { dlopen, JSCallback, ptr, read, toArrayBuffer } from 'bun:ffi';
import { parentPort, workerData } from 'node:worker_threads';
import type { WorkerReply, WorkerRequest } from './libcurl';

// Runs inside a worker thread. Owns one libcurl multi handle, so every
// request shares its connection pool, DNS cache and TLS sessions.

const { path, shared, maxStreams, maxConnections, libc } = workerData as {
  path: string;
  shared: SharedArrayBuffer;
  maxStreams?: number;
  maxConnections?: number;
  /** libc to take epoll from. Without it the worker polls through libcurl. */
  libc?: string;
};
const port = parentPort!;
// [0] counts the messages the main thread has posted, [1] is set while the
// worker sleeps in epoll_wait and has to be woken through `wakeFd`.
const state = new Int32Array(shared);
const POSTED = 0;
const SLEEPING = 1;

const { symbols: curl } = dlopen(path, {
  curl_global_init: { args: ['i64'], returns: 'i32' },
  curl_easy_init: { args: [], returns: 'ptr' },
  // Variadic in C. The third argument is a long or a pointer.
  curl_easy_setopt: { args: ['ptr', 'i32', 'i64'], returns: 'i32' },
  curl_easy_cleanup: { args: ['ptr'], returns: 'void' },
  // Variadic in C. The third argument is a pointer to the result.
  curl_easy_getinfo: { args: ['ptr', 'i32', 'ptr'], returns: 'i32' },
  curl_easy_strerror: { args: ['i32'], returns: 'cstring' },
  curl_easy_option_by_name: { args: ['ptr'], returns: 'ptr' },
  curl_slist_append: { args: ['ptr', 'ptr'], returns: 'ptr' },
  curl_slist_free_all: { args: ['ptr'], returns: 'void' },
  curl_multi_init: { args: [], returns: 'ptr' },
  curl_multi_setopt: { args: ['ptr', 'i32', 'i64'], returns: 'i32' },
  curl_multi_add_handle: { args: ['ptr', 'ptr'], returns: 'i32' },
  curl_multi_remove_handle: { args: ['ptr', 'ptr'], returns: 'i32' },
  curl_multi_perform: { args: ['ptr', 'ptr'], returns: 'i32' },
  curl_multi_poll: {
    args: ['ptr', 'ptr', 'u32', 'i32', 'ptr'],
    returns: 'i32',
  },
  curl_multi_socket_action: {
    args: ['ptr', 'i32', 'i32', 'ptr'],
    returns: 'i32',
  },
  curl_multi_info_read: { args: ['ptr', 'ptr'], returns: 'ptr' },
  curl_multi_cleanup: { args: ['ptr'], returns: 'i32' },
  curl_version_info: { args: ['i32'], returns: 'ptr' },
});

// With libc the worker waits on epoll and only touches the transfers whose
// sockets are ready, so its cost does not grow with the number of transfers
// in flight. Responses are collected by libc as well, without a call into
// JavaScript per chunk.
function loadLibc() {
  if (!libc) return null;
  try {
    return dlopen(libc, {
      epoll_create1: { args: ['i32'], returns: 'i32' },
      epoll_ctl: { args: ['i32', 'i32', 'i32', 'ptr'], returns: 'i32' },
      epoll_wait: { args: ['i32', 'ptr', 'i32', 'i32'], returns: 'i32' },
      eventfd: { args: ['u32', 'i32'], returns: 'i32' },
      read: { args: ['i32', 'ptr', 'usize'], returns: 'i64' },
      close: { args: ['i32'], returns: 'i32' },
      shutdown: { args: ['i32', 'i32'], returns: 'i32' },
      open_memstream: { args: ['ptr', 'ptr'], returns: 'ptr' },
      fclose: { args: ['ptr'], returns: 'i32' },
      memcpy: { args: ['ptr', 'ptr', 'usize'], returns: 'ptr' },
      free: { args: ['ptr'], returns: 'void' },
    }).symbols;
  } catch {
    return null;
  }
}

const sys = loadLibc();

const OPT = {
  WRITEDATA: 10001,
  URL: 10002,
  PROXY: 10004,
  ERRORBUFFER: 10010,
  WRITEFUNCTION: 20011,
  USERAGENT: 10018,
  HTTPHEADER: 10023,
  SSLVERSION: 32,
  CUSTOMREQUEST: 10036,
  HEADER: 42,
  NOBODY: 44,
  FOLLOWLOCATION: 52,
  FRESH_CONNECT: 74,
  FORBID_REUSE: 75,
  INTERFACE: 10062,
  SSL_VERIFYPEER: 64,
  CAINFO: 10065,
  CAPATH: 10097,
  MAXREDIRS: 68,
  MAXFILESIZE_LARGE: 30117,
  SUPPRESS_CONNECT_HEADERS: 265,
  SSL_VERIFYHOST: 81,
  SSL_CIPHER_LIST: 10083,
  HTTP_VERSION: 84,
  BUFFERSIZE: 98,
  NOSIGNAL: 99,
  ACCEPT_ENCODING: 10102,
  POSTFIELDSIZE_LARGE: 30120,
  TIMEOUT_MS: 155,
  CONNECTTIMEOUT_MS: 156,
  COPYPOSTFIELDS: 10165,
  RESOLVE: 10203,
  DNS_SERVERS: 10211,
  TCP_KEEPALIVE: 213,
  TCP_KEEPIDLE: 214,
  TCP_KEEPINTVL: 215,
  PIPEWAIT: 237,
  TCP_FASTOPEN: 244,
  SSL_SESSIONID_CACHE: 150,
  TLS13_CIPHERS: 10276,
  DOH_URL: 10279,
  TCP_KEEPCNT: 326,
} as const;

// Options of cURL forks have no fixed number, so they are looked up by name.
// struct curl_easyoption { const char *name; CURLoption id; ... }
const forkOption = (name: string): number => {
  const info = curl.curl_easy_option_by_name(ptr(Buffer.from(name + '\0')));
  return info ? read.i32(info, 8) : 0;
};

const IMPERSONATE = forkOption('IMPERSONATE');
// Keys connections and TLS sessions by proxy and proxy credentials.
const PROXY_ISOLATION = forkOption('PROXY_CREDENTIAL_NO_REUSE');

// struct curl_version_info_data { int age; const char *version;
// unsigned int version_num; const char *host; int features; ...
// const char *ares (at 72, since age 1); ... }
const VERSION_INFO = curl.curl_version_info(0)!;
const LIBCURL_VERSION = read.u32(VERSION_INFO, 16);
const LIBRARY = {
  version: LIBCURL_VERSION,
  features: read.i32(VERSION_INFO, 32),
  ares: read.i32(VERSION_INFO, 0) >= 1 && !!read.ptr(VERSION_INFO, 72),
};
// Since 7.75.0 a `--resolve` entry with a leading "+" expires like a looked
// up one. Without it the entry would stay in the shared DNS cache for good.
const RESOLVE_PREFIX = LIBCURL_VERSION >= 0x074b00 ? '+' : '';

// CA locations from the environment. The cURL tool reads these, libcurl
// itself does not.
const CA_FILE = process.env.CURL_CA_BUNDLE || process.env.SSL_CERT_FILE;
const CA_PATH = process.env.CURL_CA_BUNDLE ? '' : process.env.SSL_CERT_DIR;

const HTTP_VERSION: Record<string, number> = {
  '--http1.1': 2,
  '--http2': 3,
  '--http3': 30,
  '--http3-only': 31,
};

// CURL_SSLVERSION_TLSv1_x. The maximum is the same value shifted by 16.
const TLS_VERSION: Record<string, number> = {
  '1.0': 4,
  '1.1': 5,
  '1.2': 6,
  '1.3': 7,
};

const CURLMSG_DONE = 1;
const CURLMOPT_MAXCONNECTS = 6;
const CURLMOPT_MAX_CONCURRENT_STREAMS = 16;
const CURLMOPT_SOCKETFUNCTION = 20001;
const CURLMOPT_TIMERFUNCTION = 20004;
const CURLOPT_PREREQDATA = 10313;
const CURLOPT_PREREQFUNCTION = 20312;
const CURLINFO_ACTIVESOCKET = 0x500000 + 44;
const CURLINFO_CONN_ID = 0x600000 + 64;
const CURL_SOCKET_TIMEOUT = -1;
const CURL_POLL_REMOVE = 4;
const CURL_CSELECT_IN = 1;
const CURL_CSELECT_OUT = 2;
const CURLE_FAILED_INIT = 2;
const CURLE_OPERATION_TIMEDOUT = 28;
const CURLE_UNKNOWN_OPTION = 48;
const CURL_ERROR_SIZE = 256;
// Same as the cURL tool.
const BUFFER_SIZE = 102400;

type Config = {
  url?: string;
  headers: string[];
  resolve: string[];
  showHeaders: boolean;
  noBody: boolean;
  compressed: boolean;
  follow: boolean;
  insecure: boolean;
  fastOpen: boolean;
  noKeepalive: boolean;
  noSessions: boolean;
  suppressConnect: boolean;
  /** The body arrives with the request instead of in the command. */
  stdinBody: boolean;
  maxFileSize?: number;
  tlsMin: number;
  tlsMax: number;
  httpVersion?: number;
  timeoutMs?: number;
  connectTimeoutMs?: number;
  maxRedirs?: number;
  keepaliveTime?: number;
  keepaliveCnt?: number;
  ciphers?: string;
  ciphers13?: string;
  dnsServers?: string;
  doh?: string;
  proxy?: string;
  iface?: string;
  body?: string;
  userAgent?: string;
  method?: string;
  impersonate?: string;
};

const FLAGS: Record<string, (c: Config) => void> = {
  '-i': (c) => (c.showHeaders = true),
  '-s': () => {},
  '-S': () => {},
  // libcurl has no URL globbing.
  '-g': () => {},
  '--suppress-connect-headers': (c) => (c.suppressConnect = true),
  '-I': (c) => (c.noBody = c.showHeaders = true),
  '--compressed': (c) => (c.compressed = true),
  '--location': (c) => (c.follow = true),
  '--insecure': (c) => (c.insecure = true),
  '--tcp-fastopen': (c) => (c.fastOpen = true),
  // Already the libcurl default.
  '--tcp-nodelay': () => {},
  '--no-keepalive': (c) => (c.noKeepalive = true),
  '--no-sessionid': (c) => (c.noSessions = true),
  '--tlsv1.0': (c) => (c.tlsMin = TLS_VERSION['1.0']),
  '--tlsv1.1': (c) => (c.tlsMin = TLS_VERSION['1.1']),
  '--tlsv1.2': (c) => (c.tlsMin = TLS_VERSION['1.2']),
  '--tlsv1.3': (c) => (c.tlsMin = TLS_VERSION['1.3']),
};

const VALUES: Record<string, (c: Config, v: string) => void> = {
  '-m': (c, v) => (c.timeoutMs = Math.round(Number(v) * 1000)),
  '--connect-timeout': (c, v) =>
    (c.connectTimeoutMs = Math.round(Number(v) * 1000)),
  '--tls-max': (c, v) => (c.tlsMax = (TLS_VERSION[v] ?? 0) << 16),
  '--ciphers': (c, v) => (c.ciphers = v),
  '--tls13-ciphers': (c, v) => (c.ciphers13 = v),
  '--dns-servers': (c, v) => (c.dnsServers = v),
  '--doh-url': (c, v) => (c.doh = v),
  '--resolve': (c, v) => c.resolve.push(v),
  '--proxy': (c, v) => (c.proxy = v),
  '--interface': (c, v) => (c.iface = v),
  '--max-redirs': (c, v) => (c.maxRedirs = Number(v)),
  '--keepalive-time': (c, v) => (c.keepaliveTime = Number(v)),
  '--keepalive-cnt': (c, v) => (c.keepaliveCnt = Number(v)),
  '--data-raw': (c, v) => (c.body = v),
  '--data-binary': (c) => (c.stdinBody = true),
  '--max-filesize': (c, v) => (c.maxFileSize = Number(v)),
  '-A': (c, v) => (c.userAgent = v),
  '-H': (c, v) => c.headers.push(v),
  '-X': (c, v) => (c.method = v),
  '--impersonate': (c, v) => (c.impersonate = v),
  // Sessions are cached in memory by the multi handle.
  '--ssl-sessions': () => {},
};

class RequestError extends Error {
  constructor(
    message: string,
    public code: number,
  ) {
    super(message);
  }
}

// Reads the command line that was built for the cURL binary.
function parse(cmd: string[]): Config {
  const config: Config = {
    headers: [],
    resolve: [],
    showHeaders: false,
    noBody: false,
    compressed: false,
    follow: false,
    insecure: false,
    fastOpen: false,
    noKeepalive: false,
    noSessions: false,
    suppressConnect: false,
    stdinBody: false,
    tlsMin: 0,
    tlsMax: 0,
  };

  for (let i = 1; i < cmd.length; i++) {
    const arg = cmd[i];
    const flag = FLAGS[arg];
    if (flag) {
      flag(config);
    } else if (arg in HTTP_VERSION) {
      config.httpVersion = HTTP_VERSION[arg];
    } else if (VALUES[arg]) {
      if (i + 1 >= cmd.length) {
        throw new RequestError(
          `option ${arg}: requires parameter`,
          CURLE_FAILED_INIT,
        );
      }
      VALUES[arg](config, cmd[++i]);
    } else if (arg.startsWith('-')) {
      throw new RequestError(
        `option ${arg}: is not supported by the libcurl backend`,
        CURLE_FAILED_INIT,
      );
    } else {
      config.url = arg;
    }
  }

  if (!config.url)
    throw new RequestError('no URL specified', CURLE_FAILED_INIT);
  return config;
}

type Transfer = {
  id: number;
  easy: number;
  started: number;
  proxied: boolean;
  /** HTTP/3 was asked for, which runs over UDP. */
  quic: boolean;
  /** Id of the connection the request was sent over, -1 until then. */
  connection: number;
  /** Response sink owned by libc: a `FILE *` and where it leaves the result. */
  file: number;
  result: BigUint64Array | null;
  /** Response chunks, when libc is not available. */
  chunks: Uint8Array[];
  size: number;
  error: Uint8Array;
  lists: number[];
  // Keeps buffers handed to libcurl alive until the transfer is done.
  keep: Uint8Array[];
};

const byId = new Map<number, Transfer>();
const byHandle = new Map<number, Transfer>();

// By default libcurl keeps four idle connections per transfer that is
// attached at that moment. Transfers come and go here, and every dip would
// close connections that the next requests have to open again, so the pool
// is sized by the most transfers seen at once instead.
const MIN_POOL = 64;
let pool = 0;

function growPool() {
  const wanted = Math.max(MIN_POOL, byId.size * 4);
  if (wanted <= pool) return;
  pool = wanted;
  curl.curl_multi_setopt(multi, CURLMOPT_MAXCONNECTS, pool);
}

const onWrite = sys
  ? null
  : new JSCallback(
      (data, _size, nmemb, id) => {
        const transfer = byId.get(Number(id));
        if (!transfer) return 0;
        const length = Number(nmemb);
        if (length > 0 && data) {
          transfer.chunks.push(
            new Uint8Array(toArrayBuffer(data, 0, length)).slice(),
          );
          transfer.size += length;
        }
        return length;
      },
      { args: ['ptr', 'usize', 'usize', 'usize'], returns: 'usize' },
    );

// Replies are collected and posted once per loop turn.
let outbox: WorkerReply[] = [];
let buffers: ArrayBuffer[] = [];

const reply = (message: WorkerReply, buffer?: ArrayBuffer) => {
  outbox.push(message);
  if (buffer) buffers.push(buffer);
};

const flush = () => {
  if (outbox.length === 0) return;
  port.postMessage(outbox, buffers);
  outbox = [];
  buffers = [];
};

function errorText(transfer: Transfer, code: number): string {
  const end = transfer.error.indexOf(0);
  const text = Buffer.from(
    transfer.error.subarray(0, end === -1 ? CURL_ERROR_SIZE : end),
  ).toString();
  return text || String(curl.curl_easy_strerror(code));
}

/** Detaches a transfer from libcurl. Its response is still to be taken. */
function release(transfer: Transfer) {
  byId.delete(transfer.id);
  byHandle.delete(transfer.easy);
  curl.curl_multi_remove_handle(multi, transfer.easy as any);
  curl.curl_easy_cleanup(transfer.easy as any);
  for (const list of transfer.lists) curl.curl_slist_free_all(list as any);
}

/** The response of a released transfer. Frees what libc allocated for it. */
function takeBody(transfer: Transfer, keep: boolean): Uint8Array<ArrayBuffer> {
  if (sys && transfer.file) {
    // Closing the stream stores the address and size of its buffer.
    sys.fclose(transfer.file as any);
    transfer.file = 0;
    const address = Number(transfer.result![0]);
    const size = Number(transfer.result![1]);
    const body = new Uint8Array(keep ? size : 0);
    if (address) {
      if (body.length) sys.memcpy(ptr(body), address as any, size);
      sys.free(address as any);
    }
    return body;
  }

  const body = new Uint8Array(keep ? transfer.size : 0);
  if (keep) {
    let offset = 0;
    for (const chunk of transfer.chunks) {
      body.set(chunk, offset);
      offset += chunk.length;
    }
  }
  transfer.chunks = [];
  return body;
}

function start(id: number, cmd: string[], stdin?: Uint8Array, fresh?: boolean) {
  const easy = curl.curl_easy_init() as unknown as number;
  if (!easy) {
    reply({
      type: 'error',
      id,
      code: CURLE_FAILED_INIT,
      message: 'curl_easy_init failed',
    });
    return;
  }

  const transfer: Transfer = {
    id,
    easy,
    started: performance.now(),
    proxied: false,
    quic: false,
    connection: -1,
    file: 0,
    result: null,
    chunks: [],
    size: 0,
    error: new Uint8Array(CURL_ERROR_SIZE),
    lists: [],
    keep: [],
  };
  byId.set(id, transfer);
  byHandle.set(easy, transfer);
  if (!maxConnections) growPool();

  const long = (option: number, value: number) =>
    curl.curl_easy_setopt(easy as any, option, value);

  const string = (option: number, value: string) => {
    const buffer = Buffer.from(value + '\0');
    transfer.keep.push(buffer);
    return curl.curl_easy_setopt(easy as any, option, ptr(buffer));
  };

  const list = (option: number, values: string[]) => {
    let head = 0;
    for (const value of values) {
      const buffer = Buffer.from(value + '\0');
      transfer.keep.push(buffer);
      head = curl.curl_slist_append(head as any, ptr(buffer)) as any;
    }
    transfer.lists.push(head);
    return curl.curl_easy_setopt(easy as any, option, head);
  };

  // Options that must not fail silently.
  const must = (code: number) => {
    if (code !== 0) throw new RequestError(errorText(transfer, code), code);
  };

  try {
    const config = parse(cmd);
    transfer.proxied = !!config.proxy;
    transfer.quic = (config.httpVersion ?? 0) >= HTTP_VERSION['--http3'];

    // Applied in the order the cURL tool applies them. An impersonation
    // target overrides what comes before it and is overridden by the rest.
    long(OPT.ERRORBUFFER, ptr(transfer.error));
    long(OPT.NOSIGNAL, 1);
    long(OPT.PIPEWAIT, 1);
    long(OPT.BUFFERSIZE, BUFFER_SIZE);
    must(string(OPT.URL, config.url!));
    if (sys) {
      // libcurl's default write function is fwrite, into this stream.
      transfer.result = new BigUint64Array(2);
      transfer.file = sys.open_memstream(
        ptr(transfer.result),
        ptr(transfer.result, 8),
      ) as unknown as number;
      if (!transfer.file) {
        throw new RequestError('open_memstream failed', CURLE_FAILED_INIT);
      }
      long(OPT.WRITEDATA, transfer.file);
      long(CURLOPT_PREREQFUNCTION, onRequest!.ptr as any);
      long(CURLOPT_PREREQDATA, id);
    } else {
      long(OPT.WRITEFUNCTION, onWrite!.ptr as any);
      long(OPT.WRITEDATA, id);
    }
    if (config.showHeaders) long(OPT.HEADER, 1);
    if (config.noBody) long(OPT.NOBODY, 1);
    if (config.proxy) must(string(OPT.PROXY, config.proxy));

    // Connections and TLS sessions must not be shared between proxies, or a
    // request leaves through the wrong one. A library that cannot key them
    // by proxy gives every proxied request a connection of its own, and so
    // does a request that asks for one.
    if (PROXY_ISOLATION) long(PROXY_ISOLATION, 1);
    if (config.proxy && (fresh || !PROXY_ISOLATION)) {
      long(OPT.FRESH_CONNECT, 1);
      long(OPT.FORBID_REUSE, 1);
      config.noSessions = true;
    }
    if (config.timeoutMs) long(OPT.TIMEOUT_MS, config.timeoutMs);

    if (config.proxy && config.suppressConnect) {
      long(OPT.SUPPRESS_CONNECT_HEADERS, 1);
    }
    if (config.maxFileSize) long(OPT.MAXFILESIZE_LARGE, config.maxFileSize);

    if (config.body !== undefined || config.stdinBody) {
      const body = config.stdinBody
        ? Buffer.from(stdin ?? new Uint8Array(0))
        : Buffer.from(config.body!);
      long(OPT.POSTFIELDSIZE_LARGE, body.length);
      // libcurl reads no bytes for an empty body, but needs a valid pointer.
      const data = body.length ? body : Buffer.alloc(1);
      transfer.keep.push(data);
      long(OPT.COPYPOSTFIELDS, ptr(data));
    }

    if (config.headers.length) list(OPT.HTTPHEADER, config.headers);
    if (config.userAgent !== undefined) string(OPT.USERAGENT, config.userAgent);
    if (config.follow) long(OPT.FOLLOWLOCATION, 1);
    if (config.maxRedirs !== undefined) long(OPT.MAXREDIRS, config.maxRedirs);
    if (config.httpVersion) must(long(OPT.HTTP_VERSION, config.httpVersion));
    if (config.compressed) string(OPT.ACCEPT_ENCODING, '');

    if (config.impersonate) {
      if (!IMPERSONATE) {
        throw new RequestError(
          'option --impersonate: is not supported by this libcurl',
          CURLE_UNKNOWN_OPTION,
        );
      }
      must(string(IMPERSONATE, config.impersonate));
    }

    if (CA_FILE) string(OPT.CAINFO, CA_FILE);
    if (CA_PATH) string(OPT.CAPATH, CA_PATH);
    if (config.insecure) {
      long(OPT.SSL_VERIFYPEER, 0);
      long(OPT.SSL_VERIFYHOST, 0);
    }
    if (config.tlsMin || config.tlsMax) {
      long(OPT.SSLVERSION, config.tlsMin | config.tlsMax);
    }
    if (config.ciphers) string(OPT.SSL_CIPHER_LIST, config.ciphers);
    if (config.ciphers13) string(OPT.TLS13_CIPHERS, config.ciphers13);
    if (config.noSessions) long(OPT.SSL_SESSIONID_CACHE, 0);

    if (config.method) string(OPT.CUSTOMREQUEST, config.method);
    if (config.iface) string(OPT.INTERFACE, config.iface);
    if (config.dnsServers) string(OPT.DNS_SERVERS, config.dnsServers);
    if (config.connectTimeoutMs) {
      long(OPT.CONNECTTIMEOUT_MS, config.connectTimeoutMs);
    }
    if (config.doh) string(OPT.DOH_URL, config.doh);

    if (config.fastOpen) long(OPT.TCP_FASTOPEN, 1);
    if (config.noKeepalive) {
      long(OPT.TCP_KEEPALIVE, 0);
    } else {
      long(OPT.TCP_KEEPALIVE, 1);
      if (config.keepaliveTime) {
        long(OPT.TCP_KEEPIDLE, config.keepaliveTime);
        long(OPT.TCP_KEEPINTVL, config.keepaliveTime);
      }
      if (config.keepaliveCnt) long(OPT.TCP_KEEPCNT, config.keepaliveCnt);
    }

    if (config.resolve.length) {
      list(
        OPT.RESOLVE,
        config.resolve.map((entry) => RESOLVE_PREFIX + entry),
      );
    }

    const code = curl.curl_multi_add_handle(multi, easy as any);
    if (code !== 0) {
      throw new RequestError('curl_multi_add_handle failed', CURLE_FAILED_INIT);
    }
  } catch (err) {
    release(transfer);
    takeBody(transfer, false);
    reply({
      type: 'error',
      id,
      code: err instanceof RequestError ? err.code : CURLE_FAILED_INIT,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}

function finish(transfer: Transfer, code: number) {
  if (code !== 0) {
    const message = errorText(transfer, code);
    if (code === CURLE_OPERATION_TIMEDOUT) dropSilentConnection(transfer);
    release(transfer);
    takeBody(transfer, false);
    reply({ type: 'error', id: transfer.id, code, message });
    return;
  }

  release(transfer);
  const body = takeBody(transfer, true);
  reply({ type: 'done', id: transfer.id, body: body.buffer }, body.buffer);
}

const inbox: WorkerRequest[] = [];
let received = 0;
let notify: (() => void) | null = null;

port.on('message', (messages: WorkerRequest[]) => {
  received++;
  for (const message of messages) inbox.push(message);
  notify?.();
  notify = null;
});

const nextMessage = () => new Promise<void>((resolve) => (notify = resolve));

/** Handles what the main thread sent. Returns false when asked to close. */
function handleInbox(): boolean {
  for (const message of inbox.splice(0)) {
    if (message.type === 'request') {
      start(message.id, message.cmd, message.body, message.fresh);
    } else if (message.type === 'abort') {
      const transfer = byId.get(message.id);
      if (transfer) {
        release(transfer);
        takeBody(transfer, false);
      }
    } else {
      return false;
    }
  }
  return true;
}

// Pointers are taken where they are used, never kept: a buffer that is only
// known to C is collected, and libcurl would write into freed memory.
const queued = new Int32Array(1);

/** Replies for every transfer libcurl has finished. */
function reap() {
  for (;;) {
    const info = curl.curl_multi_info_read(multi, ptr(queued));
    if (!info) break;
    // struct CURLMsg { int msg; CURL *easy_handle; union { CURLcode result } }
    if (read.i32(info, 0) !== CURLMSG_DONE) continue;
    const transfer = byHandle.get(read.ptr(info, 8));
    const code = read.i32(info, 16);
    if (transfer) finish(transfer, code);
  }
}

curl.curl_global_init(3);
const multi = curl.curl_multi_init();
if (!multi) throw new Error('curl_multi_init failed');
if (maxStreams) {
  curl.curl_multi_setopt(multi, CURLMOPT_MAX_CONCURRENT_STREAMS, maxStreams);
}
if (maxConnections) {
  curl.curl_multi_setopt(multi, CURLMOPT_MAXCONNECTS, maxConnections);
}

const running = new Int32Array(1);

// --- epoll loop -----------------------------------------------------------

const EPOLLIN = 0x1;
const EPOLLOUT = 0x4;
const EPOLLERR = 0x8;
const EPOLLHUP = 0x10;
const EPOLL_CTL_ADD = 1;
const EPOLL_CTL_DEL = 2;
const EPOLL_CTL_MOD = 3;
const EPOLL_CLOEXEC = 0x80000;
const EFD_NONBLOCK = 0x800;
const SHUT_RDWR = 2;
// struct epoll_event { uint32_t events; uint64_t data; }, packed on x86-64.
const EVENT_SIZE = process.arch === 'x64' ? 12 : 16;
const EVENT_DATA = process.arch === 'x64' ? 4 : 8;
const MAX_EVENTS = 1024;
// Upper bound for one sleep, in case a wake-up is ever missed.
const MAX_SLEEP = 1000;

/** What libcurl waits for on each of its sockets. */
const watched = new Map<number, number>();
/** When each socket was last readable, or was first watched. */
const lastRead = new Map<number, number>();
/** The connection of each watched socket, and the other way around. */
const connectionOf = new Map<number, number>();
const socketOf = new Map<number, number>();
/** How often in a row each socket has reported an error or a hang-up. */
const hangups = new Map<number, number>();
// libcurl closes a socket the first time it hears of such an event. One that
// keeps reporting it is no longer watched, or the worker would spin on it.
const MAX_HANGUPS = 1000;
// When libcurl wants to be called again without socket activity.
let deadline = Infinity;
let epoll = -1;
let wakeFd = 0;

const eventBuffer = new Uint8Array(MAX_EVENTS * EVENT_SIZE);
const events = new DataView(eventBuffer.buffer);
const control = new Uint8Array(16);
const controlView = new DataView(control.buffer);
const scratch = new Int32Array(2);

/** Id of the connection a transfer is attached to, -1 if there is none. */
function connectionId(easy: number): number {
  scratch[0] = -1;
  curl.curl_easy_getinfo(easy as any, CURLINFO_CONN_ID, ptr(scratch));
  return scratch[0];
}

function watch(easy: number, fd: number, what: number) {
  controlView.setUint32(
    0,
    (what & CURL_CSELECT_IN ? EPOLLIN : 0) |
      (what & CURL_CSELECT_OUT ? EPOLLOUT : 0),
    true,
  );
  controlView.setInt32(EVENT_DATA, fd, true);
  const known = watched.has(fd);
  // The kernel forgets a socket that was closed, so either call can be the
  // right one for a descriptor number that is used again.
  if (
    sys!.epoll_ctl(
      epoll,
      known ? EPOLL_CTL_MOD : EPOLL_CTL_ADD,
      fd,
      ptr(control),
    ) !== 0
  ) {
    sys!.epoll_ctl(
      epoll,
      known ? EPOLL_CTL_ADD : EPOLL_CTL_MOD,
      fd,
      ptr(control),
    );
  }
  watched.set(fd, what);
  if (known) return;

  lastRead.set(fd, performance.now());
  const connection = connectionId(easy);
  if (connection >= 0) {
    connectionOf.set(fd, connection);
    socketOf.set(connection, fd);
  }
}

function unwatch(fd: number) {
  if (!watched.delete(fd)) return;
  sys!.epoll_ctl(epoll, EPOLL_CTL_DEL, fd, ptr(control));
  hangups.delete(fd);
  const connection = connectionOf.get(fd);
  if (connection === undefined) return;
  connectionOf.delete(fd);
  if (socketOf.get(connection) === fd) socketOf.delete(connection);
}

const onSocket = sys
  ? new JSCallback(
      (easy, fd, what) => {
        if (what === CURL_POLL_REMOVE) unwatch(fd);
        else watch(easy as unknown as number, fd, what);
        return 0;
      },
      { args: ['ptr', 'i32', 'i32', 'ptr', 'ptr'], returns: 'i32' },
    )
  : null;

const onTimer = sys
  ? new JSCallback(
      // The timeout is a long. Its low half is enough, and -1 stays -1.
      (_multi, ms) => {
        deadline = ms < 0 ? Infinity : performance.now() + ms;
        return 0;
      },
      { args: ['ptr', 'i32', 'ptr'], returns: 'i32' },
    )
  : null;

// Called when a request is about to be sent, on a new connection or on one
// that was open already. Only then is it known which one it is.
const onRequest = sys
  ? new JSCallback(
      (id) => {
        const transfer = byId.get(id as unknown as number);
        if (transfer) transfer.connection = connectionId(transfer.easy);
        return 0;
      },
      { args: ['ptr', 'ptr', 'ptr', 'i32', 'i32'], returns: 'i32' },
    )
  : null;

/**
 * A request that timed out leaves an HTTP/2 connection in the pool, where
 * the next request picks it up again. When nothing arrived on it while the
 * request waited, the connection is most likely dead, and every request
 * sent over it would time out as well. TCP does not notice that for a
 * tunnel: a proxy whose exit is gone still acknowledges every packet.
 *
 * Such a connection is shut down, so libcurl drops it. A direct connection
 * only when no other request uses it, a tunnel through a proxy in any case.
 */
function dropSilentConnection(transfer: Transfer) {
  if (!sys || transfer.quic) return;

  // Set by libcurl when the connection went back to the pool unused.
  scratch[0] = -1;
  curl.curl_easy_getinfo(
    transfer.easy as any,
    CURLINFO_ACTIVESOCKET,
    ptr(scratch),
  );
  let fd = scratch[0];
  if (fd < 0) {
    // Closed by libcurl, or other requests are still using it.
    if (!transfer.proxied || transfer.connection < 0) return;
    fd = socketOf.get(transfer.connection) ?? -1;
    if (fd < 0) return;
  }

  const last = lastRead.get(fd);
  if (last === undefined) return;
  const now = performance.now();
  if (now - last < Math.max(1000, (now - transfer.started) / 2)) return;
  sys.shutdown(fd, SHUT_RDWR);
}

const idle = () =>
  byId.size === 0 && watched.size === 0 && deadline === Infinity;

/** Sets up epoll and the descriptor that wakes the worker. */
function openEpoll(): boolean {
  if (!sys) return false;
  epoll = sys.epoll_create1(EPOLL_CLOEXEC);
  wakeFd = sys.eventfd(0, EPOLL_CLOEXEC | EFD_NONBLOCK);
  controlView.setUint32(0, EPOLLIN, true);
  controlView.setInt32(EVENT_DATA, wakeFd, true);
  if (
    epoll >= 0 &&
    wakeFd >= 0 &&
    sys.epoll_ctl(epoll, EPOLL_CTL_ADD, wakeFd, ptr(control)) === 0
  ) {
    return true;
  }
  if (epoll >= 0) sys.close(epoll);
  if (wakeFd >= 0) sys.close(wakeFd);
  epoll = -1;
  wakeFd = 0;
  return false;
}

async function socketLoop() {
  curl.curl_multi_setopt(multi, CURLMOPT_SOCKETFUNCTION, onSocket!.ptr as any);
  curl.curl_multi_setopt(multi, CURLMOPT_TIMERFUNCTION, onTimer!.ptr as any);

  reply({
    type: 'ready',
    multi: multi as unknown as number,
    wake: wakeFd,
    ...LIBRARY,
  });
  flush();

  for (;;) {
    // Sleeps in the event loop while libcurl has nothing to do. Otherwise it
    // only yields when the main thread has posted a message that has not
    // arrived yet. Connections that are still being closed count as work.
    while (
      inbox.length === 0 &&
      (idle() || Atomics.load(state, POSTED) > received)
    ) {
      await nextMessage();
    }

    if (!handleInbox()) break;

    if (performance.now() >= deadline) {
      deadline = Infinity;
      curl.curl_multi_socket_action(
        multi,
        CURL_SOCKET_TIMEOUT,
        0,
        ptr(running),
      );
    }
    reap();
    flush();
    if (idle()) continue;

    // The main thread writes to `wakeFd` only while this flag is set, and
    // the flag is set before the last look at its counter.
    Atomics.store(state, SLEEPING, 1);
    const ready =
      Atomics.load(state, POSTED) > received
        ? 0
        : sys!.epoll_wait(
            epoll,
            ptr(eventBuffer),
            MAX_EVENTS,
            Math.ceil(
              Math.min(MAX_SLEEP, Math.max(0, deadline - performance.now())),
            ),
          );
    Atomics.store(state, SLEEPING, 0);
    if (ready <= 0) continue;

    const now = performance.now();
    for (let i = 0; i < ready; i++) {
      const flags = events.getUint32(i * EVENT_SIZE, true);
      const fd = events.getInt32(i * EVENT_SIZE + EVENT_DATA, true);
      if (fd === wakeFd) {
        sys!.read(wakeFd, ptr(control), 8);
        continue;
      }
      // An earlier event of this batch may have closed the socket.
      const what = watched.get(fd);
      if (what === undefined) continue;
      if (flags & EPOLLIN) lastRead.set(fd, now);
      let action =
        (flags & EPOLLIN ? CURL_CSELECT_IN : 0) |
        (flags & EPOLLOUT ? CURL_CSELECT_OUT : 0);
      // Errors are reported as whatever libcurl is waiting for, it finds
      // the cause when it uses the socket.
      if (flags & (EPOLLERR | EPOLLHUP)) {
        action |= what;
        const count = (hangups.get(fd) ?? 0) + 1;
        if (count > MAX_HANGUPS) {
          unwatch(fd);
          continue;
        }
        hangups.set(fd, count);
      }
      curl.curl_multi_socket_action(multi, fd, action, ptr(running));
    }
    reap();
    flush();
  }
}

// --- fallback loop, through curl_multi_poll -------------------------------

async function pollLoop() {
  reply({
    type: 'ready',
    multi: multi as unknown as number,
    wake: 0,
    ...LIBRARY,
  });
  flush();

  for (;;) {
    // Sleeps in the event loop while idle. While transfers run it only
    // yields when the main thread has posted a message that has not arrived
    // yet.
    while (
      inbox.length === 0 &&
      (byId.size === 0 || Atomics.load(state, POSTED) > received)
    ) {
      await nextMessage();
    }

    if (!handleInbox()) break;

    flush();
    if (byId.size === 0) continue;

    curl.curl_multi_perform(multi, ptr(running));
    reap();
    flush();

    // Blocks until a socket is ready, a timeout is due, or the main thread
    // calls curl_multi_wakeup.
    if (byId.size > 0) curl.curl_multi_poll(multi, null, 0, 1000, null);
  }
}

const usesEpoll = openEpoll();
await (usesEpoll ? socketLoop() : pollLoop());

for (const transfer of [...byId.values()]) {
  release(transfer);
  takeBody(transfer, false);
}
curl.curl_multi_cleanup(multi);
if (usesEpoll) {
  sys!.close(epoll);
  sys!.close(wakeFd);
}
reply({ type: 'closed' });
flush();
