#!/usr/bin/env node
/**
 * `sluice` command-line entry point.
 *
 * Day 1 scope: `sluice wrap -- <command>`, a transparent stdio proxy that sits between an
 * MCP client and an MCP server. Later days add interception of tool responses here.
 */
import process from 'node:process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import type { ServerType } from '@hono/node-server';
import spawn from 'cross-spawn';
import pkg from '../../package.json' with { type: 'json' };
import { createHttpApi } from './httpApi.js';
import { loadConfig, UsageError } from './configLoader.js';
import { runDoctorCommand } from './doctorCommand.js';
import { runInitCommand } from './initCommand.js';
import { createProxy } from './mcpProxy.js';
import type { BidirectionalHook } from './mcpProxy.js';
import type { SluiceConfig } from '../core/config.js';
import { Pipeline } from '../core/pipeline.js';
import { DEFAULT_MAX_RESPONSE_BYTES } from '../core/pipeline.js';
import { Projector } from '../core/projector.js';
import { Redactor } from '../core/redactor.js';
import { SpillStore } from '../core/spillStore.js';

const LOG_PREFIX = '[sluice]';

/** Grace period after closing the upstream's stdin before escalating to SIGTERM. */
const SHUTDOWN_GRACE_MS = 2_000;
/** Upper bound on waiting for buffered output to reach the client before exiting. */
const FLUSH_TIMEOUT_MS = 2_000;

const USAGE = `Usage:
  sluice wrap [--env KEY=VALUE]... [--config PATH] [--db PATH] [--max-bytes N] [--http-port N] -- <command> [args...]
  sluice init [--config PATH] [--client generic|opencode] [--server NAME]...
              [--launcher npx|global] [--apply] [--backup-dir PATH]
  sluice init --rollback BACKUP_ID
  sluice doctor [--verify] [--json] [--report PATH]
  sluice stats [--db PATH] [--json]
  sluice inspect <spill-id> [--db PATH] [--page N] [--size N]
  sluice --help | --version

Commands:
  wrap     Run an MCP server behind the Sluice proxy, relaying stdio in both directions.
  init     Wrap a server entry inside one client configuration file (dry run by default,
           backup-protected with --apply, restorable with --rollback).
  doctor   Diagnose the local setup; --verify proves shaping, retrieval, search and
           redaction using only the packaged synthetic fixture.
  stats    Show spill-store and redaction counters. Reads the same database as the proxy.
  inspect  Show one stored spill and a page of its text (already masked).

Options:
  --env KEY=VALUE   Set an environment variable for the wrapped command (repeatable).
  --config PATH     Sluice YAML configuration (see sluice.example.yaml). CLI flags override it.
  --db PATH         SQLite file for spilled tool responses.
                    Default: <home>/.sluice/spills.db
  --max-bytes N     Spill tool responses larger than this many bytes. Default: ${DEFAULT_MAX_RESPONSE_BYTES}.
  --http-port N     Serve a local read-only REST API (/health, /metrics, /spills/:id) on 127.0.0.1.
  -h, --help        Show this help.
  -V, --version     Show the Sluice version.
`;

export { loadConfig, UsageError };

export interface UpstreamCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

export interface WrapConfig extends UpstreamCommand {
  /** Sluice YAML configuration to load. */
  readonly configPath?: string;
  /** Spill store location. The default is used when omitted. */
  readonly dbPath?: string;
  readonly maxResponseBytes?: number;
  /** Local REST API port on 127.0.0.1, when requested. */
  readonly httpPort?: number;
}

/**
 * Parses the arguments after `wrap`. The wrapped command is everything following `--`
 * (or everything, when the first argument is not an option).
 *
 * @throws {UsageError} When no command is given or an option is malformed.
 */
