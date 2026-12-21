import { applyEdits, getNodeValue, modify, parseTree } from 'jsonc-parser';
import type { ModificationOptions, Node, ParseError } from 'jsonc-parser';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

/**
 * Pure planning for supported MCP client configuration files. No filesystem or process
 * I/O lives here: callers read the text and pass it in; this module returns a plan with
 * original and updated bytes and never mutates its inputs.
 *
 * Supported in this phase, and nothing else:
 * - `generic-mcp`: a `.mcp.json`-style document with `mcpServers.<name>.command` (string)
 *   plus optional string-array `args`.
 * - `opencode`: OpenCode V2 `mcp.servers.<name>.type = "local"` with one string-array
 *   `command`, in `opencode.json` or `opencode.jsonc`.
 *
 * VS Code's `servers` shape and the older OpenCode `mcp.<name>` shape are explicitly
 * unsupported and reported as such; they are not guessed or half-handled.
 */

export type ClientKind = 'generic-mcp' | 'opencode';

export type SkipReasonCode =
  | 'already-wrapped'
  | 'remote-entry'
  | 'missing-command'
  | 'missing-type'
  | 'malformed-args'
  | 'malformed-entry';

export type PlanFailureCode =
  | 'parse-error'
  | 'duplicate-key'
  | 'unsupported-schema'
  | 'server-not-found';

export interface WrapOptions {
  /** `npx` (default) uses the published package; `global` assumes an installed `sluice`. */
  readonly launcher: 'npx' | 'global';
  readonly windows: boolean;
  /** Optional Sluice configuration passed through as `--config` after `wrap`. */
  readonly sluiceConfigPath?: string | undefined;
}

export interface ServerPlanEntry {
  readonly server: string;
  readonly action: 'wrap' | 'skip';
  readonly reason?: SkipReasonCode;
  /**
   * Sanitized display summary of the original command: the executable token only
   * (home-masked), arguments hidden. Upstream argument values can carry secrets, so
   * they are never carried in plan entries: this is the display surface.
   */
  readonly originalSummary?: string;
  /** Sanitized wrapped-command summary; the upstream executable plus hidden arguments. */
  readonly wrappedSummary?: string;
}

export interface ClientPlan {
  readonly ok: true;
  readonly client: ClientKind;
  readonly originalText: string;
  /** Identical to `originalText` when there is nothing to change (idempotent). */
  readonly updatedText: string;
  readonly entries: readonly ServerPlanEntry[];
}

export interface ClientPlanFailure {
  readonly ok: false;
  readonly code: PlanFailureCode;
  readonly message: string;
}

export type ClientPlanResult = ClientPlan | ClientPlanFailure;

/** Stable, human-readable phrases for skip reasons; safe to print. */
export const SKIP_REASON_PHRASES: Readonly<Record<SkipReasonCode, string>> = {
  'already-wrapped': 'already wrapped by Sluice',
  'remote-entry': 'remote server entry (not a local command)',
  'missing-command': 'no local command to wrap',
  'missing-type': 'entry has no type; only type "local" is supported',
  'malformed-args': 'arguments are not an array of strings',
  'malformed-entry': 'entry is not an object',
};

// ------------------------------------------------------------------ pure planning

