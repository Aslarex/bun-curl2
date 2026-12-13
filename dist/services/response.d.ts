import type { GlobalInit, BaseResponseInit, RequestInit, ResponseInit } from '../types';
import Headers from '../models/headers';
type RerunFn<T, U extends boolean> = (url: string, options: RequestInit<T, U>, init: GlobalInit) => Promise<ResponseInit<T, U>>;
export declare class ResponseWrapper<T, U extends boolean> implements ResponseInit<T, U> {
    url: string;
    response: T;
    headers: Headers;
    status: number;
    ok: boolean;
    redirected: boolean;
    type: string;
    cached: boolean;
    elapsedTime: number;
    options: RequestInit<T, U>;
    redirects: ResponseInit<T, U>['redirects'];
    private _requestUrl?;
    private _init?;
    private _rerunFn?;
    /** How `text()` maps back to the bytes of the body. */
    private _encoding;
    constructor(url: string, response: T, headers: Headers, status: number, ok: boolean, redirected: boolean, type: string, cached: boolean, elapsedTime: number, options: RequestInit<T, U>, redirects?: ResponseInit<T, U>['redirects'], _requestUrl?: string | undefined, _init?: GlobalInit | undefined, _rerunFn?: RerunFn<T, U> | undefined, 
    /** How `text()` maps back to the bytes of the body. */
    _encoding?: 'binary' | 'utf-8');
    private _text?;
    private _json?;
    private _ab?;
    private _blob?;
    rerun(overrides?: Partial<RequestInit<T, U>>): Promise<ResponseInit<T, U>>;
    json(): T;
    text(): string;
    arrayBuffer(): ArrayBuffer;
    blob(): Blob;
}
/**
 * Splits the output of `curl -i` into its responses: the redirects that
 * were followed, then the final one with its body.
 *
 * A response only continues into another one where cURL prints one, never
 * because of what the body contains.
 */
export declare function processResponses(url: string, raw: string, startTime: number, parseJSON: boolean, cached: boolean, follow?: boolean, connectHeaders?: boolean): BaseResponseInit[];
export declare function buildResponse<T, U extends boolean>(entry: BaseResponseInit, opts: RequestInit<T, U>, cfg: GlobalInit, requestUrl?: string, rerunFn?: RerunFn<T, U>): ResponseInit<T, U>;
export declare function processAndBuild<T, U extends boolean = false>(url: string, raw: string, startTime: number, parseJSON: boolean, cached: boolean, opts: RequestInit<T, U>, cfg: GlobalInit, rerunFn?: RerunFn<T, U>, connectHeaders?: boolean): ResponseInit<T, U>;
export {};
