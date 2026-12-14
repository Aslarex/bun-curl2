import { afterAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import BunCurl2 from '../src';
import BuildCommand from '../src/services/command';

// Set LIBCURL_PATH to a libcurl shared library to run these tests.
const LIBCURL_PATH = process.env.LIBCURL_PATH;

// On Linux the worker waits on epoll. This makes it wait through libcurl
// instead, like it does on other systems.
const POLL = !!process.env.BUN_CURL2_LIBCURL_POLL;
const EPOLL = process.platform === 'linux' && !POLL;

// A self-signed certificate for the tests that need HTTP/2, made with the
// openssl tool. Those tests are skipped without it.
const certificate = (() => {
  if (!LIBCURL_PATH) return null;
  const dir = mkdtempSync(join(tmpdir(), 'bun-curl2-test-'));
  try {
    const made = Bun.spawnSync(
      [
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '2',
        '-subj',
        '/CN=localhost',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    if (made.exitCode !== 0) return null;
    return {
      key: readFileSync(join(dir, 'key.pem')),
      cert: readFileSync(join(dir, 'cert.pem')),
    };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

const listen = (srv: net.Server) =>
  new Promise<number>((resolve) =>
    srv.listen(0, '127.0.0.1', () =>
      resolve((srv.address() as net.AddressInfo).port),
    ),
  );

const ports: number[] = [];

const server = Bun.serve({
  port: 0,
  async fetch(req, srv) {
    ports.push(srv.requestIP(req)!.port);
    const url = new URL(req.url);
    if (url.pathname === '/slow') await Bun.sleep(500);
    if (url.pathname === '/type') {
      return Response.json({ type: req.headers.get('content-type') });
    }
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

  // Bytes have no content type unless one is given.
  const type = async (body: any, headers?: Record<string, string>) =>
    (await client.post(`${BASE}/type`, { body, headers })).response.type;
  expect(await type(new Uint8Array([1, 2]))).toBeNull();
  expect(await type(new Uint8Array([1, 2]), { 'content-type': 'a/b' })).toBe(
    'a/b',
  );
  expect(await type(large)).toBe('text/plain');
});

test.skipIf(!LIBCURL_PATH)(
  'what a request can use is read from the library, not the binary',
  async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const init = {
        executablePath: '/nonexistent/curl',
        libcurl: LIBCURL_PATH,
        tcp: { fastOpen: true },
      };
      const flags = async (options: object = {}) =>
        (await BuildCommand(new URL(BASE), options, init)).cmd;

      expect(await flags()).toContain('--tcp-fastopen');
      expect((await new BunCurl2(init).get(BASE)).status).toBe(200);
      // The binary was not asked for anything.
      expect(warn).not.toHaveBeenCalled();

      // A stream runs through the binary, which is not there.
      expect(await flags({ stream: true })).not.toContain('--tcp-fastopen');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  },
);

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

test.skipIf(!LIBCURL_PATH)(
  'without proxyReuse every proxied request gets a connection of its own',
  async () => {
    // Forwarding proxy that records the connection of every request.
    const connections: number[] = [];
    const proxy = net.createServer((socket) => {
      let pending = '';
      socket.on('error', () => {});
      socket.on('data', async (data) => {
        pending += data.toString('latin1');
        let end: number;
        while ((end = pending.indexOf('\r\n\r\n')) !== -1) {
          const line = pending.slice(0, end).split('\r\n')[0];
          pending = pending.slice(end + 4);
          connections.push(socket.remotePort!);
          const body = await (await fetch(line.split(' ')[1])).text();
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
          );
        }
      });
    });
    const via = `http://user:secret@127.0.0.1:${await listen(proxy)}`;
    const rotating = new BunCurl2({
      libcurl: { path: LIBCURL_PATH!, proxyReuse: false },
    });

    try {
      for (let i = 0; i < 4; i++) {
        const res = await rotating.get(`${BASE}/?i=${i}`, { proxy: via });
        expect(res.response.i).toBe(String(i));
      }
      expect(new Set(connections).size).toBe(4);

      // Also for single requests of a client that shares them by default.
      connections.length = 0;
      await Promise.all(
        Array.from({ length: 3 }, (_, i) =>
          client.get(`${BASE}/?i=${i}`, { proxy: via, proxyReuse: false }),
        ),
      );
      expect(new Set(connections).size).toBe(3);
    } finally {
      proxy.close();
    }
  },
);

test.skipIf(!LIBCURL_PATH || !certificate || !EPOLL)(
  'a tunnel that went silent is dropped after a timeout',
  async () => {
    const target = http2.createSecureServer(
      { ...certificate!, allowHTTP1: true },
      (_req, res) => res.end('ok'),
    );
    target.on('error', () => {});
    target.on('sessionError', () => {});
    const targetPort = await listen(target);

    // CONNECT proxy. The tunnels up to `dead` keep their connection but no
    // longer pass anything on, like a proxy whose exit is gone.
    let tunnels = 0;
    let dead = 0;
    const proxy = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', (head) => {
        const [host, port] = head.toString('latin1').split(' ')[1].split(':');
        const tunnel = ++tunnels;
        const upstream = net.connect(Number(port), host, () => {
          socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
          socket.on('data', (data) => tunnel > dead && upstream.write(data));
          upstream.on('data', (data) => tunnel > dead && socket.write(data));
        });
        upstream.on('error', () => socket.destroy());
        upstream.on('close', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
      });
    });
    const via = `http://user:secret@127.0.0.1:${await listen(proxy)}`;
    const get = (maxTime: number) =>
      client.get(`https://127.0.0.1:${targetPort}/`, {
        proxy: via,
        tls: { insecure: true },
        maxTime,
      });

    try {
      expect((await get(5)).response).toBe('ok');
      expect((await get(5)).response).toBe('ok');
      // A library that cannot key connections by proxy opens one per
      // request, so there is no tunnel that could be picked up again.
      if (tunnels > 1) return;

      // Requests that share the tunnel when it dies all fail...
      dead = tunnels;
      const lost = await Promise.allSettled([get(1.5), get(1.5), get(1.5)]);
      expect(lost.map((result) => result.status)).toEqual([
        'rejected',
        'rejected',
        'rejected',
      ]);
      // ...and the next one is not sent into it as well.
      expect((await get(1.5)).response).toBe('ok');
      expect(tunnels).toBe(2);

      // The same for a tunnel that only one request was using.
      dead = tunnels;
      expect(await get(1.5).catch((err) => err.exitCode)).toBe(28);
      expect((await get(1.5)).response).toBe('ok');
      expect(tunnels).toBe(3);
    } finally {
      proxy.close();
      target.close();
    }
  },
  20_000,
);

test.skipIf(!LIBCURL_PATH)(
  'clients can be destroyed at the same time and used again',
  async () => {
    const clients = Array.from(
      { length: 4 },
      () => new BunCurl2({ libcurl: LIBCURL_PATH }),
    );
    await Promise.all(clients.map((c) => c.get(`${BASE}/?i=1`)));

    const slow = clients[0].get(`${BASE}/slow`).catch((err) => err.message);
    await Bun.sleep(50);
    await Promise.all(clients.map((c) => c.destroy()));
    expect(await slow).toContain('libcurl backend was closed');

    // The next request starts the backend again.
    expect((await clients[1].get(`${BASE}/?i=2`)).response.i).toBe('2');
  },
);

test.skipIf(!LIBCURL_PATH || !EPOLL)(
  'the worker passes these tests without epoll too',
  async () => {
    const run = Bun.spawn(
      [process.execPath, 'test', 'tests/libcurl.test.ts', '--timeout', '30000'],
      {
        cwd: join(import.meta.dir, '..'),
        env: { ...process.env, BUN_CURL2_LIBCURL_POLL: '1' },
        stdout: 'ignore',
        stderr: 'pipe',
      },
    );
    const [code, output] = await Promise.all([
      run.exited,
      new Response(run.stderr).text(),
    ]);
    expect(code === 0 ? '' : output).toBe('');
  },
  120_000,
);

test('no default user agent is added next to an impersonation target', async () => {
  const build = (options: object, init: object = {}) =>
    BuildCommand(new URL(BASE), options, init).then(({ cmd }) => cmd);
  // The library `x` cannot be loaded, which is reported once.
  const warn = spyOn(console, 'warn').mockImplementation(() => {});

  expect(await build({})).toContain('-A');
  expect(await build({ impersonate: 'chrome' })).not.toContain('-A');
  expect(
    await build({}, { libcurl: { path: 'x', impersonate: 'chrome' } }),
  ).not.toContain('-A');
  expect(
    await build({ impersonate: 'chrome' }, { defaultAgent: 'Mine/1' }),
  ).toContain('Mine/1');
  warn.mockRestore();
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
