# Changelog

> **Note:** Dates are formatted as `yyyy-mm-dd`.

## [0.0.40] - Unreleased

libcurl backend:

- **New:** `RequestInit.proxyReuse` and `libcurl.proxyReuse`. Set to `false` for rotating proxies: every proxied request then opens a connection of its own and closes it afterwards, so it gets its own exit address, and a slow or dead exit only affects that one request. By default requests through the same proxy and credentials still share connections.
- **New:** `libcurl.maxConnections` limits the idle connections kept open for later requests.
- **Change:** On Linux the worker waits on epoll and only touches the requests whose sockets are ready. Its cost used to grow with every request in flight, so a few thousand slow requests (a slow proxy is enough) slowed down all the others. Other systems wait through libcurl like before, and so does Linux with `BUN_CURL2_LIBCURL_POLL=1` in the environment.
- **Change:** The host of a proxy is resolved once and handed to cURL (`--resolve`), also for the binary. libcurl used to start a lookup of its own, on a thread of its own, for every new connection to the proxy, and a burst of requests through one gateway ran into resolve and connect timeouts. Not with `dns.cache: false`.
- **Change:** The pool of idle connections is sized by the most requests that were in flight at once. It used to shrink whenever fewer were, closing connections that the next requests had to open again.

Fixes:

- `maxConcurrentRequests` counted the requests of every client in the process, so a client could be refused with `ERR_CONCURRENT_REQUESTS_REACHED` because of another client's load. Each `BunCurl2` instance now counts its own.
- libcurl backend: after a request timed out on an HTTP/2 connection through a proxy, that connection stayed in the pool. If the exit behind the proxy was gone, every later request was sent into it and timed out as well. A connection on which nothing arrived while the request waited is now dropped: a tunnel through a proxy right away, a direct connection once no other request uses it. On Linux.
- libcurl backend: `destroy()` called on several clients at the same time never resolved, and a request issued while the backend was closing could reach it after it was gone. The first request after `destroy()` starts a new backend.
- libcurl backend: connections that were being closed when the last request finished stayed open until the next request.
- libcurl backend: an address passed with `--resolve` stayed in the DNS cache for the lifetime of the process. It now expires like a looked up one.
- libcurl backend: what a request can use (HTTP/2, HTTP/3, `dns.servers`, `http.keepAliveProbes`) was read from the cURL binary, also for requests that never touch it. Without a matching binary in `PATH` or `executablePath` they were sent over HTTP/1.1. It is now read from the library. Streams and the fallback still go by the binary.
- `dns`: an object with only some fields dropped the defaults of the others, so `dns: { servers }` or `dns: { doh }` turned the DNS cache off, and `dns: { resolve }` was ignored. Every field now has its own default, and `resolve` also works with `cache: false`. This changes two things: `dns: { doh }` looks the host up locally first like `libcurl.doh` always did (add `cache: false` to resolve through DoH only), and a `dns` object without `servers` uses `1.1.1.1` and `1.0.0.1` on cURL builds with c-ares (`servers: []` for the resolver of the system).
- `tls`: the TLS version range was set to 1.2 - 1.3 whenever a `tls` object was passed, so `tls: { insecure: true }` or `tls: { ciphers }` also replaced the range of cURL, or of an impersonation target. It is now only set with `tls.versions`.
- A body of bytes (`ArrayBuffer`, typed array, `Blob`, stream) was sent as `application/x-www-form-urlencoded`, the default of cURL. It is now sent without a `Content-Type` unless one is set in `headers`, a `Blob` with its `type`.

## [0.0.39] - 2026-12-10

Nothing changes unless one of the new options is set.

