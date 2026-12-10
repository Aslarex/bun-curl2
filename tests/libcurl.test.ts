import { afterAll, expect, spyOn, test } from 'bun:test';
import net from 'node:net';
import BunCurl2 from '../src';
import BuildCommand from '../src/services/command';

// Set LIBCURL_PATH to a libcurl shared library to run these tests.
const LIBCURL_PATH = process.env.LIBCURL_PATH;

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

const client = new BunCurl2({ libcurl: LIBCURL_PATH });

afterAll(async () => {
  await client.destroy();
  server.stop(true);
});

test.skipIf(!LIBCURL_PATH)(
  'requests issued one after another share a connection',
  async () => {
    connections();
    for (let i = 0; i < 6; i++) {
      const res = await client.get(`${BASE}/?i=${i}`);
      expect(res.response.i).toBe(String(i));
    }
    expect(connections()).toBe(1);
  },
);

test.skipIf(!LIBCURL_PATH)(
  'concurrent requests keep their own options and response',
  async () => {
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
          ? {
              i: String(i),
              method: 'POST',
              body: `body-${i}`,
              header: String(i),
            }
          : { i: String(i), method: 'GET', body: '', header: null },
      );
    });
  },
);

test.skipIf(!LIBCURL_PATH)('bodies are sent byte for byte', async () => {
  const large = 'x'.repeat(200_000);
  const [bytes, text] = await Promise.all([
    client.post(`${BASE}/?i=1`, { body: new Uint8Array([104, 0, 105]) }),
    client.post(`${BASE}/?i=2`, { body: large }),
  ]);

  expect(bytes.response.body).toBe('h\0i');
  expect(text.response.body.length).toBe(large.length);
  expect(text.response.method).toBe('POST');
});

test.skipIf(!LIBCURL_PATH)('errors match the cURL binary', async () => {
  const binary = new BunCurl2();
  const failure = (c: BunCurl2) =>
    c.get(`${BASE}/slow`, { maxTime: 0.1 }).then(
      () => null,
      (err) => ({ code: err.code, exitCode: err.exitCode }),
    );

  expect(await failure(client)).toEqual({
    code: 'ERR_CURL_FAILED',
    exitCode: 28,
  });
  expect(await failure(client)).toEqual(await failure(binary));
});

test.skipIf(!LIBCURL_PATH)(
  'aborting a request rejects only that one',
  async () => {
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
  },
);

test.skipIf(!LIBCURL_PATH)(
  'a connection is never shared between proxy credentials',
  async () => {
    // Forwarding proxy that records which user sent a request on which
    // connection.
    const seen: { connection: number; user: string }[] = [];
    const proxy = net.createServer((socket) => {
      let pending = '';
      socket.on('data', async (data) => {
        pending += data.toString('latin1');
        let end: number;
        while ((end = pending.indexOf('\r\n\r\n')) !== -1) {
          const [line, ...headers] = pending.slice(0, end).split('\r\n');
          pending = pending.slice(end + 4);
          const auth = headers.find((h) => /^proxy-authorization:/i.test(h));
          const user = auth ? atob(auth.split(' ').pop()!).split(':')[0] : '';
          seen.push({ connection: socket.remotePort!, user });
          const body = await (await fetch(line.split(' ')[1])).text();
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as net.AddressInfo;
    const via = (user: string) => `http://${user}:secret@127.0.0.1:${port}`;

    try {
      for (const user of ['alice', 'alice', 'bob', 'alice', 'bob']) {
        const res = await client.get(`${BASE}/?i=${user}`, {
          proxy: via(user),
        });
        expect(res.response.i).toBe(user);
      }
    } finally {
      proxy.close();
    }

    expect(seen.map((s) => s.user)).toEqual([
      'alice',
      'alice',
      'bob',
      'alice',
      'bob',
    ]);

    const users = new Map<number, Set<string>>();
    for (const { connection, user } of seen) {
      if (!users.has(connection)) users.set(connection, new Set());
      users.get(connection)!.add(user);
    }
    for (const set of users.values()) expect(set.size).toBe(1);
  },
);

test.skipIf(!LIBCURL_PATH)(
  'a SOCKS5 tunnel is never shared between proxy credentials',
  async () => {
    // SOCKS5 proxy with password auth. Maps the local port of each tunnel to
    // the user that opened it.
    const owners = new Map<number, string>();
    const proxy = net.createServer((socket) => {
      let stage = 0;
      let user = '';
      let pending = Buffer.alloc(0);
      const onData = (data: Buffer) => {
        pending = Buffer.concat([pending, data]);
        if (stage === 0) {
          if (pending.length < 2 || pending.length < 2 + pending[1]) return;
          pending = pending.subarray(2 + pending[1]);
          socket.write(Buffer.from([5, 2]));
          stage = 1;
        }
        if (stage === 1) {
          const name = pending.length > 1 ? pending[1] : 0;
          if (pending.length < 3 + name) return;
          const size = 3 + name + pending[2 + name];
          if (pending.length < size) return;
          user = pending.subarray(2, 2 + name).toString();
          pending = pending.subarray(size);
          socket.write(Buffer.from([1, 0]));
          stage = 2;
        }
        if (stage === 2) {
          // CONNECT to an IPv4 address.
          if (pending.length < 10) return;
          stage = 3;
          socket.off('data', onData);
          const upstream = net.connect(
            pending.readUInt16BE(8),
            pending.subarray(4, 8).join('.'),
            () => {
              owners.set(upstream.localPort!, user);
              socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
              socket.pipe(upstream).pipe(socket);
            },
          );
          upstream.on('error', () => socket.destroy());
          socket.on('close', () => upstream.destroy());
        }
      };
      socket.on('data', onData);
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const { port } = proxy.address() as net.AddressInfo;
    const users = ['alice', 'alice', 'bob', 'alice', 'bob'];

    ports.length = 0;
    try {
      for (const user of users) {
        const res = await client.get(`${BASE}/?i=${user}`, {
          proxy: `socks5://${user}:secret@127.0.0.1:${port}`,
        });
        expect(res.response.i).toBe(user);
      }
    } finally {
      proxy.close();
    }

    // Every request arrived through a tunnel opened by its own user.
    expect(ports.map((p) => owners.get(p))).toEqual(users);
  },
);

test('no default user agent is added next to an impersonation target', async () => {
  const build = (options: object, init: object = {}) =>
    BuildCommand(new URL(BASE), options, init).then(({ cmd }) => cmd);

  expect(await build({})).toContain('-A');
  expect(await build({ impersonate: 'chrome' })).not.toContain('-A');
  expect(
    await build({}, { libcurl: { path: 'x', impersonate: 'chrome' } }),
  ).not.toContain('-A');
  expect(
    await build({ impersonate: 'chrome' }, { defaultAgent: 'Mine/1' }),
  ).toContain('Mine/1');
});

test('a library that cannot be loaded falls back to the binary', async () => {
  const warn = spyOn(console, 'warn').mockImplementation(() => {});
  const fallback = new BunCurl2({ libcurl: '/nonexistent/libcurl.so' });

  connections();
  expect((await fallback.get(`${BASE}/?i=1`)).status).toBe(200);
  expect((await fallback.get(`${BASE}/?i=2`)).status).toBe(200);

  // One process, and so one connection, per request.
  expect(connections()).toBe(2);
  expect(warn).toHaveBeenCalledTimes(1);
  warn.mockRestore();
});
