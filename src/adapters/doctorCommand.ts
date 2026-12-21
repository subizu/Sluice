import { resolve } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import { displayPath, normalizeClientKind } from '../clients/clientConfigs.js';
import {
  checkFts5,
  clientKindForPath,
  inspectConfigFile,
  inspectCwdConfigs,
} from '../doctor/checks.js';
import {
  buildDoctorReport,
  writeReportFile,
} from '../doctor/report.js';
import type { ReportInput } from '../doctor/report.js';
import { runVerification, resolveRuntimePaths } from '../doctor/verify.js';

/**
 * `sluice doctor` — static diagnostics by default; `--verify` adds a self-contained
 * synthetic verification through two real subprocess chains (direct vs proxied) and a
 * temporary database. Never launches configured upstreams, never opens the default
 * spill database, never mutates configuration, and creates no report file unless
 * `--report` is explicitly supplied.
 */

export interface DoctorOptions {
  readonly verify: boolean;
  readonly json: boolean;
  readonly reportPath?: string | undefined;
  readonly client?: ReturnType<typeof normalizeClientKind>;
  readonly configPath?: string | undefined;
}

export class DoctorUsageError extends Error {}

const DOCTOR_USAGE = `Usage:
  sluice doctor
  sluice doctor --client opencode --config ./opencode.jsonc
  sluice doctor --verify [--json] [--report PATH]

Default doctor is non-invasive: versions, engine check, and configuration inspection.
--verify uses only the packaged synthetic server and a temporary database.
--report writes a sanitized report to a NEW file and never overwrites an existing one.`;

export function parseDoctorArgs(argv: readonly string[]): DoctorOptions {
  let verify = false;
  let json = false;
  let reportPath: string | undefined;
  let client: ReturnType<typeof normalizeClientKind>;
  let configPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i]!;
    const value = argv[i + 1];
    if (option === '--verify') {
      verify = true;
    } else if (option === '--json') {
      json = true;
    } else if (option === '--report') {
      if (!value) throw new DoctorUsageError('--report expects a new file path.');
      reportPath = value;
      i += 1;
    } else if (option === '--client') {
      const normalized = value !== undefined ? normalizeClientKind(value) : undefined;
      if (normalized === undefined) {
        throw new DoctorUsageError(`--client expects "generic" or "opencode", received "${value ?? ''}".`);
      }
      client = normalized;
      i += 1;
    } else if (option === '--config') {
      if (!value) throw new DoctorUsageError('--config expects a file path.');
      configPath = value;
      i += 1;
    } else {
      throw new DoctorUsageError(`Unknown option "${option}".\n\n${DOCTOR_USAGE}`);
    }
  }
  return {
    verify,
    json,
    ...(reportPath !== undefined ? { reportPath } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
  };
}

