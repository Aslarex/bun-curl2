import type { GlobalInit, RequestInit } from '../types';
import { Buffer } from 'buffer';
export default function BuildCommand<T, U extends boolean>(url: URL, options: RequestInit<T, U>, init: GlobalInit): Promise<{
    url: URL;
    cmd: string[];
    /** Request body for cURL's stdin, when it is not part of `cmd`. */
    body?: Buffer;
    /** The options after `transformRequest`. */
    options: RequestInit<T, U>;
}>;
