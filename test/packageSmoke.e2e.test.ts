import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Packed-artifact smoke: prove the npm tarball itself — not the working tree — can run
 * `--version` and the full `doctor --verify --json` flow after being installed into
 * isolated temporary directories, once as a plain dependency and once globally through
 * an isolated `--prefix` and its installed bin (`sluice.cmd` on Windows, `bin/sluice`
 * on POSIX). The tarball is packed to a temp path; nothing global on this machine is
 * touched, nothing published.
 *
 * npm is invoked portably: `npm` directly on POSIX; `npm.cmd` through cmd.exe on
 * Windows (modern Node refuses to spawn `.cmd` files without a shell). Installing the
 * tarball's dependencies uses the npm registry; the commands themselves stay
 * deterministic.
 */

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const tempRoots: string[] = [];
let packDir: string | undefined;
let tarballPath: string | undefined;

beforeAll(async () => {
  packDir = mkdtempSync(join(tmpdir(), 'pack-'));
  tempRoots.push(packDir);
  const packed = await runNpm(['pack', '--pack-destination', packDir], REPO_ROOT);
  expect(packed.code).toBe(0);
  const tarballName = packed.stdout.trim().split('\n').pop()!.trim();
  expect(tarballName).toMatch(/^subizu-sluice-.*\.tgz$/);
  tarballPath = join(packDir, tarballName);
}, 240_000);

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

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

/** Invokes npm portably: plain `npm` on POSIX; `npm.cmd` via cmd.exe on Windows. */
async function runNpm(args: readonly string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    // Modern Node refuses to spawn .cmd/.bat files without a shell, so route through
    // cmd.exe with a single quoted command line.
    const line = ['npm.cmd', ...args].map(quoteForCmd).join(' ');
    return run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], cwd);
  }
  return run('npm', args, cwd);
}

/** Quotes a token for a cmd.exe command line only when it contains a delimiter. */
function quoteForCmd(token: string): string {
  return /^[A-Za-z0-9@/\\._:-]+$/.test(token) ? token : `"${token}"`;
}

/** Runs a command through the installed sluice bin, platform-correctly. */
function runSluiceBin(binPath: string, args: readonly string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  if (process.platform === 'win32') {
    const line = [quoteForCmd(binPath), ...args.map(quoteForCmd)].join(' ');
    return run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], process.cwd());
  }
  return run(binPath, args, process.cwd());
}

describe('the packed npm artifact', () => {
  it(
    'installs from the tarball and supports version + doctor verification',
    { timeout: 300_000 },
    async () => {
      const installDir = mkdtempSync(join(tmpdir(), 'pack-install-'));
      tempRoots.push(installDir);

      const installed = await runNpm(['install', tarballPath!], installDir);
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

  it(
    'installs globally into an isolated prefix and the installed bin runs the verification',
    { timeout: 300_000 },
    async () => {
      const prefixDir = mkdtempSync(join(tmpdir(), 'pack-global-'));
      tempRoots.push(prefixDir);

      const installed = await runNpm(['install', '--global', '--prefix', prefixDir, tarballPath!], prefixDir);
      expect(installed.code).toBe(0);

      // The bin lands directly under the prefix on Windows, under bin/ on POSIX.
      const binPath =
        process.platform === 'win32' ? join(prefixDir, 'sluice.cmd') : join(prefixDir, 'bin', 'sluice');
      expect(existsSync(binPath)).toBe(true);

      const version = await runSluiceBin(binPath, ['--version']);
      expect(version.code).toBe(0);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

      const doctor = await runSluiceBin(binPath, ['doctor', '--verify', '--json']);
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