export function planGenericMcp(
  text: string,
  selectedServers: readonly string[] | undefined,
  options: WrapOptions,
): ClientPlanResult {
  // A UTF-8 BOM must not shift edit offsets: parse and edit the body, restore the BOM
  // exactly on the way out so the file's byte shape is preserved.
  const { bom, body } = splitBom(text);
  const parsed = parseDocument(body);
  if (!parsed.ok) {
    return parsed;
  }
  const root = getNodeValue(parsed.tree);
  if (!isPlainObject(root) || !isPlainObject(root.mcpServers)) {
    return {
      ok: false,
      code: 'unsupported-schema',
      message:
        'This file does not use the generic "mcpServers" shape. (VS Code uses a different ' +
        '"servers" shape that this phase does not support; wrap those entries by hand or ' +
        'file an issue.)',
    };
  }
  const servers = root.mcpServers as Record<string, unknown>;
  const missing = (selectedServers ?? []).filter((name) => !(name in servers));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'server-not-found',
      message: `Server entry not found: ${missing.join(', ')}. Available: ${Object.keys(servers).join(', ') || '(none)'}.`,
    };
  }
  const names = selectedServers ?? Object.keys(servers);

  const entries: ServerPlanEntry[] = [];
  let updatedText = body;
  const formatting = detectFormatting(body);
  let changed = false;

  for (const name of names) {
    const entry = servers[name];
    const planned = planGenericEntry(entry);
    if ('skip' in planned) {
      entries.push({ server: name, action: 'skip', reason: planned.skip });
      continue;
    }
    const wrapped = wrapTokens(planned.command, options);
    entries.push({
      server: name,
      action: 'wrap',
      originalSummary: displayCommand(planned.command),
      wrappedSummary: summarizeWrapped(wrapped, planned.command),
    });
    const commandEdits = modify(updatedText, ['mcpServers', name, 'command'], wrapped[0]!, formatting);
    updatedText = applyEdits(updatedText, commandEdits);
    const argsEdits = modify(updatedText, ['mcpServers', name, 'args'], wrapped.slice(1), formatting);
    updatedText = applyEdits(updatedText, argsEdits);
    changed = true;
  }

  const reparsed = changed ? parseDocument(updatedText) : undefined;
  if (reparsed !== undefined && !reparsed.ok) {
    // Should be impossible; treated as a plan failure rather than a bad write.
    return reparsed;
  }
  return {
    ok: true,
    client: 'generic-mcp',
    originalText: text,
    updatedText: changed ? bom + updatedText : text,
    entries,
  };
}

export function planOpencode(
  text: string,
  selectedServers: readonly string[] | undefined,
  options: WrapOptions,
): ClientPlanResult {
  // Same BOM handling as the generic planner: edit the body, restore the exact BOM.
  const { bom, body } = splitBom(text);
  const parsed = parseDocument(body);
  if (!parsed.ok) {
    return parsed;
  }
  const root = getNodeValue(parsed.tree);
  if (!isPlainObject(root) || !isPlainObject(root.mcp) || !isPlainObject(root.mcp.servers)) {
    if (isPlainObject(root) && isPlainObject(root.mcp) && root.mcp.servers === undefined) {
      return {
        ok: false,
        code: 'unsupported-schema',
        message:
          'This looks like the older OpenCode "mcp.<name>" shape. Only the current V2 ' +
          '"mcp.servers.<name>" shape (with type "local" and a command array) is supported.',
      };
    }
    return {
      ok: false,
      code: 'unsupported-schema',
      message: 'This file does not use the OpenCode V2 "mcp.servers" shape.',
    };
  }
  const servers = root.mcp.servers as Record<string, unknown>;
  const missing = (selectedServers ?? []).filter((name) => !(name in servers));
  if (missing.length > 0) {
    return {
      ok: false,
      code: 'server-not-found',
      message: `Server entry not found: ${missing.join(', ')}. Available: ${Object.keys(servers).join(', ') || '(none)'}.`,
    };
  }
  const names = selectedServers ?? Object.keys(servers);

  const entries: ServerPlanEntry[] = [];
  let updatedText = body;
  const formatting = detectFormatting(body);
  let changed = false;

  for (const name of names) {
    const entry = servers[name];
    const planned = planOpencodeEntry(entry);
    if ('skip' in planned) {
      entries.push({ server: name, action: 'skip', reason: planned.skip });
      continue;
    }
    const wrapped = wrapTokens(planned.command, options);
    entries.push({
      server: name,
      action: 'wrap',
      originalSummary: displayCommand(planned.command),
      wrappedSummary: summarizeWrapped(wrapped, planned.command),
    });
    const commandEdits = modify(updatedText, ['mcp', 'servers', name, 'command'], wrapped, formatting);
    updatedText = applyEdits(updatedText, commandEdits);
    changed = true;
  }

  const reparsed = changed ? parseDocument(updatedText) : undefined;
  if (reparsed !== undefined && !reparsed.ok) {
    return reparsed;
  }
  return {
    ok: true,
    client: 'opencode',
    originalText: text,
    updatedText: changed ? bom + updatedText : text,
    entries,
  };
}

