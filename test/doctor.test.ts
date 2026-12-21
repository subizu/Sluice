import { afterAll, describe, expect, it } from 'vitest';
import {
  buildDoctorReport,
  DOCTOR_REPORT_SCHEMA,
  writeReportFile,
} from '../src/doctor/report.js';
import type { ReportInput } from '../src/doctor/report.js';
import {
  buildExpectedRedactedPayload,
  buildFixturePayload,
  FIXTURE_CANARIES,
  FIXTURE_DIRECT_MIN_BYTES,
  FIXTURE_ECHO_TEXT,
  FIXTURE_ID,
  FIXTURE_NEEDLE,
  FIXTURE_TARGET_MARKER,
  rawCanaries,
} from '../src/doctor/fixturePayload.js';
import { checkFts5, inspectConfigFile } from '../src/doctor/checks.js';
import { runVerification, resolveRuntimePaths } from '../src/doctor/verify.js';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('doctor fixture payload', () => {
  it('is deterministic: identical bytes on every build', () => {
    expect(buildFixturePayload()).toBe(buildFixturePayload());
    expect(buildExpectedRedactedPayload()).toBe(buildExpectedRedactedPayload());
  });

  it('is at least 50 KB and under the parse and retrieval caps', () => {
    const payload = buildFixturePayload();
    const bytes = Buffer.byteLength(payload, 'utf8');
    const chars = [...payload].length;
    expect(bytes).toBeGreaterThanOrEqual(FIXTURE_DIRECT_MIN_BYTES);
    expect(bytes).toBeLessThan(10 * 1024 * 1024);
    expect(chars).toBeLessThan(100_000);
  });

  it('contains each canary and the needle exactly once', () => {
    const payload = buildFixturePayload();
    for (const canary of rawCanaries()) {
      expect(payload.split(canary).length - 1).toBe(1);
    }
    expect(payload.split(FIXTURE_NEEDLE).length - 1).toBe(1);
    expect(payload).toContain(FIXTURE_TARGET_MARKER);
    expect(payload).toContain(FIXTURE_ECHO_TEXT.slice(0, 6));
    expect(payload).toContain(FIXTURE_ID);
  });

  it('replaces every canary with its expected placeholder deterministically', () => {
    const redacted = buildExpectedRedactedPayload();
    expect(redacted).toContain('[EMAIL_1]');
    expect(redacted).toContain('[SECRET_1]');
    expect(redacted).toContain('[JWT_1]');
    for (const canary of rawCanaries()) {
      expect(redacted).not.toContain(canary);
    }
    expect(redacted).toContain(FIXTURE_NEEDLE);
  });

  it('carries no real-looking personal data beyond the canaries', () => {
    const payload = buildFixturePayload();
    // Exactly one @ (the canary email) and no other email-shaped values.
    expect(payload.split('@').length - 1).toBe(1);
    void FIXTURE_CANARIES;
  });
});

describe('doctor checks', () => {
  it('proves SQLite/FTS5 works in-memory without creating files', () => {
    const result = checkFts5();
    expect(result.code).toBe('fts5');
    expect(result.status).toBe('pass');
  });

  it('counts wrapped, unwrapped, skipped and problem files truthfully', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-counts-'));
    tempDirs.push(dir);
    const path = join(dir, '.mcp.json');
    writeFileSync(
      path,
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
    const inspection = inspectConfigFile(path, 'generic-mcp', true);
    expect(inspection.ok).toBe(true);
    // "wrapped" counts entries wrapped TODAY; "unwrapped" is what an apply would change.
    // (The previous implementation counted not-yet-wrapped entries as "wrapped".)
    expect(inspection.summary).toEqual({
      files: 1,
      servers: 3,
      wrapped: 1,
      unwrapped: 1,
      skipped: 1,
      problems: 0,
    });

    // An unparseable file is a problem, never silently absent from the summary.
    const broken = join(dir, 'broken.json');
    writeFileSync(broken, '{ "mcpServers": ', 'utf8');
    const brokenInspection = inspectConfigFile(broken, 'generic-mcp', true);
    expect(brokenInspection.ok).toBe(false);
    expect(brokenInspection.summary.problems).toBe(1);
  });
});

