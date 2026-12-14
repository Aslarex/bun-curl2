import type { RedisClientOptions } from 'redis';
import CustomHeaders from './models/headers';
import { TLS } from './models/constants';
import TTLCache from './services/cache';
import { RedisClient, RedisOptions } from 'bun';
/**
 * Represents a connection to a Redis server and provides basic operations.
 */
interface RedisServer {
    /**
     * Establishes a connection to the Redis server.
     *
     * @returns A promise that resolves to the connected RedisServer instance.
     */
    connect: () => Promise<RedisServer>;
    /**
     * Gracefully close a client's connection to Redis. Wait for commands in process, but reject any new commands.
     */
    disconnect: () => Promise<void>;
    /**
     * Retrieves the value associated with the specified key from the Redis server.
     *
     * @param key - The key whose value is to be retrieved.
     * @returns A promise that resolves to the value as a string, or null if the key does not exist.
     */
    get: (key: string) => Promise<string | null>;
    /**
     * Sets a key-value pair in the Redis server with an optional expiration time.
     *
     * @param key - The key to be set.
     * @param value - The value to be stored.
     * @param options - Optional settings; supports EX (expiration in seconds), NX (Only set the key if it does not already exist).
     * @returns A promise that resolves to the stored value as a string, or null.
     */
    set: (key: string, value: string, options: {
        expiration?: {
            type: 'EX' | 'PX' | 'EXAT' | 'PXAT';
            value: number;
        };
        condition?: 'NX' | 'XX';
    }) => Promise<string | null>;
    /**
     * Determines if the connection is open
     */
    isOpen: boolean;
}
interface BaseCache {
    /**
     * The default expiration time for cached entries in seconds.
     * @default 5
     */
    defaultExpiration?: number;
}
type RedisCache = (BaseCache & {
    mode?: 'redis';
    server: RedisServer | RedisClient;
    options?: never;
    useRedisPackage?: never;
}) | (BaseCache & {
    mode?: 'redis';
    server?: never;
    useRedisPackage: true;
    options?: RedisClientOptions;
}) | (BaseCache & {
    mode?: 'redis';
    server?: never;
    useRedisPackage: false;
    options?: RedisOptions & {
        url?: string;
    };
}) | (BaseCache & {
    mode?: 'redis';
    server?: never;
    useRedisPackage?: never;
    options?: RedisOptions & {
        url?: string;
    };
});
type CacheType = RedisCache | (BaseCache & {
    mode?: 'local' | 'client';
});
type CacheInstance = {
    server: RedisServer | RedisClient | TTLCache<string>;
    defaultExpiration?: number;
};
/**
 * Initialization options for configuring requests.
 */
