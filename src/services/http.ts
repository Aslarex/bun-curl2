import type {
  CacheKeys,
  GlobalInit,
  RequestInit,
  ResponseInit,
  CacheInstance,
} from '../types';
import BuildCommand from './command';
import { processAndBuild, ResponseWrapper } from './response';
import TTLCache from './cache';
import Headers from '../models/headers';
import { RedisClient } from 'bun';
import { md5 } from '../models/utils';
import { CURL, curlSupport } from '../models/constants';
import { CurlExit, abortError, drainStderrStream, runSingle } from './exec';
import { enqueue, resolveReuse } from './reuse';
import { libcurlBackend, resolveLibcurl } from './libcurl';

// In-flight counter for direct `Http` calls. `BunCurl2` instances pass their own.
const globalConcurrencyScope = { count: 0 };

const UTF8_DECODER = new TextDecoder('utf-8');

const DEFAULT_DNS_SERVERS = ['1.1.1.1', '1.0.0.1'];
const DEFAULT_HTTP = { keepAlive: true, keepAliveProbes: 3 };
const DEFAULT_TCP = { fastOpen: true, noDelay: true };

const EMPTY = new Uint8Array(0);

const concurrentError = <T, U extends boolean>(
  max: number,
  options: RequestInit<T, U>,
  url: string,
) =>
  Object.assign(
    new Error(`[BunCurl2] - Maximum concurrent requests (${max}) reached`),
    { code: 'ERR_CONCURRENT_REQUESTS_REACHED', options: { ...options, url } },
  );

// cURL's exit code for a response larger than `--max-filesize`.
const CURLE_FILESIZE_EXCEEDED = 63;

/** The error a request rejects with when cURL fails. */
function curlError<T, U extends boolean>(
  err: CurlExit,
  options: RequestInit<T, U>,
  url: string,
) {
  if (err.exitCode === CURLE_FILESIZE_EXCEEDED) {
    return Object.assign(new Error('[BunCurl2] - Maximum body size exceeded'), {
      code: 'ERR_BODY_SIZE_EXCEEDED',
      exitCode: err.exitCode,
    });
  }
  return Object.assign(new Error(`[BunCurl2] - ${err.message}`), {
    code: 'ERR_CURL_FAILED',
    exitCode: err.exitCode,
    options: { ...options, url },
  });
}

function findCRLFCRLF(buf: Uint8Array, len: number, start: number): number {
  for (let i = start; i < len - 3; i++) {
    if (
      buf[i] === 13 &&
      buf[i + 1] === 10 &&
      buf[i + 2] === 13 &&
      buf[i + 3] === 10
    ) {
      return i;
    }
  }
  return -1;
}

async function parseReader(
  stream: ReadableStream<Uint8Array>,
  originalUrl: string,
  follow: boolean,
): Promise<{
  status: number;
  headers: [string, string][];
  reader: ReadableStreamDefaultReader<Uint8Array>;
  leftover: Uint8Array;
  redirects: string[];
}> {
  const reader = stream.getReader();
  const redirects: string[] = [];
  let currentUrl = originalUrl;

  let buf = new Uint8Array(8192);
  let len = 0;
  let scanFrom = 0;

  const ensure = (need: number) => {
    if (buf.length - len >= need) return;
    let cap = buf.length;
    while (cap - len < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(buf.subarray(0, len));
    buf = next;
  };

  for (;;) {
    let hdrEnd = findCRLFCRLF(buf, len, scanFrom);
    while (hdrEnd === -1) {
      const { done, value } = await reader.read();
      if (done) throw new Error('Stream ended before headers finished');
      ensure(value.length);
      buf.set(value, len);
      scanFrom = Math.max(0, len - 3);
      len += value.length;
      hdrEnd = findCRLFCRLF(buf, len, scanFrom);
    }

    const headerBytes = buf.subarray(0, hdrEnd);
    let leftover = buf.subarray(hdrEnd + 4, len);

    const headerText = UTF8_DECODER.decode(headerBytes);
    const lines = headerText.split('\r\n');
    const statusLine = lines.shift()!;
    const status = parseInt(statusLine.split(' ')[1], 10) || 0;

    if (status >= 100 && status < 200) {
      buf.copyWithin(0, hdrEnd + 4, len);
      len = leftover.length;
      scanFrom = 0;
      continue;
    }

    const headers: [string, string][] = [];
    let locationHeader: string | null = null;

    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx === -1) continue;
      const rawKey = line.slice(0, idx);
      const key = rawKey.trim();
      const value = line.slice(idx + 1).trim();
      headers.push([key, value]);
      const rawLen = rawKey.length;
      if (rawLen === 8 || rawLen === 9) {
        if (rawKey.toLowerCase() === 'location') locationHeader = value;
      }
    }

    // Without `follow` a redirect is the final response.
    if (follow && status >= 300 && status < 400 && locationHeader) {
      try {
        currentUrl = new URL(locationHeader, currentUrl).toString();
      } catch {
        currentUrl = locationHeader;
      }
      redirects.push(currentUrl);
      buf.copyWithin(0, hdrEnd + 4, len);
      len = leftover.length;
      scanFrom = 0;
      continue;
    }

    return { status, headers, reader, leftover, redirects };
  }
}

