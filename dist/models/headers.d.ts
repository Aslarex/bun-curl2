import { RequestInit } from '../types';
export type HeadersInit = Headers | Record<string, string | string[]> | Iterable<readonly [string, string | number | string[]]> | Iterable<Iterable<string>>;
export default class CustomHeaders extends Headers {
    constructor(init?: HeadersInit);
    raw(): Record<string, string[]>;
}
export declare function sortHeaders(inputHeaders: Exclude<RequestInit['headers'], undefined>): [string, string][];
