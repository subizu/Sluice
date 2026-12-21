import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import spawn from 'cross-spawn';

/**
 * Packed-artifact smoke: prove the npm tarball itself — not the working tree — can run
 * `--version` and the full `doctor --verify --json` flow after being installed into
 * isolated temporary directories, once as a plain dependency and once globally through
 * an isolated `--prefix` and its installed bin (`sluice.cmd` on Windows, `bin/sluice`
 * on POSIX). The tarball is packed to a temp path; nothing global on this machine is
 * touched, nothing published.
 *
 * All child processes (npm, the installed bin) are spawned through `cross-spawn`, which
 * handles the `.cmd` shims on Windows and plain binaries on POSIX — no hand-built
 * cmd.exe command lines. Install/pack failures include the captured output in the
 * assertion message, so a CI failure shows the underlying error, not just an exit code.
 *
 * Installing the tarball's dependencies uses the npm registry; the commands themselves
 * stay deterministic.
 */

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const tempRoots: string[] = [];
let packDir: string | undefined;
let tarballPath: string | undefined;

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Caps captured output so a failed assertion stays readable in a CI annotation. */
function snip(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > 2_000 ? `${trimmed.slice(0, 2_000)}…` : trimmed;
}

function run(command: string, args: readonly string[], cwd: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} did not finish in time`));
    }, 240_000);
    child.once('error', (error: Error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code: number | null) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Runs npm portably: `npm.cmd` on Windows, `npm` on POSIX, both through cross-spawn. */
async function runNpm(args: readonly string[], cwd: string): Promise<RunResult> {
  return run(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, cwd);
}

/** Runs the installed sluice bin (`sluice.cmd` on Windows, `bin/sluice` on POSIX). */
function runSluiceBin(binPath: string, args: readonly string[]): Promise<RunResult> {
  return run(binPath, args, process.cwd());
}

/** Fails with the captured output embedded, so CI shows the real underlying error. */
function requireSuccess(label: string, result: RunResult): void {
  expect(
    result.code,
    `${label} failed (exit ${result.code}).\n--- stdout ---\n${snip(result.stdout)}\n--- stderr ---\n${snip(result.stderr)}`,
  ).toBe(0);
}

beforeAll(async () => {
  packDir = mkdtempSync(join(tmpdir(), 'pack-'));
  tempRoots.push(packDir);
  const packed = await runNpm(['pack', '--pack-destination', packDir], REPO_ROOT);
  requireSuccess('npm pack', packed);
  const tarballName = packed.stdout.trim().split('\n').pop()!.trim();
  expect(tarballName).toMatch(/^subizu-sluice-.*\.tgz$/);
  tarballPath = join(packDir, tarballName);
}, 240_000);

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('the packed npm artifact', () => {
  it(
    'installs from the tarball and supports version + doctor verification',
    { timeout: 300_000 },
    async () => {
      const installDir = mkdtempSync(join(tmpdir(), 'pack-install-'));
      tempRoots.push(installDir);

      const installed = await runNpm(['install', tarballPath!], installDir);
      requireSuccess('npm install (tarball)', installed);

      const cli = join(installDir, 'node_modules', '@subizu', 'sluice', 'dist', 'src', 'adapters', 'cli.js');
      const version = await run(process.execPath, [cli, '--version'], installDir);
      requireSuccess('sluice --version (installed tree)', version);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

      const doctor = await run(process.execPath, [cli, 'doctor', '--verify', '--json'], installDir);
      requireSuccess('sluice doctor --verify --json (installed tree)', doctor);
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
      requireSuccess('npm install --global --prefix (tarball)', installed);

      // The bin lands directly under the prefix on Windows, under bin/ on POSIX.
      const binPath =
        process.platform === 'win32' ? join(prefixDir, 'sluice.cmd') : join(prefixDir, 'bin', 'sluice');
      expect(existsSync(binPath)).toBe(true);

      const version = await runSluiceBin(binPath, ['--version']);
      requireSuccess('sluice --version (installed bin)', version);
      expect(version.stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);

      const doctor = await runSluiceBin(binPath, ['doctor', '--verify', '--json']);
      requireSuccess('sluice doctor --verify --json (installed bin)', doctor);
      const report = JSON.parse(doctor.stdout) as {
        schema: string;
        verification: { ok: boolean };
      };
      expect(report.schema).toBe('sluice.doctor/v1');
      expect(report.verification.ok).toBe(true);
    },
  );
});
