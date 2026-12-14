import type { GlobalInit, RequestInit, RequestInitWithURL } from '../types';
import { Buffer } from 'buffer';
import { dns } from 'bun';
import {
  CURL,
  curlSupport,
  type CurlSupport,
  DNS_CACHE,
  HTTP,
  PROTOCOL_PORTS,
} from '../models/constants';
import formatProxyString from '../models/proxy';
import TTLCache from './cache';
import {
  containsAlphabet,
  determineContentType,
  hasJsonStructure,
  isValidIPv4,
} from '../models/utils';
import { sortHeaders } from '../models/headers';
import { resolveReuse } from './reuse';
import { libcurlBackend, resolveLibcurl } from './libcurl';

const encoder = new TextEncoder();

const BASE_CURL_FLAGS = [
  CURL.INFO,
  CURL.SILENT,
  CURL.SHOW_ERROR,
  // Braces and brackets in a URL are sent as they are, not expanded.
  CURL.GLOBOFF,
] as const;

// A longer string body, or one cURL could not take as an argument, is sent
// through stdin. Arguments are limited in size and cannot hold a NUL.
const MAX_ARG_BODY = 8192;

// Proxies of these types leave name resolution to the client.
const LOCAL_DNS_PROXY = /^socks(4|5):\/\//i;

// Host and port of a formatted proxy string, unless the host is an address
// in brackets.
const PROXY_HOST = /^[^:]+:\/\/(?:.*@)?([^@:[\]]+):(\d+)$/;

type ProxyAddresses = { addresses: string[]; next: number };

const PROXY_DNS = new TTLCache<ProxyAddresses>({
  maxItems: 255,
  noInterval: true,
});
const proxyLookups = new Map<string, Promise<ProxyAddresses | null>>();

/** IPv4 addresses of a proxy host. Requests issued together share a lookup. */
function lookupProxy(host: string, ttl: number) {
  let pending = proxyLookups.get(host);
  if (!pending) {
    pending = dns
      .lookup(host, { family: 4 })
      .then((records) => {
        const addresses = records
          .map((record) => record.address)
          .filter(isValidIPv4);
        if (!addresses.length) return null;
        const entry = { addresses, next: 0 };
        PROXY_DNS.set(host, entry, ttl);
        return entry;
      })
      .catch(() => null)
      .finally(() => proxyLookups.delete(host));
    proxyLookups.set(host, pending);
  }
  return pending;
}

/**
 * Resolves the host of the proxy here, once for all requests, and hands
 * cURL the address. Left to itself, every new connection to the proxy
 * starts a lookup of its own, and a burst of requests becomes a burst of
 * DNS queries (and of resolver threads inside libcurl).
 */
async function buildProxyDNS<T, U extends boolean>(
  proxy: string,
  options: RequestInit<T, U>,
  cmd: string[],
  supports: CurlSupport,
) {
  const cache = options.dns?.cache;
  if (!cache || !supports.DNS_RESOLVE) return;

  const match = PROXY_HOST.exec(proxy);
  if (!match) return;
  const [, host, port] = match;
  if (
    !containsAlphabet(host) ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  ) {
    return;
  }

  const entry =
    PROXY_DNS.get(host) ??
    (await lookupProxy(host, (typeof cache === 'number' ? cache : 30) * 1000));
  if (!entry) return;

  // A host with several addresses gets its connections spread over them.
  const address = entry.addresses[entry.next++ % entry.addresses.length];
  cmd.push(CURL.DNS_RESOLVE, `${host}:${port}:${address}`);
}

async function buildMultipartBody(formData: FormData) {
  const boundary =
    '----WebKitFormBoundary' + Math.random().toString(36).slice(2);

  const parts: Buffer[] = [];

  for (const [key, value] of formData.entries() as unknown as [string, any]) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${key}"`;
    if (value instanceof Blob) {
      const file = value as File;
      header += `; filename="${file.name || 'file'}"\r\nContent-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`;
      parts.push(Buffer.from(encoder.encode(header)));
      parts.push(Buffer.from(await file.arrayBuffer()));
      parts.push(Buffer.from('\r\n'));
    } else {
      header += '\r\n\r\n';
      parts.push(Buffer.from(encoder.encode(header)));
      parts.push(Buffer.from(encoder.encode(String(value))));
      parts.push(Buffer.from('\r\n'));
    }
  }

  parts.push(Buffer.from(encoder.encode(`--${boundary}--\r\n`)));
  return { body: Buffer.concat(parts), boundary };
}