describe('doctor verification cleanup', () => {
  /** Polls until a process id is gone, or the deadline passes. */
  async function waitForExit(pid: number, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      if (Date.now() > deadline) {
        return false;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
  }

  it('terminates a hung child and removes its temporary database on a connect timeout', { timeout: 60_000 }, async () => {
    // A "fixture" that starts but never speaks MCP: the handshake must time out, and the
    // cleanup must still kill the child and remove the temporary directory.
    const hangDir = mkdtempSync(join(tmpdir(), 'doctor-hang-'));
    tempDirs.push(hangDir);
    const pidFile = join(hangDir, 'pid');
    const hangScript = join(hangDir, 'hang.js');
    writeFileSync(
      hangScript,
      `import { writeFileSync } from 'node:fs';\n` +
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n` +
        `setInterval(() => {}, 1000);\n`,
      'utf8',
    );

    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('sluice-doctor-')).length;
    const { cliPath } = resolveRuntimePaths();
    const outcome = await runVerification(cliPath, hangScript, { handshakeTimeoutMs: 1_000 });

    expect(outcome.ok).toBe(false);
    expect(outcome.failureCode).toBe('connect-direct');

    // The hung child process was terminated by the centralized cleanup.
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(Number.isFinite(pid)).toBe(true);
    expect(await waitForExit(pid, 20_000)).toBe(true);

    // The temporary database directory was removed (transient concurrent runs allowed).
    const deadline = Date.now() + 10_000;
    let after = Number.MAX_SAFE_INTEGER;
    for (;;) {
      after = readdirSync(tmpdir()).filter((name) => name.startsWith('sluice-doctor-')).length;
      if (after <= before || Date.now() > deadline) {
        break;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 200);
      });
    }
    expect(after).toBeLessThanOrEqual(before);
  });

  it('shares one cleanup operation: concurrent callers await the same promise', { timeout: 120_000 }, async () => {
    // A signal-triggered cleanup racing the normal one must JOIN the in-flight
    // operation, not return early and remove the temporary directory while clients and
    // child processes are still active.
    let captured: (() => Promise<void>) | undefined;
    const { cliPath, fixturePath } = resolveRuntimePaths();
    const outcome = await runVerification(cliPath, fixturePath, {
      onCleanup: (cleanup) => {
        captured = cleanup;
      },
    });
    expect(outcome.ok).toBe(true);
    expect(outcome.cleanup).toBe('ok');

    // Two concurrent cleanup calls resolve to the SAME shared, already-complete
    // operation; neither re-runs anything.
    const first = captured!();
    const second = captured!();
    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
  });

  it('never reports success when cleanup failed: sanitized failure outcome', { timeout: 120_000 }, async () => {
    const { cliPath, fixturePath } = resolveRuntimePaths();
    // The verification itself passes; the simulated cleanup failure must turn the
    // outcome honest, with a stable code and no raw error text.
    const outcome = await runVerification(cliPath, fixturePath, { simulateCleanupFailure: true });
    expect(outcome.ok).toBe(false);
    expect(outcome.failureCode).toBe('cleanup-failed');
    expect(outcome.cleanup).toBe('failed');
    // The checks that did run are still reported faithfully.
    expect(outcome.flags?.metricsReconciled).toBe(true);
  });
});

describe('doctor report', () => {
  const input: ReportInput = {
    sluiceVersion: '0.0.0-test',
    checks: [
      { code: 'fts5', status: 'pass' },
      { code: 'config:discovered', status: 'info' },
    ],
    config: { files: 1, servers: 2, wrapped: 1, unwrapped: 0, skipped: 1, problems: 0 },
    fixtureId: FIXTURE_ID,
    verification: {
      ok: true,
      failureCode: null,
      flags: {
        catalogDiffOnlySluiceTools: true,
        echoUnchanged: true,
        pagingComplete: true,
        searchMatched: true,
        redactionOk: true,
        metricsReconciled: true,
      },
      numbers: {
        directBytes: 52_000,
        initialProxiedBytes: 700,
        savedBytes: 51_300,
        retrievedBytes: 9_000,
        catalogOverheadBytes: 735,
        pagesFetched: 27,
      },
    },
  };

  it('builds the allowlisted sluice.doctor/v1 shape', () => {
    const report = buildDoctorReport(input);
    expect(report.schema).toBe(DOCTOR_REPORT_SCHEMA);
    expect(report.versions.sluice).toBe('0.0.0-test');
    expect(report.checks).toHaveLength(2);
    expect(report.config).toEqual({ files: 1, servers: 2, wrapped: 1, unwrapped: 0, skipped: 1, problems: 0 });
    expect(report.fixture).toEqual({ id: FIXTURE_ID });
    expect(report.verification?.ok).toBe(true);
    expect(report.verification?.retrievedBytes).toBe(9_000);
    // Only the allowlisted keys appear; unknown inputs cannot smuggle extra fields.
    const verificationKeys = Object.keys(report.verification!).sort();
    expect(verificationKeys).toEqual(
      [
        'catalogDiffOnlySluiceTools',
        'catalogOverheadBytes',
        'cleanup',
        'directBytes',
        'echoUnchanged',
        'failureCode',
        'initialProxiedBytes',
        'metricsReconciled',
        'ok',
        'pagingComplete',
        'pagesFetched',
        'redactionOk',
        'retrievedBytes',
        'savedBytes',
        'searchMatched',
      ].sort(),
    );
  });

  it('proves the allowlist: extra runtime input fields cannot smuggle into the report', () => {
    const hostile = {
      ...input,
      // Runtime-only extra field the interface never declares; the constructor must drop it.
      secretPath: '/home/user/secret-path',
      rawBody: 'leak-attempt@example.test',
    } as ReportInput;
    const report = buildDoctorReport(hostile);
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('/home/user');
    expect(serialized).not.toContain('leak-attempt');
    // Only the allowlisted top-level keys exist.
    expect(Object.keys(report).sort()).toEqual(
      ['checks', 'config', 'fixture', 'platform', 'schema', 'timestamp', 'verification', 'versions'].sort(),
    );
  });

  it('drops hostile extra fields and values from a nested config summary', () => {
    const hostileConfig = {
      ...input,
      config: {
        files: 1,
        servers: 2,
        wrapped: 1,
        unwrapped: 0,
        skipped: 1,
        problems: 0,
        // Hostile extras on the nested object: none may reach the report.
        secretEnv: 'sk-config-secret-555',
        absolutePath: 'C:/Users/someone/.mcp.json',
        nested: { deep: 'leak@example.test' },
      },
    } as ReportInput;
    const report = buildDoctorReport(hostileConfig);
    // Exactly the six allowlisted scalars, nothing else.
    expect(report.config).toEqual({ files: 1, servers: 2, wrapped: 1, unwrapped: 0, skipped: 1, problems: 0 });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('sk-config-secret-555');
    expect(serialized).not.toContain('someone');
    expect(serialized).not.toContain('leak@example.test');

    // Hostile non-scalar or negative counts collapse to 0 instead of erroring or echoing.
    const weirdCounts = {
      ...input,
      config: { files: -5, servers: 'many', wrapped: Number.NaN, skipped: { value: 3 } },
    } as unknown as ReportInput;
    expect(buildDoctorReport(weirdCounts).config).toEqual({
      files: 0,
      servers: 0,
      wrapped: 0,
      unwrapped: 0,
      skipped: 0,
      problems: 0,
    });

    // Hostile failure codes and check statuses cannot smuggle arbitrary text.
    const badCodes = {
      ...input,
      checks: [
        { code: 'fts5', status: 'pass' },
        { code: '/home/user/leak', status: 'pass' },
        { code: 'fts5', status: 'catastrophe' as const },
      ],
      verification: {
        ...input.verification!,
        ok: false,
        failureCode: 'x /home/user/leak',
      },
    } as unknown as ReportInput;
    const badReport = buildDoctorReport(badCodes);
    expect(badReport.checks.map((check) => [check.code, check.status])).toEqual([
      ['fts5', 'pass'],
      ['unknown', 'pass'],
      ['fts5', 'info'],
    ]);
    expect(badReport.verification?.failureCode).toBe('unknown');
    expect(JSON.stringify(badReport)).not.toContain('/home/user');
  });

  it('round-trips every boolean and number through the allowlist', () => {
    const report = buildDoctorReport({
      ...input,
      verification: {
        ok: false,
        failureCode: 'redaction-failed',
        flags: {
          catalogDiffOnlySluiceTools: true,
          echoUnchanged: true,
          pagingComplete: false,
          searchMatched: false,
          redactionOk: false,
          metricsReconciled: false,
        },
      },
    });
    expect(report.verification?.ok).toBe(false);
    expect(report.verification?.failureCode).toBe('redaction-failed');
    expect(report.verification?.pagingComplete).toBe(false);
    expect(report.verification?.directBytes).toBe(0);
  });

  it('refuses to overwrite an existing report file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'report-'));
    tempDirs.push(dir);
    const path = join(dir, 'report.json');
    writeFileSync(path, 'existing', 'utf8');
    expect(() => writeReportFile(buildDoctorReport(input), path)).toThrowError(/already exists/);
  });

  it('writes a new report file with exclusive creation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'report-'));
    tempDirs.push(dir);
    const path = join(dir, 'new-report.json');
    writeReportFile(buildDoctorReport(input), path);
    expect(existsSync(path)).toBe(true);
    const written = JSON.parse(readFileSync(path, 'utf8')) as { schema: string };
    expect(written.schema).toBe(DOCTOR_REPORT_SCHEMA);
  });
});