type GlobalInit = {
    /**
     * Transforms the outgoing request options before the request is sent.
     *
     * The returned options are used for the request. A returned `url` replaces
     * its URL.
     *
     * @param args - The initial RequestInit object.
     * @returns A transformed RequestInit object.
     */
    transformRequest?: <T, U extends boolean = false>(args: RequestInitWithURL<T, U>) => RequestInit<T, U>;
    /**
     * Enables response compression if set to true.
     * @default true
     */
    compress?: boolean;
    /**
     * Specifies the default user agent to use if one is not provided in the request headers.
     */
    defaultAgent?: string;
    /**
     * Maximum allowed size of the response body in megabytes.
     *
     * A response that announces a larger body is refused before it is
     * downloaded. Not applied to streamed requests.
     */
    maxBodySize?: number;
    /**
     * Flag indicating if we should try parsing response to **JSON** automatically.
     *
     * @default true
     */
    parseJSON?: boolean;
    /**
     * TCP Configuration Options
     */
    tcp?: {
        /**
         * @description
         * sets a --tcp-fastopen flag
         * @default true
         * @requires cURL >= 7.49.0
         */
        fastOpen?: boolean;
        /**
         * @description
         * sets a --tcp-nodelay flag
         * @default true
         * @requires cURL >= 7.11.2
         */
        noDelay?: boolean;
    };
    /**
     * @description
     * Maximum amount of allowed concurrent requests
     *
     * Cached requests are skipped
     *
     * @default 250
     */
    maxConcurrentRequests?: number;
    /**
     * @internal
     * In-flight request counter of a `BunCurl2` instance. Do not set by hand.
     */
    __concurrencyScope?: {
        count: number;
    };
    /**
     * @description
     * If `ResponseInit.redirects` should only contain **URL**-strings instead of **Response** objects
     * @default false
     */
    redirectsAsUrls?: boolean;
    /**
     * @description
     * Set the executable path of **cURL**
     */
    executablePath?: string;
    /**
     * @description
     * Reuse connections between requests.
     *
     * Every request runs in its own **cURL** process, and a connection cannot
     * outlive the process that opened it. With this option:
     *
     * - Requests to the same origin that are issued together (for example
     *   through `Promise.all`) run in one **cURL** process and share its
     *   connections: multiplexed over HTTP/2 and HTTP/3, kept alive over
     *   HTTP/1.1 (see `maxParallel`).
     * - TLS sessions are cached, so requests issued one after another resume
     *   the session instead of doing a full handshake. They still open a new
     *   connection each.
     *
     * Streamed requests are never batched, and neither are requests with a
     * binary body or a text body over 8 KB, which **cURL** reads from stdin.
     *
     * @default false
     * @requires cURL >= 7.75.0
     */
    reuse?: boolean | ReuseOptions;
    /**
     * @description
     * Path of a **libcurl** shared library, or an object with more options.
     *
     * Requests then run through libcurl inside the Bun process instead of
     * spawning the **cURL** binary, and keep their connections open between
     * requests, including requests issued one after another.
     *
     * The library decides the TLS and HTTP fingerprint, so use the one that
     * belongs to your **cURL** binary. What a request can use (HTTP/2,
     * HTTP/3, ...) is read from the library. If it cannot be loaded, a
     * warning is printed and the binary is used.
     *
     * Streamed requests always use the binary. `RequestInit.env`,
     * `executablePath` and `reuse` do not apply to requests sent this way.
     *
     * Connections and TLS sessions are never shared between different
     * proxies or proxy credentials. Unless the library can key them by proxy
     * credentials, a proxied request opens its own connection.
     *
     * Not supported on Apple Silicon.
     *
     * @default undefined
     * @requires libcurl >= 7.73.0
     */
    libcurl?: string | LibcurlOptions;
};
interface LibcurlOptions {
    /**
     * Path of the **libcurl** shared library.
     */
    path: string;
    /**
     * Default for `RequestInit.impersonate`.
     */
    impersonate?: string;
    /**
     * Default for `RequestInit.dns.doh`.
     */
    doh?: string;
    /**
     * Default for `RequestInit.proxyReuse`.
     */
    proxyReuse?: boolean;
    /**
     * Resume TLS sessions when a new connection to a known host is opened,
     * like a browser on a return visit. A resumed handshake carries the
     * `pre_shared_key` extension, which a first handshake does not.
     *
     * Set to `false` to make every handshake look like a first one.
     *
     * @default true
     */
    tlsSessions?: boolean;
    /**
     * Maximum amount of requests sent over one HTTP/2 or HTTP/3 connection at
     * once. Further requests to that host open more connections.
     *
     * A lower value makes large bursts to one host faster, at the cost of
     * more connections. Browsers use a single connection per host.
     *
     * libcurl may also announce this value in its HTTP/2 SETTINGS frame, which
     * changes the HTTP/2 fingerprint.
     *
     * @default 100
     */
    maxStreams?: number;
    /**
     * Maximum amount of idle connections kept open for later requests. When
     * it is reached, the connection that was idle the longest is closed.
     *
     * By default four per request of the largest amount of requests that were
     * in flight at once, and at least 64.
     */
    maxConnections?: number;
}
interface ReuseOptions {
    /**
     * Time in milliseconds to wait for more requests to the same origin
     * before the batch is sent.
     *
     * With `0`, a batch holds the requests issued in the same turn of the
     * event loop, and no delay is added.
     *
     * @default 0
     */
    window?: number;
    /**
     * Maximum amount of requests handed to one **cURL** process (up to 300).
     *
     * @default 50
     */
    maxBatch?: number;
    /**
     * Maximum amount of requests of a batch that are in flight at once.
     *
     * HTTP/1.1 connections carry one request at a time, so they are only
     * reused when this is lower than the batch size: the remaining requests
     * then wait for a connection to become free.
     *
     * @default `maxBatch`
     */
    maxParallel?: number;
    /**
     * Cache TLS sessions in a file and resume them in later requests.
     *
     * By default the file is private to the current process and removed on
     * exit. Pass a path to keep the sessions between runs.
     *
     * @default true
     * @requires cURL >= 8.12.0 built with `SSLS-EXPORT`
     */
    tlsSessions?: boolean | string;
}
/**
 * Represents the connection settings for HTTP/TLS and proxy configurations.
 */
