import { existsSync, readFileSync } from 'node:fs';
import { cwd } from 'node:process';
import { resolve } from 'node:path';
import {
  discoverClientConfigs,
  displayPath,
  inferClientKindFromFileName,
  normalizeClientKind,
  planGenericMcp,
  planOpencode,
  resolveConfigPath,
  SKIP_REASON_PHRASES,
} from '../clients/clientConfigs.js';
import type { ClientKind, ServerPlanEntry } from '../clients/clientConfigs.js';
import { loadConfig } from '../adapters/configLoader.js';
import {
  applyTransaction,
  defaultBackupRoot,
  isValidBackupId,
  rollbackTransaction,
  TransactionError,
} from '../core/configTransactions.js';

/**
 * `sluice init` — wrap a server entry inside one explicitly selected client
 * configuration file, with a safe dry-run (default), backup-protected apply, and
 * rollback. Never mutates anything unless `--apply` is passed and a config path is
 * explicit. Never prints environment values, raw configuration, or username paths.
 */

export interface InitOptions {
  readonly configPath?: string | undefined;
  readonly client?: ClientKind | undefined;
  readonly servers: readonly string[];
  readonly launcher: 'npx' | 'global';
  readonly sluiceConfigPath?: string | undefined;
  readonly apply: boolean;
  readonly backupDir?: string | undefined;
  readonly rollback?: string | undefined;
}

export class InitUsageError extends Error {}

const INIT_USAGE = `Usage:
  sluice init [--config PATH] [--client generic|opencode] [--server NAME]...
              [--launcher npx|global] [--sluice-config PATH] [--apply] [--backup-dir PATH]
  sluice init --rollback BACKUP_ID [--backup-dir PATH]

Default is a dry run: nothing is written. --apply is required to change a file,
and apply always requires an explicit --config path and at least one --server
(apply never wraps every entry implicitly; the dry run previews all of them).
Clients supported: generic .mcp.json (mcpServers) and OpenCode V2 (mcp.servers,
type "local", command array). VS Code and the older OpenCode shape are not
supported in this phase.`;

export function parseInitArgs(argv: readonly string[]): InitOptions {
  let configPath: string | undefined;
  let client: ClientKind | undefined;
  const servers: string[] = [];
  let launcher: 'npx' | 'global' = 'npx';
  let sluiceConfigPath: string | undefined;
  let apply = false;
  let backupDir: string | undefined;
  let rollback: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i]!;
    const value = argv[i + 1];
    if (option === '--config') {
      if (!value) throw new InitUsageError('--config expects a file path.');
      configPath = value;
      i += 1;
    } else if (option === '--client') {
      const normalized = value !== undefined ? normalizeClientKind(value) : undefined;
      if (normalized === undefined) {
        throw new InitUsageError(`--client expects "generic" or "opencode", received "${value ?? ''}".`);
      }
      client = normalized;
      i += 1;
    } else if (option === '--server') {
      if (!value) throw new InitUsageError('--server expects a server entry name.');
      servers.push(value);
      i += 1;
    } else if (option === '--launcher') {
      if (value !== 'npx' && value !== 'global') {
        throw new InitUsageError(`--launcher expects "npx" or "global", received "${value ?? ''}".`);
      }
      launcher = value;
      i += 1;
    } else if (option === '--sluice-config') {
      if (!value) throw new InitUsageError('--sluice-config expects a file path.');
      sluiceConfigPath = value;
      i += 1;
    } else if (option === '--apply') {
      apply = true;
    } else if (option === '--backup-dir') {
      if (!value) throw new InitUsageError('--backup-dir expects a directory path.');
      backupDir = value;
      i += 1;
    } else if (option === '--rollback') {
      if (!value) throw new InitUsageError('--rollback expects a backup id.');
      rollback = value;
      i += 1;
    } else {
      throw new InitUsageError(`Unknown option "${option}".\n\n${INIT_USAGE}`);
    }
  }

  if (rollback !== undefined && (configPath !== undefined || client !== undefined || servers.length > 0 || apply)) {
    throw new InitUsageError('--rollback cannot be combined with other options.');
  }

  return {
    ...(configPath !== undefined ? { configPath } : {}),
    ...(client !== undefined ? { client } : {}),
    servers,
    launcher,
    ...(sluiceConfigPath !== undefined ? { sluiceConfigPath } : {}),
    apply,
    ...(backupDir !== undefined ? { backupDir } : {}),
    ...(rollback !== undefined ? { rollback } : {}),
  };
}

/** Entry point wired from cli.ts. Returns the process exit code. */
export async function runInitCommand(argv: readonly string[]): Promise<number> {
  let options: InitOptions;
  try {
    options = parseInitArgs(argv);
  } catch (error) {
    if (error instanceof InitUsageError) {
      writeErr(error.message);
      return 2;
    }
    throw error;
  }
  try {
    return await runInit(options);
  } catch (error) {
    if (error instanceof InitUsageError) {
      writeErr(error.message);
      return 2;
    }
    if (error instanceof TransactionError) {
      writeErr(error.message);
      return error.code === 'invalid-id' || error.code === 'preflight' ? 2 : 1;
    }
    throw error;
  }
}

