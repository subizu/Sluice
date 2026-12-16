import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MOCK_READY_MARKER, MOCK_SERVER_NAME, MOCK_TOOL_NAMES } from './mockContract.js';
import { NOISY_DEFAULT_MIN_BYTES } from './noisyPayload.js';
import { SLUICE_FETCH_PAGE, SLUICE_SEARCH_SPILL } from '../src/core/pipeline.js';

/**
 * End-to-end checks of the real chain: MCP client -> `sluice wrap` process -> mock server
 * process. The proxy and the server run as separate processes, exactly as an MCP client
 * such as VS Code or Cline would launch them.
 *
 * Every proxied run passes `--db` pointing at a throwaway directory: the default spill store
 * lives in the user's home directory and must never be touched by tests.
 */

const CLI = fileURLToPath(new URL('../dist/src/adapters/cli.js', import.meta.url));
const MOCK = fileURLToPath(new URL('../dist/test/mockNoisyServer.js', import.meta.url));
const DEADLINE_MS = 20_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + DEADLINE_MS;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}.`);
    }
    await sleep(20);
  }
}

interface Connection {
  readonly client: Client;
  readonly stderr: () => string;
  close: () => Promise<void>;
}

let dbDir: string;

beforeAll(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'sluice-e2e-'));
});

function wrapArgs(extra: readonly string[] = []): string[] {
  return [CLI, 'wrap', '--db', join(dbDir, 'spills.db'), ...extra, '--', process.execPath, MOCK];
}

async function connect(args: string[]): Promise<Connection> {
  const client = new Client({ name: 'sluice-e2e-test', version: '0.0.1' });
  const transport = new StdioClientTransport({ command: process.execPath, args, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  await client.connect(transport);
  return {
    client,
    stderr: () => stderr,
    close: async () => {
      await client.close();
    },
  };
}

/** Runs `node <args>` to completion with fixed input and returns everything it emitted. */
async function runToCompletion(args: string[], stdin: string): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Proxy did not exit. stdout so far: ${stdout.slice(0, 200)}`));
    }, DEADLINE_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(Buffer.from(stdin, 'utf8'));
  });
}

const INITIALIZE = [
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"raw","version":"0"}}}',
  '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"text":"café 世界"}}}',
].join('\n');

const opened: Connection[] = [];

async function openBoth(extra: readonly string[] = []): Promise<{ direct: Connection; proxied: Connection }> {
  const direct = await connect([MOCK]);
  const proxied = await connect(wrapArgs(extra));
  opened.push(direct, proxied);
  return { direct, proxied };
}

const firstText = (result: unknown): string => {
  const content = (result as { content: { type: string; text?: string }[] }).content;
  const text = content.find((item) => item.type === 'text')?.text;
  if (text === undefined) {
    throw new Error('No text content in the tool result.');
  }
  return text;
};

const spillIdFrom = (notice: string): string => {
  const match = /spill (s\d+)/.exec(notice);
  if (!match) {
    throw new Error(`No spill id in notice: ${notice.slice(0, 120)}`);
  }
  return match[1]!;
};

afterAll(async () => {
  for (const connection of opened) {
    await connection.close();
  }
  rmSync(dbDir, { recursive: true, force: true });
});