async function prepareRequestBody(body: unknown) {
  if (typeof body === 'string') {
    return { body, type: determineContentType(body) };
  }

  if (body instanceof URLSearchParams) {
    return { body: body.toString(), type: 'application/x-www-form-urlencoded' };
  }

  if ((body as any) instanceof FormData) {
    const { body: bd, boundary } = await buildMultipartBody(body as FormData);
    return { body: bd, type: `multipart/form-data; boundary=${boundary}` };
  }

  if (
    (body as any) instanceof Blob ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body)
  ) {
    if ((body as any) instanceof Blob) {
      const blob = body as Blob;
      return {
        body: Buffer.from(await blob.arrayBuffer()),
        type: blob.type || undefined,
      };
    }
    if (ArrayBuffer.isView(body)) {
      // Only the bytes the view covers, not its whole buffer.
      return {
        body: Buffer.from(
          body.buffer as ArrayBuffer,
          body.byteOffset,
          body.byteLength,
        ),
      };
    }
    return { body: Buffer.from(body as ArrayBuffer) };
  }

  if ((body as any) instanceof ReadableStream) {
    const reader = (body as ReadableStream).getReader();
    const chunks: Buffer[] = [];
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) chunks.push(Buffer.from(value));
    }
    return { body: Buffer.concat(chunks) };
  }

  if (typeof body === 'object' && body !== null && hasJsonStructure(body)) {
    const jsonStr = JSON.stringify(body);
    return { body: jsonStr, type: 'application/json' };
  }

  const str = String(body);
  return { body: str, type: determineContentType(str) };
}

function prepareHeaders(
  headers: RequestInit['headers'],
  sort: boolean,
): [string, string][] {
  if (!headers) return [];
  if (sort) return sortHeaders(headers);

  if (headers instanceof Headers) {
    return Array.from(headers.entries());
  }

  if (Array.isArray(headers)) {
    const out = new Array<[string, string]>(headers.length);
    for (let i = 0; i < headers.length; i++) {
      const [k, v] = headers[i];
      out[i] = [k, String(v)];
    }
    return out;
  }

  const entries = Object.entries(headers);
  const out = new Array<[string, string]>(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const [k, v] = entries[i];
    out[i] = [k, String(v)];
  }
  return out;
}

function buildTLSOptions<T, U extends boolean>(
  options: RequestInit<T, U>,
  cmd: string[],
) {
  const tlsOpts = options.tls;
  if (!tlsOpts) return;

  if (tlsOpts.insecure) cmd.push(CURL.INSECURE);

  // Without `versions` the range is left to cURL, or to the impersonation
  // target: another option of `tls` must not replace it.
  const tlsVers = tlsOpts.versions;
  let high: number | undefined;
  if (tlsVers?.length) {
    let low = (high = tlsVers[0]);
    for (let i = 1; i < tlsVers.length; i++) {
      const v = tlsVers[i];
      if (v < low) low = v;
      if (v > high) high = v;
    }

    const tlsMap: Record<number, { flag: string; str: string }> = {
      769: { flag: CURL.TLSv1_0, str: '1.0' },
      770: { flag: CURL.TLSv1_1, str: '1.1' },
      771: { flag: CURL.TLSv1_2, str: '1.2' },
      772: { flag: CURL.TLSv1_3, str: '1.3' },
    };

    const lo = tlsMap[low];
    if (lo) cmd.push(lo.flag);

    const hi = tlsMap[high];
    if (hi) cmd.push(CURL.TLS_MAX, hi.str);
  }

  const c = tlsOpts.ciphers;
  if (c) {
    const { DEFAULT, TLS13 } = c;
    if (DEFAULT) {
      cmd.push(
        CURL.CIPHERS,
        Array.isArray(DEFAULT) ? DEFAULT.join(':') : DEFAULT,
      );
    }
    if (TLS13 && (high === undefined || high >= 772)) {
      cmd.push(
        CURL.TLS13_CIPHERS,
        Array.isArray(TLS13) ? TLS13.join(':') : TLS13,
      );
    }
  }
}