// ------------------------------------------------------------------ command wrapping

/** Builds the Sluice-wrapped token list: launcher, `wrap [--config P] --`, then the original. */
export function wrapTokens(original: readonly string[], options: WrapOptions): string[] {
  const sluiceCommand =
    options.launcher === 'global'
      ? options.windows
        ? 'sluice.cmd'
        : 'sluice'
      : options.windows
        ? 'npx.cmd'
        : 'npx';
  const sluiceArgs = options.launcher === 'global' ? ['wrap'] : ['-y', '@subizu/sluice', 'wrap'];
  const configArgs =
    options.sluiceConfigPath !== undefined ? ['--config', options.sluiceConfigPath] : [];
  return [sluiceCommand, ...sluiceArgs, ...configArgs, '--', ...original];
}

/**
 * Detects an existing Sluice wrapper in a token list so a second apply never nests
 * wrappers. Only the tokens BEFORE the `--` separator may identify the wrapper —
 * anything after it belongs to the upstream command and must never trigger detection.
 *
 * Recognized wrapper regions (the part before `wrap`):
 * - `npx` / `npx.cmd`, optional `-y` / `--yes`, then `@subizu/sluice` or a versioned
 *   `@subizu/sluice@x.y.z` (the published-package launchers).
 * - `sluice` / `sluice.cmd` (the global install).
 * - `adapters/cli.js` by path, or `node <path>/adapters/cli.js` (the documented
 *   development form).
 */
export function isWrappedTokens(tokens: readonly string[]): boolean {
  const separatorIndex = tokens.lastIndexOf('--');
  if (separatorIndex < 1) {
    return false;
  }
  const region = tokens.slice(0, separatorIndex);
  const wrapIndex = region.indexOf('wrap');
  if (wrapIndex < 1) {
    return false;
  }
  const beforeWrap = region.slice(0, wrapIndex);

  // Global install: `sluice wrap -- ...` or `sluice.cmd wrap -- ...`.
  if (beforeWrap.length === 1 && (beforeWrap[0] === 'sluice' || beforeWrap[0] === 'sluice.cmd')) {
    return true;
  }

  // Published package: `npx [-y|--yes...] @subizu/sluice[@version] wrap -- ...`.
  if (beforeWrap.length >= 2 && (beforeWrap[0] === 'npx' || beforeWrap[0] === 'npx.cmd')) {
    const packageToken = beforeWrap[beforeWrap.length - 1]!;
    const flags = beforeWrap.slice(1, -1);
    const isSluicePackage =
      packageToken === '@subizu/sluice' || /^@subizu\/sluice@[A-Za-z0-9][A-Za-z0-9._-]*$/.test(packageToken);
    if (isSluicePackage && flags.every((flag) => flag === '-y' || flag === '--yes')) {
      return true;
    }
  }

  // Documented development form: `<path>/adapters/cli.js wrap -- ...` or
  // `node <path>/adapters/cli.js wrap -- ...`.
  if (beforeWrap.length === 1 && isCliToken(beforeWrap[0]!)) {
    return true;
  }
  if (beforeWrap.length === 2 && beforeWrap[0] === 'node' && isCliToken(beforeWrap[1]!)) {
    return true;
  }

  return false;
}