export default async function Http<T = any, U extends boolean = false>(
  url: string,
  options: RequestInit<T, U> & { stream: true },
  init?: GlobalInit & { redirectsAsUrls?: U; cache?: CacheInstance },
): Promise<ResponseInit<ReadableStream<Uint8Array>, true>>;

export default async function Http<T = any, U extends boolean = false>(
  url: string,
  options?: RequestInit<T, U> & { stream?: false | undefined },
  init?: GlobalInit & { redirectsAsUrls?: U; cache?: CacheInstance },
): Promise<ResponseInit<T, U>>;

export default async function Http<T = any, U extends boolean = false>(
  url: string,
  options: RequestInit<T, U> & { stream?: boolean } = {},
  init: GlobalInit & { redirectsAsUrls?: U; cache?: CacheInstance } = {},
): Promise<ResponseInit<any, U>> {
  // Defaults are filled in on copies, the caller's objects stay as they are.
  options = { ...options };
  init = { ...init };
  prepareOptions(options, init);

  const rerunFn = <X, Y extends boolean>(
    nextUrl: string,
    nextOptions: RequestInit<X, Y> & { stream?: boolean },
    nextInit: GlobalInit,
  ) =>
    Http<X, Y>(
      nextUrl,
      nextOptions as any,
      nextInit as GlobalInit & { redirectsAsUrls?: Y; cache?: CacheInstance },
    );

  const maxConcurrent = init.maxConcurrentRequests ?? 250;
  const scope = init.__concurrencyScope ?? globalConcurrencyScope;
  if (scope.count >= maxConcurrent)
    throw concurrentError(maxConcurrent, options, url);

  const uriObj = new URL(url);

  let cacheKey: string | undefined;
  const cacheServer = init.cache?.server;

  if (options.cache && cacheServer && !options.stream) {
    cacheKey = await getCacheKey(url, options);
    const cached = await cacheServer.get(cacheKey);
    if (cached != null) {
      try {
        const ts = performance.now();
        const resp = processAndBuild(
          url,
          cached,
          ts,
          options.parseJSON ?? true,
          true,
          options,
          init,
          rerunFn as any,
        );
        return options.transformResponse
          ? options.transformResponse(resp)
          : resp;
      } catch {}
    }
  }

  scope.count++;

  try {
    const tsStart = performance.now();
    const stream = options.stream;
    const build = await BuildCommand<T, U>(uriObj, options, init);
    url = build.url.toString();
    options = build.options;

    if (stream) {
      const proc = Bun.spawn(build.cmd, {
        stdout: 'pipe',
        stderr: 'pipe',
        env: options.env,
        ...(build.body && { stdin: build.body }),
      });
      if (!proc.stdout) throw new Error('[BunCurl2] - Missing stdout');

      const stderrPromise = drainStderrStream(proc.stderr);
      const signal = options.signal;

      let aborted = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      const abort = () => {
        aborted = true;
        try {
          reader?.cancel();
        } catch {}
        try {
          proc.kill();
        } catch {}
      };
      const detach = () => signal?.removeEventListener('abort', abort);

      // Listens from the start, so a request can be aborted while it is
      // still waiting for the response headers.
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });

      // Why cURL stopped, or null if it completed the transfer.
      const failure = async () => {
        await proc.exited;
        const stderr = await stderrPromise;
        if (proc.exitCode === 0) return null;
        return curlError(
          new CurlExit(
            stderr.trim().replace(/curl:\s*\(\d+\)\s*/, ''),
            proc.exitCode,
          ),
          options,
          url,
        );
      };

      let head: Awaited<ReturnType<typeof parseReader>>;
      try {
        head = await parseReader(proc.stdout, url, !!options.follow);
      } catch (err) {
        detach();
        try {
          proc.kill();
        } catch {}
        if (aborted) {
          await proc.exited;
          throw abortError();
        }
        throw (await failure()) ?? err;
      }

      const { status, headers, redirects } = head;
      let leftover = head.leftover;
      reader = head.reader;
      const body = head.reader;

      const underlying: UnderlyingDefaultSource<Uint8Array> = {
        pull: async (controller) => {
          if (leftover.length) {
            controller.enqueue(leftover);
            leftover = EMPTY;
            return;
          }

          const { done, value } = await body.read();
          if (done) {
            detach();
            try {
              body.releaseLock();
            } catch {}
            // A transfer that cURL gave up on is an error, not a short body.
            const err = aborted ? null : await failure();
            await proc.exited;
            await stderrPromise;
            if (err) controller.error(err);
            else controller.close();
            return;
          }

          if (value && value.length) controller.enqueue(value);
        },
        cancel: async () => {
          abort();
          detach();
          await proc.exited;
          await stderrPromise;
        },
      };

      const bodyStream = new ReadableStream<Uint8Array>(underlying);

      const ok = status >= 200 && status < 300;
      const redirected = redirects.length > 0;
      const type = status >= 400 ? 'error' : 'default';

      return new ResponseWrapper<ReadableStream<Uint8Array>, U>(
        url,
        bodyStream,
        new Headers(headers),
        status,
        ok,
        redirected,
        type,
        false,
        performance.now() - tsStart,
        options as RequestInit<ReadableStream<Uint8Array>, U>,
        redirects as any,
        url,
        init,
        rerunFn as any,
      ) as ResponseInit<ReadableStream<Uint8Array>, U>;
    } else {
      const libcurl = resolveLibcurl(init);
      const backend = libcurl ? await libcurlBackend(libcurl) : null;
      // Only the binary batches, and only then is it asked what it supports.
      const reuse = backend
        ? null
        : resolveReuse(init, await curlSupport(build.cmd[0]));

      let stdout: string;
      try {
        stdout = backend
          ? await backend.request(
              build.cmd,
              options.signal,
              build.body,
              !!options.proxy &&
                (options.proxyReuse ?? libcurl!.proxyReuse) === false,
            )
          : // A body on stdin cannot be shared with the rest of a batch.
            reuse?.batch && !build.body
            ? await enqueue(reuse, build, options)
            : await runSingle(
                build.cmd,
                options.env,
                options.signal,
                build.body,
              );
      } catch (err) {
        if (err instanceof CurlExit) throw curlError(err, options, url);
        throw err;
      }

      const resp = processAndBuild<T, U>(
        url,
        stdout,
        tsStart,
        options.parseJSON ?? true,
        false,
        options,
        init,
        rerunFn as any,
        !build.cmd.includes(CURL.SUPPRESS_CONNECT_HEADERS),
      );

      if (cacheKey && cacheServer) {
        // `cache: true` stores with the defaults.
        const cache = typeof options.cache === 'object' ? options.cache : {};

        if (
          typeof cache.validate === 'function' &&
          !(await cache.validate(resp))
        ) {
          return options.transformResponse
            ? options.transformResponse(resp)
            : resp;
        }

        const expireMs =
          (typeof cache.expire === 'number'
            ? cache.expire
            : init.cache!.defaultExpiration!) * 1e3;

        if (cacheServer instanceof TTLCache) {
          cacheServer.set(cacheKey, stdout, expireMs);
        } else if (cacheServer instanceof RedisClient) {
          await cacheServer.send('SET', [
            cacheKey,
            stdout,
            'PX',
            String(expireMs - 1),
            'NX',
          ]);
        } else {
          await (cacheServer as any).set(cacheKey, stdout, {
            expiration: { type: 'PX', value: expireMs },
            condition: 'NX',
          });
        }
      }

      return options.transformResponse ? options.transformResponse(resp) : resp;
    }
  } finally {
    scope.count--;
  }
}