interface Connection {
    /**
     * Proxy server URL to route the request through.
     *
     * Accepts `host:port`, `host:port:user:pass` and
     * `[protocol://][user[:pass]@]host:port`. The protocol defaults to `http`.
     * The host may be an IPv6 address in brackets.
     */
    proxy?: string;
    /**
     * Whether a connection through the proxy may be kept open and shared with
     * other requests through the same proxy and credentials.
     *
     * Set to `false` for rotating proxies. The request then opens a connection
     * of its own and closes it afterwards, so it gets its own exit address,
     * and a slow or dead exit only affects that one request.
     *
     * Only with `GlobalInit.libcurl`. The **cURL** binary never shares a
     * proxied connection between requests issued one after another.
     *
     * @default true
     */
    proxyReuse?: boolean;
    /**
     * TLS-specific configurations.
     */
    tls?: {
        /**
         * Supported cipher suites.
         */
        ciphers?: {
            DEFAULT?: string[] | string;
            TLS13?: string[] | string;
        };
        /**
         * Supported TLS versions, the lowest and the highest are used.
         *
         * By default the range is left to **cURL**, or to the impersonation
         * target.
         */
        versions?: (typeof TLS)[keyof typeof TLS][];
        /**
         * Disable certificate checks for HTTPS targets
         * @default false
         */
        insecure?: boolean;
    };
    /**
     * HTTP-specific connection settings.
     *
     * Pass '3-only' to enforce using HTTP/3 and fail if it's not supported by the server.
     */
    http?: {
        /**
         * HTTP protocol version.
         */
        version?: 3.0 | 2.0 | 1.1;
        /**
         * The keep-alive setting for the connection (HTTP/1.1).
         *
         * When set to a number, it represents the time in seconds to keep the connection alive.
         *
         * When set to a boolean, it indicates whether to enable (true) or disable (false) the keep-alive feature.
         */
        keepAlive?: number | boolean;
        /**
         * Number of probes to check if the connection is still alive.
         */
        keepAliveProbes?: number;
    } | '3-only';
    /**
     * Connection timeout duration in seconds.
     */
    connectionTimeout?: number;
    /**
     * Maximum time in seconds allowed for the entire request/response cycle.
     */
    maxTime?: number;
    /**
     * Specify a network interface which curl should use
     */
    interface?: string;
    /**
     * Browser to impersonate, passed as `--impersonate` (for example `chrome`).
     *
     * The default `Bun/x.y.z` user agent is not added to such a request. Set
     * `defaultAgent` or a `User-Agent` header if the build does not send one.
     *
     * @requires a cURL build with impersonation support
     */
    impersonate?: string;
}
export type CacheKeys = 'url' | 'body' | 'headers' | 'proxy' | 'method';
export type RequestInitWithURL<T = any, U extends boolean = false> = RequestInit<T, U> & {
    url: string;
};
/**
 * Extra options to enhance request and response handling.
 *
 * @template T - The type of data expected in the request or response.
 * @template U - If redirects property should have a type of string[]
 */
