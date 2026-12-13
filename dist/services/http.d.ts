import type { GlobalInit, RequestInit, ResponseInit, CacheInstance } from '../types';
export default function Http<T = any, U extends boolean = false>(url: string, options: RequestInit<T, U> & {
    stream: true;
}, init?: GlobalInit & {
    redirectsAsUrls?: U;
    cache?: CacheInstance;
}): Promise<ResponseInit<ReadableStream<Uint8Array>, true>>;
export default function Http<T = any, U extends boolean = false>(url: string, options?: RequestInit<T, U> & {
    stream?: false | undefined;
}, init?: GlobalInit & {
    redirectsAsUrls?: U;
    cache?: CacheInstance;
}): Promise<ResponseInit<T, U>>;
