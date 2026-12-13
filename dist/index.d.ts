import HTTPRequest from './services/http';
import type { RequestInit, RequestInitWithURL, ResponseInit, CacheType, GlobalInit, ReuseOptions, LibcurlOptions, BaseResponseInit, RedisServer, BaseRequestInit, BaseCache, CacheKeys } from './types';
import Headers from './models/headers';
import { ResponseWrapper } from './services/response';
import { DNS_CACHE as DNSCache, TLS } from './models/constants';
export type { RequestInit, RequestInitWithURL, BaseResponseInit, CacheType, GlobalInit, ReuseOptions, LibcurlOptions, ResponseInit, RedisServer, BaseRequestInit, BaseCache, CacheKeys, };
export { HTTPRequest as Http, HTTPRequest as HTTP, HTTPRequest as fetch, HTTPRequest, Headers, ResponseWrapper, TLS, DNSCache, };
/**
 * BunCurl2 provides a high-level HTTP client with caching support.
 *
 * @example
 * const client = new BunCurl2({ cache: { mode: 'local' } });
 * client.connect();
 * const response = await client.get('https://example.com');
 */
export declare class BunCurl2<U extends boolean = false> {
    private args;
    /**
     * The cache instance that can be either a Redis server or a local cache.
     *
     * @private
     */
    private cache?;
    /**
     * Per-instance concurrency scope. Threaded into every request's `init` so
     * this client's `maxConcurrentRequests` throttles only ITS OWN in-flight
     * requests, instead of sharing one process-wide counter with every other
     * `BunCurl2` instance (which let a default-250 client be starved by an
     * unrelated `Infinity` client). See `GlobalInit.__concurrencyScope`.
     *
     * @private
     */
    private concurrencyScope;
    /**
     * Creates an instance of BunCurl2.
     *
     * @param args - Global initialization options merged with cache settings.
     */
    constructor(args?: GlobalInit & {
        redirectsAsUrls?: U;
        cache?: CacheType;
    });
    /**
     * @description
     * Prepare the cache server
     */
    connect(): Promise<boolean>;
    /**
     * @alias connect
     */
    init: () => Promise<boolean>;
    /**
     * @description
     * Destroys the `BunCurl2` client.
     */
    destroy(): Promise<void>;
    /**
     * @alias destroy
     */
    disconnect: () => Promise<void>;
    private request;
    /**
     * Performs an HTTP fetch request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to fetch.
     * @param options - Optional request options.
     */
    fetch<T = any>(url: string, options?: RequestInit<T, U>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP GET request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method and body.
     */
    get<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method' | 'body'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP POST request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method.
     */
    post<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP DELETE request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method.
     */
    delete<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP PUT request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method.
     */
    put<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP PATCH request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method.
     */
    patch<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs an HTTP HEAD request.
     *
     * @template T - The expected type of the response body.
     * @param url - The URL to request.
     * @param options - Request options excluding method and body.
     */
    head<T = any>(url: string, options?: Omit<RequestInit<T, U>, 'method' | 'body'>): Promise<ResponseInit<T, U>>;
    /**
     * Performs a request that streams the response.
     *
     * @param url - The URL to request
     * @param options - Request options excluding the `stream` property.
     *
     * @example
     * const request = await client.stream("http://speed.transip.nl/10mb.bin");
     * const reader = response.response.getReader();
     * let receivedLength = 0;
     * while (true) {
     *   const { done, value } = await reader.read();
     *   if (done) break;
     *   receivedLength += value.length;
     * }
     *
     * console.log('bytes:', receivedLength);
     */
    stream(url: string, options?: Omit<RequestInit<ReadableStream<Uint8Array<ArrayBufferLike>>>, 'stream'>): Promise<ResponseInit<ReadableStream<Uint8Array<ArrayBufferLike>>, true>>;
}
export default BunCurl2;