async function getCacheKey<T, U extends boolean>(
  url: string,
  options: RequestInit<T, U>,
): Promise<string> {
  if (typeof options.cache === 'object' && options.cache.generate)
    return options.cache.generate({ url, ...options });
  return generateCacheKey(url, options);
}

function prepareOptions<T, U extends boolean>(
  options: RequestInit<T, U>,
  init: GlobalInit & { cache?: CacheInstance },
) {
  options.dns = {
    ...options.dns,
    cache: options.dns?.cache ?? true,
    servers: options.dns?.servers ?? DEFAULT_DNS_SERVERS,
  };
  options.parseJSON = options.parseJSON ?? init.parseJSON ?? true;
  options.method = options.method ?? 'GET';
  options.compress = options.compress ?? init.compress ?? true;
  options.follow = options.follow ?? true;
  options.sortHeaders = options.sortHeaders ?? false;
  if (!options.http) options.http = { ...DEFAULT_HTTP };
  if (!init.tcp) init.tcp = { ...DEFAULT_TCP };
  if (init.cache)
    init.cache.defaultExpiration = init.cache.defaultExpiration ?? 5;
}

async function generateCacheKey<T, U extends boolean>(
  url: string,
  options: RequestInit<T, U>,
): Promise<string> {
  const fields: CacheKeys[] = ['url', 'headers', 'body', 'proxy', 'method'];
  const keys: CacheKeys[] =
    !options.cache ||
    typeof options.cache === 'boolean' ||
    !('keys' in options.cache) ||
    !options.cache.keys
      ? fields
      : (options.cache as any).keys;

  const serialized = await Promise.all(
    keys.map((key) =>
      key === 'body'
        ? serializeBody(options.body)
        : serializeField(key, options, url),
    ),
  );

  return md5(`BunCurl2|${serialized.join('|')}`);
}

