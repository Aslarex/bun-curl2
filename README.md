# bun-curl2

A fetch-like HTTP client for [Bun](https://bun.sh) that sends its requests with
cURL: the `curl` binary, or a libcurl shared library loaded into the Bun
process.

What your cURL build can do, the client can do. With
[curl-impersonate](https://github.com/lexiforest/curl-impersonate) requests
carry the TLS and HTTP/2 fingerprint of a browser. The client adds connection
reuse, a response cache (Redis or in memory), streaming and typed responses.

```ts
import BunCurl2 from 'bun-curl2';

const client = new BunCurl2();

const res = await client.get<{ id: number }>('https://api.example.com/item');

res.status; // 200
res.response; // { id: 1 }
```

- [Install](#install)
- [Usage](#usage): [client](#client), [request](#request),
  [response](#response), [errors](#errors),
  [differences from fetch](#differences-from-fetch)
- [Impersonation](#impersonation)
- [Proxies](#proxies)
- [Connection reuse](#connection-reuse): [libcurl backend](#libcurl-backend),
  [batching with the binary](#batching-with-the-binary)
- [Cache](#cache)
- [Streaming](#streaming)
- [DNS](#dns)
- [Options](#options): [client](#client-options), [request](#request-options)
- [Changelog](./CHANGELOG.md)

## Install

```bash
bun add bun-curl2
```

Needs Bun >= 1.2.0 and cURL >= 7.43.0: `curl` from `PATH`, or the binary set
with `executablePath`.

| Feature                | Needs                                   |
| ---------------------- | --------------------------------------- |
| HTTP/2, HTTP/3         | a cURL built with them                  |
| `impersonate`          | curl-impersonate                        |
| `libcurl`              | libcurl >= 7.73.0, not on Apple Silicon |
| `reuse`                | cURL >= 7.75.0                          |
| `reuse.tlsSessions`    | cURL >= 8.12.0 built with `SSLS-EXPORT` |
| `dns.servers`          | a cURL built with c-ares                |
| `http.keepAliveProbes` | cURL >= 8.9.0                           |
| `tcp.fastOpen`         | cURL >= 7.49.0                          |
| Redis cache            | Bun >= 1.2.9, or the `redis` package    |

The features of the binary are read from `curl --version` on its first request,
those of a `libcurl` library when it is loaded. `reuse`, `dns.servers`,
`http.keepAliveProbes` and `tcp` are left out when they are not supported.
Everything else is passed on, and the request fails if cURL does not know the
option.

[stunnel/static-curl](https://github.com/stunnel/static-curl) has static builds
with HTTP/3.

## Usage

### Client

```ts
import BunCurl2 from 'bun-curl2';

const client = new BunCurl2({
  defaultAgent: 'my-app/1.0',
  maxConcurrentRequests: 500,
});

const res = await client.post('https://api.example.com/items', {
  headers: { authorization: 'Bearer token' },
  body: { name: 'a' }, // sent as JSON
  maxTime: 15,
});

if (!res.ok) throw new Error(`HTTP ${res.status}`);
console.log(res.response);
```

`get`, `head`, `post`, `put`, `patch`, `delete` and `fetch` (method in the
options) take `(url, options)` and resolve with a [response](#response).
`stream` is covered under [Streaming](#streaming). `connect()` opens the
[cache](#cache), `destroy()` closes the cache and the libcurl backend.

Without a client:

```ts
import { fetch } from 'bun-curl2';

const res = await fetch('https://example.com', { maxTime: 5 });

// client options go third
await fetch(
  'https://example.com',
  {},
  { executablePath: '/opt/curl/bin/curl' },
);
```

`Http`, `HTTP` and `HTTPRequest` are the same function. Use a client for
caching, and to get a `maxConcurrentRequests` limit of its own: calls without
one share a single counter.

### Request

All options are listed under [Request options](#request-options).

| `body`                                               | Sent as    | `content-type`, unless set          |
| ---------------------------------------------------- | ---------- | ----------------------------------- |
| plain object, array                                  | JSON       | `application/json`                  |
| string                                               | as it is   | guessed: JSON, urlencoded or text   |
| `URLSearchParams`                                    | urlencoded | `application/x-www-form-urlencoded` |
| `FormData`                                           | multipart  | `multipart/form-data`               |
| `Blob`, `ArrayBuffer`, typed array, `ReadableStream` | bytes      | none, or the `type` of the `Blob`   |

Headers are an object, a `Headers` instance or an array of pairs. They are sent
in the order they are given. `Bun/<version>` is sent as `User-Agent` unless you
set the header, `defaultAgent` or `impersonate`.

```ts
await client.get('https://example.com', {
  headers: [
    ['accept', 'text/html'],
    ['accept-language', 'en-US,en;q=0.9'],
    ['cookie', 'a=1; b=2'],
  ],
  follow: 3, // at most 3 redirects, `false` for none
  signal: AbortSignal.timeout(2000),
});
```

### Response

| Field                                         |                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------- |
| `response`                                    | The body, see below                                                    |
| `status`, `ok`                                | Status code, and whether it is 2xx                                     |
| `headers`                                     | `Headers`, with `raw()` for all values of each name                    |
| `url`                                         | The URL of the final response                                          |
| `redirects`, `redirected`                     | The responses that were followed, or their URLs with `redirectsAsUrls` |
| `cached`                                      | `true` if it came from the cache                                       |
| `type`                                        | `'error'` for a status of 400 and up, otherwise `'default'`            |
| `elapsedTime`                                 | Milliseconds                                                           |
| `options`                                     | The request options that were used                                     |
| `text()`, `json()`, `arrayBuffer()`, `blob()` | The body in another form. Not promises                                 |
| `rerun(overrides?)`                           | Sends the request again                                                |

`response` depends on the content type of the response:

- `text/*`, JSON, XML, JavaScript: a string. If it holds a JSON object or array,
  the parsed value (turn off with `parseJSON: false`).
- Anything else: a binary string. Use `arrayBuffer()` or `blob()` for the bytes.

### Errors

A request rejects when cURL could not complete it. An HTTP error status is a
normal response.

| `code`                            | When                                                      | Also on the error     |
| --------------------------------- | --------------------------------------------------------- | --------------------- |
| `ERR_CURL_FAILED`                 | DNS, connect, TLS, proxy, timeout, unknown option         | `exitCode`, `options` |
| `ERR_CONCURRENT_REQUESTS_REACHED` | The client has `maxConcurrentRequests` requests in flight | `options`             |
| `ERR_BODY_SIZE_EXCEEDED`          | The body is larger than `maxBodySize`                     |                       |
| `ERR_INVALID_RESPONSE`            | cURL returned no HTTP response                            |                       |
| `ERR_CLIENT_INITIALIZATION`       | `connect()` could not open the cache                      | `cause`               |

`exitCode` is the exit code of cURL, which is also the
[error code of libcurl](https://curl.se/libcurl/c/libcurl-errors.html): 6 could
not resolve, 7 could not connect, 28 timed out, 35 TLS handshake failed, 56
connection reset. An aborted `signal` rejects with a `DOMException` named
`AbortError`.

```ts
try {
  await client.get(url, { maxTime: 5 });
} catch (err: any) {
  if (err.name === 'AbortError') return;
  if (err.code === 'ERR_CURL_FAILED' && err.exitCode === 28) {
    // timed out
  }
  throw err;
}
```

### Differences from fetch

- The result is not a `Response`. The body is already read: it is in
  `res.response`, and `text()` and `json()` return it without a promise.
- JSON is parsed for you.
- A request times out after 10 seconds (`maxTime`), and after 5 while connecting
  (`connectionTimeout`).
- Up to 10 redirects are followed (`follow`).
- A client rejects requests beyond 250 in flight (`maxConcurrentRequests`).
- Headers go out in the order you give them.

## Impersonation

curl-impersonate makes a request look like a browser's: TLS handshake, HTTP/2
settings and default headers. Give the client the library, the binary, or both,
and pick a target.

```ts
const client = new BunCurl2({
  executablePath: '/usr/local/bin/curl-impersonate',
  libcurl: {
    path: '/usr/local/lib/libcurl-impersonate.so',
    impersonate: 'chrome', // target of every request
  },
});

await client.get('https://example.com'); // chrome
await client.get('https://example.com', { impersonate: 'firefox' });
```

With the binary alone, set the target per request, or for all of them with
`transformRequest`:

```ts
const client = new BunCurl2({
  executablePath: '/usr/local/bin/curl-impersonate',
  transformRequest: (req) => ({ impersonate: 'chrome', ...req }),
});
```

- Target names come from your build. Upstream curl-impersonate has versioned
  ones like `chrome152`. An unknown target, or a cURL without `--impersonate`,
  fails the request with `ERR_CURL_FAILED`.
- The library is the faster of the two: no process per request, and connections
  stay open like in a browser. See [libcurl backend](#libcurl-backend).
- Set `executablePath` next to `libcurl`: streams and the fallback use the
  binary. Left out, that is the `curl` in `PATH`.
- No `Bun/<version>` user agent is added to these requests. If your build does
  not send the browser's own, set `defaultAgent` or a `User-Agent` header.
- `tls.versions` and `tls.ciphers` replace what the target would send, so leave
  them out. `tls.insecure` does not touch the fingerprint.
- A new connection to a known host resumes its TLS session, like a browser on a
  return visit. `libcurl.tlsSessions: false` makes every handshake a first one.

## Proxies

```ts
await client.get('https://example.com', { proxy: 'user:pass@gw.example:8000' });
```

Accepted forms, the protocol defaults to `http`:

```
host:port
host:port:user:pass
user:pass@host:port
socks5h://user:pass@host:port
http://[2001:db8::1]:8080
```

An invalid string throws before the request is sent.

**Rotating proxies.** A gateway that hands out a new exit per connection only
rotates if every request opens its own connection. The binary always does. The
libcurl backend keeps connections open, so turn that off for proxied requests:

```ts
const client = new BunCurl2({
  libcurl: { path: '/usr/local/lib/libcurl-impersonate.so', proxyReuse: false },
});

// or per request
await client.get('https://example.com', { proxy, proxyReuse: false });
```

Each proxied request then gets a connection of its own, which is closed
afterwards. A slow or dead exit only affects that one request.

With `proxyReuse` left on (the default):

- A connection or TLS session is never shared between different proxies or proxy
  credentials, or between proxied and direct requests.
- A build that can key connections by proxy credentials (curl-impersonate)
  reuses them per proxy and user. Other builds open a connection per proxied
  request anyway.
- When a request times out on a tunnel on which nothing arrived while it waited,
  the tunnel is dropped instead of being used again (Linux).

The host of a proxy is resolved once (see `dns.cache`) and passed to cURL as an
address, so a burst through one gateway is not a burst of DNS lookups.

A proxy that fails shows up as `ERR_CURL_FAILED`, usually with `exitCode` 7, 28,
35 or 56. Those are worth a retry.

## Connection reuse

With the binary every request is a cURL process, and a connection cannot outlive
its process. Two ways around that:

|                                   | `libcurl`         | `reuse`                     |
| --------------------------------- | ----------------- | --------------------------- |
| Requests issued together          | share connections | share connections           |
| Requests issued one after another | share connections | new connection, TLS resumed |
| Process per request               | no                | one per batch               |

### libcurl backend

```ts
const client = new BunCurl2({
  libcurl: '/usr/local/lib/libcurl.so.4',
});

await client.get('https://api.example.com/a'); // opens the connection
await client.get('https://api.example.com/b'); // reuses it
```

```ts
const client = new BunCurl2({
  libcurl: {
    path: '/usr/local/lib/libcurl.so.4',
    impersonate: 'chrome', // default for `impersonate`
    doh: 'https://1.1.1.1/dns-query', // default for `dns.doh`
    proxyReuse: false, // default for `proxyReuse`
    tlsSessions: true, // resume TLS sessions on new connections (default)
    maxStreams: 10, // requests per HTTP/2 connection at once (default: 100)
    maxConnections: 500, // idle connections kept open
  },
});
```

- Options, responses and errors are the same as with the binary.
- The library decides the TLS and HTTP fingerprint. Use the one that belongs to
  your cURL binary.
- If the library cannot be loaded, a warning is printed and the binary is used.
- Streams always use the binary. `env` and `reuse` do not apply.
- Clients with the same `path`, `maxStreams` and `maxConnections` share a
  backend. `destroy()` on any client closes all of them, and the next request
  starts a new one.
- `CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are read from the
  environment of the Bun process.
- The backend runs in a worker file next to the package entry. A bundler that
  inlines the package leaves it out, and the binary is used.
- By default all requests to a host share one HTTP/2 connection. A lower
  `maxStreams` spreads a burst over several, which is faster. libcurl may
  announce the value in its SETTINGS frame, which changes the HTTP/2
  fingerprint.
- `maxConnections` defaults to four per request of the most requests that were
  in flight at once, and at least 64.
- When a request times out on a shared connection on which nothing arrived while
  it waited, that connection is dropped: a tunnel through a proxy right away, a
  direct connection once no other request uses it (Linux).
- On Linux the worker waits on epoll, and requests in flight do not slow each
  other down. Elsewhere, or with `BUN_CURL2_LIBCURL_POLL=1` in the environment,
  it waits through libcurl, which gets slower with every request in flight.

### Batching with the binary

```ts
const client = new BunCurl2({ reuse: true });

// One cURL process, multiplexed over one HTTP/2 connection.
const responses = await Promise.all(
  ids.map((id) => client.get(`https://api.example.com/items/${id}`)),
);
```

```ts
const client = new BunCurl2({
  reuse: {
    window: 5, // wait up to 5 ms for more requests to the same origin (default: 0)
    maxBatch: 50, // requests per cURL process (default: 50, up to 300)
    maxParallel: 6, // in flight at once, lower it to reuse HTTP/1.1 connections
    tlsSessions: './tls-sessions', // keep TLS sessions between runs
  },
});
```

- Requests to the same origin that are issued together run in one cURL process.
  Each still resolves or rejects on its own, when its transfer is done.
- Requests issued one after another open a connection each and resume the cached
  TLS session.
- Not batched: streams, binary bodies, text bodies over 8 KB.
- Requests with a `proxy` do not use the TLS session cache.

## Cache

```ts
const client = new BunCurl2({
  cache: {
    mode: 'redis', // or 'local' for memory
    options: { url: 'redis://localhost:6379' },
    defaultExpiration: 60, // seconds (default: 5)
  },
});

await client.connect(); // required, nothing is cached before it

const a = await client.get('https://api.example.com/data', { cache: true });
const b = await client.get('https://api.example.com/data', { cache: true });
b.cached; // true

await client.destroy(); // closes the Redis connection
```

Only requests with `cache` are cached:

```ts
await client.get(url, {
  cache: {
    expire: 30, // seconds
    keys: ['url', 'headers'], // what identifies the request (default: all)
    validate: (res) => res.ok, // store only these
    generate: (req) => req.url, // or build the key yourself
  },
});
```

- The key is made of `url`, `method`, `headers`, `body` and `proxy`.
- Every response is stored, whatever its status. Use `validate` to choose.
- Redis uses Bun's client. `useRedisPackage: true` uses the `redis` package,
  `server` takes a client you already have.
- A response served from the cache does not count as a request in flight.
- Streams are not cached.

## Streaming

```ts
const res = await client.stream('https://example.com/large.bin', {
  maxTime: 300,
});

res.status; // headers are in before the body
for await (const chunk of res.response) {
  // Uint8Array
}
```

- `response` is a `ReadableStream<Uint8Array>`. `text()`, `json()` and the like
  throw.
- `maxTime` still applies, 10 seconds by default.
- If cURL gives up mid-body, the stream errors with `ERR_CURL_FAILED`.
- `redirects` holds URLs.
- Streams always run through the binary, and are not cached or batched.
  `maxBodySize` does not apply.

## DNS

```ts
await client.get('https://example.com', {
  dns: {
    cache: 120, // seconds, `true` is 30, `false` is off
    resolve: '93.184.215.14', // connect to this IPv4 address, skip the lookup
    servers: ['1.1.1.1'], // `--dns-servers`
    doh: 'https://1.1.1.1/dns-query', // `--doh-url`
  },
});
```

- Defaults: `cache: true` and `servers: ['1.1.1.1', '1.0.0.1']`. Each applies
  unless you set that field. `servers: []` leaves the choice to cURL.
- With `cache`, the host is looked up once (IPv4) and passed to cURL with
  `--resolve`.
- `doh` only resolves what `cache` and `resolve` have not. Add `cache: false` to
  resolve every host through it.
- The target is not looked up locally when the proxy resolves it (`http`,
  `https`, `socks4a`, `socks5h`).
- `localhost` and IP hosts are left to cURL.

## Options

### Client options

`new BunCurl2(options)`, or the third argument of `fetch`.

| Option                  | Type                       | Default         |                                                      |
| ----------------------- | -------------------------- | --------------- | ---------------------------------------------------- |
| `executablePath`        | `string`                   | `curl`          | The cURL binary                                      |
| `libcurl`               | `string \| LibcurlOptions` |                 | [libcurl backend](#libcurl-backend)                  |
| `reuse`                 | `boolean \| ReuseOptions`  | `false`         | [Batching](#batching-with-the-binary)                |
| `cache`                 | `CacheType`                |                 | [Cache](#cache). Not with `fetch`                    |
| `defaultAgent`          | `string`                   | `Bun/<version>` | `User-Agent` when the request has none               |
| `maxConcurrentRequests` | `number`                   | `250`           | Requests in flight, per client. More are rejected    |
| `maxBodySize`           | `number`                   |                 | Megabytes. Larger responses are rejected             |
| `compress`              | `boolean`                  | `true`          | Ask for compressed responses and decode them         |
| `parseJSON`             | `boolean`                  | `true`          | Parse JSON responses                                 |
| `redirectsAsUrls`       | `boolean`                  | `false`         | `redirects` holds URLs instead of responses          |
| `tcp`                   | `{ fastOpen, noDelay }`    | both `true`     | `--tcp-fastopen`, `--tcp-nodelay`                    |
| `transformRequest`      | `(req) => req`             |                 | Changes the options of every request, `url` included |

### Request options

The second argument of every method.

| Option              | Type                                      | Default         |                                                                    |
| ------------------- | ----------------------------------------- | --------------- | ------------------------------------------------------------------ |
| `method`            | `string`                                  | `GET`           |                                                                    |
| `headers`           | object, `Headers`, pairs                  |                 | Sent in the given order. An empty value is not sent                |
| `body`              | see [Request](#request)                   |                 |                                                                    |
| `follow`            | `boolean \| number`                       | `true`          | Follow redirects: 10 of them, or this many                         |
| `maxTime`           | `number`                                  | `10`            | Seconds for the whole request                                      |
| `connectionTimeout` | `number`                                  | `5`             | Seconds to connect                                                 |
| `signal`            | `AbortSignal`                             |                 |                                                                    |
| `proxy`             | `string`                                  |                 | [Proxies](#proxies)                                                |
| `proxyReuse`        | `boolean`                                 | `true`          | `false` for rotating proxies. libcurl only                         |
| `impersonate`       | `string`                                  |                 | [Impersonation](#impersonation)                                    |
| `http`              | `{ version, keepAlive, keepAliveProbes }` | see below       | `version` is `1.1`, `2` or `3`                                     |
| `http`              | `'3-only'`                                |                 | HTTP/3, fail if the server does not have it                        |
| `tls`               | `{ insecure, versions, ciphers }`         |                 | `insecure: true` skips certificate checks. The other two are below |
| `dns`               | `{ cache, resolve, servers, doh }`        | see [DNS](#dns) |                                                                    |
| `cache`             | `boolean \| object`                       |                 | [Cache](#cache)                                                    |
| `compress`          | `boolean`                                 | client's        |                                                                    |
| `parseJSON`         | `boolean`                                 | client's        |                                                                    |
| `sortHeaders`       | `boolean`                                 | `false`         | Send headers in a fixed order instead of the given one             |
| `interface`         | `string`                                  |                 | `--interface`                                                      |
| `env`               | `Record<string, string>`                  |                 | Environment of the cURL process. Not with libcurl                  |
| `transformRequest`  | `(req) => req`, `false`                   | client's        | Replaces the client's, `false` skips it                            |
| `transformResponse` | `(res) => res`                            |                 | Changes the response before it is returned. May be async           |

`http.version` defaults to 2 for `https://` URLs if cURL supports HTTP/2,
otherwise 1.1. `keepAlive` (seconds, or `false`) and `keepAliveProbes` only
apply to HTTP/1.1.

`tls.versions` (`TLS.Version12`, `TLS.Version13`, ... from the package) sets the
lowest and highest TLS version, `tls.ciphers` the cipher lists as
`{ DEFAULT, TLS13 }` for `--ciphers` and `--tls13-ciphers`. Both are left to
cURL unless you set them.

Types for all of these are exported: `GlobalInit`, `RequestInit`,
`ResponseInit`, `LibcurlOptions`, `ReuseOptions`, `CacheType`.

## Contributing

Issues and pull requests are welcome.

## License

[WTFPL](./LICENSE)