/** Entry point wired from cli.ts. Returns the process exit code. */
export async function runDoctorCommand(argv: readonly string[]): Promise<number> {
  let options: DoctorOptions;
  try {
    options = parseDoctorArgs(argv);
  } catch (error) {
    if (error instanceof DoctorUsageError) {
      process.stderr.write(`[sluice] ${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const windows = process.platform === 'win32';
  const checks: { code: string; status: 'pass' | 'fail' | 'info' }[] = [];
  let configSummary: ReportInput['config'] = null;

  // Static checks: engine capability plus optional explicitly named configuration.
  const fts5 = checkFts5();
  checks.push({ code: fts5.code, status: fts5.status });
  if (options.configPath !== undefined) {
    const client = options.client ?? clientKindForPath(options.configPath);
    if (client === undefined) {
      process.stderr.write('[sluice] Cannot tell which client this file is; pass --client generic or --client opencode.\n');
      return 2;
    }
    const inspection = inspectConfigFile(resolve(options.configPath), client, windows);
    checks.push({ code: `config:${inspection.ok ? 'read' : 'problem'}`, status: inspection.ok ? 'info' : 'fail' });
    configSummary = inspection.summary;
    if (!options.json) {
      const shown = displayPath(options.configPath);
      process.stdout.write(
        inspection.ok
          ? `Configuration ${shown}: ${inspection.summary.servers} server entries, ${inspection.summary.wrapped} already wrapped, ${inspection.summary.unwrapped} would be wrapped, ${inspection.summary.skipped} skipped.\n`
          : `Configuration ${shown} could not be inspected (${inspection.message}).\n`,
      );
    }
  } else {
    const summary = inspectCwdConfigs(windows);
    if (summary.files > 0) {
      checks.push({ code: 'config:discovered', status: 'info' });
      if (summary.problems > 0) {
        // Discovery failures are preserved as static failures, never dropped.
        checks.push({ code: 'config:problem', status: 'fail' });
      }
      configSummary = summary;
      if (!options.json) {
        process.stdout.write(
          `Found ${summary.files} configuration file(s) here: ${summary.servers} server entries, ` +
            `${summary.wrapped} already wrapped, ${summary.unwrapped} would be wrapped, ${summary.skipped} skipped` +
            (summary.problems > 0 ? `, ${summary.problems} file problem(s)` : '') +
            '.\n',
        );
      }
    }
  }

  if (!options.json) {
    process.stdout.write(`Sluice ${pkg.version} on Node ${process.version} (${process.platform}/${process.arch}).\n`);
    process.stdout.write(`SQLite FTS5 engine: ${fts5.status === 'pass' ? 'available' : 'NOT AVAILABLE'}.\n`);
  }

  // Verification: synthetic fixture, temporary database, two real subprocess chains.
  if (!options.verify) {
    if (options.reportPath !== undefined) {
      process.stderr.write('[sluice] --report requires --verify in this phase.\n');
      return 2;
    }
    emit(options.json, {
      sluiceVersion: pkg.version,
      checks,
      config: configSummary,
      fixtureId: null,
      verification: null,
    }, options.reportPath);
    return checks.some((check) => check.status === 'fail') ? 1 : 0;
  }

  const { cliPath, fixturePath } = resolveRuntimePaths();

  // While verification runs, SIGINT/SIGTERM trigger the same centralized, idempotent
  // cleanup as success or failure would: clients closed (child trees terminated), then
  // the temporary database directory removed. Exit codes follow the usual convention.
  let wired: (() => Promise<void>) | undefined;
  const onSignal = (signal: NodeJS.Signals): void => {
    const exitCode = signal === 'SIGINT' ? 130 : 143;
    void (wired?.() ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        process.exit(exitCode);
      });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let outcome;
  try {
    outcome = await runVerification(cliPath, fixturePath, {
      onCleanup: (cleanup) => {
        wired = cleanup;
      },
    });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
  checks.push({ code: 'verify', status: outcome.ok ? 'pass' : 'fail' });

  const report = buildDoctorReport({
    sluiceVersion: pkg.version,
    checks,
    config: configSummary,
    fixtureId: outcome.ok ? 'sluice-doctor-fixture/1' : null,
    verification: {
      ok: outcome.ok,
      failureCode: outcome.failureCode ?? null,
      ...(outcome.cleanup !== undefined ? { cleanup: outcome.cleanup } : {}),
      ...(outcome.flags !== undefined ? { flags: outcome.flags } : {}),
      ...(outcome.numbers !== undefined ? { numbers: outcome.numbers } : {}),
    },
  });

  if (!options.json) {
    if (outcome.ok && outcome.numbers !== undefined) {
      const n = outcome.numbers;
      process.stdout.write('Verification: PASS\n');
      process.stdout.write(`  oversized response: ${n.directBytes} bytes direct, ${n.initialProxiedBytes} delivered, ${n.savedBytes} kept out of context.\n`);
      process.stdout.write(`  retrieval: ${n.pagesFetched} pages + 1 whole-page fetch + search = ${n.retrievedBytes} bytes read back (reported separately, not hidden in savings).\n`);
      process.stdout.write(`  catalog: unchanged upstream plus Sluice's two tools (${n.catalogOverheadBytes} bytes per turn).\n`);
      process.stdout.write('  redaction: synthetic canaries masked in delivery and storage. Search hit the unique needle on a mapped page.\n');
    } else {
      process.stdout.write(`Verification: FAIL (${outcome.failureCode ?? 'verify-error'}).\n`);
      process.stdout.write('Run with --json for a shareable sanitized report of what passed and failed.\n');
    }
  }

  const reportJson = JSON.stringify(report);
  if (options.json) {
    process.stdout.write(`${reportJson}\n`);
  }
  if (options.reportPath !== undefined) {
    try {
      writeReportFile(report, resolve(options.reportPath));
      if (!options.json) {
        process.stdout.write(`Report written to ${displayPath(options.reportPath)} (new file).\n`);
      }
    } catch (error) {
      process.stderr.write(`[sluice] ${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }
  // Truthful final status: the command exits 0 only when BOTH the synthetic verification
  // passed AND no static check failed. A passing verification never masks a configuration
  // problem found beforehand.
  const staticFailure = checks.some((check) => check.status === 'fail');
  return outcome.ok && !staticFailure ? 0 : 1;
}

function emit(json: boolean, input: ReportInput, reportPath: string | undefined): void {
  const report = buildDoctorReport(input);
  if (json) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
  }
  if (reportPath !== undefined) {
    try {
      writeReportFile(report, resolve(reportPath));
      process.stdout.write(`Report written to ${displayPath(reportPath)} (new file).\n`);
    } catch (error) {
      process.stderr.write(`[sluice] ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