const digest = (bytes: ArrayBuffer | ArrayBufferView) =>
  new Bun.CryptoHasher('md5').update(bytes as Uint8Array).digest('hex');

// Bodies that JSON cannot represent are identified by their content.
async function serializeBody(body: unknown): Promise<string> {
  if (body instanceof URLSearchParams) return body.toString();
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    return `bytes:${digest(body)}`;
  }
  if (body instanceof Blob) {
    return `blob:${body.type}:${digest(await body.arrayBuffer())}`;
  }
  if (body instanceof FormData) {
    const parts: string[] = [];
    for (const [name, value] of body.entries() as unknown as [string, any][]) {
      parts.push(
        value instanceof Blob
          ? `${name}=${(value as File).name ?? ''}:${await serializeBody(value)}`
          : `${name}=${String(value)}`,
      );
    }
    return `form:${JSON.stringify(parts)}`;
  }
  // Cannot be read without consuming it, so it never matches an entry.
  if (body instanceof ReadableStream) return `stream:${crypto.randomUUID()}`;

  return typeof body === 'object' && body !== null
    ? JSON.stringify(body)
    : String(body);
}

function serializeField<T, U extends boolean>(
  key: CacheKeys,
  options: RequestInit<T, U>,
  url: string,
): string {
  let val: unknown = key === 'url' ? url : (options as any)[key];

  if (val instanceof Headers) {
    const acc: string[] = [];
    for (const [h, v] of val.entries()) acc.push(h, v);
    acc.sort();
    val = acc;
  }

  return typeof val === 'object' && val !== null
    ? JSON.stringify(val)
    : String(val);
}