interface ExtraOptions<T, U extends boolean> {
    /**
     * Function to transform the request options before the request is made.
     *
     * @param args - The initial RequestInit object.
     * @returns A transformed RequestInit object.
     * @override GlobalInit.transformRequest
     */
    transformRequest?: ((args: RequestInitWithURL<T, U>) => RequestInit<T, U>) | false;
    /**
     * Function to transform the response before it is returned to the caller.
     *
     * @param args - The original Response object.
     * @returns A transformed Response object.
     */
    transformResponse?: (args: ResponseInit<T, U>) => ResponseInit<T, U> | Promise<ResponseInit<T, U>>;
    /**
     * Flag indicating if we should try parsing response to **JSON** automatically.
     *
     * @default true
     */
    parseJSON?: boolean;
    /**
     * Configures caching for the request.
     *
     * `true` caches the response with the default expiration.
     */
    cache?: boolean | {
        /**
         * The expiration time for the cache entry in seconds.
         *
         * Supports decimal numbers.
         */
        expire?: number;
        /**
         * An array of keys (from RequestInit) to be considered for caching. (default: **all**)
         */
        keys?: CacheKeys[];
        /**
         * Function to validate if request is eligible for caching.
         */
        validate?: (response: ResponseInit<T, U>) => boolean | Promise<boolean>;
        /**
         * Function for manually generating the cache identifier (key)
         * @override `cache.keys`
         */
        generate?: (request: RequestInitWithURL<T, U>) => string | Promise<string>;
    };
    /**
     * Enables response compression if set to true.
     * @default true
     * @override GlobalInit.compress
     */
    compress?: boolean;
    /**
     * DNS Configuration options
     *
     * Every field has its own default, also when only some are set.
     */
    dns?: {
        /**
         * @description
         * An array of DNS server IP addresses to use for domain resolution.
         *
         * Each server should be provided as a string (e.g., "8.8.8.8").
         *
         * An empty array leaves the choice to **cURL**.
         *
         * @default ['1.1.1.1', '1.0.0.1']
         * @requires cURL build with **c-ares**
         */
        servers?: string[];
        /**
         * @description
         * TTL in seconds for DNS should be cached for current hostname.
         *
         * Provide `false` if you want to disable DNS caching for following hostname.
         *
         * If the value is `true`, cache will last for 30 seconds.
         * @default true
         */
        cache?: number | boolean;
        /**
         * @description
         * Directly connect to the target with following IP to skip DNS lookup
         *
         * Also used with `cache: false`.
         * @format `ip`
         */
        resolve?: string;
        /**
         * @description
         * URL of a DNS-over-HTTPS resolver, passed as `--doh-url`.
         *
         * Only used for hosts that are not already resolved through `cache`
         * or `resolve`. With `cache: false` every host is resolved through it.
         */
        doh?: string;
    };
    /**
     * @description
     * Re-serialize request headers in the Canonical HTTP/1.1 Header Order (RFC 2616 §14).
     *
     * @default false
     */
    sortHeaders?: boolean;
}
/**
 * Bun-specific options.
 */
interface BunSpecifics {
    env?: Record<string, string | undefined>;
}
type BodyInit = string | Record<string, any> | Blob | BufferSource | FormData | URLSearchParams | ReadableStream;
/**
 * Basic request initialization options.
 */
