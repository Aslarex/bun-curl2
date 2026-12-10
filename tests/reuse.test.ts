import { afterAll, expect, test } from 'bun:test';
import BunCurl2 from '../src';
import BuildCommand from '../src/services/command';

// Local HTTP/1.1 server that records the client port of every request,
// so that requests arriving over the same connection can be told apart.
const ports: number[] = [];

const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    ports.push(srv.requestIP(req)!.port);
    const url = new URL(req.url);
    if (url.pathname === '/slow') await Bun.sleep(500);
    return Response.json({
      i: url.searchParams.get('i'),
      method: req.method,
      body: await req.text(),
      header: req.headers.get('x-i'),
    });
  },
});

const BASE = `http://127.0.0.1:${server.port}`;

const connections = () => {
  const count = new Set(ports).size;
  ports.length = 0;
  return count;
};

afterAll(() => server.stop(true));

test('requests issued together share a connection', async () => {
  const requests = (client: BunCurl2) =>
    Promise.all(
      Array.from({ length: 6 }, (_, i) => client.get(`${BASE}/?i=${i}`)),
    );

  await requests(new BunCurl2());
  expect(connections()).toBe(6);

  // HTTP/1.1 carries one request per connection at a time.
  await requests(new BunCurl2({ reuse: { maxParallel: 1 } }));
  expect(connections()).toBe(1);
});

test('each request of a batch keeps its own options and response', async () => {
  const client = new BunCurl2({ reuse: true });

  const responses = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      i % 2
        ? client.post(`${BASE}/?i=${i}`, {
            body: `body-${i}`,
            headers: { 'x-i': String(i) },
          })
        : client.get(`${BASE}/?i=${i}`),
    ),
  );

  responses.forEach((res, i) => {
    expect(res.status).toBe(200);
    expect(res.response).toEqual(
      i % 2
        ? { i: String(i), method: 'POST', body: `body-${i}`, header: String(i) }
        : { i: String(i), method: 'GET', body: '', header: null },
    );
  });
});

test('a failing request does not fail the rest of its batch', async () => {
  const client = new BunCurl2({ reuse: true });

  const [timedOut, ok] = await Promise.allSettled([
    client.get(`${BASE}/slow`, { maxTime: 0.1 }),
    client.get(`${BASE}/?i=ok`),
  ]);

  expect(timedOut).toMatchObject({
    status: 'rejected',
    reason: { code: 'ERR_CURL_FAILED', exitCode: 28 },
  });
  expect(ok).toMatchObject({ status: 'fulfilled', value: { status: 200 } });

  // cURL refuses the whole command line for an invalid option.
  const [invalid, valid] = await Promise.allSettled([
    client.get(`${BASE}/`, { maxTime: 'invalid' as any }),
    client.get(`${BASE}/?i=ok`),
  ]);

  expect(invalid).toMatchObject({
    status: 'rejected',
    reason: { code: 'ERR_CURL_FAILED', exitCode: 2 },
  });
  expect(valid).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
});

test('aborting a request leaves the rest of its batch running', async () => {
  const client = new BunCurl2({ reuse: true });
  const controller = new AbortController();

  const pending = Promise.allSettled([
    client.get(`${BASE}/slow`, { signal: controller.signal }),
    client.get(`${BASE}/slow`),
  ]);

  await Bun.sleep(50);
  controller.abort();

  const [aborted, ok] = await pending;

  expect(aborted).toMatchObject({
    status: 'rejected',
    reason: { name: 'AbortError' },
  });
  expect(ok).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
});

test('a request resolves without waiting for its batch', async () => {
  const client = new BunCurl2({ reuse: true });
  const start = performance.now();

  const slow = client.get(`${BASE}/slow`);
  await client.get(`${BASE}/`);

  expect(performance.now() - start).toBeLessThan(400);
  expect((await slow).status).toBe(200);
});

test('a body sent through stdin runs next to a batch', async () => {
  const client = new BunCurl2({ reuse: true });
  const large = 'x'.repeat(200_000);

  const responses = await Promise.all([
    client.post(`${BASE}/?i=0`, { body: 'small' }),
    client.post(`${BASE}/?i=1`, { body: large }),
    client.post(`${BASE}/?i=2`, { body: new Uint8Array([104, 0, 105]) }),
    client.get(`${BASE}/?i=3`),
  ]);

  expect(responses.map((res) => res.response.i)).toEqual(['0', '1', '2', '3']);
  expect(responses[0].response.body).toBe('small');
  expect(responses[1].response.body.length).toBe(large.length);
  expect(responses[2].response.body).toBe('h\0i');
});

test('the TLS session file is not used with a proxy', async () => {
  const build = (proxy?: string) =>
    BuildCommand(new URL('https://127.0.0.1/'), { proxy }, { reuse: true });

  const proxied = await build('http://user:pass@127.0.0.1:8080');
  expect(proxied.cmd).toContain('--proxy');
  expect(proxied.cmd).not.toContain('--ssl-sessions');

  // Only present on cURL builds that support it.
  const direct = await build();
  if (direct.cmd.includes('--ssl-sessions')) {
    expect(direct.cmd.indexOf('--ssl-sessions')).toBeGreaterThan(0);
  }
});
