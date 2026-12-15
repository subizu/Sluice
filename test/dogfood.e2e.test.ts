import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SLUICE_FETCH_PAGE, SLUICE_SEARCH_SPILL } from '../src/core/pipeline.js';

/**
 * Real-world dogfood: the proxy wraps the official `@modelcontextprotocol/server-everything`
 * MCP server, downloaded and run through npx exactly the way an end user configures it.
 *
 * This downloads a package from npm, so it only runs when asked:
 *   SLUICE_DOGFOOD=1 npx.cmd vitest run test/dogfood.e2e.test.ts
 * CI (Day 6) can enable it on Linux; locally it is a manual check.
 */

const CLI = fileURLToPath(new URL('../dist/src/adapters/cli.js', import.meta.url));
const dogfoodIt = process.env.SLUICE_DOGFOOD === '1' ? it : it.skip;

const firstText = (result: unknown): string => {
  const content = (result as { content: { type: string; text?: string }[] }).content;
  const text = content.find((item) => item.type === 'text')?.text;
  if (text === undefined) {
    throw new Error('No text content in the tool result.');
  }
  return text;
};

let dbDir: string | undefined;

afterAll(() => {
  if (dbDir) {
    rmSync(dbDir, { recursive: true, force: true });
  }
});

describe('dogfood: wrapping the official everything MCP server', () => {
  dogfoodIt(
    'shapes, spills and searches a third-party server over npx',
    { timeout: 180_000 },
    async () => {
      dbDir = mkdtempSync(join(tmpdir(), 'sluice-dogfood-'));
      const dbPath = join(dbDir, 'spills.db');
      const client = new Client({ name: 'sluice-dogfood', version: '0.0.1' });
      // npx is npx.cmd on Windows; plain npx on POSIX. cross-spawn handles the .cmd form.
      const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [CLI, 'wrap', '--db', dbPath, '--', npx, '-y', '@modelcontextprotocol/server-everything'],
          stderr: 'pipe',
        }),
      );
      try {
        // Sluice's own tools are injected alongside the upstream's.
        const tools = await client.listTools();
        const names = tools.tools.map((tool) => tool.name);
        expect(names).toContain('echo');
        expect(names).toContain(SLUICE_FETCH_PAGE);
        expect(names).toContain(SLUICE_SEARCH_SPILL);

        // A small echo comes back unchanged (the upstream prefixes it with "Echo: ").
        const small = firstText(await client.callTool({ name: 'echo', arguments: { message: 'hello dogfood' } }));
        expect(small).toBe('Echo: hello dogfood');

        // A large echo spills; the stored text reconstructs exactly; search finds it.
        const bigMessage = `dogfood ${'x'.repeat(30_000)}`;
        const notice = firstText(await client.callTool({ name: 'echo', arguments: { message: bigMessage } }));
        expect(notice).toMatch(/^\[sluice\]/);
        const spillId = /spill (s\d+)/.exec(notice)![1]!;

        const whole = firstText(
          await client.callTool({
            name: SLUICE_FETCH_PAGE,
            arguments: { spill_id: spillId, page: 1, page_size: 100_000 },
          }),
        );
        expect(whole).toBe(`Echo: ${bigMessage}`);

        const search = firstText(
          await client.callTool({
            name: SLUICE_SEARCH_SPILL,
            arguments: { spill_id: spillId, query: 'dogfood' },
          }),
        );
        expect(JSON.parse(search).matches.length).toBeGreaterThan(0);
      } finally {
        await client.close();
      }
    },
  );
});
