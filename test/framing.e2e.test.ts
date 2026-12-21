import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Process-level framing and shutdown tests, driven with raw bytes instead of the SDK client.
 *
 * The upstream is `rawEchoServer.ts`: a plain line splitter that survives hostile input and
 * logs exactly what reached it. This is where split chunks, CRLF, garbage lines and EOF
 * propagation are proven, complementing the in-memory `mcpProxy.test.ts` unit tests.
 *
 * Signal tests run only where signals exist as real deliverable events (POSIX). On Windows a
 * `kill()` is always a hard termination, so those cases are exercised by the Day-6 CI runner
 * on Linux; the hard-kill test below does run here.
 */

const CLI = fileURLToPath(new URL('../dist/src/adapters/cli.js', import.meta.url));
const RAW = fileURLToPath(new URL('../dist/test/rawEchoServer.js', import.meta.url));

/** Suite-owned temporary spill database: this suite must never touch the default home store. */
const dbDir = mkdtempSync(join(tmpdir(), 'sluice-framing-'));
const dbPath = join(dbDir, 'framing.db');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await sleep(20);
  }
}

interface RawProxy {
  writeRaw: (chunk: string) => void;
  endInput: () => void;
  stdoutText: () => string;
  stderrText: () => string;
  exitCode: () => Promise<number | null>;
  killProxy: (signal: NodeJS.Signals) => void;
  pid: () => number | undefined;
  settle: () => Promise<void>;
}

function spawnRawProxy(): RawProxy {
  const child = spawn(process.execPath, [CLI, 'wrap', '--db', dbPath, '--', process.execPath, RAW], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const settled = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      resolve(code);
    });
  });
  return {
    writeRaw: (chunk) => {
      child.stdin.write(chunk);
    },
    endInput: () => {
      child.stdin.end();
    },
    stdoutText: () => stdout,
    stderrText: () => stderr,
    exitCode: () => settled,
    killProxy: (signal) => {
      child.kill(signal);
    },
    pid: () => child.pid,
    // Waits for the proxy process to be gone without asserting on the code.
    settle: () =>
      settled.then(() => {
        return;
      }),
  };
}

const REQUEST = (id: number | string, note: string) =>
  `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"method":"tools/call","params":{"note":${JSON.stringify(note)}}}`;

const parsedResponses = (text: string): { id: number | string; ok: boolean; chars: number }[] =>
  text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { id: number | string; result: { ok: boolean; chars: number } })
    .map((message) => ({ id: message.id, ok: message.result.ok, chars: message.result.chars }));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const openedProxies: RawProxy[] = [];

afterAll(() => {
  for (const proxy of openedProxies) {
    proxy.killProxy('SIGKILL');
  }
  rmSync(dbDir, { recursive: true, force: true });
});

function makeProxy(): RawProxy {
  const proxy = spawnRawProxy();
  openedProxies.push(proxy);
  return proxy;
}