/** Matches the built CLI entry point by path, forward or backslashes, with or without directory prefix. */
function isCliToken(token: string): boolean {
  const normalized = token.replaceAll('\\', '/');
  return normalized === 'adapters/cli.js' || normalized.endsWith('/adapters/cli.js');
}

// ------------------------------------------------------------------ discovery helpers

export const CLIENT_CONFIG_CANDIDATES: readonly { readonly file: string; readonly client: ClientKind }[] = [
  { file: '.mcp.json', client: 'generic-mcp' },
  { file: 'opencode.json', client: 'opencode' },
  { file: 'opencode.jsonc', client: 'opencode' },
];

/** Non-invasive discovery, limited to the current project directory. */
export function discoverClientConfigs(
  cwd: string,
  exists: (path: string) => boolean,
): readonly { readonly path: string; readonly client: ClientKind }[] {
  const found: { path: string; client: ClientKind }[] = [];
  for (const candidate of CLIENT_CONFIG_CANDIDATES) {
    const path = join(cwd, candidate.file);
    if (exists(path)) {
      found.push({ path, client: candidate.client });
    }
  }
  return found;
}

/** Infers the client kind from a file name; undefined when unrecognized. */
export function inferClientKindFromFileName(fileName: string): ClientKind | undefined {
  const base = fileName.split(/[\\/]/).pop() ?? '';
  if (base === '.mcp.json' || base === 'mcp.json') {
    return 'generic-mcp';
  }
  if (base === 'opencode.json' || base === 'opencode.jsonc') {
    return 'opencode';
  }
  return undefined;
}

/** Accepts the `--client` spellings users actually type. */
export function normalizeClientKind(value: string): ClientKind | undefined {
  if (value === 'generic' || value === 'generic-mcp' || value === 'generic-mcp-json') {
    return 'generic-mcp';
  }
  if (value === 'opencode') {
    return 'opencode';
  }
  return undefined;
}

// ------------------------------------------------------------------ display sanitization

/** Replaces the user's home directory with `~` so output never shows a username. */
export function displayPath(path: string): string {
  const normalized = path.replaceAll('\\', '/');
  const home = homedir().replaceAll('\\', '/').replace(/\/+$/, '');
  if (home.length > 0 && normalized.toLowerCase().startsWith(`${home.toLowerCase()}/`)) {
    return `~${normalized.slice(home.length)}`;
  }
  if (normalized.toLowerCase() === home.toLowerCase()) {
    return '~';
  }
  return path;
}

/**
 * Sanitized display form of a command: the executable token only (home-masked).
 * Upstream argument values can carry tokens, keys and headers, so they are never
 * printed by default — the structure is shown as `[upstream arguments hidden]`.
 */
export function displayCommand(tokens: readonly string[]): string {
  if (tokens.length === 0) {
    return '(no command)';
  }
  const executable = displayPath(tokens[0]!);
  return tokens.length > 1 ? `${executable} [upstream arguments hidden]` : executable;
}

/** Sanitized summary of a wrapped command: the Sluice launcher (paths masked) in full, the upstream executable with arguments hidden. */
export function summarizeWrapped(wrapped: readonly string[], original: readonly string[]): string {
  const separatorIndex = wrapped.lastIndexOf('--');
  const launcher =
    separatorIndex >= 0
      ? wrapped.slice(0, separatorIndex + 1).map((token) => displayPath(token)).join(' ')
      : wrapped.map((token) => displayPath(token)).join(' ');
  return `${launcher} ${displayCommand(original)}`;
}

// ------------------------------------------------------------------ internals

type EntryPlan =
  | { readonly skip: SkipReasonCode }
  | { readonly command: readonly string[] };