async function buildDNSOptions<T, U extends boolean>(
  url: URL,
  options: RequestInit<T, U>,
  cmd: string[],
  supports: CurlSupport,
  proxy?: string,
  defaultDoh?: string,
) {
  const dnsOpts = options.dns;

  const doh = dnsOpts?.doh ?? defaultDoh;
  if (doh) cmd.push(CURL.DOH_URL, doh);

  if (!dnsOpts) return;

  if (dnsOpts.servers?.length && supports.DNS_SERVERS) {
    cmd.push(CURL.DNS_SERVERS, dnsOpts.servers.join(','));
  }

  // cURL resolves localhost itself, to both address families.
  const host = url.hostname;
  const useCache = !!dnsOpts.cache;
  if (
    (!useCache && !dnsOpts.resolve) ||
    !supports.DNS_RESOLVE ||
    !containsAlphabet(host) ||
    host[0] === '[' ||
    host === 'localhost' ||
    host.endsWith('.localhost')
  ) {
    return;
  }

  let resolveIP = dnsOpts.resolve;
  const cached = useCache ? DNS_CACHE.get(host) : null;

  if (!resolveIP && useCache) {
    if (cached) {
      resolveIP = cached;
    } else if (!proxy || LOCAL_DNS_PROXY.test(proxy)) {
      // Not when the proxy resolves the name: a local lookup would reveal
      // the host and its result would not be used.
      try {
        const [rec] = await dns.lookup(host, { family: 4 });
        resolveIP = rec?.address;
      } catch {}
    }
  }

  if (resolveIP && isValidIPv4(resolveIP)) {
    if (useCache && !cached) {
      // The cache counts in milliseconds, the option in seconds.
      DNS_CACHE.set(
        host,
        resolveIP,
        (typeof dnsOpts.cache === 'number' ? dnsOpts.cache : 30) * 1000,
      );
    }
    const port = url.port || (PROTOCOL_PORTS[url.protocol] ?? '443');
    cmd.push(CURL.DNS_RESOLVE, `${host}:${port}:${resolveIP}`);
  }
}