export function parseWrapArgs(argv: readonly string[]): WrapConfig {
  const separator = argv.indexOf('--');
  let optionPart: readonly string[];
  let commandPart: readonly string[];
  if (separator !== -1) {
    optionPart = argv.slice(0, separator);
    commandPart = argv.slice(separator + 1);
  } else if (argv.length > 0 && !argv[0]!.startsWith('-')) {
    optionPart = [];
    commandPart = argv;
  } else {
    optionPart = argv;
    commandPart = [];
  }

  const env: Record<string, string> = {};
  let configPath: string | undefined;
  let dbPath: string | undefined;
  let maxResponseBytes: number | undefined;
  let httpPort: number | undefined;
  for (let i = 0; i < optionPart.length; i += 1) {
    const option = optionPart[i]!;
    const value = optionPart[i + 1];
    if (option === '--env') {
      const equals = value?.indexOf('=') ?? -1;
      if (equals <= 0) {
        throw new UsageError(`--env expects KEY=VALUE, received "${value ?? ''}".`);
      }
      env[value!.slice(0, equals)] = value!.slice(equals + 1);
    } else if (option === '--config') {
      if (!value) {
        throw new UsageError('--config expects a file path.');
      }
      configPath = value;
    } else if (option === '--db') {
      if (!value) {
        throw new UsageError('--db expects a file path.');
      }
      dbPath = value;
    } else if (option === '--max-bytes') {
      if (!value || !/^\d+$/.test(value) || Number(value) < 1) {
        throw new UsageError(`--max-bytes expects a positive whole number, received "${value ?? ''}".`);
      }
      maxResponseBytes = Number(value);
    } else if (option === '--http-port') {
      if (!value || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65_535) {
        throw new UsageError(`--http-port expects a port number (1-65535), received "${value ?? ''}".`);
      }
      httpPort = Number(value);
    } else {
      throw new UsageError(`Unknown option "${option}". ${USAGE}`);
    }
    i += 1;
  }

  if (commandPart.length === 0) {
    throw new UsageError(`No command to wrap.\n\n${USAGE}`);
  }
  return {
    command: commandPart[0]!,
    args: commandPart.slice(1),
    env,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    ...(httpPort !== undefined ? { httpPort } : {}),
  };
}

function log(message: string): void {
  process.stderr.write(`${LOG_PREFIX} ${message}\n`);
}

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** Resolves once everything written to `stream` has been flushed, or the timeout passes. */
async function flush(stream: NodeJS.WriteStream): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve) => {
      stream.write('', () => resolve());
    }),
    delay(FLUSH_TIMEOUT_MS),
  ]);
}

const SIGNAL_EXIT_CODES: Readonly<Record<string, number>> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};

/**
 * Runs `upstream` as a child process and relays stdin/stdout between it and this process.
 * Resolves only when the process is about to exit; the caller supplies the exit code.
 *
 * Nothing but JSON-RPC traffic is ever written to stdout. Diagnostics go to stderr, and the
 * upstream's stderr is inherited so server logs reach the MCP client unchanged.
 *
 * When the spill store can be opened, tool responses are projected, redacted and budgeted
 * before they reach the client (see the Pipeline). When it cannot be opened, the proxy degrades
 * to a pure pass-through and says so on stderr once.
 */
