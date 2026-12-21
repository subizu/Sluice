import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parse as parseJsonc } from 'jsonc-parser';
import {
  discoverClientConfigs,
  displayPath,
  inferClientKindFromFileName,
  isWrappedTokens,
  normalizeClientKind,
  planGenericMcp,
  planOpencode,
  summarizeWrapped,
  wrapTokens,
} from '../src/clients/clientConfigs.js';

/**
 * Pure planning tests. No file I/O except throwaway temp files for discovery helpers.
 */

const GENERIC_CONFIG = `{
  "mcpServers": {
    "everything": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"],
      "env": { "FAKE_TOKEN": "secret-value-should-never-print" }
    },
    "remote-one": { "url": "https://example.test/mcp" },
    "already": {
      "command": "npx.cmd",
      "args": ["-y", "@subizu/sluice", "wrap", "--", "node", "server.js"]
    },
    "broken-args": { "command": "node", "args": "not-an-array" },
    "no-command": { "args": ["x"] }
  }
}`;

const OPENCODE_CONFIG = `{
  // my opencode config, comments must survive
  "theme": "dark",
  "mcp": {
    "servers": {
      "local-one": {
        "type": "local",
        "command": ["node", "server.js"],
        "environment": { "TOKEN": "should-not-print" }
      },
      "remote-one": { "type": "remote", "url": "https://example.test/mcp" },
      "already": {
        "type": "local",
        "command": ["npx.cmd", "-y", "@subizu/sluice", "wrap", "--", "node", "server.js"]
      },
      "no-type": { "command": ["node", "server.js"] },
      "no-command": { "type": "local" }
    }
  }
}`;

const WRAP_OPTIONS_NIX = { launcher: 'npx' as const, windows: false };
const WRAP_OPTIONS_WIN = { launcher: 'npx' as const, windows: true };

/** Upstream arguments that look like secrets: they must never appear in any display summary. */
const ARGV_SECRETS = [
  'sk-live-argv-secret-987654',
  'sk-inline-argv-secret-4321',
  'eyJargv.secret.token',
] as const;

const SECRET_ARGS_CONFIG = `{
  "mcpServers": {
    "tokenized": {
      "command": "my-server",
      "args": [
        "--token", "${ARGV_SECRETS[0]}",
        "--api-key=${ARGV_SECRETS[1]}",
        "Authorization: Bearer ${ARGV_SECRETS[2]}"
      ]
    }
  }
}`;

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('wrapTokens', () => {
  it('uses the npx launcher with platform-correct executable', () => {
    expect(wrapTokens(['node', 'server.js'], WRAP_OPTIONS_WIN)).toEqual([
      'npx.cmd', '-y', '@subizu/sluice', 'wrap', '--', 'node', 'server.js',
    ]);
    expect(wrapTokens(['node', 'server.js'], WRAP_OPTIONS_NIX)).toEqual([
      'npx', '-y', '@subizu/sluice', 'wrap', '--', 'node', 'server.js',
    ]);
  });

  it('uses the global launcher without installing anything', () => {
    expect(wrapTokens(['node', 'server.js'], { launcher: 'global', windows: true })).toEqual([
      'sluice.cmd', 'wrap', '--', 'node', 'server.js',
    ]);
    expect(wrapTokens(['node', 'server.js'], { launcher: 'global', windows: false })).toEqual([
      'sluice', 'wrap', '--', 'node', 'server.js',
    ]);
  });

  it('inserts --config after wrap and preserves argument order', () => {
    const wrapped = wrapTokens(['a', 'b', 'c'], { ...WRAP_OPTIONS_NIX, sluiceConfigPath: 'sluice.yaml' });
    expect(wrapped).toEqual(['npx', '-y', '@subizu/sluice', 'wrap', '--config', 'sluice.yaml', '--', 'a', 'b', 'c']);
  });

  it('masks a home-directory --config path inside the launcher summary', () => {
    const sluiceConfig = join(homedir(), 'sluice-private', 'sluice.yaml');
    const wrapped = wrapTokens(['node', 'server.js'], { ...WRAP_OPTIONS_NIX, sluiceConfigPath: sluiceConfig });
    const summary = summarizeWrapped(wrapped, ['node', 'server.js']);
    // The structure is shown with the masked path, never the unmasked home directory.
    expect(summary).toContain('--config ~/sluice-private/sluice.yaml');
    expect(summary).not.toContain(homedir());
    expect(summary).toContain('npx -y @subizu/sluice wrap');
  });
});

