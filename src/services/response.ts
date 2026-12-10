import type {
  GlobalInit,
  BaseResponseInit,
  RequestInit,
  ResponseInit,
} from '../types';
import Headers from '../models/headers';
import { hasJsonStructure } from '../models/utils';

type RerunFn<T, U extends boolean> = (
  url: string,
  options: RequestInit<T, U>,
  init: GlobalInit,
) => Promise<ResponseInit<T, U>>;

function normalizeHeaders(
  h: string[][] | [string, string][],
): [string, string][] {
  const out: [string, string][] = new Array(h.length);
  for (let i = 0; i < h.length; i++) {
    const row = h[i];
    out[i] = [row[0] ?? '', row[1] ?? ''];
  }
  return out;
}

function getHeader(headers: [string, string][], name: string): string | null {
  const n = name.toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    if (headers[i][0].toLowerCase() === n) return headers[i][1];
  }
  return null;
}

function getContentType(headers: [string, string][]): string {
  for (let i = 0; i < headers.length; i++) {
    const k = headers[i][0];
    const c0 = k.charCodeAt(0) | 32;
    if (c0 === 99 && k.length === 12 && k === 'Content-Type')
      return headers[i][1];
    if (k.toLowerCase() === 'content-type') return headers[i][1];
  }
  return '';
}

/** Content types whose body is decoded as text. */
function isTextType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.startsWith('text/') ||
    lower.includes('json') ||
    lower.includes('xml') ||
    lower.includes('javascript')
  );
}

const STATUS_LINE = /^HTTP\/\d(?:\.\d)? \d{3}/;

const isStatusLine = (raw: string, at: number) =>
  raw.startsWith('HTTP/', at) && STATUS_LINE.test(raw.substring(at, at + 12));

export class ResponseWrapper<T, U extends boolean> implements ResponseInit<
  T,
  U
> {
  constructor(
    public url: string,
    public response: T,
    public headers: Headers,
    public status: number,
    public ok: boolean,
    public redirected: boolean,
    public type: string,
    public cached: boolean,
    public elapsedTime: number,
    public options: RequestInit<T, U>,
    public redirects: ResponseInit<T, U>['redirects'] = [],
    private _requestUrl?: string,
    private _init?: GlobalInit,
    private _rerunFn?: RerunFn<T, U>,
    /** How `text()` maps back to the bytes of the body. */
    private _encoding: 'binary' | 'utf-8' = 'binary',
  ) {}

  private _text?: string;
  private _json?: unknown;
  private _ab?: ArrayBuffer;
  private _blob?: Blob;

  async rerun(
    overrides: Partial<RequestInit<T, U>> = {},
  ): Promise<ResponseInit<T, U>> {
    if (!this._rerunFn || !this._requestUrl || !this._init) {
      throw new Error('[BunCurl2] - This response cannot be re-run');
    }

    return this._rerunFn(
      this._requestUrl,
      { ...this.options, ...overrides },
      this._init,
    );
  }

  json(): T {
    if (this.options.stream)
      throw new Error('Response is a stream. Consume it directly.');
    if (this._json !== undefined) return this._json as T;
    if (typeof this.response === 'string') {
      this._json = JSON.parse(this.response);
    } else {
      this._json = this.response;
    }
    return this._json as T;
  }

  text(): string {
    if (this.options.stream)
      throw new Error('Response is a stream. Consume it directly.');
    if (this._text !== undefined) return this._text;
    this._text =
      typeof this.response === 'string'
        ? this.response
        : JSON.stringify(this.response);
    return this._text;
  }

  arrayBuffer(): ArrayBuffer {
    if (this.options.stream)
      throw new Error('Response is a stream. Consume it directly.');
    if (this._ab) return this._ab;
    const bytes = Buffer.from(this.text(), this._encoding);
    this._ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    return this._ab;
  }

  blob(): Blob {
    if (this.options.stream)
      throw new Error('Response is a stream. Consume it directly.');
    if (this._blob) return this._blob;
    this._blob = new Blob([Buffer.from(this.text(), this._encoding)]);
    return this._blob;
  }
}

/**
 * Splits the output of `curl -i` into its responses: the redirects that
 * were followed, then the final one with its body.
 *
 * A response only continues into another one where cURL prints one, never
 * because of what the body contains.
 */
