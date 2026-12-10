import { dlopen, JSCallback, ptr, read, toArrayBuffer } from 'bun:ffi';
import { parentPort, workerData } from 'node:worker_threads';
import type { WorkerReply, WorkerRequest } from './libcurl';

// Runs inside a worker thread. Owns one libcurl multi handle, so every
// request shares its connection pool, DNS cache and TLS sessions.

const { path, sent, maxStreams } = workerData as {
  path: string;
  sent: SharedArrayBuffer;
  maxStreams?: number;
};
const port = parentPort!;
const posted = new Int32Array(sent);

const { symbols: curl } = dlopen(path, {
  curl_global_init: { args: ['i64'], returns: 'i32' },
  curl_easy_init: { args: [], returns: 'ptr' },
  // Variadic in C. The third argument is a long or a pointer.
  curl_easy_setopt: { args: ['ptr', 'i32', 'i64'], returns: 'i32' },
  curl_easy_cleanup: { args: ['ptr'], returns: 'void' },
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
  curl_multi_info_read: { args: ['ptr', 'ptr'], returns: 'ptr' },
  curl_multi_cleanup: { args: ['ptr'], returns: 'i32' },
});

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
const CURLMOPT_MAX_CONCURRENT_STREAMS = 16;
const CURLE_FAILED_INIT = 2;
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
  chunks: Uint8Array[];
  size: number;
  error: Uint8Array;
  lists: number[];
  // Keeps buffers handed to libcurl alive until the transfer is done.
  keep: Uint8Array[];
};

const byId = new Map<number, Transfer>();
const byHandle = new Map<number, Transfer>();

const onWrite = new JSCallback(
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

function release(transfer: Transfer) {
  byId.delete(transfer.id);
  byHandle.delete(transfer.easy);
  curl.curl_multi_remove_handle(multi, transfer.easy as any);
  curl.curl_easy_cleanup(transfer.easy as any);
  for (const list of transfer.lists) curl.curl_slist_free_all(list as any);
}

function start(id: number, cmd: string[], stdin?: Uint8Array) {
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
    chunks: [],
    size: 0,
    error: new Uint8Array(CURL_ERROR_SIZE),
    lists: [],
    keep: [],
  };
  byId.set(id, transfer);
  byHandle.set(easy, transfer);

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

    // Applied in the order the cURL tool applies them. An impersonation
    // target overrides what comes before it and is overridden by the rest.
    long(OPT.ERRORBUFFER, ptr(transfer.error));
    long(OPT.NOSIGNAL, 1);
    long(OPT.PIPEWAIT, 1);
    long(OPT.BUFFERSIZE, BUFFER_SIZE);
    must(string(OPT.URL, config.url!));
    long(OPT.WRITEFUNCTION, onWrite.ptr as any);
    long(OPT.WRITEDATA, id);
    if (config.showHeaders) long(OPT.HEADER, 1);
    if (config.noBody) long(OPT.NOBODY, 1);
    if (config.proxy) must(string(OPT.PROXY, config.proxy));

    // Connections and TLS sessions must not be shared between proxies, or a
    // request leaves through the wrong one. A library that cannot key them
    // by proxy gives every proxied request a connection of its own.
    if (PROXY_ISOLATION) {
      long(PROXY_ISOLATION, 1);
    } else if (config.proxy) {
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

    if (config.resolve.length) list(OPT.RESOLVE, config.resolve);

    const code = curl.curl_multi_add_handle(multi, easy as any);
    if (code !== 0) {
      throw new RequestError('curl_multi_add_handle failed', CURLE_FAILED_INIT);
    }
  } catch (err) {
    release(transfer);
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
    release(transfer);
    reply({ type: 'error', id: transfer.id, code, message });
    return;
  }

  const body = new Uint8Array(transfer.size);
  let offset = 0;
  for (const chunk of transfer.chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  release(transfer);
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

curl.curl_global_init(3);
const multi = curl.curl_multi_init();
if (!multi) throw new Error('curl_multi_init failed');
if (maxStreams) {
  curl.curl_multi_setopt(multi, CURLMOPT_MAX_CONCURRENT_STREAMS, maxStreams);
}

const running = new Int32Array(1);
const queued = new Int32Array(1);

reply({ type: 'ready', multi: multi as unknown as number });
flush();

loop: for (;;) {
  // Sleeps in the event loop while idle. While transfers run it only yields
  // when the main thread has posted a message that has not arrived yet.
  while (
    inbox.length === 0 &&
    (byId.size === 0 || Atomics.load(posted, 0) > received)
  ) {
    await nextMessage();
  }

  for (const message of inbox.splice(0)) {
    if (message.type === 'request') {
      start(message.id, message.cmd, message.body);
    } else if (message.type === 'abort') {
      const transfer = byId.get(message.id);
      if (transfer) release(transfer);
    } else {
      break loop;
    }
  }

  flush();
  if (byId.size === 0) continue;

  curl.curl_multi_perform(multi, ptr(running));

  for (;;) {
    const info = curl.curl_multi_info_read(multi, ptr(queued));
    if (!info) break;
    // struct CURLMsg { int msg; CURL *easy_handle; union { CURLcode result } }
    if (read.i32(info, 0) !== CURLMSG_DONE) continue;
    const transfer = byHandle.get(read.ptr(info, 8));
    const code = read.i32(info, 16);
    if (transfer) finish(transfer, code);
  }
  flush();

  // Blocks until a socket is ready, a timeout is due, or the main thread
  // calls curl_multi_wakeup.
  if (byId.size > 0) curl.curl_multi_poll(multi, null, 0, 1000, null);
}

for (const transfer of [...byId.values()]) release(transfer);
curl.curl_multi_cleanup(multi);
reply({ type: 'closed' });
flush();