export default async function BuildCommand<T, U extends boolean>(
  url: URL,
  options: RequestInit<T, U>,
  init: GlobalInit,
): Promise<{
  url: URL;
  cmd: string[];
  /** Request body for cURL's stdin, when it is not part of `cmd`. */
  body?: Buffer;
  /** The options after `transformRequest`. */
  options: RequestInit<T, U>;
}> {
  let urlStr = url.toString();
  const stream = options.stream;

  const tr1 = options.transformRequest;
  const tr2 = init.transformRequest;
  const transform =
    typeof tr1 === 'function'
      ? tr1
      : tr1 !== false && typeof tr2 === 'function'
        ? tr2
        : null;

  if (transform) {
    const tr = transform({ ...(options as any), url: urlStr }) as
      | Partial<RequestInitWithURL<T, U>>
      | undefined;
    if (tr) {
      const { url: nextUrl, ...rest } = tr;
      if (nextUrl) {
        url = new URL(nextUrl);
        urlStr = nextUrl;
      }
      options = { ...options, ...rest };
    }
  }

  const exe = init.executablePath || 'curl';
  const libcurl = resolveLibcurl(init);
  // Features are those of what runs the request: the library, or the binary
  // for streams and when the library cannot be loaded.
  const backend = libcurl && !stream ? await libcurlBackend(libcurl) : null;
  const supports = backend?.supports ?? (await curlSupport(exe));

  const maxTime = options.maxTime ?? 10;
  const connTimeout = options.connectionTimeout ?? 5;
  const method = (options.method ?? 'GET').toUpperCase();
  const version =
    options.http === '3-only'
      ? '3-only'
      : (options.http?.version ??
        (supports.HTTP2 && url.protocol === 'https:'
          ? HTTP.Version20
          : HTTP.Version11));

  const cmd: string[] = [exe, ...BASE_CURL_FLAGS];
  if (supports.SUPPRESS_CONNECT_HEADERS) {
    cmd.push(CURL.SUPPRESS_CONNECT_HEADERS);
  }

  cmd.push(
    CURL.TIMEOUT,
    String(maxTime),
    CURL.CONNECT_TIMEOUT,
    String(connTimeout),
    CURL.HTTP_VERSION[version],
  );

  buildTLSOptions(options, cmd);

  // Not with a proxy: a session must not be resumed through another one.
  const tlsSessions = resolveReuse(init, supports)?.tlsSessions;
  if (tlsSessions && !options.proxy) cmd.push(CURL.SSL_SESSIONS, tlsSessions);

  const target = options.impersonate ?? libcurl?.impersonate;
  if (target) cmd.push(CURL.IMPERSONATE, target);
  if (libcurl?.tlsSessions === false) cmd.push(CURL.NO_SESSIONID);

  const proxy = options.proxy ? formatProxyString(options.proxy) : undefined;

  await buildDNSOptions(url, options, cmd, supports, proxy, libcurl?.doh);
  if (proxy) await buildProxyDNS(proxy, options, cmd, supports);

  // Lets cURL refuse a response that announces a larger body.
  if (init.maxBodySize && !options.stream && method !== 'HEAD') {
    cmd.push(
      CURL.MAX_FILESIZE,
      String(Math.floor(init.maxBodySize * 1024 * 1024)),
    );
  }

  if (options.compress && method !== 'HEAD') cmd.push(CURL.COMPRESSED);

  if (init.tcp?.fastOpen && supports.TCP_FASTOPEN) cmd.push(CURL.TCP_FASTOPEN);
  if (init.tcp?.noDelay && supports.TCP_NODELAY) cmd.push(CURL.TCP_NODELAY);

  if (proxy) cmd.push(CURL.PROXY, proxy);
  if (options.interface) cmd.push(CURL.INTERFACE, options.interface);

  const followVal = options.follow ?? true;
  if (followVal) {
    cmd.push(
      CURL.FOLLOW,
      CURL.MAX_REDIRS,
      String(typeof followVal === 'number' ? followVal : 10),
    );
  }

  if (version === HTTP.Version11 && typeof options.http !== 'string') {
    const ka = options.http?.keepAlive;
    if (ka === false || ka === 0) {
      cmd.push(CURL.NO_KEEPALIVE);
    } else if (typeof ka === 'number') {
      cmd.push(CURL.KEEPALIVE_TIME, String(ka));
    }
    const kap = options.http?.keepAliveProbes;
    if (typeof kap === 'number' && supports.KEEPALIVE_CNT) {
      cmd.push(CURL.KEEPALIVE_CNT, String(kap));
    }
  }

  let prepared: { body: string | Buffer; type?: string } | undefined;
  let stdin: Buffer | undefined;
  if (options.body !== undefined && options.body !== null) {
    prepared = await prepareRequestBody(options.body);
    const data = prepared.body;
    if (
      typeof data === 'string' &&
      data.length <= MAX_ARG_BODY &&
      !data.includes('\0')
    ) {
      cmd.push(CURL.DATA_RAW, data);
    } else {
      // Bytes are sent as they are, not converted to text first.
      stdin = typeof data === 'string' ? Buffer.from(data) : data;
      cmd.push(CURL.DATA_BINARY, CURL.STDIN);
    }
  }

  const ordered = prepareHeaders(options.headers, !!options.sortHeaders);

  // Every header goes through `-H` so curl emits them in the given order.
  // Its dedicated flags (`-A`, `-b`) are pinned to fixed slots ahead of all
  // custom headers, which would reorder them.
  const out: [string, string][] = [];
  let uaIdx = -1;
  let cookieIdx = -1;
  // Cookies are sent like a browser sends them: one field per cookie over
  // HTTP/2, a single header otherwise.
  const splitCookies = version === HTTP.Version20;
  let hasCt = false;

  for (let i = 0; i < ordered.length; i++) {
    const [k, v] = ordered[i];
    const lower = k.toLowerCase();

    if (lower === 'user-agent') {
      // Single header, last value wins, kept at its first position.
      if (uaIdx === -1) uaIdx = out.push([k, v]) - 1;
      else out[uaIdx][1] = v;
      continue;
    }

    if (lower === 'cookie' && splitCookies) {
      const pairs = v.split(';');
      for (let j = 0; j < pairs.length; j++) {
        const pair = pairs[j].trim();
        if (pair) out.push([k, pair]);
      }
      continue;
    }

    if (lower === 'cookie') {
      // One header (RFC 6265 §5.4), values joined at its first position.
      if (cookieIdx === -1) cookieIdx = out.push([k, v]) - 1;
      else {
        const prev = out[cookieIdx][1];
        out[cookieIdx][1] = prev ? `${prev}; ${v}` : v;
      }
      continue;
    }

    if (lower === 'content-type') hasCt = true;
    out.push([k, v]);
  }

  // No default agent next to an impersonation target: it would replace the
  // target's own, or give the client away.
  if (uaIdx === -1 && (!target || init.defaultAgent !== undefined)) {
    cmd.push(CURL.USER_AGENT, init.defaultAgent ?? `Bun/${Bun.version}`);
  }

  for (let i = 0; i < out.length; i++) {
    cmd.push(CURL.HEADER, `${out[i][0]}: ${out[i][1]}`);
  }

  // Bytes have no type unless the caller names one. The empty header keeps
  // cURL from adding `application/x-www-form-urlencoded`.
  if (prepared && !hasCt) {
    cmd.push(
      CURL.HEADER,
      prepared.type ? `content-type: ${prepared.type}` : 'content-type:',
    );
  }

  // cURL picks GET, or POST with a body, by itself. `-X` would also force
  // the method on every redirect, so it is only used for the other cases.
  if (method === 'HEAD') cmd.push(CURL.HEAD);
  else if (method !== (prepared ? 'POST' : 'GET')) {
    cmd.push(CURL.METHOD, method);
  }

  // Brackets are escaped in the path and query, not in an IPv6 host.
  const pathAt = urlStr.indexOf('/', urlStr.indexOf('://') + 3);
  if (pathAt !== -1) {
    const rest = urlStr.slice(pathAt);
    if (rest.indexOf('[') !== -1 || rest.indexOf(']') !== -1) {
      urlStr =
        urlStr.slice(0, pathAt) +
        rest.replace(/\[|\]/g, (c) => (c === '[' ? '%5B' : '%5D'));
    }
  }

  cmd.push(urlStr);

  return { url, cmd, body: stdin, options };
}