async function runWrap(upstream: WrapConfig, config: SluiceConfig): Promise<number> {
  const child = spawn(upstream.command, [...upstream.args], {
    env: { ...process.env, ...upstream.env },
    stdio: ['pipe', 'pipe', 'inherit'],
    shell: false,
    windowsHide: process.platform === 'win32',
  });

  const childStdin = child.stdin;
  const childStdout = child.stdout;
  if (!childStdin || !childStdout) {
    throw new Error('Failed to open stdio pipes to the upstream process.');
  }

  const dbPath = upstream.dbPath ?? join(homedir(), '.sluice', 'spills.db');
  let store: SpillStore | undefined;
  let hook: BidirectionalHook | undefined;
  try {
    store = new SpillStore({
      dbPath,
      ...(config.pageChars !== undefined ? { pageChars: config.pageChars } : {}),
      ...(config.ttlHours !== undefined ? { ttlMs: config.ttlHours * 3_600_000 } : {}),
    });
    // The redactor exists when the global setting is on, or when any per-tool override
    // turns masking on for a specific tool while the global default is off.
    const needsRedactor =
      config.redactionEnabled || Object.values(config.redactionTools).some(Boolean);
    const redactionFor = (toolName: string): boolean =>
      config.redactionTools[toolName] ?? config.redactionEnabled;
    const pipeline = new Pipeline({
      store,
      // A CLI flag beats the config file; both beat the built-in default.
      maxResponseBytes: upstream.maxResponseBytes ?? config.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      ...(needsRedactor ? { redactor: new Redactor(), redactionFilter: redactionFor } : {}),
      ...(Object.keys(config.projection).length > 0 ? { projector: new Projector(config.projection) } : {}),
    });
    hook = pipeline.handle;
    store.startSweeper();
  } catch (error) {
    log(
      `Spilling disabled: could not open the spill store at "${dbPath}": ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Local read-only API, on request. Loopback only: remote exposure is Phase-2 gateway work.
  let httpServer: ServerType | undefined;
  if (store && upstream.httpPort !== undefined) {
    try {
      const api = createHttpApi({ store, version: pkg.version });
      httpServer = serve({ fetch: api.fetch, hostname: '127.0.0.1', port: upstream.httpPort }, (info) => {
        log(`http api listening on http://127.0.0.1:${info.port}`);
      });
    } catch (error) {
      log(
        `http api disabled: could not listen on port ${upstream.httpPort}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let shuttingDown = false;
  let interruptedBy: string | undefined;

  const shutdown = (): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    // Close the upstream's stdin so a well-behaved server exits on EOF. This also reaches
    // servers launched through a shim such as npx, because EOF travels down the pipe.
    child.stdin?.end();
    // Same escalation as the MCP SDK's stdio client: EOF, then SIGTERM, then SIGKILL.
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
      }
    }, SHUTDOWN_GRACE_MS).unref();
    setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }, SHUTDOWN_GRACE_MS * 2).unref();
  };

  const onError = (error: unknown): void => {
    log(`Relay error: ${error instanceof Error ? error.message : String(error)}`);
  };

  const { toClient } = createProxy({
    downstream: { source: process.stdin, sink: process.stdout },
    upstream: { source: childStdout, sink: childStdin },
    // process.stdout cannot be ended safely on every platform; the process exit below closes it.
    endDownstreamSink: false,
    ...(hook !== undefined ? { hook } : {}),
    onError,
  });

  process.stdin.once('end', shutdown);
  process.stdin.once('error', (error: unknown) => {
    log(`stdin error: ${error instanceof Error ? error.message : String(error)}`);
    shutdown();
  });
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      interruptedBy = signal;
      shutdown();
    });
  }

  return new Promise<number>((resolve) => {
    // ENOENT and other spawn failures are reported here; stdout stays clean for JSON-RPC.
    child.once('error', (error) => {
      log(`Could not start "${upstream.command}": ${error.message}`);
      shuttingDown = true;
      httpServer?.close();
      store?.close();
      resolve(1);
    });

    child.once('close', (code, signal) => {
      void (async () => {
        // "close" fires once the upstream's stdio has drained; wait for our own relay of it.
        await Promise.race([toClient.finished, delay(FLUSH_TIMEOUT_MS)]);
        await flush(process.stdout);
        httpServer?.close();
        store?.close();
        if (interruptedBy) {
          resolve(SIGNAL_EXIT_CODES[interruptedBy] ?? 1);
        } else if (code !== null) {
          resolve(code);
        } else {
          resolve(signal ? 1 : 0);
        }
      })();
    });
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;

  switch (command) {
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      process.stderr.write(USAGE);
      return command === undefined ? 2 : 0;
    case '-V':
    case '--version':
      process.stdout.write(`${pkg.version}\n`);
      return 0;
    case 'wrap':
    case 'stats':
    case 'inspect':
    case 'init':
    case 'doctor':
      break;
    default:
      process.stderr.write(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }

  if (command === 'init') {
    return runInitCommand(rest);
  }
  if (command === 'doctor') {
    return runDoctorCommand(rest);
  }
  if (command === 'stats') {
    return runStats(rest);
  }
  if (command === 'inspect') {
    return runInspect(rest);
  }

  let upstream: WrapConfig;
  try {
    upstream = parseWrapArgs(rest);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  let config: SluiceConfig;
  try {
    config = loadConfig(upstream.configPath);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  return runWrap(upstream, config);
}

interface StoreCommandOptions {
  readonly dbPath?: string;
}

/** Parses the shared `--db` option for `stats` and `inspect`. */
function parseDbOption(argv: readonly string[]): StoreCommandOptions {
  let dbPath: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i]!;
    if (option === '--db') {
      const value = argv[i + 1];
      if (!value) {
        throw new UsageError('--db expects a file path.');
      }
      dbPath = value;
      i += 1;
    } else if (option.startsWith('--db=')) {
      dbPath = option.slice('--db='.length);
    } else {
      throw new UsageError(`Unknown option "${option}".`);
    }
  }
  return { ...(dbPath !== undefined ? { dbPath } : {}) };
}

/** Opens the spill store for a read command, or reports the failure and returns null. */
function openStoreForRead(dbPath: string | undefined): SpillStore | null {
  const resolvedPath = dbPath ?? join(homedir(), '.sluice', 'spills.db');
  try {
    return new SpillStore({ dbPath: resolvedPath });
  } catch (error) {
    process.stderr.write(
      `[sluice] Could not open the spill store at "${resolvedPath}": ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return null;
  }
}

function printStoreStats(store: SpillStore): string {
  const stats = store.stats();
  const metrics = store.metrics();
  const savedBytes = (metrics.bytes_seen ?? 0) - (metrics.bytes_delivered ?? 0);
  const lines: string[] = [];
  lines.push(`Live spills: ${stats.spillCount} (${stats.charCount} chars)`);
  for (const tool of stats.byTool) {
    lines.push(`  ${tool.tool}: ${tool.count} spills, ${tool.charCount} chars`);
  }
  lines.push(`Responses seen: ${metrics.responses_seen ?? 0}`);
  lines.push(`Responses rewritten: ${metrics.responses_rewritten ?? 0}`);
  lines.push(`Responses spilled: ${metrics.responses_spilled ?? 0}`);
  lines.push(`Bytes seen: ${metrics.bytes_seen ?? 0}`);
  lines.push(`Bytes delivered to the model: ${metrics.bytes_delivered ?? 0}`);
  lines.push(`Bytes kept out of context: ${savedBytes}`);
  for (const [key, value] of Object.entries(metrics)) {
    if (key.startsWith('redacted_')) {
      lines.push(`Redacted ${key.slice('redacted_'.length)}: ${value}`);
    }
  }
  return lines.join('\n');
}