describe('stdio framing under hostile input', () => {
  it('relays a message that arrives in many small pieces, including a split character', async () => {
    const proxy = makeProxy();
    const request = REQUEST(1, 'café 世界');
    // Split inside the two-byte é to prove nothing is decoded too early.
    const cut = request.indexOf('é') + 1;
    for (const piece of [
      request.slice(0, cut - 1),
      request.slice(cut - 1, cut + 1),
      request.slice(cut + 1, cut + 9),
      request.slice(cut + 9),
      '\n',
    ]) {
      proxy.writeRaw(piece);
      await sleep(5);
    }
    await until(() => proxy.stdoutText().includes('"id":1'), 'the echoed response');
    proxy.endInput();

    const [response] = parsedResponses(proxy.stdoutText());
    expect(response).toEqual({ id: 1, ok: true, chars: request.length });
    expect(await proxy.exitCode()).toBe(0);
  });

  it('relays CRLF frames and multiple messages in a single chunk', async () => {
    const proxy = makeProxy();
    const first = REQUEST('a', 'one');
    const second = REQUEST('b', 'two');
    proxy.writeRaw(`${first}\r\n${second}\r\n`);
    await until(() => parsedResponses(proxy.stdoutText()).length === 2, 'both responses');
    proxy.endInput();

    const responses = parsedResponses(proxy.stdoutText());
    // \r is stripped before the character count, exactly like the SDK's framing.
    expect(responses).toHaveLength(2);
    expect(responses[0]!.id).toBe('a');
    expect(responses[0]!.chars).toBe(first.length);
    expect(responses[1]!.id).toBe('b');
    expect(responses[1]!.chars).toBe(second.length);
    expect(await proxy.exitCode()).toBe(0);
  });

  it('relays garbage lines to the upstream instead of swallowing them', async () => {
    const proxy = makeProxy();
    proxy.writeRaw('this is not json at all\n');
    await until(() => proxy.stderrText().includes('this is not json at all'), 'the garbage line on stderr');
    proxy.endInput();

    expect(proxy.stderrText()).toContain('[raw-echo] line: 23 chars');
    expect(await proxy.exitCode()).toBe(0);
  });

  it('relays blank lines without treating them as messages', async () => {
    const proxy = makeProxy();
    proxy.writeRaw('\n\n');
    await until(() => proxy.stderrText().includes('[raw-echo] blank line'), 'the blank line notice');
    proxy.endInput();
    expect(await proxy.exitCode()).toBe(0);
  });

  it('relays a one-megabyte message without truncation', async () => {
    const proxy = makeProxy();
    const request = REQUEST(7, 'x'.repeat(1_000_000));
    proxy.writeRaw(`${request}\n`);
    await until(() => proxy.stdoutText().includes('"id":7'), 'the large response');
    proxy.endInput();

    const [response] = parsedResponses(proxy.stdoutText());
    expect(response).toBeDefined();
    expect(response!.chars).toBe(request.length);
    expect(await proxy.exitCode()).toBe(0);
  });

  it('forwards EOF to the upstream when the client closes stdin', async () => {
    const proxy = makeProxy();
    proxy.writeRaw(REQUEST(1, 'hi') + '\n');
    await until(() => proxy.stdoutText().includes('"id":1'), 'the first response');
    proxy.endInput();

    expect(await proxy.exitCode()).toBe(0);
    expect(proxy.stderrText()).toContain('[raw-echo] stdin ended');
  });
});

describe('proxy lifetime', () => {
  it('leaves no orphaned upstream behind when the proxy is hard-killed', async () => {
    const proxy = makeProxy();
    proxy.writeRaw(REQUEST(1, 'hi') + '\n');
    await until(() => proxy.stdoutText().includes('"id":1'), 'the first response');
    await until(() => /(?:^|\n)\[raw-echo\] pid (\d+)/.test(proxy.stderrText()), 'the upstream pid notice');
    const upstreamPid = Number(/(?:^|\n)\[raw-echo\] pid (\d+)/.exec(proxy.stderrText())![1]);

    // SIGKILL cannot be intercepted anywhere. How the upstream goes away depends on the
    // platform: on POSIX the closed pipe delivers EOF and it exits by itself; this Windows
    // machine terminates the whole process tree instead. Either way, the invariant a proxy
    // must uphold is the same: no orphaned upstream process survives the proxy.
    proxy.killProxy('SIGKILL');
    await proxy.settle();
    await until(() => !pidAlive(upstreamPid), 'the upstream to be gone', 20_000);
  });

  // POSIX only: on Windows, kill() is always a hard termination and no handler can run.
  it.skipIf(process.platform === 'win32')(
    'exits with 130 after SIGINT, after giving the upstream EOF first',
    async () => {
      const proxy = makeProxy();
      proxy.writeRaw(REQUEST(1, 'hi') + '\n');
      await until(() => proxy.stdoutText().includes('"id":1'), 'the first response');

      process.kill(proxy.pid()!, 'SIGINT');

      expect(await proxy.exitCode()).toBe(130);
      expect(proxy.stderrText()).toContain('[raw-echo] stdin ended');
    },
    20_000,
  );

  it.skipIf(process.platform === 'win32')(
    'exits with 143 after SIGTERM, after giving the upstream EOF first',
    async () => {
      const proxy = makeProxy();
      proxy.writeRaw(REQUEST(1, 'hi') + '\n');
      await until(() => proxy.stdoutText().includes('"id":1'), 'the first response');

      process.kill(proxy.pid()!, 'SIGTERM');

      expect(await proxy.exitCode()).toBe(143);
      expect(proxy.stderrText()).toContain('[raw-echo] stdin ended');
    },
    20_000,
  );
});
