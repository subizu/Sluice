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
  readonly config: { readonly files: number; readonly servers: number; readonly wrapped: number; readonly skipped: number } | null;
  readonly fixture: { readonly id: string } | null;
  readonly verification:
    | {
        readonly ok: boolean;
        readonly failureCode: string | null;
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
  readonly config: { files: number; servers: number; wrapped: number; skipped: number } | null;
  readonly fixtureId: string | null;
  readonly verification: {
    readonly ok: boolean;
    readonly failureCode: string | null;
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
          failureCode: input.verification.failureCode === null ? null : String(input.verification.failureCode),
          catalogDiffOnlySluiceTools: input.verification.flags?.catalogDiffOnlySluiceTools === true,
          echoUnchanged: input.verification.flags?.echoUnchanged === true,
          pagingComplete: input.verification.flags?.pagingComplete === true,
          searchMatched: input.verification.flags?.searchMatched === true,
          redactionOk: input.verification.flags?.redactionOk === true,
          metricsReconciled: input.verification.flags?.metricsReconciled === true,
          directBytes: input.verification.numbers?.directBytes ?? 0,
          initialProxiedBytes: input.verification.numbers?.initialProxiedBytes ?? 0,
          savedBytes: input.verification.numbers?.savedBytes ?? 0,
          // Reported separately from delivered bytes: retrieval overhead is never hidden
          // inside savings, and no token-saving claim is made anywhere.
          retrievedBytes: input.verification.numbers?.retrievedBytes ?? 0,
          catalogOverheadBytes: input.verification.numbers?.catalogOverheadBytes ?? 0,
          pagesFetched: input.verification.numbers?.pagesFetched ?? 0,
        };
  return {
    schema: DOCTOR_REPORT_SCHEMA,
    timestamp: new Date().toISOString(),
    versions: { node: process.version, sluice: String(input.sluiceVersion) },
    platform: { os: process.platform, arch: process.arch },
    checks: input.checks.map((check) => ({
      code: String(check.code),
      status: check.status,
    })),
    config: input.config === null ? null : { ...input.config },
    fixture: input.fixtureId === null ? null : { id: String(input.fixtureId) },
    verification,
  };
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
