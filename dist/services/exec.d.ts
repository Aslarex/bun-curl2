/** cURL failed. `message` is its error text without the `curl: (N)` prefix. */
export declare class CurlExit extends Error {
    exitCode: number | null;
    constructor(message: string, exitCode: number | null);
}
export declare const abortError: () => DOMException;
export declare function drainStderrStream(stderr?: ReadableStream<Uint8Array> | null): Promise<string>;
/** Runs one cURL process and resolves with its raw output. */
export declare function runSingle(cmd: string[], env?: Record<string, string | undefined>, signal?: AbortSignal, body?: Buffer): Promise<string>;
