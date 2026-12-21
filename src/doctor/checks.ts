import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { cwd } from 'node:process';
import { join } from 'node:path';
import {
  discoverClientConfigs,
  inferClientKindFromFileName,
  planGenericMcp,
  planOpencode,
} from '../clients/clientConfigs.js';
import type { ClientKind } from '../clients/clientConfigs.js';
import { homedir } from 'node:os';

/**
 * Static, non-invasive doctor checks. This module never launches an upstream server,
 * never mutates a configuration, and never opens the default spill database: the FTS5
 * capability check uses an in-memory database, because constructing a file-backed
 * SpillStore would create directories and schema.
 */

export type CheckStatus = 'pass' | 'fail' | 'info';

export interface CheckResult {
  /** Stable code, safe for reports. */
  readonly code: string;
  readonly status: CheckStatus;
  readonly detail?: string;
}

export interface RuntimeInfo {
  readonly nodeVersion: string;
  readonly sluiceVersion: string;
  readonly os: string;
  readonly arch: string;
}

export interface ConfigSummary {
  /** Aggregate counts only; server names and contents never leave the caller's terminal. */
  readonly files: number;
  readonly servers: number;
  /** Entries already wrapped by Sluice. */
  readonly wrapped: number;
  /** Entries eligible but not yet wrapped (what a dry run would change). */
  readonly unwrapped: number;
  /** Entries skipped: remote, malformed, or missing a usable local command. */
  readonly skipped: number;
  /** Files that could not be inspected at all: missing, unreadable, unsupported or unparseable. */
  readonly problems: number;
}

/** An all-zero summary, used for files that could not be inspected. */
function emptySummary(files: number): ConfigSummary {
  return { files, servers: 0, wrapped: 0, unwrapped: 0, skipped: 0, problems: files };
}

/** In-memory SQLite/FTS5 capability check; proves the spill store's engine works here. */
export function checkFts5(): CheckResult {
  try {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
    db.prepare('INSERT INTO probe (rowid, body) VALUES (?, ?)').run(1, 'synthetic capability probe');
    const hit = db
      .prepare("SELECT snippet(probe, 0, '[', ']', ' … ', 8) AS s FROM probe WHERE probe MATCH ?")
      .all('capability');
    db.close();
    if (!Array.isArray(hit) || hit.length === 0) {
      return { code: 'fts5', status: 'fail' };
    }
    return { code: 'fts5', status: 'pass' };
  } catch {
    return { code: 'fts5', status: 'fail' };
  }
}

/** Non-invasive inspection of one explicitly named configuration file. */
export function inspectConfigFile(
  path: string,
  client: ClientKind,
  windows: boolean,
): { ok: boolean; summary: ConfigSummary; message?: string } {
  if (!existsSync(path)) {
    return { ok: false, summary: emptySummary(1), message: 'not found' };
  }
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, summary: emptySummary(1), message: 'unreadable' };
  }
  const plan =
    client === 'generic-mcp'
      ? planGenericMcp(text, undefined, { launcher: 'npx', windows })
      : planOpencode(text, undefined, { launcher: 'npx', windows });
  if (!plan.ok) {
    return { ok: false, summary: emptySummary(1), message: plan.code };
  }
  // Truthful counts: "wrapped" means wrapped by Sluice today (skip reason
  // already-wrapped); "unwrapped" means an apply would change it; "skipped" covers
  // remote and malformed entries. Previously "wrapped" counted the entries that were
  // NOT yet wrapped, which reported 0 right after a successful apply.
  const wrapped = plan.entries.filter((entry) => entry.reason === 'already-wrapped').length;
  const unwrapped = plan.entries.filter((entry) => entry.action === 'wrap').length;
  const skipped = plan.entries.filter(
    (entry) => entry.action === 'skip' && entry.reason !== 'already-wrapped',
  ).length;
  return {
    ok: true,
    summary: { files: 1, servers: plan.entries.length, wrapped, unwrapped, skipped, problems: 0 },
  };
}

/** Aggregated inspection of the current project directory's known configuration files. */
export function inspectCwdConfigs(windows: boolean): ConfigSummary {
  const found = discoverClientConfigs(cwd(), (path) => existsSync(path));
  let servers = 0;
  let wrapped = 0;
  let unwrapped = 0;
  let skipped = 0;
  let problems = 0;
  for (const item of found) {
    const inspection = inspectConfigFile(item.path, item.client, windows);
    // Discovery failures are preserved: a file that cannot be inspected is counted as a
    // problem, never silently dropped from the summary.
    const summary = inspection.ok ? inspection.summary : { ...inspection.summary, problems: 1 };
    servers += summary.servers;
    wrapped += summary.wrapped;
    unwrapped += summary.unwrapped;
    skipped += summary.skipped;
    problems += summary.problems;
  }
  return { files: found.length, servers, wrapped, unwrapped, skipped, problems };
}

/** Resolves the client kind for a doctor --config argument, inferring from the name. */
export function clientKindForPath(path: string): ClientKind | undefined {
  return inferClientKindFromFileName(path);
}

/** The project-directory root used for discovery; homedir is never searched. */
export function discoveryRoot(): string {
  return join(cwd());
}

/** Guard for tests: the home directory is excluded from every discovery path. */
export function isWithinCwd(path: string): boolean {
  const home = homedir().toLowerCase();
  return !path.toLowerCase().startsWith(home);
}
