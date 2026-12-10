const UTF8_DECODER = new TextDecoder('utf-8');

/** cURL failed. `message` is its error text without the `curl: (N)` prefix. */
export class CurlExit extends Error {
  constructor(
    message: string,
    public exitCode: number | null,
  ) {
    super(message);
  }
}

export const abortError = () =>
  new DOMException('The operation was aborted.', 'AbortError');

export async function drainStderrStream(
  stderr?: ReadableStream<Uint8Array> | null,
): Promise<string> {
  if (!stderr) return '';
  const r = stderr.getReader();
  const cap = 65536;
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await r.read();
      if (done) break;
      if (value && value.length) {
        chunks.push(value);
        total += value.length;
        while (total > cap) {
          const first = chunks.shift()!;
          total -= first.length;
        }
      }
    }
  } finally {
    r.releaseLock();
  }

  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }

  return UTF8_DECODER.decode(out);
}

/** Runs one cURL process and resolves with its raw output. */
export async function runSingle(
  cmd: string[],
  env?: Record<string, string | undefined>,
  signal?: AbortSignal,
  body?: Buffer,
): Promise<string> {
  const proc = Bun.spawn(cmd, {
    stdout: 'pipe',
    stderr: 'pipe',
    env,
    ...(body && { stdin: body }),
  });

  const stdoutPromise = (async () => {
    if (!proc.stdout) throw new Error('[BunCurl2] - Missing stdout');
    const buf = await new Response(proc.stdout).arrayBuffer();
    return Buffer.from(buf).toString('binary');
  })();

  const stderrPromise = drainStderrStream(proc.stderr);

  let abortHandler: (() => void) | undefined;

  const abortPromise = new Promise<never>((_, reject) => {
    if (!signal) return;
    abortHandler = () => {
      proc.kill();
      reject(abortError());
    };
    if (signal.aborted) {
      abortHandler();
    } else {
      signal.addEventListener('abort', abortHandler, { once: true });
    }
  });

  let stdout: string;
  try {
    stdout = await Promise.race([stdoutPromise, abortPromise]);
  } catch (err) {
    await proc.exited;
    await stderrPromise;
    throw err;
  } finally {
    if (abortHandler && signal) {
      signal.removeEventListener('abort', abortHandler);
    }
  }

  await proc.exited;

  if (proc.exitCode !== 0) {
    const stderrData = await stderrPromise;
    throw new CurlExit(
      stderrData.trim().replace(/curl:\s*\(\d+\)\s*/, ''),
      proc.exitCode,
    );
  }

  return stdout;
}