interface BaseRequestInit {
    /**
     * The request body
     *
     * Objects are sent as JSON, and text gets the `Content-Type` it looks
     * like. Bytes (`ArrayBuffer`, typed arrays, streams) are sent without one
     * unless it is set in `headers`, a `Blob` with its `type`.
     */
    body?: BodyInit;
    /**
     * The request headers. They are sent in the order they are given.
     *
     * Cookies are sent like a browser sends them: over HTTP/2 every cookie is
     * its own `Cookie` field, otherwise they are joined into one header.
     *
     * A header with an empty value is not sent: **cURL** reads it as removing
     * the header.
     */
    headers?: Record<string, string | number> | Headers | [string, string | number][];
    /**
     * The HTTP method to be used for the request (e.g., GET, POST).
     */
    method?: string;
    /**
     * Flag or count indicating if and how redirects should be followed.
     * @default true
     */
    follow?: boolean | number;
    /**
     * An AbortSignal to set request's signal.
     */
    signal?: AbortSignal;
    /** Toggle response body streaming
     *
     * ⚠️ Caching does not work if streaming is enabled
     */
    stream?: boolean;
}
/**
 * Comprehensive request initialization type combining base options,
 * extra options for transformation and caching, as well as connection settings.
 *
 * @template T - The type associated with the request body.
 */
interface RequestInit<T = any, U extends boolean = false> extends BaseRequestInit, ExtraOptions<T, U>, Connection, BunSpecifics {
}
/**
 * Represents an HTTP response with additional metadata.
 *
 */
interface ResponseInit<T = any, U extends boolean = false> {
    /**
     * The response payload.
     */
    response: T;
    /**
     * The request options that generated this response.
     */
    options: RequestInit<T, U>;
    /**
     * Retrieves the response body as plain text.
     *
     * @returns The response body as a string.
     */
    text(): string;
    /**
     * Retrieves the response as an ArrayBuffer.
     *
     * @returns The response body as an ArrayBuffer.
     */
    arrayBuffer(): ArrayBuffer;
    /**
     * Retrieves the response as a Blob.
     *
     * @returns The response body as a Blob.
     */
    blob(): Blob;
    /**
     * Parses and retrieves the response body as JSON.
     *
     * @returns The parsed JSON object.
     */
    json(): any;
    /**
     * Re-runs the original request.
     *
     * You may override parts of the original request options.
     */
    rerun(overrides?: Partial<RequestInit<T, U>>): Promise<ResponseInit<T, U>>;
    /**
     * The response headers.
     */
    headers: CustomHeaders;
    /**
     * The HTTP status code of the response.
     */
    status: number;
    /**
     * Indicates whether the response status code is in the successful range.
     */
    ok: boolean;
    /**
     * Indicates whether the response was redirected.
     */
    redirected: boolean;
    /** Redirect chain */
    redirects: U extends true ? string[] : ResponseInit<T, false>[];
    /**
     * The type of the response.
     */
    type: string;
    /**
     * The URL from which the response was obtained.
     */
    url: string;
    /**
     * Indicates whether the response was served from a cache.
     */
    cached: boolean;
    /**
     * The total time elapsed during the request in milliseconds.
     */
    elapsedTime: number;
}
/**
 * Represents the raw response details from an HTTP request.
 */
type BaseResponseInit = {
    /**
     * The URL from which the response was fetched.
     */
    url: string;
    /**
     * The response body as a string.
     */
    body: string;
    /**
     * The response headers represented as an array of key-value pairs.
     */
    headers: string[][] | [string, string][];
    /**
     * The HTTP status code.
     */
    status: number;
    /**
     * The timestamp marking the start of the request.
     */
    requestStartTime: number;
    /**
     * Indicates whether the response was served from a cache.
     */
    cached: boolean;
    /**
     * Flag indicating if we should try parsing response to **JSON** automatically.
     */
    parseJSON: boolean;
};
export type { RequestInit, ResponseInit, CacheType, CacheInstance, GlobalInit, ReuseOptions, LibcurlOptions, BaseResponseInit, RedisServer, BaseRequestInit, BaseCache, RedisCache, };
