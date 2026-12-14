import type { GlobalInit, LibcurlOptions } from '../types';
import type { CurlSupport } from '../models/constants';
export type WorkerRequest = {
    type: 'request';
    id: number;
    cmd: string[];
    body?: Uint8Array;
    /** Use a connection that no other request has used or will use. */
    fresh?: boolean;
} | {
    type: 'abort';
    id: number;
} | {
    type: 'close';
};
export type WorkerReply = {
    type: 'ready';
    multi: number;
    wake: number;
    version: number;
    features: number;
    ares: boolean;
} | {
    type: 'done';
    id: number;
    body: ArrayBuffer;
} | {
    type: 'error';
    id: number;
    code: number;
    message: string;
} | {
    type: 'closed';
};
export type Backend = {
    /** What the library supports, like `curlSupport` for a binary. */
    supports: CurlSupport;
    /** Resolves with the raw output, like the stdout of `curl -i`. */
    request(cmd: string[], signal?: AbortSignal, body?: Buffer, fresh?: boolean): Promise<string>;
    close(): Promise<void>;
};
export declare function resolveLibcurl(init: GlobalInit): LibcurlOptions | null;
/**
 * Backend for a library path, started on first use. Resolves with `null`
 * when the library cannot be used, so the caller falls back to the binary.
 */
export declare function libcurlBackend(options: LibcurlOptions): Promise<Backend | null>;
export declare function closeLibcurl(): Promise<void>;