describe('sluice wrap with a real MCP client', () => {
  it('completes the MCP handshake with the upstream server', async () => {
    const { proxied } = await openBoth();

    expect(proxied.client.getServerVersion()?.name).toBe(MOCK_SERVER_NAME);
  });

  it('lists the upstream tools plus the two Sluice tools', async () => {
    const { direct, proxied } = await openBoth();

    const [directTools, proxiedTools] = await Promise.all([
      direct.client.listTools(),
      proxied.client.listTools(),
    ]);

    const upstreamThroughProxy = proxiedTools.tools.filter(
      (tool) => tool.name !== SLUICE_FETCH_PAGE && tool.name !== SLUICE_SEARCH_SPILL,
    );
    expect(upstreamThroughProxy).toEqual(directTools.tools);
    expect(proxiedTools.tools.map((tool) => tool.name).sort()).toEqual(
      [...MOCK_TOOL_NAMES, SLUICE_FETCH_PAGE, SLUICE_SEARCH_SPILL].sort(),
    );
  });

  it('returns a small tool result unchanged', async () => {
    const { direct, proxied } = await openBoth();

    const params = { name: 'echo', arguments: { text: 'café 世界' } };
    const [directResult, proxiedResult] = await Promise.all([
      direct.client.callTool(params),
      proxied.client.callTool(params),
    ]);

    expect(proxiedResult).toEqual(directResult);
    expect(firstText(proxiedResult)).toBe('café 世界');
  });

  it('spills a large tool response with secrets masked, and pages it back', async () => {
    const { direct, proxied } = await openBoth();

    const [directResult, proxiedResult] = await Promise.all([
      direct.client.callTool({ name: 'noisy_list' }),
      proxied.client.callTool({ name: 'noisy_list' }),
    ]);
    const originalText = firstText(directResult);
    const notice = firstText(proxiedResult);

    // The large response never reaches the client; a short notice does.
    expect(notice).toMatch(/^\[sluice\]/);
    expect(notice).toContain('"noisy_list"');
    expect(notice).toContain('secrets masked');
    expect(notice).not.toContain('@acme.test');
    expect(notice.length).toBeLessThan(NOISY_DEFAULT_MIN_BYTES / 10);
    const spillId = spillIdFrom(notice);

    // Page 1 with the default page size carries a position marker.
    const page1 = firstText(
      await proxied.client.callTool({ name: SLUICE_FETCH_PAGE, arguments: { spill_id: spillId, page: 1 } }),
    );
    expect(page1).toMatch(new RegExp(`\\[sluice page 1/\\d+ of spill ${spillId}\\]$`));
    expect(page1.length).toBeGreaterThan(1_000);

    // One big page returns the whole stored body. Everything sensitive is masked: the raw
    // values only exist in the direct (unproxied) response.
    const whole = firstText(
      await proxied.client.callTool({
        name: SLUICE_FETCH_PAGE,
        arguments: { spill_id: spillId, page: 1, page_size: 100_000 },
      }),
    );
    expect(whole.length).toBeGreaterThanOrEqual(NOISY_DEFAULT_MIN_BYTES * 0.7);
    for (const raw of ['alice@acme.test', 'sk-proj-', 'eyJhbGci', '+1-555', '4242 4242']) {
      expect(whole).not.toContain(raw);
      expect(originalText).toContain(raw); // sanity: the direct response really has them
    }
    for (const placeholder of ['[EMAIL_1]', '[SECRET_1]', '[JWT_1]', '[PHONE_1]', '[CARD_1]']) {
      expect(whole).toContain(placeholder);
    }
    // Masked values sit inside valid JSON: placeholders are just strings.
    expect(JSON.parse(whole).items).toBeInstanceOf(Array);
  });

  it('keeps the stored text byte-exact when the config disables redaction', async () => {
    const configPath = join(dbDir, 'no-redaction.yaml');
    writeFileSync(configPath, 'redaction:\n  enabled: false\n', 'utf8');
    const { direct, proxied } = await openBoth(['--config', configPath]);

    const directText = firstText(await direct.client.callTool({ name: 'noisy_list' }));
    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    expect(notice).not.toContain('secrets masked');
    const spillId = spillIdFrom(notice);

    const whole = firstText(
      await proxied.client.callTool({
        name: SLUICE_FETCH_PAGE,
        arguments: { spill_id: spillId, page: 1, page_size: 100_000 },
      }),
    );
    expect(whole).toBe(directText);
  });

  it('can exempt a single tool from masking while others stay masked', async () => {
    const configPath = join(dbDir, 'per-tool-redaction.yaml');
    writeFileSync(
      configPath,
      ['redaction:', '  enabled: true', '  tools:', '    noisy_list: false'].join('\n'),
      'utf8',
    );
    const { proxied } = await openBoth(['--config', configPath]);

    // The exempt tool stores raw values and says so honestly.
    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    expect(notice).not.toContain('secrets masked');
    const spillId = spillIdFrom(notice);
    const whole = firstText(
      await proxied.client.callTool({
        name: SLUICE_FETCH_PAGE,
        arguments: { spill_id: spillId, page: 1, page_size: 100_000 },
      }),
    );
    expect(whole).toContain('alice@acme.test');

    // The echo tool was not exempted: an email in it still gets masked.
    const echo = firstText(
      await proxied.client.callTool({ name: 'echo', arguments: { text: 'contact alice@acme.test now' } }),
    );
    expect(echo).toBe('contact [EMAIL_1] now');
  });

  it('applies projection rules from the config file and passes the shaped result through', async () => {
    const configPath = join(dbDir, 'projection.yaml');
    writeFileSync(
      configPath,
      [
        'projection:',
        '  noisy_list:',
        '    keep:',
        '      - total_count',
        '      - items.*.id',
        '      - items.*.title',
        '      - items.*.state',
        '',
      ].join('\n'),
      'utf8',
    );
    const { proxied } = await openBoth(['--config', configPath]);

    const shaped = firstText(await proxied.client.callTool({ name: 'noisy_list' }));

    // With the bodies gone the result fits the byte budget, so it is not spilled at all:
    // the model receives the projected JSON directly.
    expect(shaped).not.toMatch(/^\[sluice\]/);
    expect(shaped).not.toContain('Steps:');
    expect(shaped).not.toContain('"body"');
    const parsed = JSON.parse(shaped) as { total_count: number; items: { id: number; title: string; state: string }[] };
    expect(parsed.total_count).toBeGreaterThan(0);
    expect(parsed.items[0]!.title).toBeDefined();
    expect(parsed.items[0]!.state).toBeDefined();
  });

  it('finds search hits with their page numbers inside a spill', async () => {
    const { proxied } = await openBoth();

    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    const spillId = spillIdFrom(notice);

    const search = firstText(
      await proxied.client.callTool({
        name: SLUICE_SEARCH_SPILL,
        arguments: { spill_id: spillId, query: 'inbound OR carrier' },
      }),
    );
    const parsed = JSON.parse(search) as { matches: { page: number; snippet: string }[] };
    expect(parsed.matches.length).toBeGreaterThan(0);
    for (const match of parsed.matches) {
      expect(match.page).toBeGreaterThanOrEqual(1);
      expect(match.snippet).toContain('[[');
    }

    // Hyphens break raw FTS5 syntax; the store must fall back to a quoted phrase. Timestamps
    // survive masking, and a hyphenated date fragment is the natural query here.
    const hyphenated = firstText(
      await proxied.client.callTool({
        name: SLUICE_SEARCH_SPILL,
        arguments: { spill_id: spillId, query: '2026-11' },
      }),
    );
    expect(JSON.parse(hyphenated).matches.length).toBeGreaterThan(0);
  });

  it('reports invalid arguments and an unknown spill as tool errors', async () => {
    const { proxied } = await openBoth();

    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    const spillId = spillIdFrom(notice);

    const badLimit = await proxied.client.callTool({
      name: SLUICE_SEARCH_SPILL,
      arguments: { spill_id: spillId, query: 'needle', limit: 0 },
    });
    expect(badLimit.isError).toBe(true);
    expect(firstText(badLimit)).toMatch(/^\[sluice\]/);

    const unknownSpill = await proxied.client.callTool({
      name: SLUICE_FETCH_PAGE,
      arguments: { spill_id: 's999999', page: 1 },
    });
    expect(unknownSpill.isError).toBe(true);
  });

  it('honours a smaller --max-bytes threshold', async () => {
    const { proxied } = await openBoth(['--max-bytes', '10']);

    const notice = firstText(await proxied.client.callTool({ name: 'echo', arguments: { text: 'café 世界' } }));
    expect(notice).toMatch(/^\[sluice\]/);
    const spillId = spillIdFrom(notice);

    const whole = firstText(
      await proxied.client.callTool({
        name: SLUICE_FETCH_PAGE,
        arguments: { spill_id: spillId, page: 1, page_size: 1_000 },
      }),
    );
    expect(whole).toBe('café 世界');
  });

  it('passes an upstream tool error through as an error', async () => {
    const { direct, proxied } = await openBoth();

    const proxiedResult = await proxied.client.callTool({ name: 'fail' });

    expect(proxiedResult).toEqual(await direct.client.callTool({ name: 'fail' }));
    expect(proxiedResult.isError).toBe(true);
  });

  it("lets the upstream's log output reach the proxy's stderr", async () => {
    const { proxied } = await openBoth();

    await until(() => proxied.stderr().includes(MOCK_READY_MARKER), 'the upstream stderr line');
  });
});