describe('isWrappedTokens', () => {
  it('recognizes every launcher form and rejects unwrapped commands', () => {
    expect(isWrappedTokens(['npx.cmd', '-y', '@subizu/sluice', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['npx', '-y', '@subizu/sluice', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['sluice', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['sluice.cmd', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['C:/x/dist/src/adapters/cli.js', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['npx', '-y', 'some-other-pkg', 'wrap', '--', 'node', 's.js'])).toBe(false);
    expect(isWrappedTokens(['node', 'server.js'])).toBe(false);
    expect(isWrappedTokens(['wrap', 'npx'])).toBe(false);
  });

  it('recognizes the documented development form and versioned npx launches', () => {
    // The documented development form: node <path>/adapters/cli.js wrap -- ...
    expect(
      isWrappedTokens(['node', 'C:/Repos/Sluice/dist/src/adapters/cli.js', 'wrap', '--', 'npx.cmd', '-y', 'pkg']),
    ).toBe(true);
    expect(isWrappedTokens(['node', 'dist\\src\\adapters\\cli.js', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['dist/src/adapters/cli.js', 'wrap', '--', 'node', 's.js'])).toBe(true);
    // Versioned and unversioned published package, both spellings of the yes flag.
    expect(isWrappedTokens(['npx', '-y', '@subizu/sluice@0.2.0', 'wrap', '--', 'node', 's.js'])).toBe(true);
    expect(isWrappedTokens(['npx.cmd', '--yes', '@subizu/sluice@1.0.0', 'wrap', '--config', 'x.yaml', '--', 'node', 's.js'])).toBe(true);
  });

  it('does not fire on unrelated later arguments or foreign launchers', () => {
    // The package name appears only in the upstream part, after the separator.
    expect(isWrappedTokens(['node', 'server.js', '--flag', '@subizu/sluice', '--'])).toBe(false);
    expect(isWrappedTokens(['mybin', 'run', 'wrap', 'x', '--', '@subizu/sluice', 'wrap', '--', 'node', 's.js'])).toBe(false);
    // Launchers Sluice never generates must not be treated as already wrapped.
    expect(isWrappedTokens(['npm', 'exec', '@subizu/sluice', 'wrap', '--', 'node', 's.js'])).toBe(false);
  });
});

describe('planGenericMcp', () => {
  it('wraps a selected server while preserving env and unrelated keys', () => {
    const plan = planGenericMcp(GENERIC_CONFIG, ['everything'], WRAP_OPTIONS_WIN);
    expect(plan.ok).toBe(true);

    const updated = JSON.parse((plan as { updatedText: string }).updatedText) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string>; url?: string }>;
    };
    const entry = updated.mcpServers.everything!;
    expect(entry.command).toBe('npx.cmd');
    expect(entry.args).toEqual(['-y', '@subizu/sluice', 'wrap', '--', 'npx', '-y', '@modelcontextprotocol/server-everything']);
    // Environment stays at the client entry level, never copied into CLI arguments.
    expect(entry.env).toEqual({ FAKE_TOKEN: 'secret-value-should-never-print' });
    // Unrelated servers untouched.
    expect(updated.mcpServers['remote-one']!.url).toBe('https://example.test/mcp');
  });

  it('reports skips with stable reason codes and changes nothing for them', () => {
    const plan = planGenericMcp(GENERIC_CONFIG, ['remote-one', 'already', 'broken-args', 'no-command'], WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(true);
    const entries = (plan as unknown as { entries: { server: string; action: string; reason?: string }[] }).entries;
    expect(entries.map((entry) => [entry.server, entry.reason])).toEqual([
      ['remote-one', 'remote-entry'],
      ['already', 'already-wrapped'],
      ['broken-args', 'malformed-args'],
      ['no-command', 'missing-command'],
    ]);
    expect((plan as { updatedText: string }).updatedText).toBe(GENERIC_CONFIG);
  });

  it('is idempotent: an already wrapped server yields no edits', () => {
    const once = planGenericMcp(GENERIC_CONFIG, ['everything'], WRAP_OPTIONS_WIN);
    expect(once.ok).toBe(true);
    const updated = (once as { updatedText: string }).updatedText;
    const twice = planGenericMcp(updated, ['everything'], WRAP_OPTIONS_WIN);
    expect((twice as { updatedText: string }).updatedText).toBe(updated);
    expect((twice as unknown as { entries: { reason?: string }[] }).entries[0]!.reason).toBe('already-wrapped');
  });

  it('rejects a server name that does not exist', () => {
    const plan = planGenericMcp(GENERIC_CONFIG, ['missing-server'], WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(false);
    expect((plan as { code: string }).code).toBe('server-not-found');
  });

  it('rejects the VS Code "servers" schema as unsupported', () => {
    const plan = planGenericMcp('{ "servers": { "x": { "type": "stdio", "command": "node" } } }', undefined, WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(false);
    expect((plan as { code: string }).code).toBe('unsupported-schema');
    expect((plan as { message: string }).message).toContain('VS Code');
  });

  it('rejects empty executable and blank argument tokens', () => {
    const text = `{
  "mcpServers": {
    "blank-command": { "command": "", "args": ["x"] },
    "blank-arg": { "command": "node", "args": ["a", ""] },
    "whitespace": { "command": "   " }
  }
}`;
    const plan = planGenericMcp(text, ['blank-command', 'blank-arg', 'whitespace'], WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(true);
    const entries = (plan as unknown as { entries: { server: string; reason?: string }[] }).entries;
    expect(entries.map((entry) => [entry.server, entry.reason])).toEqual([
      ['blank-command', 'missing-command'],
      ['blank-arg', 'malformed-args'],
      ['whitespace', 'missing-command'],
    ]);
  });

  it('rejects duplicate keys and invalid JSON', () => {
    const duplicate = '{"mcpServers": {"a": {"command": "x"}, "a": {"command": "y"}}}';
    const plan = planGenericMcp(duplicate, undefined, WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(false);
    expect((plan as { code: string }).code).toBe('duplicate-key');

    const broken = planGenericMcp('{ "mcpServers": ', undefined, WRAP_OPTIONS_NIX);
    expect((broken as { code: string }).code).toBe('parse-error');
  });

  it('never includes environment values in display summaries', () => {
    const plan = planGenericMcp(GENERIC_CONFIG, ['everything'], WRAP_OPTIONS_WIN);
    expect(plan.ok).toBe(true);
    // The plan itself necessarily carries the full file text; the disclosure guarantee
    // applies to the sanitized summaries the command actually prints.
    const summary = JSON.stringify((plan as unknown as { entries: unknown[] }).entries);
    expect(summary).not.toContain('secret-value-should-never-print');
    expect(summary).not.toContain('FAKE_TOKEN');
  });

  it('parses trailing commas and preserves a missing final newline', () => {
    // Trailing commas appear in real client configurations; the last line has no '\n'.
    const text = '{ "mcpServers": { "trailing": { "command": "node", "args": ["server.js",], }, } }';
    const plan = planGenericMcp(text, ['trailing'], WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(true);
    const updated = (plan as { updatedText: string }).updatedText;
    // No final newline is invented by the edit.
    expect(updated.endsWith('\n')).toBe(false);
    expect(updated.endsWith('}')).toBe(true);
    const parsed = parseJsonc(updated, undefined, { allowTrailingComma: true }) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(parsed.mcpServers.trailing!.command).toBe('npx');
    expect(parsed.mcpServers.trailing!.args).toEqual([
      '-y', '@subizu/sluice', 'wrap', '--', 'node', 'server.js',
    ]);
  });

  it('never includes upstream argument secrets in display summaries', () => {
    const plan = planGenericMcp(SECRET_ARGS_CONFIG, ['tokenized'], WRAP_OPTIONS_WIN);
    expect(plan.ok).toBe(true);
    const entries = (plan as unknown as {
      entries: { originalSummary?: string; wrappedSummary?: string }[];
    }).entries;
    // Structure is shown: executable plus the Sluice launcher.
    expect(entries[0]!.originalSummary).toBe('my-server [upstream arguments hidden]');
    expect(entries[0]!.wrappedSummary).toContain('npx.cmd -y @subizu/sluice wrap --');
    expect(entries[0]!.wrappedSummary).toContain('my-server [upstream arguments hidden]');
    // Argument values — separate, inline, and header forms — never appear.
    const summary = JSON.stringify(entries);
    for (const secret of ARGV_SECRETS) {
      expect(summary).not.toContain(secret);
    }
    expect(summary).not.toContain('Authorization');
    expect(summary).not.toContain('--token');
    expect(summary).not.toContain('--api-key');
  });
});

describe('planOpencode', () => {
  it('wraps a local server, preserving comments and unrelated settings', () => {
    const plan = planOpencode(OPENCODE_CONFIG, ['local-one'], WRAP_OPTIONS_WIN);
    expect(plan.ok).toBe(true);
    const updated = (plan as { updatedText: string }).updatedText;

    // Comments and unrelated settings survive.
    expect(updated).toContain('// my opencode config, comments must survive');
    expect(updated).toContain('"theme": "dark"');

    // The document keeps its comments, so parse it as JSONC, not JSON.
    const parsed = parseJsonc(updated) as {
      mcp: { servers: Record<string, { command: string[]; environment: Record<string, string> }> };
    };
    expect(parsed.mcp.servers['local-one']!.command).toEqual([
      'npx.cmd', '-y', '@subizu/sluice', 'wrap', '--', 'node', 'server.js',
    ]);
    expect(parsed.mcp.servers['local-one']!.environment).toEqual({ TOKEN: 'should-not-print' });
  });

  it('skips remote, untyped, commandless and already wrapped entries', () => {
    const plan = planOpencode(OPENCODE_CONFIG, ['remote-one', 'already', 'no-type', 'no-command'], WRAP_OPTIONS_NIX);
    const entries = (plan as unknown as { entries: { server: string; reason?: string }[] }).entries;
    expect(entries.map((entry) => [entry.server, entry.reason])).toEqual([
      ['remote-one', 'remote-entry'],
      ['already', 'already-wrapped'],
      ['no-type', 'missing-type'],
      ['no-command', 'missing-command'],
    ]);
    expect((plan as { updatedText: string }).updatedText).toBe(OPENCODE_CONFIG);
  });

  it('reports the older OpenCode mcp.<name> shape as legacy unsupported', () => {
    const legacy = '{ "mcp": { "old-server": { "command": ["node", "s.js"] } } }';
    const plan = planOpencode(legacy, undefined, WRAP_OPTIONS_NIX);
    expect(plan.ok).toBe(false);
    expect((plan as { code: string }).code).toBe('unsupported-schema');
    expect((plan as { message: string }).message).toContain('older OpenCode');
  });

  it('preserves CRLF line endings in the updated text', () => {
    const crlf = OPENCODE_CONFIG.replaceAll('\n', '\r\n');
    const plan = planOpencode(crlf, ['local-one'], WRAP_OPTIONS_NIX);
    const updated = (plan as { updatedText: string }).updatedText;
    expect(updated.includes('\r\n')).toBe(true);
    expect(updated.includes('\n')).toBe(true);
  });

  it('preserves a UTF-8 BOM, comments and CRLF endings through an edit', () => {
    const crlf = OPENCODE_CONFIG.replaceAll('\n', '\r\n');
    const withBom = `\uFEFF${crlf}`;
    const plan = planOpencode(withBom, ['local-one'], WRAP_OPTIONS_WIN);
    expect(plan.ok).toBe(true);
    const updated = (plan as { updatedText: string }).updatedText;
    // The BOM is restored exactly once, at the front.
    expect(updated.charCodeAt(0)).toBe(0xfeff);
    expect(updated.includes('\uFEFF', 1)).toBe(false);
    // Comments and CRLF survive.
    expect(updated).toContain('// my opencode config, comments must survive');
    expect(updated.includes('\r\n')).toBe(true);
    // Editing a BOM file yields exactly the no-BOM edit plus the BOM: offsets aligned.
    const withoutBom = planOpencode(crlf, ['local-one'], WRAP_OPTIONS_WIN) as { updatedText: string };
    expect(updated.slice(1)).toBe(withoutBom.updatedText);
    // The result still parses as JSONC.
    const parsed = parseJsonc(updated, undefined, { allowTrailingComma: true }) as {
      mcp: { servers: Record<string, { command: string[] }> };
    };
    expect(parsed.mcp.servers['local-one']!.command[0]).toBe('npx.cmd');
  });

  it('never includes environment values in display summaries', () => {
    const plan = planOpencode(OPENCODE_CONFIG, ['local-one'], WRAP_OPTIONS_WIN);
    const summary = JSON.stringify((plan as unknown as { entries: unknown[] }).entries);
    expect(summary).not.toContain('should-not-print');
  });
});

describe('discovery and naming helpers', () => {
  it('discovers only the three known files in the current project directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'clients-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, '.mcp.json'), '{}', 'utf8');
    writeFileSync(join(dir, 'opencode.jsonc'), '{}', 'utf8');

    const found = discoverClientConfigs(dir, (path) => {
      // The injected existence check must only ever be asked about paths inside dir.
      expect(path.startsWith(dir)).toBe(true);
      return ['.mcp.json', 'opencode.jsonc'].some((name) => path === join(dir, name));
    });
    expect(found.map((item) => item.client).sort()).toEqual(['generic-mcp', 'opencode']);
  });

  it('infers client kinds from file names and normalizes --client spellings', () => {
    expect(inferClientKindFromFileName('.mcp.json')).toBe('generic-mcp');
    expect(inferClientKindFromFileName('opencode.jsonc')).toBe('opencode');
    expect(inferClientKindFromFileName('random.json')).toBeUndefined();

    expect(normalizeClientKind('generic')).toBe('generic-mcp');
    expect(normalizeClientKind('generic-mcp')).toBe('generic-mcp');
    expect(normalizeClientKind('opencode')).toBe('opencode');
    expect(normalizeClientKind('vscode')).toBeUndefined();
  });

  it('masks the home directory in displayed paths', () => {
    const home = homedir();
    const displayed = displayPath(join(home, 'secret', 'config.json'));
    expect(displayed).toBe('~/secret/config.json');
    expect(displayed).not.toContain(home);
    expect(displayPath('relative/path.json')).toBe('relative/path.json');
  });
});
