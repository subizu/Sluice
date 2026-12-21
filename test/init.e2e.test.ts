import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { parse as parseJsonc } from 'jsonc-parser';

/**
 * Process-level `sluice init` tests: preview, apply, idempotence, rollback, edit
 * conflict, comment preservation, and secret non-disclosure. All configuration lives
 * in throwaway temp directories with an isolated --backup-dir; the default home backup
 * root is never touched.
 */

const CLI = fileURLToPath(new URL('../dist/src/adapters/cli.js', import.meta.url));
/** The launcher init writes depends on the platform; both spellings are correct where they run. */
const NPM_LAUNCHER = process.platform === 'win32' ? 'npx.cmd' : 'npx';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function runInit(args: readonly string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'init', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('init did not finish in time'));
    }, 30_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

const GENERIC_CONFIG = `{
  // my client config
  "other": { "unrelated": true },
  "mcpServers": {
    "everything": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-everything"],
      "env": { "API_TOKEN": "super-secret-env-value-123" }
    },
    "remote": { "url": "https://example.test/mcp" }
  }
}`;

const OPENCODE_CONFIG = `{
  // comments must survive an apply
  "theme": "dark",
  "mcp": {
    "servers": {
      "local": {
        "type": "local",
        "command": ["node", "server.js"],
        "environment": { "TOKEN": "opencode-secret-99" }
      }
    }
  }
}`;

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeRoot(configName: string, config: string): string {
  const root = mkdtempSync(join(tmpdir(), 'init-e2e-'));
  tempRoots.push(root);
  writeFileSync(join(root, configName), config, 'utf8');
  return root;
}