async function runInit(options: InitOptions): Promise<number> {
  const backupRoot = options.backupDir !== undefined ? resolve(options.backupDir) : defaultBackupRoot();
  const workingDir = cwd();

  // --- rollback mode -------------------------------------------------------
  if (options.rollback !== undefined) {
    if (!isValidBackupId(options.rollback)) {
      writeErr('That is not a valid backup id.');
      return 2;
    }
    const result = await rollbackTransaction(options.rollback, backupRoot);
    writeOut(
      result.restored > 0
        ? `Rollback complete: ${result.restored} file(s) restored from backup ${options.rollback}.`
        : `Nothing to restore: the file already matches its pre-apply content (backup ${options.rollback}).`,
    );
    return 0;
  }

  // --- resolve the configuration file --------------------------------------
  let configPath: string | undefined;
  if (options.configPath !== undefined) {
    configPath = resolveConfigPath(options.configPath, workingDir);
  } else {
    const discovered = discoverClientConfigs(workingDir, (path) => existsSync(path));
    if (discovered.length === 0) {
      writeErr(
        'No client configuration found in the current directory (.mcp.json, opencode.json, opencode.jsonc). ' +
          'Pass one explicitly with --config, or run this from your project directory.',
      );
      return 1;
    }
    if (discovered.length > 1) {
      writeErr(
        `Multiple configurations found in the current directory: ${discovered
          .map((item) => displayPath(item.path))
          .join(', ')}. Choose one with --config.`,
      );
      return 1;
    }
    if (options.apply) {
      writeErr('Apply requires an explicit --config path, even when a configuration was discovered.');
      return 2;
    }
    configPath = discovered[0]!.path;
  }

  // --- resolve the client kind ----------------------------------------------
  const client: ClientKind | undefined =
    options.client ?? inferClientKindFromFileName(configPath);
  if (client === undefined) {
    writeErr(
      `Cannot tell which client this file belongs to. Pass --client generic or --client opencode. (${displayPath(configPath)})`,
    );
    return 2;
  }

  // --- apply never wraps every entry implicitly -----------------------------
  // A dry run with no --server deliberately previews all supported entries; an apply
  // must name what it wraps, so nothing is ever changed by accident.
  if (options.apply && options.servers.length === 0) {
    writeErr(
      'Apply requires at least one --server NAME. Re-run without --apply first to preview every entry, ' +
        'then apply with the entries you want.',
    );
    return 2;
  }

  // --- resolve and validate --sluice-config before any write -----------------
  // Resolved ONCE: the absolute path is both what gets validated and what goes into
  // the generated wrapper, so the client can launch from any working directory.
  const sluiceConfigResolved =
    options.sluiceConfigPath !== undefined ? resolveConfigPath(options.sluiceConfigPath, workingDir) : undefined;
  if (sluiceConfigResolved !== undefined) {
    try {
      loadConfig(sluiceConfigResolved);
    } catch (error) {
      writeErr(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }

  // --- read and plan ---------------------------------------------------------
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch {
    writeErr(`The configuration file does not exist or cannot be read: ${displayPath(configPath)}`);
    return 1;
  }

  const wrapOptions = {
    launcher: options.launcher,
    windows: process.platform === 'win32',
    ...(sluiceConfigResolved !== undefined ? { sluiceConfigPath: sluiceConfigResolved } : {}),
  };
  // No --server on a dry run deliberately previews every supported entry; an empty
  // selection must be treated as "all" here (apply already refuses an empty selection).
  const selected = options.servers.length > 0 ? options.servers : undefined;
  const plan =
    client === 'generic-mcp'
      ? planGenericMcp(text, selected, wrapOptions)
      : planOpencode(text, selected, wrapOptions);

  if (!plan.ok) {
    writeErr(plan.message);
    return plan.code === 'server-not-found' ? 2 : 1;
  }

  // --- dry run ---------------------------------------------------------------
  if (!options.apply) {
    writeOut(`Client: ${plan.client === 'generic-mcp' ? 'generic .mcp.json' : 'OpenCode V2'}`);
    writeOut(`Configuration: ${displayPath(configPath)} (dry run — no file has changed)`);
    writeOut('');
    for (const entry of plan.entries) {
      if (entry.action === 'skip') {
        writeOut(`  ${entry.server}: skipped (${SKIP_REASON_PHRASES[entry.reason ?? 'malformed-entry']})`);
      } else {
        writeOut(`  ${entry.server}: would run`);
        writeOut(`    from: ${entry.originalSummary ?? '(no command)'}`);
        writeOut(`    to:   ${entry.wrappedSummary ?? ''}`);
      }
    }
    writeOut('');
    writeOut('No files were changed. Re-run with --apply to make this change with a backup.');
    return 0;
  }

  // --- apply ------------------------------------------------------------------
  if (plan.updatedText === plan.originalText) {
    writeOut('Nothing to change: every selected entry is already wrapped or skipped.');
    return 0;
  }

  const result = await applyTransaction(
    [{ path: configPath, newText: plan.updatedText, originalText: plan.originalText }],
    backupRoot,
  );
  writeOut(`Applied to ${displayPath(configPath)}.`);
  writeOut(`Backup created: ${result.id}`);
  writeOut(`Roll back any time with: ${result.rollbackCommand}`);
  return 0;
}

function writeOut(line: string): void {
  process.stdout.write(`${line}\n`);
}

function writeErr(line: string): void {
  process.stderr.write(`[sluice] ${line}\n`);
}