describe('sluice stats and inspect over a live proxy database', () => {
  it('report the spills and redactions a proxied session produced', async () => {
    const dbPath = join(dbDir, 'stats.db');
    const proxied = await connect([CLI, 'wrap', '--db', dbPath, '--', process.execPath, MOCK]);
    opened.push(proxied);

    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    const spillId = spillIdFrom(notice);
    await proxied.client.callTool({ name: SLUICE_FETCH_PAGE, arguments: { spill_id: spillId, page: 1 } });
    await proxied.close();

    const stats = await runToCompletion([CLI, 'stats', '--db', dbPath, '--json'], '');
    expect(stats.code).toBe(0);
    const parsedStats = JSON.parse(stats.stdout) as {
      store: { spillCount: number };
      metrics: Record<string, number>;
      savedBytes: number;
    };
    expect(parsedStats.store.spillCount).toBeGreaterThanOrEqual(1);
    expect(parsedStats.metrics.responses_spilled).toBeGreaterThanOrEqual(1);
    expect(parsedStats.metrics.redacted_EMAIL).toBeGreaterThanOrEqual(1);
    expect(parsedStats.savedBytes).toBeGreaterThan(0);

    const inspected = await runToCompletion([CLI, 'inspect', spillId, '--db', dbPath], '');
    expect(inspected.code).toBe(0);
    expect(inspected.stdout).toContain('--- page 1 of');
    expect(inspected.stdout).toContain('[EMAIL_1]');
    expect(inspected.stdout).not.toContain('alice@acme.test');

    const missing = await runToCompletion([CLI, 'inspect', 's999999', '--db', dbPath], '');
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('s999999');
  });
});

