# BunCurl2 🚀

BunCurl2 is a **super-fast, fetch-like HTTP client** for [Bun](https://bun.sh)! Built and maintained as a solo project, it leverages Bun’s powerful child processes combined with cURL to deliver blazing performance, advanced TLS options, and flexible caching solutions.

---

## ✨ Features

- **Fetch-like API:**  
  Intuitive and familiar HTTP methods (`GET`, `POST`, etc.) with extended capabilities.
- **Lightning Fast:**  
  Powered by Bun’s child processes and optimized cURL integration.
- **HTTP/2 & HTTP/3 Support:**  
  Take advantage of modern protocols (requires appropriate cURL build).
- **Custom TLS & Ciphers:**  
  Enhance security by fine-tuning TLS settings.
- **Flexible Caching:**
  - **Default (recommended):** Redis, ideal for persistent or long-lived caching.
  - **Optional:** Local, memory-based caching using JavaScript's Map object, suitable for short-term caching within the same process.
- **Connection Reuse:**  
  Requests issued together share connections instead of opening one each.
  An opt-in libcurl backend keeps them open between all requests.
- **Type-Safe Requests & Responses:**  
  Enjoy clear and maintainable TypeScript typings.

---

## 📜 Changelog

> **What's New?**  
> Stay informed about updates and improvements by checking **[Changelog](./CHANGELOG.md)**.  

---

## ⚙️ Installation

```bash
bun add bun-curl2
```

---

## 📋 Requirements

| Tool | Minimum Version | Recommended Version |
| ---- | --------------- | ------------------- |
| Bun  | ^1.2.0          | Latest              |
| cURL | ^7.43.0         | Latest              |

> **Note:** For optimal performance and compatibility, always use the latest versions.  
> Options that need a newer cURL are left out when the binary in use (`executablePath`, or `curl` from `PATH`) does not support them.  
> I personally use [stunnel/static-curl](https://github.com/stunnel/static-curl) with quictls for cURL builds.

---

## 📡 Usage

### Recommended: Creating a Client Instance

This approach provides the best experience with advanced configurations and caching.

```ts
import BunCurl2, { RequestInit, ResponseInit } from 'bun-curl2';

// Create a new client with customized options and caching.
const client = new BunCurl2({
  defaultAgent: 'MyCustomAgent/1.0',
  compress: true,
  cache: {
    mode: 'redis', // Recommended caching mode
    options: { url: 'redis://localhost:6379' },
    defaultExpiration: 60, // Cache expiration in seconds
  },
  tcp: {
    fastOpen: true,
    noDelay: true,
  },
  transformRequest: opts => opts,
});

// (Optional) Initialize cache if caching is enabled.
await client.connect();

// Make a GET request with type-safe response handling:
const req: ResponseInit<Record<string, string>> = await client.get(
  'https://api.example.com/data',
  { cache: true }
);

/*
Response Details:
- status: HTTP status code
- response: Parsed response (here: Record<string, string>)
- headers: Headers instance
- Helper methods: json(), text(), arrayBuffer(), blob()
*/
console.log('Status:', req.status);
console.log('Response:', req.response);
```

### Connection Reuse

Every request runs in its own cURL process, so by default every request opens
its own connection. Enable `reuse` to share them:

```ts
const client = new BunCurl2({ reuse: true });

// One cURL process, multiplexed over a shared HTTP/2 connection.
const responses = await Promise.all(
  ids.map((id) => client.get(`https://api.example.com/items/${id}`)),
);
```

- Requests to the same origin that are issued together run in one cURL
  process and share its connections. Each request still resolves or rejects
  on its own, as soon as its transfer is done.
- Requests issued one after another (`await` in a loop) still open a new
  connection each, because a connection cannot outlive its cURL process.
  They resume the cached TLS session instead of doing a full handshake
  (requires cURL >= 8.12.0 built with `SSLS-EXPORT`).
- Streamed requests are not batched, and neither are requests with a binary
  body or a text body over 8 KB (cURL reads those from stdin).
- Requests with a `proxy` do not use the TLS session cache, so a session is
  never resumed through another proxy.

```ts
const client = new BunCurl2({
  reuse: {
    window: 5, // wait up to 5 ms for more requests to the same origin (default: 0)
    maxBatch: 50, // requests per cURL process
    maxParallel: 6, // requests in flight at once, lower it to reuse HTTP/1.1 connections
    tlsSessions: './tls-sessions', // keep TLS sessions between runs (default: removed on exit)
  },
});
```

Batching requires cURL >= 7.75.0.

### libcurl Backend (opt-in)

To keep connections open between requests issued one after another, point
`libcurl` at a libcurl shared library. Requests then run inside the Bun
process instead of spawning the cURL binary:

```ts
const client = new BunCurl2({
  libcurl: '/usr/local/lib/libcurl.so.4',
});

await client.get('https://api.example.com/a'); // opens the connection
await client.get('https://api.example.com/b'); // reuses it
```

- The library decides the TLS and HTTP fingerprint. Use the library that
  belongs to your cURL binary, otherwise requests will look different.
- Options are applied the same way the cURL binary applies them, and
  responses and errors have the same shape.
- If the library cannot be loaded, a warning is printed and the binary is
  used.
- Streamed requests always use the binary. `env`, `executablePath` and
  `reuse` do not apply to requests sent through libcurl.
- `CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are read from the
  environment of the Bun process, like the binary reads them.
- The backend loads a worker file that ships next to the package entry. A
  bundler that inlines the package leaves it out, and the binary is used.
- Not supported on Apple Silicon. Requires libcurl >= 7.73.0.

More options:

```ts
const client = new BunCurl2({
  libcurl: {
    path: '/usr/local/lib/libcurl.so.4',
    doh: 'https://1.1.1.1/dns-query', // default for `dns.doh`, like `--doh-url`
    tlsSessions: true, // resume TLS sessions on new connections (default)
    maxStreams: 10, // requests per HTTP/2 connection at once (default: 100)
  },
});
```

With `tlsSessions` enabled, a new connection to a known host resumes
its TLS session like a browser on a return visit, so that handshake carries
the `pre_shared_key` extension. Set it to `false` if every handshake has to
look like a first one.

Proxies: a connection or TLS session is never shared between different
proxies or proxy credentials, and never between proxied and direct requests.
With most libcurl builds that means a proxied request opens its own
connection, like the binary does. A build that can key connections by proxy
credentials reuses them per proxy and user.

By default all requests to a host share one HTTP/2 connection, like a
browser. A lower `maxStreams` spreads large bursts over several connections,
which is faster. libcurl may also announce the value in its HTTP/2 SETTINGS
frame, which changes the HTTP/2 fingerprint.

### Impersonation

If you use curl-impersonate, or another cURL build with `--impersonate`,
pick the browser to imitate with `impersonate`:

```ts
const client = new BunCurl2({
  executablePath: '/path/to/curl-impersonate',
});
await client.get('https://example.com', { impersonate: 'chrome' });
```

The libcurl backend can also set a default target:

```ts
const client = new BunCurl2({
  libcurl: {
    path: '/path/to/libcurl-impersonate.so',
    impersonate: 'chrome',
  },
});
await client.get('https://example.com'); // chrome
await client.get('https://example.com', { impersonate: 'firefox' });
```

- A regular cURL does not have this option, and the request fails.
- The available targets depend on your build.
- These requests do not get the default `Bun/x.y.z` user agent. If your
  build does not send the browser's own, set a `User-Agent` header or
  `defaultAgent`.

### Alternative: Direct `fetch`-like Usage

For simpler use cases, you can directly use a familiar fetch-like syntax:

```ts
import { fetch } from 'bun-curl2';

const req: ResponseInit<string> = await fetch<string>(
  'https://www.example.com'
);

console.log('Status:', req.status);
console.log('Response:', req.response);
```

---

## 🤝 Contributing

Your feedback, issues, or pull requests are welcomed!

---

## 🏳️ License

This project is licensed under the **[WTFPL](./LICENSE)**.