describe('sluice init on a generic .mcp.json', () => {
  it('previews without touching the file', async () => {
    const root = makeRoot('.mcp.json', GENERIC_CONFIG);
    const before = readFileSync(join(root, '.mcp.json'), 'utf8');

    const result = await runInit(['--client', 'generic', '--config', '.mcp.json', '--server', 'everything'], root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dry run');
    expect(result.stdout).toContain('everything');
    expect(result.stdout).toContain('@subizu/sluice');
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(before);
    // Environment values never appear in output.
    expect(result.stdout + result.stderr).not.toContain('super-secret-env-value-123');
    expect(result.stdout + result.stderr).not.toContain('API_TOKEN');
  });

  it('hides upstream argument values that look like secrets, in preview and apply output', async () => {
    const config = `{
  "mcpServers": {
    "api": {
      "command": "my-server",
      "args": [
        "--token", "sk-live-argv-secret-987654",
        "--api-key=sk-inline-argv-secret-4321",
        "Authorization: Bearer eyJargv.secret.token"
      ]
    }
  }
}`;
    const root = makeRoot('.mcp.json', config);

    const preview = await runInit(['--client', 'generic', '--config', '.mcp.json', '--server', 'api'], root);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain('[upstream arguments hidden]');
    expect(preview.stdout).toContain('@subizu/sluice');

    const applied = await runInit(
      ['--client', 'generic', '--config', '.mcp.json', '--server', 'api', '--apply', '--backup-dir', join(root, 'backups')],
      root,
    );
    expect(applied.code).toBe(0);
    // The secrets survive in the FILE (the proxy passes them through), but never in output.
    const fileText = readFileSync(join(root, '.mcp.json'), 'utf8');
    expect(fileText).toContain('sk-live-argv-secret-987654');
    for (const secret of ['sk-live-argv-secret-987654', 'sk-inline-argv-secret-4321', 'eyJargv.secret.token']) {
      expect(preview.stdout + preview.stderr).not.toContain(secret);
      expect(applied.stdout + applied.stderr).not.toContain(secret);
    }
    expect(applied.stdout + applied.stderr).not.toContain('Authorization');
  }, 60_000);

  it('applies with a backup, stays idempotent, and rolls back cleanly', async () => {
    const root = makeRoot('.mcp.json', GENERIC_CONFIG);
    const backupDir = join(root, 'backups');

    const applied = await runInit(
      ['--client', 'generic', '--config', '.mcp.json', '--server', 'everything', '--apply', '--backup-dir', backupDir],
      root,
    );
    expect(applied.code).toBe(0);
    expect(applied.stdout).toMatch(/Backup created: b-/);
    const backupId = /Backup created: (b-[A-Za-z0-9._-]+)/.exec(applied.stdout)![1]!;

    // The file keeps its comments, so parse it as JSONC.
    const after = parseJsonc(readFileSync(join(root, '.mcp.json'), 'utf8')) as {
      other: { unrelated: boolean };
      mcpServers: Record<string, { command?: string; args?: string[]; env?: Record<string, string>; url?: string }>;
    };
    expect(after.mcpServers.everything!.command).toBe(NPM_LAUNCHER);
    expect(after.mcpServers.everything!.args).toEqual([
      '-y', '@subizu/sluice', 'wrap', '--', 'npx', '-y', '@modelcontextprotocol/server-everything',
    ]);
    expect(after.mcpServers.everything!.env).toEqual({ API_TOKEN: 'super-secret-env-value-123' });
    expect(after.other).toEqual({ unrelated: true });
    expect(after.mcpServers.remote!.url).toBe('https://example.test/mcp');

    // Idempotent: a second apply changes nothing.
    const second = await runInit(
      ['--client', 'generic', '--config', '.mcp.json', '--server', 'everything', '--apply', '--backup-dir', backupDir],
      root,
    );
    expect(second.code).toBe(0);
    expect(second.stdout).toContain('already wrapped');
    expect(parseJsonc(readFileSync(join(root, '.mcp.json'), 'utf8'))).toEqual(after);

    const rolledBack = await runInit(['--rollback', backupId, '--backup-dir', backupDir], root);
    expect(rolledBack.code).toBe(0);
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(GENERIC_CONFIG);
  }, 60_000);

  it('refuses to roll back over a user edit', async () => {
    const root = makeRoot('.mcp.json', GENERIC_CONFIG);
    const backupDir = join(root, 'backups');
    const applied = await runInit(
      ['--client', 'generic', '--config', '.mcp.json', '--server', 'everything', '--apply', '--backup-dir', backupDir],
      root,
    );
    const backupId = /Backup created: (b-[A-Za-z0-9._-]+)/.exec(applied.stdout)![1]!;

    // The user edits the file after the apply.
    writeFileSync(join(root, '.mcp.json'), '{ "mcpServers": {}, "user": "edited" }', 'utf8');

    const rollback = await runInit(['--rollback', backupId, '--backup-dir', backupDir], root);
    expect(rollback.code).toBe(1);
    expect(rollback.stderr).toContain('edited after Sluice');
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe('{ "mcpServers": {}, "user": "edited" }');
  }, 60_000);

  it('exits non-zero with guidance for unsupported schemas and unknown servers', async () => {
    const root = makeRoot('vscode.json', '{ "servers": {} }');
    const unsupported = await runInit(['--config', 'vscode.json', '--client', 'generic'], root);
    expect(unsupported.code).toBe(1);
    expect(unsupported.stderr).toContain('VS Code');

    const root2 = makeRoot('.mcp.json', GENERIC_CONFIG);
    const missing = await runInit(['--config', '.mcp.json', '--server', 'nope'], root2);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('not found');
  });

  it('requires an explicit --config for apply even after discovery', async () => {
    const root = makeRoot('.mcp.json', GENERIC_CONFIG);
    const result = await runInit(['--apply'], root);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--config');
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(GENERIC_CONFIG);
  });

  it('refuses to apply with no server selected, while the dry run still previews all entries', async () => {
    const root = makeRoot('.mcp.json', GENERIC_CONFIG);

    // Apply without --server never wraps every entry implicitly.
    const applyAll = await runInit(['--config', '.mcp.json', '--apply', '--backup-dir', join(root, 'backups')], root);
    expect(applyAll.code).toBe(2);
    expect(applyAll.stderr).toContain('--server');
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(GENERIC_CONFIG);

    // The dry run with no --server deliberately previews every supported entry.
    const preview = await runInit(['--config', '.mcp.json'], root);
    expect(preview.code).toBe(0);
    expect(preview.stdout).toContain('everything');
    expect(preview.stdout).toContain('remote');
    expect(preview.stdout).toContain('skipped');
    expect(readFileSync(join(root, '.mcp.json'), 'utf8')).toBe(GENERIC_CONFIG);
  });
});

describe('sluice init on an OpenCode V2 config', () => {
  it('preserves comments and unrelated settings through an apply', async () => {
    const root = makeRoot('opencode.jsonc', OPENCODE_CONFIG);
    const backupDir = join(root, 'backups');

    const applied = await runInit(
      ['--config', 'opencode.jsonc', '--server', 'local', '--apply', '--backup-dir', backupDir],
      root,
    );
    expect(applied.code).toBe(0);

    const text = readFileSync(join(root, 'opencode.jsonc'), 'utf8');
    expect(text).toContain('// comments must survive an apply');
    expect(text).toContain('"theme": "dark"');
    // The file keeps its comments, so parse it as JSONC.
    const parsed = parseJsonc(text) as { mcp: { servers: Record<string, { command: string[] }> } };
    expect(parsed.mcp.servers.local!.command).toEqual([
      NPM_LAUNCHER, '-y', '@subizu/sluice', 'wrap', '--', 'node', 'server.js',
    ]);
    // Secret environment values stay out of all output.
    expect(applied.stdout + applied.stderr).not.toContain('opencode-secret-99');
  }, 60_000);

  it('reports the legacy OpenCode shape as unsupported', async () => {
    const root = makeRoot('opencode.json', '{ "mcp": { "old": { "command": ["node", "x"] } } }');
    const result = await runInit(['--config', 'opencode.json'], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('older OpenCode');
  });

  it('rejects empty command tokens instead of wrapping broken commands', async () => {
    const root = makeRoot(
      'opencode.jsonc',
      '{ "mcp": { "servers": { "blank": { "type": "local", "command": ["", "x"] }, "blank-arg": { "type": "local", "command": ["node", " "] } } } }',
    );
    const result = await runInit(['--config', 'opencode.jsonc'], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('blank: skipped (no local command to wrap)');
    expect(result.stdout).toContain('blank-arg: skipped (arguments are not an array of strings)');
  });
});

describe('sluice init discovery', () => {
  it('is ambiguous when several configs exist in one directory', async () => {
    const root = mkdtempSync(join(tmpdir(), 'init-e2e-'));
    tempRoots.push(root);
    writeFileSync(join(root, '.mcp.json'), GENERIC_CONFIG, 'utf8');
    writeFileSync(join(root, 'opencode.json'), OPENCODE_CONFIG, 'utf8');

    const result = await runInit([], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Multiple configurations');
  });

  it('finds nothing outside the project directory and says so', async () => {
    const root = mkdtempSync(join(tmpdir(), 'init-e2e-'));
    tempRoots.push(root);
    const result = await runInit([], root);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('No client configuration found');
  });
});

void sleep;
