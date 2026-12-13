import { afterAll, expect, test } from 'bun:test';
import BunCurl2, { Http } from '../src';

// Local server: `/slow` holds the request open long enough for the other
// requests in a test to be issued while it is still in flight.
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    if (new URL(req.url).pathname === '/slow') await Bun.sleep(400);
    return new Response('ok');
  },
});

const BASE = `http://127.0.0.1:${server.port}`;
const SLOW = `${BASE}/slow`;
const FAST = `${BASE}/fast`;

const REACHED = { code: 'ERR_CONCURRENT_REQUESTS_REACHED' };

// Set LIBCURL_PATH to a libcurl shared library to run the non-stream requests
// through the libcurl backend instead of spawning curl.
const LIBCURL_PATH = process.env.LIBCURL_PATH;

let anyClient: BunCurl2 | undefined;
const client = (maxConcurrentRequests: number) =>
  (anyClient = new BunCurl2({ maxConcurrentRequests, libcurl: LIBCURL_PATH }));

afterAll(async () => {
  // The libcurl backend is shared by every client in the process, so
  // destroying one of them closes it.
  await anyClient?.destroy();
  server.stop(true);
});

test('the cap is still enforced per instance', async () => {
  const a = client(1);

  const first = a.get(SLOW);
  await expect(a.get(SLOW)).rejects.toMatchObject(REACHED);

  expect((await first).status).toBe(200);
});

test("one instance's in-flight requests do not count against another", async () => {
  const a = client(1);
  const b = client(1);

  const aFirst = a.get(SLOW);
  // A is at its cap...
  await expect(a.get(SLOW)).rejects.toMatchObject(REACHED);
  // ...but B has nothing in flight, so its single request must go through.
  const bFirst = b.get(SLOW);
  // B is now at its own cap too.
  await expect(b.get(SLOW)).rejects.toMatchObject(REACHED);

  const [ra, rb] = await Promise.all([aFirst, bFirst]);
  expect(ra.status).toBe(200);
  expect(rb.status).toBe(200);
});

test('an Infinity client does not starve a capped client', async () => {
  const unlimited = client(Infinity);
  const capped = client(2);

  // More in flight on the unlimited client than the capped client allows.
  const load = Array.from({ length: 6 }, () => unlimited.get(SLOW));

  expect((await capped.get(FAST)).status).toBe(200);

  for (const r of await Promise.all(load)) expect(r.status).toBe(200);
});

test('stream requests count against the same instance scope', async () => {
  const a = client(1);
  const b = client(1);

  const aStream = a.stream(SLOW);
  await expect(a.get(FAST)).rejects.toMatchObject(REACHED);
  await expect(a.stream(FAST)).rejects.toMatchObject(REACHED);

  const bRes = await b.stream(FAST);
  expect(await new Response(bRes.response).text()).toBe('ok');

  const aRes = await aStream;
  expect(await new Response(aRes.response).text()).toBe('ok');
});

test('the slot is released when a request settles', async () => {
  const a = client(1);

  expect((await a.get(FAST)).status).toBe(200);
  expect((await a.get(FAST)).status).toBe(200);

  // Also released when the request fails. (Awaited by hand: `expect().rejects`
  // stalls on a rejection that has to arrive from the libcurl worker.)
  const failure = await a
    .get('http://127.0.0.1:1/', { connectionTimeout: 1 })
    .then(
      () => null,
      (e: unknown) => e,
    );
  expect(failure).not.toBeNull();
  expect((await a.get(FAST)).status).toBe(200);
});

test('direct Http callers share the process-wide fallback scope', async () => {
  const instance = client(1);

  const first = Http(SLOW, {}, { maxConcurrentRequests: 1 });
  // A second direct call sees the first one in the shared fallback scope.
  await expect(
    Http(SLOW, {}, { maxConcurrentRequests: 1 }),
  ).rejects.toMatchObject(REACHED);
  // A class instance keeps its own scope and is unaffected by direct callers.
  expect((await instance.get(FAST)).status).toBe(200);

  expect((await first).status).toBe(200);
});