/** `sluice stats [--db PATH] [--json]` */
function runStats(argv: readonly string[]): number {
  let json = false;
  const flags = argv.filter((option) => {
    if (option === '--json') {
      json = true;
      return false;
    }
    return true;
  });
  const { dbPath } = parseDbOption(flags);
  const store = openStoreForRead(dbPath);
  if (!store) {
    return 1;
  }
  try {
    if (json) {
      const metrics = store.metrics();
      process.stdout.write(
        `${JSON.stringify({
          dbPath: dbPath ?? join(homedir(), '.sluice', 'spills.db'),
          store: store.stats(),
          metrics,
          savedBytes: (metrics.bytes_seen ?? 0) - (metrics.bytes_delivered ?? 0),
        })}\n`,
      );
    } else {
      const resolvedPath = dbPath ?? join(homedir(), '.sluice', 'spills.db');
      process.stdout.write(`Sluice spill store: ${resolvedPath}\n${printStoreStats(store)}\n`);
    }
  } finally {
    store.close();
  }
  return 0;
}

/** `sluice inspect <spill-id> [--db PATH] [--page N] [--size N]` */
function runInspect(argv: readonly string[]): number {
  let id: string | undefined;
  let page = 1;
  let size: number | undefined;
  const plain: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const option = argv[i]!;
    if (option === '--db') {
      const value = argv[i + 1];
      if (!value) {
        throw new UsageError('--db expects a file path.');
      }
      plain.push(option, value);
      i += 1;
      continue;
    }
    if (option === '--page' || option === '--size') {
      const value = argv[i + 1];
      if (!value || !/^\d+$/.test(value) || Number(value) < 1) {
        throw new UsageError(`${option} expects a positive whole number, received "${value ?? ''}".`);
      }
      if (option === '--page') {
        page = Number(value);
      } else {
        size = Number(value);
      }
      i += 1;
      continue;
    }
    if (option === '--' || id !== undefined) {
      throw new UsageError(`Unexpected argument "${option}".`);
    }
    id = option;
  }
  if (id === undefined) {
    throw new UsageError('inspect needs a spill id, for example: sluice inspect s7');
  }
  const { dbPath } = parseDbOption(plain);
  const store = openStoreForRead(dbPath);
  if (!store) {
    return 1;
  }
  try {
    const summary = store.summary(id);
    if (!summary) {
      process.stderr.write(`[sluice] No spill "${id}", or it has expired.\n`);
      return 1;
    }
    const storedAt = new Date(summary.createdAtMs).toISOString();
    const expiresAt = new Date(summary.expiresAtMs).toISOString();
    const requested = store.fetchPage(id, page, size);
    if (!requested) {
      process.stderr.write(`[sluice] No page ${page} in spill "${id}".\n`);
      return 1;
    }
    process.stdout.write(
      [
        `Spill ${summary.id} (tool ${summary.toolName})`,
        `Stored ${storedAt}, expires ${expiresAt}`,
        `${summary.charCount} chars, ${summary.pageCount} pages of ${summary.pageChars}`,
        '',
        `--- page ${requested.page} of ${requested.pageCount} (${requested.charCount} chars) ---`,
        requested.text,
        '',
      ].join('\n'),
    );
  } finally {
    store.close();
  }
  return 0;
}

/**
 * Direct-run detection. On POSIX, a globally installed `bin/sluice` is a symlink: Node
 * resolves this module to its real target while `process.argv[1]` can retain the symlink
 * path. Both sides are therefore compared by REAL path, falling back to the lexical
 * resolved path only when a real path cannot be resolved. Windows compares
 * case-insensitively (its paths are case-insensitive and the bin shim may spell the
 * target differently); direct source runs keep working unchanged.
 */
export function isSameEntryPath(candidate: string, modulePath: string): boolean {
  const realCandidate = realPathWithFallback(candidate);
  const realModule = realPathWithFallback(modulePath);
  return process.platform === 'win32'
    ? realCandidate.toLowerCase() === realModule.toLowerCase()
    : realCandidate === realModule;
}

function realPathWithFallback(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  isSameEntryPath(process.argv[1], fileURLToPath(import.meta.url));

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((error: unknown) => {
      log(`Fatal: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      process.exit(1);
    });
}
