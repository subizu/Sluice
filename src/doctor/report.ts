import { existsSync, openSync, writeSync, closeSync } from 'node:fs';
import process from 'node:process';

/**
 * The sanitized doctor report (`sluice.doctor/v1`). Built exclusively through the
 * allowlisted constructor below — never by serializing internal errors or regex-scrubbing
 * arbitrary text. Permitted content: schema and timestamp, versions, platform/arch,
 * stable check codes and statuses, aggregate config counts, the fixture id, verification
 * booleans, and exact efficacy byte counts.
 *
 * Excluded by construction: absolute paths, usernames, backup paths, server names,
 * upstream commands, environment values, configuration contents, response bodies and
 * previews, spill ids, child stderr, arbitrary error messages, and real user DB statistics.
 */

export const DOCTOR_REPORT_SCHEMA = 'sluice.doctor/v1' as const;

export interface DoctorReport {
  readonly schema: typeof DOCTOR_REPORT_SCHEMA;
  readonly timestamp: string;
  readonly versions: { readonly node: string; readonly sluice: string };
  readonly platform: { readonly os: string; readonly arch: string };
  readonly checks: readonly { readonly code: string; readonly status: 'pass' | 'fail' | 'info' }[];
  readonly config:
    | {
        readonly files: number;
        readonly servers: number;
        readonly wrapped: number;
        readonly unwrapped: number;
        readonly skipped: number;
        readonly problems: number;
      }
    | null;
  readonly fixture: { readonly id: string } | null;
  readonly verification:
    | {
        readonly ok: boolean;
        readonly failureCode: string | null;
        readonly cleanup: 'ok' | 'failed';
        readonly catalogDiffOnlySluiceTools: boolean;
        readonly echoUnchanged: boolean;
        readonly pagingComplete: boolean;
        readonly searchMatched: boolean;
        readonly redactionOk: boolean;
        readonly metricsReconciled: boolean;
        readonly directBytes: number;
        readonly initialProxiedBytes: number;
        readonly savedBytes: number;
        readonly retrievedBytes: number;
        readonly catalogOverheadBytes: number;
        readonly pagesFetched: number;
      }
    | null;
}

export interface ReportInput {
  readonly sluiceVersion: string;
  readonly checks: readonly { code: string; status: 'pass' | 'fail' | 'info' }[];
  readonly config: {
    files: number;
    servers: number;
    wrapped: number;
    unwrapped: number;
    skipped: number;
    problems: number;
  } | null;
  readonly fixtureId: string | null;
  readonly verification: {
    readonly ok: boolean;
    readonly failureCode: string | null;
    readonly cleanup?: 'ok' | 'failed' | undefined;
    readonly flags?: {
      catalogDiffOnlySluiceTools: boolean;
      echoUnchanged: boolean;
      pagingComplete: boolean;
      searchMatched: boolean;
      redactionOk: boolean;
      metricsReconciled: boolean;
    };
    readonly numbers?: {
      directBytes: number;
      initialProxiedBytes: number;
      savedBytes: number;
      retrievedBytes: number;
      catalogOverheadBytes: number;
      pagesFetched: number;
    };
  } | null;
}

export function buildDoctorReport(input: ReportInput): DoctorReport {
  const verification =
    input.verification === null
      ? null
      : {
          ok: input.verification.ok === true,
          failureCode: input.verification.failureCode === null ? null : safeToken(input.verification.failureCode),
          cleanup: input.verification.cleanup === 'failed' ? ('failed' as const) : ('ok' as const),
          catalogDiffOnlySluiceTools: input.verification.flags?.catalogDiffOnlySluiceTools === true,
          echoUnchanged: input.verification.flags?.echoUnchanged === true,
          pagingComplete: input.verification.flags?.pagingComplete === true,
          searchMatched: input.verification.flags?.searchMatched === true,
          redactionOk: input.verification.flags?.redactionOk === true,
          metricsReconciled: input.verification.flags?.metricsReconciled === true,
          directBytes: safeCount(input.verification.numbers?.directBytes),
          initialProxiedBytes: safeCount(input.verification.numbers?.initialProxiedBytes),
          savedBytes: safeCount(input.verification.numbers?.savedBytes),
          // Reported separately from delivered bytes: retrieval overhead is never hidden
          // inside savings, and no token-saving claim is made anywhere.
          retrievedBytes: safeCount(input.verification.numbers?.retrievedBytes),
          catalogOverheadBytes: safeCount(input.verification.numbers?.catalogOverheadBytes),
          pagesFetched: safeCount(input.verification.numbers?.pagesFetched),
        };
  return {
    schema: DOCTOR_REPORT_SCHEMA,
    timestamp: new Date().toISOString(),
    versions: { node: process.version, sluice: String(input.sluiceVersion) },
    platform: { os: process.platform, arch: process.arch },
    checks: input.checks.map((check) => ({
      code: safeToken(check.code),
      status: check.status === 'pass' || check.status === 'fail' ? check.status : 'info',
    })),
    // Explicit scalar allowlist, never a spread of the input object: hostile extra
    // properties or values on a nested config summary cannot reach the report.
    config:
      input.config === null
        ? null
        : {
            files: safeCount(input.config.files),
            servers: safeCount(input.config.servers),
            wrapped: safeCount(input.config.wrapped),
            unwrapped: safeCount(input.config.unwrapped),
            skipped: safeCount(input.config.skipped),
            problems: safeCount(input.config.problems),
          },
    fixture: input.fixtureId === null ? null : { id: safeToken(input.fixtureId) },
    verification,
  };
}

/** Only stable, short, path-free tokens may appear as codes and ids. */
function safeToken(value: unknown): string {
  const text = String(value ?? '');
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(text) ? text : 'unknown';
}

/** Only finite non-negative integers pass; anything hostile collapses to 0. */
function safeCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/** Creates a new report file; an existing path is never silently overwritten. */
export function writeReportFile(report: DoctorReport, path: string): void {
  if (existsSync(path)) {
    throw new Error('A report file already exists at that path; move it or choose another name.');
  }
  const fd = openSync(path, 'wx');
  try {
    writeSync(fd, `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    closeSync(fd);
  }
}