export function processResponses(
  url: string,
  raw: string,
  startTime: number,
  parseJSON: boolean,
  cached: boolean,
  follow = true,
  // Whether the answer of a proxy to CONNECT can be part of the output.
  connectHeaders = true,
): BaseResponseInit[] {
  const entries: BaseResponseInit[] = [];
  let pos = 0;
  // A proxy answers CONNECT before the first response of a connection.
  let connectPossible = connectHeaders;

  while (isStatusLine(raw, pos)) {
    const rnrn = raw.indexOf('\r\n\r\n', pos);
    const nn = raw.indexOf('\n\n', pos);
    let hdrEnd = raw.length;
    let sepLen = 0;
    if (rnrn > -1 && (nn === -1 || rnrn < nn)) {
      hdrEnd = rnrn;
      sepLen = 4;
    } else if (nn > -1) {
      hdrEnd = nn;
      sepLen = 2;
    }

    const lines = raw.substring(pos, hdrEnd).split(/\r?\n/);
    const status = parseInt(lines[0].split(' ')[1], 10) || 500;
    const headers: [string, string][] = [];
    let location = false;
    let contentType = '';

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const colon = line.indexOf(':');
      if (colon < 1) continue;
      const name = line.substring(0, colon);
      const value = line.substring(colon + 1).trimStart();
      headers.push([name, value]);
      const lower = name.toLowerCase();
      if (lower === 'location') location = true;
      else if (lower === 'content-type' && !contentType) contentType = value;
    }

    const next = hdrEnd + sepLen;
    const more = sepLen > 0 && isStatusLine(raw, next);
    const informational = status >= 100 && status < 200;
    const redirect =
      follow && location && more && status >= 300 && status < 400;
    const connect = connectPossible && more && status >= 200 && status < 300;

    if (more && (informational || redirect || connect)) {
      // Only followed redirects are reported.
      if (redirect) {
        entries.push({
          url,
          body: '',
          headers,
          status,
          requestStartTime: startTime,
          parseJSON,
          cached,
        });
        connectPossible = connectHeaders;
      } else if (connect) {
        connectPossible = false;
      }
      pos = next;
      continue;
    }

    // Text is trimmed, anything else is kept byte for byte.
    const body = raw.substring(next);
    entries.push({
      url,
      body: isTextType(contentType) ? body.trim() : body,
      headers,
      status,
      requestStartTime: startTime,
      parseJSON,
      cached,
    });
    break;
  }

  return entries;
}

export function buildResponse<T, U extends boolean>(
  entry: BaseResponseInit,
  opts: RequestInit<T, U>,
  cfg: GlobalInit,
  requestUrl?: string,
  rerunFn?: RerunFn<T, U>,
): ResponseInit<T, U> {
  if (cfg.maxBodySize) {
    const limit = cfg.maxBodySize * 1024 * 1024;
    if (entry.body.length > limit) {
      const err = new Error(
        `[BunCurl2] - Maximum body size exceeded (${(entry.body.length / 1048576).toFixed(2)} MiB)`,
      );
      Object.defineProperty(err, 'code', { value: 'ERR_BODY_SIZE_EXCEEDED' });
      throw err;
    }
  }

  const hdrPairs = normalizeHeaders(entry.headers);
  const isText = isTextType(getContentType(hdrPairs));

  let data: T;

  if (isText) {
    const txt = Buffer.from(entry.body, 'binary').toString('utf-8');
    if (entry.parseJSON) {
      try {
        const parsed = JSON.parse(txt);
        data = hasJsonStructure(parsed) ? (parsed as T) : (txt as unknown as T);
      } catch {
        data = txt as unknown as T;
      }
    } else {
      data = txt as unknown as T;
    }
  } else {
    data = entry.body as unknown as T;
  }

  const status = entry.status;
  const ok = status >= 200 && status < 300;
  const redir = status >= 300 && status < 400;
  const type = status >= 400 ? 'error' : 'default';

  return new ResponseWrapper(
    entry.url,
    data,
    new Headers(hdrPairs),
    status,
    ok,
    redir,
    type,
    entry.cached,
    performance.now() - entry.requestStartTime,
    opts,
    [],
    requestUrl,
    cfg,
    rerunFn,
    isText ? 'utf-8' : 'binary',
  );
}

export function processAndBuild<T, U extends boolean = false>(
  url: string,
  raw: string,
  startTime: number,
  parseJSON: boolean,
  cached: boolean,
  opts: RequestInit<T, U>,
  cfg: GlobalInit,
  rerunFn?: RerunFn<T, U>,
  connectHeaders = true,
): ResponseInit<T, U> {
  const entries = processResponses(
    url,
    raw,
    startTime,
    parseJSON,
    cached,
    !!(opts.follow ?? true),
    connectHeaders,
  );
  if (entries.length === 0) {
    throw Object.assign(
      new Error('[BunCurl2] - cURL returned no HTTP response'),
      { code: 'ERR_INVALID_RESPONSE' },
    );
  }

  if (cfg.redirectsAsUrls === true) {
    let cur = url;
    const urls: string[] = [];

    for (const entry of entries) {
      if (entry.status >= 300 && entry.status < 400) {
        const loc = getHeader(normalizeHeaders(entry.headers), 'location');
        if (loc) {
          cur = new URL(loc, cur).toString();
          urls.push(cur);
        }
      }
    }

    const lastEntry = entries[entries.length - 1];
    const final = buildResponse<T, U>(
      lastEntry,
      opts,
      cfg,
      url,
      rerunFn,
    ) as ResponseInit<T, U>;

    final.url = cur;
    final.redirected = urls.length > 0;
    final.redirects = urls as ResponseInit<T, U>['redirects'];
    return final;
  }

  const wrappers = entries.map((e) =>
    buildResponse<T, U>(e, opts, cfg, url, rerunFn),
  );

  wrappers[0].url = url;
  let cur = url;
  const lastIdx = wrappers.length - 1;

  for (let i = 0; i < lastIdx; i++) {
    const w = wrappers[i];
    if (w.status >= 300 && w.status < 400) {
      const loc = w.headers.get('location');
      if (loc) {
        cur = new URL(loc, cur).toString();
        wrappers[i + 1].url = cur;
      }
    }
  }

  const final = wrappers[lastIdx] as ResponseInit<T, U>;
  final.redirected = lastIdx > 0;
  final.redirects = wrappers.slice(0, lastIdx) as ResponseInit<
    T,
    U
  >['redirects'];

  return final;
}