describe('sluice wrap --http-port', () => {
  it('serves /health, /metrics and /spills/:id on loopback while running', async () => {
    const port = 21_000 + Math.floor(Math.random() * 5_000);
    const dbPath = join(dbDir, 'http.db');
    const proxied = await connect([
      CLI,
      'wrap',
      '--db',
      dbPath,
      '--http-port',
      String(port),
      '--',
      process.execPath,
      MOCK,
    ]);
    opened.push(proxied);

    const notice = firstText(await proxied.client.callTool({ name: 'noisy_list' }));
    const spillId = spillIdFrom(notice);

    const base = `http://127.0.0.1:${port}`;
    let health: Response | undefined;
    for (let attempt = 0; attempt < 100 && health === undefined; attempt += 1) {
      try {
        health = await fetch(`${base}/health`);
      } catch {
        await sleep(50);
      }
    }
    expect(health?.ok).toBe(true);
    expect(await (health as Response).json()).toMatchObject({ ok: true });

    const metrics = (await (await fetch(`${base}/metrics`)).json()) as {
      store: { spillCount: number };
      savedBytes: number;
    };
    expect(metrics.store.spillCount).toBeGreaterThanOrEqual(1);
    expect(metrics.savedBytes).toBeGreaterThan(0);

    const spill = (await (await fetch(`${base}/spills/${spillId}`)).json()) as {
      toolName: string;
      page: { text: string };
    };
    expect(spill.toolName).toBe('noisy_list');
    expect(spill.page.text).toContain('[EMAIL_1]');

    expect((await fetch(`${base}/spills/s999999`)).status).toBe(404);

    await proxied.close();
  });
});

describe('sluice wrap process behaviour', () => {
  it('emits exactly the stdout the server would have emitted on its own', async () => {
    // Every message ends with a newline: an unterminated final line is not a message.
    const [server, proxy] = await Promise.all([
      runToCompletion([MOCK], INITIALIZE + '\n'),
      runToCompletion(wrapArgs(), INITIALIZE + '\n'),
    ]);

    expect(proxy.code).toBe(0);
    expect(proxy.stdout).toBe(server.stdout);
    expect(proxy.stdout.split('\n').filter(Boolean)).toHaveLength(2);
  });

  it('exits cleanly when the client closes its side of stdin', async () => {
    const proxy = await runToCompletion(wrapArgs(), INITIALIZE + '\n');

    expect(proxy.code).toBe(0);
    expect(proxy.stderr).not.toContain('[sluice]');
  });

  it('passes --env values to the upstream command', async () => {
    const script = "process.stderr.write('upstream saw ' + process.env.SLUICE_TEST_VALUE + '\\n')";
    const proxy = await runToCompletion(
      [CLI, 'wrap', '--db', join(dbDir, 'env.db'), '--env', 'SLUICE_TEST_VALUE=from-proxy', '--', process.execPath, '-e', script],
      '',
    );

    expect(proxy.code).toBe(0);
    expect(proxy.stderr).toContain('upstream saw from-proxy');
  });

  it('reports an unknown upstream command on stderr and exits non-zero', async () => {
    const proxy = await runToCompletion(
      [CLI, 'wrap', '--db', join(dbDir, 'missing.db'), '--', 'sluice-command-that-does-not-exist', '--version'],
      '',
    );

    expect(proxy.code).toBe(1);
    expect(proxy.stdout).toBe('');
    expect(proxy.stderr).toContain('sluice-command-that-does-not-exist');
  });

  it('rejects a wrap command with nothing to run', async () => {
    const proxy = await runToCompletion([CLI, 'wrap'], '');

    expect(proxy.code).toBe(2);
    expect(proxy.stdout).toBe('');
  });

  it('refuses to start when the config file is missing or invalid', async () => {
    const missing = await runToCompletion(
      [CLI, 'wrap', '--db', join(dbDir, 'missing-config.db'), '--config', join(dbDir, 'nope.yaml'), '--', 'server'],
      '',
    );
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('nope.yaml');

    const invalidPath = join(dbDir, 'invalid.yaml');
    writeFileSync(invalidPath, 'maxResponseBytes: -5\n', 'utf8');
    const invalid = await runToCompletion(
      [CLI, 'wrap', '--db', join(dbDir, 'invalid-config.db'), '--config', invalidPath, '--', 'server'],
      '',
    );
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('maxResponseBytes');
  });

  it('prints usage for unknown commands and unknown wrap options', async () => {
    const unknown = await runToCompletion([CLI, 'frobnicate'], '');
    expect(unknown.code).toBe(2);
    const option = await runToCompletion([CLI, 'wrap', '--verbose', '--', 'server'], '');
    expect(option.code).toBe(2);
    expect(option.stderr).toContain('--verbose');
  });
});
