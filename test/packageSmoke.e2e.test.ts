import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Packed-artifact smoke: prove the npm tarball itself — not the working tree — can run
 * `--version` and the full `doctor --verify --json` flow after being installed into an
 * isolated temporary directory. The tarball is packed to a temp path; nothing global,
 * nothing published.
 */

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const tempRoots: string[] = [];
afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** npm-cli.js lives next to node.exe; invoking it via node avoids .cmd/shell quirks on Windows. */
function npmCliPath(): string {
  return join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
}

function run(command: string, args: readonly string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd, shell: false });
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
      reject(new Error(`${command} did not finish in time`));
    }, 240_000);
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

describe('the packed npm artifact', () => {
  it(
    'installs from the tarball and supports version + doctor verification',
    { timeout: 300_000 },
    async () => {
      const packDir = mkdtempSync(join(tmpdir(), 'pack-'));
      const installDir = mkdtempSync(join(tmpdir(), 'pack-install-'));
      tempRoots.push(packDir, installDir);

      const npm = npmCliPath();
      const packed = await run(process.execPath, [npm, 'pack', '--pack-destination', packDir], REPO_ROOT);
      expect(packed.code).toBe(0);
      const tarballName = packed.stdout.trim().split('\n').pop()!.trim();
      expect(tarballName).toMatch(/^subizu-sluice-.*\.tgz$/);

      const installed = await run(process.execPath, [npm, 'install', join(packDir, tarballName)], installDir);
      expect(installed.code).toBe(0);

      const cli = join(installDir, 'node_modules', '@subizu', 'sluice', 'dist', 'src', 'adapters', 'cli.js');
      const version = await run(process.execPath, [cli, '--version'], installDir);
      expect(version.code).toBe(0);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

      const doctor = await run(process.execPath, [cli, 'doctor', '--verify', '--json'], installDir);
      expect(doctor.code).toBe(0);
      const report = JSON.parse(doctor.stdout) as {
        schema: string;
        verification: { ok: boolean };
      };
      expect(report.schema).toBe('sluice.doctor/v1');
      expect(report.verification.ok).toBe(true);
    },
  );
});
