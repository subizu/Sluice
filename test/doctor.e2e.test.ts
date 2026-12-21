import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { FIXTURE_CANARIES } from '../src/doctor/fixturePayload.js';

/**
 * Process-level `sluice doctor` tests against the BUILT CLI: the verification runs two
 * real subprocess chains (direct fixture, and fixture behind the proxy CLI) with a
 * temporary database, then reconciles exact byte accounting. Secret non-disclosure is
 * asserted on everything the command emits.
 */

const CLI = fileURLToPath(new URL('../dist/src/adapters/cli.js', import.meta.url));

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(args: readonly string[], cwd?: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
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
      reject(new Error(`doctor did not finish: ${args.join(' ')}`));
    }, 120_000);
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

describe('sluice doctor (default, non-invasive)', () => {
  it('reports versions and engine status without creating anything', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    const result = await runCli(['doctor']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Sluice');
    expect(result.stdout).toContain('FTS5');
    // No report file is ever created without --report.
    expect(existsSync(join(root, 'sluice-doctor.json'))).toBe(false);
  });

  it('counts entries truthfully for an explicitly named configuration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify(
        {
          mcpServers: {
            wrapped: { command: 'npx.cmd', args: ['-y', '@subizu/sluice', 'wrap', '--', 'node', 's.js'] },
            plain: { command: 'node', args: ['s.js'] },
            remote: { url: 'https://example.test/mcp' },
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    const result = await runCli(['doctor', '--config', '.mcp.json', '--client', 'generic'], root);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('3 server entries, 1 already wrapped, 1 would be wrapped, 1 skipped');
  });

  it('fails honestly when a discovered configuration is malformed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    writeFileSync(join(root, '.mcp.json'), '{ "mcpServers": ', 'utf8');

    const result = await runCli(['doctor'], root);
    // A discovery failure is a static failure: non-zero exit, problem preserved.
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('1 file problem');
    const json = JSON.parse((await runCli(['doctor', '--json'], root)).stdout) as {
      checks: { code: string; status: string }[];
    };
    expect(json.checks).toContainEqual({ code: 'config:problem', status: 'fail' });
  });
});

describe('sluice doctor --verify', () => {
  it('proves shaping, retrieval, search, redaction, and accounting from the built CLI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    const reportPath = join(root, 'sluice-doctor.json');

    const result = await runCli(['doctor', '--verify', '--json', '--report', reportPath]);

    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    const report = JSON.parse(result.stdout) as {
      schema: string;
      verification: {
        ok: boolean;
        cleanup: string;
        catalogDiffOnlySluiceTools: boolean;
        echoUnchanged: boolean;
        pagingComplete: boolean;
        searchMatched: boolean;
        redactionOk: boolean;
        metricsReconciled: boolean;
        directBytes: number;
        initialProxiedBytes: number;
        savedBytes: number;
        retrievedBytes: number;
        catalogOverheadBytes: number;
        pagesFetched: number;
      };
      checks: { code: string; status: string }[];
    };

    expect(report.schema).toBe('sluice.doctor/v1');
    expect(report.verification.ok).toBe(true);
    expect(report.verification.cleanup).toBe('ok');
    expect(report.verification.catalogDiffOnlySluiceTools).toBe(true);
    expect(report.verification.echoUnchanged).toBe(true);
    expect(report.verification.pagingComplete).toBe(true);
    expect(report.verification.searchMatched).toBe(true);
    expect(report.verification.redactionOk).toBe(true);
    expect(report.verification.metricsReconciled).toBe(true);

    // Exact accounting: the oversized synthetic response really was oversized and really
    // was bounded to a small notice; retrieval overhead is reported separately.
    expect(report.verification.directBytes).toBeGreaterThanOrEqual(50_000);
    expect(report.verification.initialProxiedBytes).toBeLessThan(report.verification.directBytes / 10);
    // savedBytes counts both responses the proxy saw (control echo + noisy), so it is at
    // least the noisy response's kept-out bytes.
    expect(report.verification.savedBytes).toBeGreaterThan(report.verification.directBytes * 0.9);
    expect(report.verification.retrievedBytes).toBeGreaterThan(report.verification.initialProxiedBytes);
    expect(report.verification.pagesFetched).toBeGreaterThan(1);
    expect(report.verification.catalogOverheadBytes).toBeLessThan(900);

    // The report file exists and matches the same allowlisted schema.
    expect(existsSync(reportPath)).toBe(true);

    // Secret non-disclosure: raw canaries never appear in stdout, stderr, or the report.
    const everything = result.stdout + result.stderr + JSON.stringify(report);
    for (const canary of [FIXTURE_CANARIES.email, FIXTURE_CANARIES.apiKey, FIXTURE_CANARIES.jwt]) {
      expect(everything).not.toContain(canary);
    }
    // No spill ids leak into the report either.
    expect(JSON.stringify(report)).not.toContain('spill_id');
  }, 180_000);

  it('refuses to overwrite an existing report file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    const reportPath = join(root, 'sluice-doctor.json');
    writeFileSync(reportPath, 'keep me', 'utf8');

    const result = await runCli(['doctor', '--verify', '--json', '--report', reportPath]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('already exists');
    expect(readFileSync(reportPath, 'utf8')).toBe('keep me');
  }, 180_000);

  it('exits non-zero when the verification passes but a static check failed', { timeout: 180_000 }, async () => {
    // A malformed discovered configuration is a static failure. The synthetic
    // verification itself passes, but a pass must never mask the static failure.
    const root = mkdtempSync(join(tmpdir(), 'doctor-e2e-'));
    tempRoots.push(root);
    writeFileSync(join(root, '.mcp.json'), '{ "mcpServers": ', 'utf8');

    const result = await runCli(['doctor', '--verify', '--json'], root);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout) as {
      verification: { ok: boolean };
      checks: { code: string; status: string }[];
    };
    expect(report.verification.ok).toBe(true);
    expect(report.checks).toContainEqual({ code: 'config:problem', status: 'fail' });
    expect(report.checks).toContainEqual({ code: 'verify', status: 'pass' });
  });
});
