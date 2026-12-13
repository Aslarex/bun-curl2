import type { GlobalInit, RequestInit } from '../types';
import { type CurlSupport } from '../models/constants';
export type ReuseConfig = {
    /** Whether same-origin requests are batched into one cURL process. */
    batch: boolean;
    window: number;
    maxBatch: number;
    maxParallel: number;
    /** Path of the TLS session cache file, if enabled and supported. */
    tlsSessions: string | null;
};
export declare function resolveReuse(init: GlobalInit, supports: CurlSupport): ReuseConfig | null;
/**
 * Queues a built command to run with the other requests for its origin.
 * Resolves with the raw output of its own transfer.
 */
export declare function enqueue<T, U extends boolean>(config: ReuseConfig, build: {
    url: URL;
    cmd: string[];
}, options: RequestInit<T, U>): Promise<string>;