function planGenericEntry(entry: unknown): EntryPlan {
  if (!isPlainObject(entry)) {
    return { skip: 'malformed-entry' };
  }
  if (entry.url !== undefined) {
    return { skip: 'remote-entry' };
  }
  if (typeof entry.command !== 'string' || entry.command.trim() === '') {
    return { skip: 'missing-command' };
  }
  const args = entry.args === undefined ? [] : entry.args;
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    return { skip: 'malformed-args' };
  }
  // An empty or blank token in the command line can never execute; refuse it rather
  // than build a wrapper around a broken command.
  if (args.some((arg) => arg.trim() === '')) {
    return { skip: 'malformed-args' };
  }
  const command = [entry.command, ...args];
  if (isWrappedTokens(command)) {
    return { skip: 'already-wrapped' };
  }
  return { command };
}

function planOpencodeEntry(entry: unknown): EntryPlan {
  if (!isPlainObject(entry)) {
    return { skip: 'malformed-entry' };
  }
  if (entry.type === undefined) {
    return { skip: 'missing-type' };
  }
  if (entry.type !== 'local') {
    return { skip: 'remote-entry' };
  }
  const command = entry.command;
  if (!Array.isArray(command) || command.length === 0) {
    return { skip: 'missing-command' };
  }
  if (!command.every((token) => typeof token === 'string')) {
    return { skip: 'malformed-args' };
  }
  // An empty or blank executable (or any empty token) can never execute; refuse it.
  if (command.some((token) => token.trim() === '')) {
    return command[0]!.trim() === '' ? { skip: 'missing-command' } : { skip: 'malformed-args' };
  }
  if (isWrappedTokens(command)) {
    return { skip: 'already-wrapped' };
  }
  return { command };
}

function parseDocument(text: string): { ok: true; tree: Node } | ClientPlanFailure {
  const errors: ParseError[] = [];
  // JSONC is parsed leniently by intent: comments everywhere, and trailing commas
  // because real client configuration files (notably OpenCode's) commonly carry them.
  const tree = parseTree(text, errors, { allowTrailingComma: true });
  if (tree === undefined || errors.length > 0) {
    const first = errors[0];
    const position = first ? ` at offset ${first.offset}` : '';
    return {
      ok: false,
      code: 'parse-error',
      message: `The file is not valid JSON or JSONC${position}. Fix the syntax and try again.`,
    };
  }
  if (hasDuplicateKeys(tree)) {
    return {
      ok: false,
      code: 'duplicate-key',
      message: 'The file contains duplicate property names, which makes editing ambiguous. Remove the duplicates first.',
    };
  }
  return { ok: true, tree };
}

/**
 * Splits a leading UTF-8 BOM from the document. The BOM is excluded from parsing (its
 * presence would shift every edit offset by one) and restored byte-for-byte afterwards.
 */
function splitBom(text: string): { bom: string; body: string } {
  return text.charCodeAt(0) === 0xfeff ? { bom: '\uFEFF', body: text.slice(1) } : { bom: '', body: text };
}

/** jsonc-parser accepts duplicate keys silently; editing them is ambiguous, so reject. */
function hasDuplicateKeys(node: Node): boolean {
  if (node.type === 'object' && node.children !== undefined) {
    const seen = new Set<string>();
    for (const property of node.children) {
      const key = property.children?.[0];
      if (key !== undefined) {
        const name = String(key.value);
        if (seen.has(name)) {
          return true;
        }
        seen.add(name);
      }
    }
    for (const property of node.children) {
      const value = property.children?.[1];
      if (value !== undefined && hasDuplicateKeys(value)) {
        return true;
      }
    }
  }
  if (node.type === 'array' && node.children !== undefined) {
    for (const child of node.children) {
      if (hasDuplicateKeys(child)) {
        return true;
      }
    }
  }
  return false;
}

function detectFormatting(text: string): ModificationOptions {
  return {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: text.includes('\r\n') ? '\r\n' : '\n',
    },
    isArrayInsertion: false,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exported for tests: resolves a user-supplied config path without leaving cwd. */
export function resolveConfigPath(path: string, cwd: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(join(cwd, path));
}