- **New:** `GlobalInit.libcurl` runs requests through a libcurl shared library inside the Bun process, which keeps connections open between requests. Opt-in, falls back to the cURL binary if the library cannot be loaded. Connections and TLS sessions are never shared between different proxies or proxy credentials.
- **New:** `GlobalInit.reuse` for connection reuse with the cURL binary. Requests to the same origin that are issued together run in one cURL process and share its connections, and TLS sessions are resumed between requests. Disabled by default.
- **New:** `RequestInit.impersonate` and `RequestInit.dns.doh`, passed as `--impersonate` and `--doh-url`. A request with an impersonation target does not get the default `Bun/x.y.z` user agent.
- **New:** `RequestInit.http: '3-only'` forces HTTP/3 (`--http3-only`).
- **New:** `RequestInit.env` sets the environment of the cURL process.
- **Change:** Request headers are sent in the order they are given. `User-Agent` and `Cookie` are passed as regular headers and keep their position.
- **Change:** A POST with a body that is redirected with 301, 302 or 303 continues as GET, like in a browser. The method used to be forced on every redirect.
- **Change:** `client.stream()` uses the options of its client (`executablePath`, `defaultAgent`, `tcp`, `transformRequest`, ...). They used to be ignored.
- **Change:** A stream that cURL gives up on (timeout, connection lost) ends with an `ERR_CURL_FAILED` error instead of ending early without one. `maxTime` still defaults to 10 seconds for streams.
- **Change:** `transformRequest` can change every request option. Only the returned `url` used to be applied.
- **Change:** Only text responses are trimmed. Any other body is returned byte for byte.

Fixes:

- Request bodies: binary data is no longer corrupted, a NUL byte no longer throws, and bodies over 128 KB no longer fail with `E2BIG`. Binary bodies and text bodies over 8 KB are passed to cURL through stdin.
- A typed array view (`subarray`, a `Buffer`) sent its whole underlying buffer.
- A line starting with `HTTP/` inside a response body was parsed as the start of another response.
- `arrayBuffer()` and `blob()` returned wrong bytes for text responses.
- Braces in a URL were expanded into several requests, and IPv6 literal URLs were rejected.
- `--keepalive-cnt` was passed to cURL versions older than 8.9.0, which made every HTTP/1.1 request fail there.
- Importing the package failed without `curl` in `PATH`. Features are now detected for the binary that is used, on its first request.
- Streams: a failed request reports cURL's error and exit code, a request can be aborted before its headers arrive, and a redirect that is not followed no longer hangs. Responses through an HTTP proxy are parsed correctly (`--suppress-connect-headers`).
- `cache: true` never stored a response.
- Requests with different `ArrayBuffer`, `Blob`, `URLSearchParams` or file bodies shared one cache entry.
- A full local cache dropped its newest entry instead of its oldest.
- DNS cache: entries expired after 30 milliseconds instead of 30 seconds, and hosts with a non-default port were never cached. `localhost` is left to cURL.
- A request through a proxy that resolves names itself (`http`, `https`, `socks4a`, `socks5h`) no longer looks up the target host locally.
- Proxy strings: passwords containing `@`, `:`, `/`, `?` or `#`, users without a password and IPv6 hosts are accepted.
- `maxBodySize` lets cURL refuse a response that announces a larger body before downloading it, and its error message shows the size.
- The options object passed to `fetch()` is no longer modified.
- `prettier` is no longer installed with the package.

## [0.0.37] - 2025-07-16

- **New:** Streaming response is now supported, either  use `RequestInit.stream` option or `BunCurl2.stream` method.
- **New:** You can now change request url in `transformRequest` middleware
- **Fix:** `ResponseInit.options` not reflecting outcome of `transformRequest` middleware

## [0.0.35] – 2025-06-11 (Minor update)

- **Fix**: `GlobalInit.transformRequest` used to apply even when `RequestInit.transformRequest` was `false`.
- **Optimization**: More efficient construction of command and response headers.

## [0.0.34] - 2025-06-04 (Minor update)

> ⚠️ **WARNING:** Upgrade **Bun** to `1.2.16-canary.57+ce8767cdc` or later to resolve memory leak(s)

- **Change:** DNS caching locally is turned on by default again (previously every request performed a fresh DNS lookup).
- **New:** Cache expiration time now supports decimal numbers.
- **Optimization:** Little cleanup and more optimizations.

## [0.0.33] - 2025-05-29 

> ⚠️ **WARNING:** Before upgrading, **clear your Redis cache** — any previously cached requests may not be parsed correctly.

- **Redis support**  
  Now compatible with Bun’s native Redis client. To continue using the npm-based implementation, enable `GlobalInit.cache.useRedisPackage` or configure your own cache server.

- **Performance improvements**
  Although less noticeable for small responses, difference is major for larger ones.

- **New**: `RequestInit.sortHeaders`  
  Control header ordering prior to dispatch.

- **Fix**: Typo in `transformRequest` (previously `transfomRequest`)

