import { afterAll, expect, spyOn, test } from 'bun:test';
import { dns } from 'bun';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BunCurl2, { fetch as request } from '../src';
import BuildCommand from '../src/services/command';
import TTLCache from '../src/services/cache';
import formatProxyString from '../src/models/proxy';
import { processResponses } from '../src/services/response';

type Seen = {
  path: string;
  method: string;
  bytes: number[];
  length: number;
  agent: string | null;
};

const seen: Seen[] = [];
const encoder = new TextEncoder();

const server = Bun.serve({
  port: 0,
  hostname: '::',
  async fetch(req) {
    const url = new URL(req.url);
    const body = new Uint8Array(await req.arrayBuffer());
    seen.push({
      path: url.pathname + url.search,
      method: req.method,
      bytes: [...body.subarray(0, 16)],
      length: body.length,
      agent: req.headers.get('user-agent'),
    });

    switch (url.pathname) {
      case '/303':
        return new Response(null, {
          status: 303,
          headers: { location: '/echo' },
        });
      case '/status-line-in-body':
        return new Response('one\nHTTP/1.1 418 teapot\nX-Fake: 1\n\nrest\n', {
          headers: { 'content-type': 'text/plain' },
        });
      case '/bytes':
        return new Response(new Uint8Array([0x20, 0x0a, 1, 2, 3, 0xa0, 0x0a]), {
          headers: { 'content-type': 'application/octet-stream' },
        });
      case '/text':
        return new Response('  héllo ✓\n', {
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      case '/slow':
        await Bun.sleep(3000);
        return new Response('late');
      case '/drip':
        return new Response(
          new ReadableStream({
            async start(controller) {
              for (let i = 0; i < 6; i++) {
                controller.enqueue(encoder.encode(`chunk${i}\n`));
                await Bun.sleep(400);
              }
              controller.close();
            },
          }),
        );
      case '/large':
        return new Response('x'.repeat(4096), {
          headers: { 'content-type': 'application/octet-stream' },
        });
    }
    return Response.json({
      method: req.method,
      length: body.length,
      count: seen.length,
    });
  },
});

const BASE = `http://127.0.0.1:${server.port}`;
const last = () => seen[seen.length - 1];
const client = new BunCurl2({ cache: { mode: 'local' } });
const scratch = mkdtempSync(join(tmpdir(), 'bun-curl2-test-'));

afterAll(async () => {
  await client.destroy();
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

const build = (url: string, options: object = {}, init: object = {}) =>
  BuildCommand(new URL(url), options, init);

test('a binary body arrives byte for byte', async () => {
  await client.post(`${BASE}/echo`, {
    body: new Uint8Array([0xff, 0xfe, 0x00, 0x41, 0x80]),
  });
  expect(last().bytes).toEqual([0xff, 0xfe, 0x00, 0x41, 0x80]);
});

test('a body larger than an argument can be sent', async () => {
  await client.post(`${BASE}/echo`, { body: 'x'.repeat(300_000) });
  expect(last().length).toBe(300_000);
  expect(last().method).toBe('POST');
});

test('a view sends only the bytes it covers', async () => {
  const view = new Uint8Array([65, 66, 67, 68, 69, 70]).subarray(2, 4);
  await client.post(`${BASE}/echo`, { body: view });
  expect(last().bytes).toEqual([67, 68]);
});

test('a small text body stays an argument, anything else uses stdin', async () => {
  const text = await build(BASE, { method: 'POST', body: 'a=1' });
  expect(text.cmd).toContain('--data-raw');
  expect(text.body).toBeUndefined();

  const bytes = await build(BASE, { method: 'POST', body: new Uint8Array(2) });
  expect(bytes.cmd).not.toContain('--data-raw');
  expect(bytes.cmd.join(' ')).toContain('--data-binary @-');
  expect(bytes.body?.length).toBe(2);
});

test('the method is only forced when cURL would pick another', async () => {
  const flags = async (options: object) => (await build(BASE, options)).cmd;

  expect(await flags({})).not.toContain('-X');
  expect(await flags({ method: 'POST', body: 'a=1' })).not.toContain('-X');
  expect(await flags({ method: 'POST' })).toContain('-X');
  expect(await flags({ method: 'PUT', body: 'a=1' })).toContain('-X');
  expect(await flags({ method: 'GET', body: 'a=1' })).toContain('-X');
});

test('a POST that is redirected with 303 continues as GET', async () => {
  const res = await client.post(`${BASE}/303`, { body: 'a=1' });
  expect(res.response.method).toBe('GET');
  expect(res.redirects.length).toBe(1);
});

test('braces in a URL are not expanded', async () => {
  const before = seen.length;
  const res = await client.get(`${BASE}/echo?q={a,b}`);
  expect(res.status).toBe(200);
  expect(seen.slice(before).map((s) => s.path)).toEqual(['/echo?q={a,b}']);
});

test('an IPv6 host keeps its brackets, the query does not', async () => {
  const res = await client.get(`http://[::1]:${server.port}/echo?a[]=1`);
  expect(res.status).toBe(200);
  expect(last().path).toBe('/echo?a%5B%5D=1');
});

test('a status line inside the body is part of the body', async () => {
  const res = await client.get(`${BASE}/status-line-in-body`);
  expect(res.status).toBe(200);
  expect(res.redirects.length).toBe(0);
  expect(res.response).toBe('one\nHTTP/1.1 418 teapot\nX-Fake: 1\n\nrest');
});

test('responses are split at the ones cURL prints', () => {
  const split = (raw: string, follow = true, connect = true) =>
    processResponses('http://x/', raw, 0, true, false, follow, connect).map(
      (entry) => [entry.status, entry.body],
    );

  // Proxy CONNECT answers, an interim response and a followed redirect.
  expect(
    split(
      'HTTP/1.1 200 Connection established\r\n\r\n' +
        'HTTP/1.1 302 Found\r\nLocation: /b\r\n\r\n' +
        'HTTP/1.1 200 Connection established\r\n\r\n' +
        'HTTP/1.1 100 Continue\r\n\r\n' +
        'HTTP/2 200 \r\ncontent-type: text/plain\r\n\r\nhello\n',
    ),
  ).toEqual([
    [302, ''],
    [200, 'hello'],
  ]);

  // Without CONNECT answers a body may start with a status line.
  const body = 'HTTP/1.1 500 Fake\r\n\r\nstill the body';
  expect(
    split(`HTTP/1.1 200 OK\r\nX-A: 1\r\n\r\n${body}`, true, false),
  ).toEqual([[200, body]]);

  // A redirect that is not followed is the final response.
  expect(
    split('HTTP/1.1 302 Found\r\nLocation: /b\r\n\r\nHTTP/1.1 200', false),
  ).toEqual([[302, 'HTTP/1.1 200']]);
});

test('a binary response is not trimmed, a text response is', async () => {
  const bytes = await client.get(`${BASE}/bytes`);
  const expected = [0x20, 0x0a, 1, 2, 3, 0xa0, 0x0a];
  expect([...new Uint8Array(bytes.arrayBuffer())]).toEqual(expected);
  expect([...new Uint8Array(await bytes.blob().arrayBuffer())]).toEqual(
    expected,
  );

  const text = await client.get(`${BASE}/text`);
  expect(text.response).toBe('héllo ✓');
});

test('arrayBuffer and blob of a text response are its UTF-8 bytes', async () => {
  const res = await client.get(`${BASE}/text`);
  const expected = [...Buffer.from('héllo ✓')];
  expect([...new Uint8Array(res.arrayBuffer())]).toEqual(expected);
  expect(await res.blob().text()).toBe('héllo ✓');
});

test('cache: true stores the response', async () => {
  await client.connect();
  const first = await client.get(`${BASE}/echo?cache=1`, { cache: true });
  const second = await client.get(`${BASE}/echo?cache=1`, { cache: true });
  expect(first.cached).toBe(false);
  expect(second.cached).toBe(true);
  expect(second.response.count).toBe(first.response.count);
});

test('different binary bodies do not share a cache entry', async () => {
  await client.connect();
  const send = (bytes: number[]) =>
    client.post(`${BASE}/echo?cache=2`, {
      body: new Uint8Array(bytes).buffer,
      cache: { expire: 5 },
    });

  expect((await send([65])).response.length).toBe(1);
  const other = await send([66, 66, 66]);
  expect(other.cached).toBe(false);
  expect(other.response.length).toBe(3);
  expect((await send([65])).cached).toBe(true);
});

test('a full TTLCache drops its oldest entry', () => {
  const cache = new TTLCache<number>({ maxItems: 2, noInterval: true });
  cache.set('a', 1, 10_000);
  cache.set('b', 2, 10_000);
  cache.set('b', 3, 10_000);
  expect(cache.get('a')).toBe(1);
  cache.set('c', 4, 10_000);
  expect(cache.get('a')).toBeNull();
  expect(cache.get('b')).toBe(3);
  expect(cache.get('c')).toBe(4);
});

test('a resolved address is pinned to the port of the URL', async () => {
  const lookup = spyOn(dns, 'lookup').mockImplementation((async () => [
    { address: '10.1.2.3', family: 4, ttl: 0 },
  ]) as any);

  try {
    const pin = async (url: string, options: object = {}) => {
      const { cmd } = await build(url, { dns: { cache: true }, ...options });
      const at = cmd.indexOf('--resolve');
      return at === -1 ? null : cmd[at + 1];
    };

    expect(await pin('https://a.test:8443/')).toBe('a.test:8443:10.1.2.3');
    expect(await pin('https://b.test/')).toBe('b.test:443:10.1.2.3');
    // Answered from the cache for the next 30 seconds.
    await Bun.sleep(100);
    expect(await pin('https://a.test:8443/')).toBe('a.test:8443:10.1.2.3');
    expect(lookup.mock.calls.map((call) => call[0])).toEqual([
      'a.test',
      'b.test',
    ]);

    // cURL resolves these itself.
    expect(await pin('http://localhost:3000/')).toBeNull();
    expect(await pin('http://[fe80::1]:3000/')).toBeNull();

    // The proxy resolves the name, so it is not looked up here.
    expect(
      await pin('https://c.test/', { proxy: 'socks5h://1.2.3.4:1080' }),
    ).toBeNull();
    expect(await pin('https://d.test/', { proxy: '1.2.3.4:8080' })).toBeNull();
    expect(lookup.mock.calls.length).toBe(2);

    // A SOCKS5 proxy without remote DNS needs the address.
    expect(
      await pin('https://e.test/', { proxy: 'socks5://1.2.3.4:1080' }),
    ).toBe('e.test:443:10.1.2.3');
  } finally {
    lookup.mockRestore();
  }
});

test('proxy strings', () => {
  expect(formatProxyString('1.2.3.4:8080')).toBe('http://1.2.3.4:8080');
  expect(formatProxyString('1.2.3.4:8080:user:pass')).toBe(
    'http://user:pass@1.2.3.4:8080',
  );
  expect(formatProxyString('socks5://user:pass@host.example:1080')).toBe(
    'socks5://user:pass@host.example:1080',
  );
  // A password may contain "@", ":" and other URL delimiters.
  expect(formatProxyString('http://user:p@ss@1.2.3.4:8080')).toBe(
    'http://user:p%40ss@1.2.3.4:8080',
  );
  expect(formatProxyString('user:pa#ss/x@1.2.3.4:8080')).toBe(
    'http://user:pa%23ss%2Fx@1.2.3.4:8080',
  );
  expect(formatProxyString('1.2.3.4:8080:user:pa:ss')).toBe(
    'http://user:pa:ss@1.2.3.4:8080',
  );
  // Already encoded credentials are not encoded twice.
  expect(formatProxyString('user:p%40ss@1.2.3.4:8080')).toBe(
    'http://user:p%40ss@1.2.3.4:8080',
  );
  // A user without a password, and an IPv6 host.
  expect(formatProxyString('token@1.2.3.4:8080')).toBe(
    'http://token@1.2.3.4:8080',
  );
  expect(formatProxyString('http://user:pass@[::1]:8080')).toBe(
    'http://user:pass@[::1]:8080',
  );
  expect(() => formatProxyString('1.2.3.4')).toThrow();
  expect(() => formatProxyString(':pass@1.2.3.4:8080')).toThrow();
});

test('features are detected for the configured binary', async () => {
  const fake = (name: string, version: string) => {
    const path = join(scratch, name);
    writeFileSync(
      path,
      `#!/bin/sh\necho "curl ${version} (x86_64) libcurl/${version}"\necho "Features: HTTP2"\n`,
    );
    chmodSync(path, 0o755);
    return path;
  };
  const flags = async (executablePath: string) =>
    (
      await build(
        'http://example.test/',
        { http: { keepAlive: true, keepAliveProbes: 3 }, dns: {} },
        { executablePath },
      )
    ).cmd;

  const old = await flags(fake('curl-old', '7.50.0'));
  expect(old).not.toContain('--keepalive-cnt');
  expect(old).not.toContain('--suppress-connect-headers');

  const recent = await flags(fake('curl-new', '8.9.0'));
  expect(recent).toContain('--keepalive-cnt');
  expect(recent).toContain('--suppress-connect-headers');
});

test('a failed stream reports why cURL failed', async () => {
  const error: any = await client.stream('http://127.0.0.1:1/').catch((e) => e);
  expect(error.code).toBe('ERR_CURL_FAILED');
  expect(error.exitCode).toBe(7);
});

test('a stream can be aborted before the headers arrive', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const started = performance.now();
  const error: any = await client
    .stream(`${BASE}/slow`, { signal: controller.signal })
    .catch((e) => e);
  expect(error.name).toBe('AbortError');
  expect(performance.now() - started).toBeLessThan(1500);
});

test('a stream that cURL cuts short ends with an error', async () => {
  const res = await client.stream(`${BASE}/drip`, { maxTime: 1 });
  const reader = res.response.getReader();
  const error: any = await (async () => {
    for (;;) if ((await reader.read()).done) return null;
  })().catch((e) => e);
  expect(error?.code).toBe('ERR_CURL_FAILED');
  expect(error?.exitCode).toBe(28);
});

test('a complete stream ends normally', async () => {
  const res = await client.stream(`${BASE}/drip`, { maxTime: 10 });
  const text = await new Response(res.response).text();
  expect(text.split('\n').filter(Boolean).length).toBe(6);
});

test('a stream does not wait for a redirect that is not followed', async () => {
  const res = await client.stream(`${BASE}/303`, { follow: false });
  expect(res.status).toBe(303);
  await res.response.cancel();
});

test('stream() uses the options of its client', async () => {
  const custom = new BunCurl2({ defaultAgent: 'Custom/1' });
  const res = await custom.stream(`${BASE}/echo`);
  await res.response.cancel();
  expect(last().agent).toBe('Custom/1');
});

test('transformRequest can change more than the URL', async () => {
  const custom = new BunCurl2({
    transformRequest: (args) => ({
      ...args,
      url: args.url.replace('/before', '/after'),
      headers: { 'user-agent': 'Transformed/1' },
    }),
  });
  const res = await custom.get(`${BASE}/before`);
  expect(last().path).toBe('/after');
  expect(last().agent).toBe('Transformed/1');
  expect(res.options.headers).toEqual({ 'user-agent': 'Transformed/1' });
});

test('maxBodySize rejects a larger response', async () => {
  const limited = new BunCurl2({ maxBodySize: 0.001 });
  const error: any = await limited.get(`${BASE}/large`).catch((e) => e);
  expect(error.code).toBe('ERR_BODY_SIZE_EXCEEDED');
  expect((await limited.get(`${BASE}/echo`)).status).toBe(200);
});

test('cookies are one field each over HTTP/2, one header otherwise', async () => {
  const sent = async (headers: object, version: number | string) => {
    const { cmd } = await build('https://example.test/', {
      headers,
      http: typeof version === 'string' ? version : { version },
    });
    return cmd.filter((_, i) => cmd[i - 1] === '-H');
  };

  const pairs = [
    ['x-first', '1'],
    ['cookie', 'a=1; b=2'],
    ['x-mid', '1'],
    ['cookie', 'c=3'],
  ];

  expect(await sent(pairs, 2)).toEqual([
    'x-first: 1',
    'cookie: a=1',
    'cookie: b=2',
    'x-mid: 1',
    'cookie: c=3',
  ]);
  expect(await sent({ Cookie: 'a=1;b=2 ; c=3;' }, 2)).toEqual([
    'Cookie: a=1',
    'Cookie: b=2',
    'Cookie: c=3',
  ]);

  const joined = ['x-first: 1', 'cookie: a=1; b=2; c=3', 'x-mid: 1'];
  expect(await sent(pairs, 1.1)).toEqual(joined);
  expect(await sent(pairs, 3)).toEqual(joined);
  expect(await sent(pairs, '3-only')).toEqual(joined);
});

test('the options of the caller are not modified', async () => {
  const options = {};
  const init = {};
  await request(`${BASE}/echo`, options, init);
  expect(options).toEqual({});
  expect(init).toEqual({});
});