- **New**: `ResponseInit.redirects`  
  Collects redirect entries as full response objects by default. To receive URLs only, set the `redirectsAsUrls` client option.

- **Improved** response handler for more reliable parsing.

- **Fix**: Corrected `ResponseInit.redirected` flag logic so it now reflects actual redirects.

- **New**: `GlobalInit.maxConcurrentRequests`  
  Limit simultaneous requests to prevent overload.

- **Fix**: Corrected typos in JSDoc comments.

## [0.0.32] - 2025-03-29

- Request headers are now ordered, accept array pairs, and respect key casing if it’s not a `Headers` instance.
- Local DNS caching is now disabled by default because most cURL builds already offer DNS caching.
- Fixed the `RequestInit.dns.resolve` logic.
- Response headers are now instances of `Headers` instead of `URLSearchParams`.
- TLS versions must now be provided in their numeric formats in `RequestInit.tls.versions`; use the exported `TLS` variable for simplicity.
- Added TLS 1.0 and TLS 1.1 support; however, the default versions remain the same (TLS 1.2, TLS 1.3).
- Fixed the **HEAD** request method.
- Renamed `RequestInit.tls.ciphers.TLS12` to `RequestInit.tls.ciphers.DEFAULT`.
- **Google**'s servers are no longer used by default for DNS lookups.

## [0.0.31] - 2025-03-12

- Optimizations to response manipulation and command builder ⚡.
- Introduced the `RequestInit.tls.insecure` property ⭐.
- Added JSDoc comments for the **BunCurl2** instance 💭.

## [0.0.27] & [0.0.28] - 2025-03-08

- Fixed TypeScript issues (sorry about that).
- Added DNS caching support locally (max 255 entries), configurable via the `RequestInit.dns` property.
- Added TCP FastOpen and TCP NoDelay support, configurable via the `GlobalInit.tcp` property.
- Improved cache key generation logic and added a `generate` function in the `RequestInit.cache` property for manually generating the cache key.
- Fixed the issue where the `RequestInit.follow` property was not set to `true` by default.
- HTTP version no longer defaults to 3.0 if the cURL build supports it.

## [0.0.25] & [0.0.26] - 2025-03-06

- Reduced build size by **~50%**.
- Minor optimizations: full requests now take **~5%** less time and consume less memory.
- Renamed `parseResponse` to `parseJSON`.
- You can now disable response compression per request by providing `compress: false` in the request options.
- Added the `dns` request property.

## [0.0.24] - 2025-03-05

- A mini update that should fix issues regarding HTTP versions and TLS ciphers in some cURL builds.

## [0.0.23] - 2025-03-03

- Improved error handling [[EXAMPLE]](./examples/error.ts).
- If the `follow` property is **true**, the request will follow redirects up to 10 times.
- The `ResponseWrapper.url` now reflects the final destination URL even after redirects.

## [0.0.21] & [0.0.22] - 2025-02-28

- Added a `local` cache mode! However, Redis remains the default. [[EXAMPLE]](./examples/cache.ts).
- The `body` property now supports all the types that **fetch** has implemented (EXPERIMENTAL).
- Added additional TypeScript fixes.

## [0.0.20] - 2025-02-26

- **⚠️ IMPORTANT:** Fixed an incorrect argument name passed when the `follow` property was provided (`--follow` **->** `--location`).
- Fixed JSDoc comments being removed.

## [0.0.19] - 2025-02-25

- Added cache validation support via a function, which can be either asynchronous or synchronous.
- Added global `parseResponse` support in the `BunCurl2` options.
- `transformResponse` now accepts promise responses.

## [0.0.18] - 2025-02-25

- Added transformResponse support.
- Types are now exported.
- Made it possible to provide `transformRequest: false` in options to disable the global transformation provided by `BunCurl2` for that specific request.

## [0.0.17] - 2025-02-25

- Added backwards compatibility in `package.json`.

## [0.0.16] - 2025-02-25

- Added AbortController signal support. [[EXAMPLE]](./examples/abort.ts)
- Fixed Redis logic and TTL issues.
- Fixed response type propagation in `BunCurl2` methods.
- Added the `BunCurl2.disconnectCache` method.
- Fixed the issue where `keepAlive` and `keepAliveProbes` were not being used.

---