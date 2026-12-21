import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Transactional backup/apply/rollback for one or more configuration files, independent of
 * any client schema. Safety properties:
 *
 * - Preflight rejects symlinks and non-regular files before anything is written.
 * - The apply is anchored to the EXACT bytes that produced the plan (`originalText`):
 *   a file that changed since the dry run is refused before any backup or write.
 * - Original bytes are copied into a unique backup under the backup root, with an
 *   exclusive-create manifest written BEFORE any target is modified.
 * - Every target hash is rechecked immediately before each replacement — apply and
 *   rollback — so drift between the check and the write is still detected.
 * - Writes go to a same-directory temporary file, are renamed atomically, and restore
 *   the original file permissions where the platform supports them.
 * - A multi-file failure restores every already-modified file from the original bytes;
 *   if restoration itself fails, the error says so honestly and points at the backup.
 * - Backups stay in place after apply and rollback, so a crashed apply can always be
 *   recovered from the manifest.
 * - Rollback validates the manifest at runtime (schema, id, entries, hashes, paths)
 *   and restores only Sluice-created transactions: a target whose current hash matches
 *   the planned-after hash is restored; one matching the original hash is treated as
 *   already restored; any other hash is external drift and is never overwritten.
 *
 * Backups can contain credentials: restrictive modes are applied where the platform
 * supports them (Windows ignores POSIX modes; documented limitation). Manifests, backup
 * paths, and file contents are never printed by this module.
 */

const MANIFEST_SCHEMA = 'sluice.backup/1' as const;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export interface BackupEntry {
  /** Absolute target path. Stored in the manifest, never displayed. */
  readonly targetPath: string;
  readonly originalHash: string;
  readonly afterHash: string;
  /** Absolute backup file path. Stored in the manifest, never displayed. */
  readonly backupPath: string;
  /** Original permission bits (POSIX), preserved across apply and rollback where supported. */
  readonly mode?: number | undefined;
}

export interface BackupManifest {
  readonly schema: typeof MANIFEST_SCHEMA;
  readonly id: string;
  readonly createdAt: string;
  readonly entries: readonly BackupEntry[];
}

export type TransactionErrorCode =
  | 'preflight'
  | 'drift'
  | 'conflict'
  | 'not-found'
  | 'invalid-id'
  | 'io';

export class TransactionError extends Error {
  constructor(
    readonly code: TransactionErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface ApplyTarget {
  /** Path as the user chose it (relative resolved against cwd by the caller). */
  readonly path: string;
  readonly newText: string;
  /**
   * The exact bytes as they were when the plan was created. The apply refuses to touch
   * the file if it has changed since — a later reread is never treated as the original.
   */
  readonly originalText: string;
}

/**
 * Diagnostic hooks, used by tests to inject drift and faults at precise points.
 * `beforeWrite` runs immediately before each target replacement, right before the hash
 * recheck that guards it. `afterReplace` runs immediately AFTER a target has been
 * replaced AND recorded as modified — a throw there simulates any future failure that
 * happens after the rename, proving the bookkeeping contract.
 */
export interface TransactionHooks {
  readonly beforeWrite?: ((targetPath: string) => void) | undefined;
  readonly afterReplace?: ((targetPath: string) => void) | undefined;
}

export interface ApplyResult {
  readonly id: string;
  readonly rollbackCommand: string;
}

export interface RollbackResult {
  readonly restored: number;
  readonly alreadyRestored: number;
}

export function defaultBackupRoot(): string {
  return join(homedir(), '.sluice', 'backups');
}

/** Backup ids are generated, never user-authored; rollback input is validated strictly. */
export function isValidBackupId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) && !id.includes('..');
}

export function newBackupId(now = new Date()): string {
  const stamp = Math.floor(now.getTime() / 1000).toString(36);
  return `b-${stamp}-${randomBytes(4).toString('hex')}`;
}

export async function applyTransaction(
  targets: readonly ApplyTarget[],
  backupRoot: string,
  hooks?: TransactionHooks,
): Promise<ApplyResult> {
  if (targets.length === 0) {
    throw new TransactionError('preflight', 'No files to change.');
  }
  const resolvedRoot = resolve(backupRoot);
  const usesDefaultRoot = resolvedRoot === resolve(defaultBackupRoot());

  // 1. Preflight every target before writing anything: existence, regular file, no
  //    symlink, permissions captured, and — critically — the file must still match the
  //    exact bytes the plan was created from. Anything else is drift, refused before a
  //    single backup or write happens.
  const checked: {
    absolute: string;
    bytes: Buffer;
    mode: number | undefined;
    originalHash: string;
    afterHash: string;
    newText: string;
  }[] = [];
  for (const target of targets) {
    const absolute = resolve(target.path);
    let stat;
    try {
      stat = lstatSync(absolute);
    } catch {
      throw new TransactionError('preflight', `The configuration file does not exist: ${maskPath(absolute)}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new TransactionError(
        'preflight',
        `Not a regular file: ${maskPath(absolute)}. Symlinks are not supported in this phase.`,
      );
    }
    const bytes = readFileSync(absolute);
    const planHash = sha256(Buffer.from(target.originalText, 'utf8'));
    if (sha256(bytes) !== planHash) {
      throw new TransactionError(
        'drift',
        'The file changed after the plan was created (after the dry run). Nothing was written; nothing was lost. Re-run the command to plan against the current content.',
      );
    }
    checked.push({
      absolute,
      bytes,
      mode: stat.mode & 0o777,
      originalHash: planHash,
      afterHash: sha256(Buffer.from(target.newText, 'utf8')),
      newText: target.newText,
    });
  }

  // 2. Copy original bytes into a unique backup with exclusive creation, then write the
  //    versioned manifest before touching any target.
  const id = newBackupId();
  const backupDir = join(resolvedRoot, id);
  mkdirSync(backupDir, { recursive: true });
  const entries: BackupEntry[] = [];
  checked.forEach((item, index) => {
    const backupPath = join(backupDir, `${index}-${safeBaseName(item.absolute)}`);
    writeExclusive(backupPath, item.bytes);
    entries.push({
      targetPath: item.absolute,
      originalHash: item.originalHash,
      afterHash: item.afterHash,
      backupPath,
      ...(item.mode !== undefined ? { mode: item.mode } : {}),
    });
  });
  const manifest: BackupManifest = {
    schema: MANIFEST_SCHEMA,
    id,
    createdAt: new Date().toISOString(),
    entries,
  };
  writeExclusive(join(backupDir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  const rollbackSuffix = usesDefaultRoot ? '' : ` --backup-dir "${backupRoot}"`;

  // 3. Write targets atomically. The hash is rechecked immediately before EACH
  //    replacement, so drift that appears mid-apply is still caught. Each target is
  //    recorded as modified the instant its rename completes — before any other step —
  //    so a failure after a replacement can never fall out of the bookkeeping.
  const modified: typeof checked = [];
  try {
    for (const item of checked) {
      hooks?.beforeWrite?.(item.absolute);
      const current = sha256(readFileSync(item.absolute));
      if (current !== item.originalHash) {
        throw new TransactionError(
          'drift',
          'The file changed while Sluice was applying the edit. Nothing was lost; re-run the command.',
        );
      }
      atomicWrite(item.absolute, item.newText, item.mode, () => {
        modified.push(item);
        hooks?.afterReplace?.(item.absolute);
      });
    }
  } catch (error) {
    // Restore every already-modified file from the original bytes. If restoration
    // itself fails, never claim recovery: say exactly what happened and where the
    // untouched backup still lives.
    let restoreFailed = false;
    for (const item of modified) {
      try {
        atomicWrite(item.absolute, item.bytes.toString('utf8'), item.mode);
      } catch {
        restoreFailed = true;
      }
    }
    if (restoreFailed) {
      throw new TransactionError(
        'io',
        `Writing the configuration failed and automatic restoration did not fully succeed. ` +
          `The backup created before this change still holds the original content; roll back with: ` +
          `sluice init --rollback ${id}${rollbackSuffix}`,
      );
    }
    if (error instanceof TransactionError) {
      throw error;
    }
    throw new TransactionError('io', 'Writing the configuration failed; the original content was restored. Try again.');
  }

  return {
    id,
    rollbackCommand: `sluice init --rollback ${id}${rollbackSuffix}`,
  };
}

export async function rollbackTransaction(
  id: string,
  backupRoot: string,
  hooks?: TransactionHooks,
): Promise<RollbackResult> {
  if (!isValidBackupId(id)) {
    throw new TransactionError('invalid-id', 'That is not a valid backup id.');
  }
  const resolvedRoot = resolve(backupRoot);
  const backupDir = resolve(join(resolvedRoot, id));
  if (!backupDir.startsWith(`${resolvedRoot}${sep}`)) {
    throw new TransactionError('invalid-id', 'That is not a valid backup id.');
  }
  const manifestPath = join(backupDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new TransactionError('not-found', 'No backup with that id exists under the backup directory.');
  }
  // The manifest itself must be a regular file, and the backup directory must really be
  // inside the backup root once symlinks are resolved — a symlinked <root>/<id> pointing
  // elsewhere is an escape, rejected like any traversal.
  if (!isRegularNonSymlink(manifestPath)) {
    throw new TransactionError('not-found', 'The backup manifest is not readable. Nothing was changed.');
  }
  let realRoot: string;
  let realBackupDir: string;
  try {
    realRoot = realpathSync(resolvedRoot);
    realBackupDir = realpathSync(backupDir);
  } catch {
    throw new TransactionError('not-found', 'The backup manifest is not readable. Nothing was changed.');
  }
  if (realBackupDir !== realRoot && !realBackupDir.startsWith(`${realRoot}${sep}`)) {
    throw new TransactionError('invalid-id', 'That is not a valid backup id.');
  }
  const manifest = loadManifest(manifestPath, id, backupDir);

  // Classify every target first; any external drift aborts the whole rollback.
  const toRestore: { entry: BackupEntry; bytes: Buffer; mode: number | undefined }[] = [];
  let alreadyRestored = 0;
  for (const entry of manifest.entries) {
    // Preflight the TARGET before hashing or restoring it: it must be a regular file,
    // never a symlink, exactly like the apply-side preflight.
    if (!isRegularNonSymlink(entry.targetPath)) {
      throw new TransactionError(
        'conflict',
        'A file in this transaction is missing or not a regular file. Refusing to roll back blindly.',
      );
    }
    if (!isRegularNonSymlink(entry.backupPath)) {
      throw new TransactionError('not-found', 'The backup copy is not a regular file. Nothing was changed.');
    }
    let currentHash: string;
    try {
      currentHash = sha256(readFileSync(entry.targetPath));
    } catch {
      throw new TransactionError('conflict', 'A file in this transaction no longer exists. Refusing to roll back blindly.');
    }
    if (currentHash === entry.originalHash) {
      alreadyRestored += 1;
      continue;
    }
    if (currentHash !== entry.afterHash) {
      throw new TransactionError(
        'conflict',
        'The file was edited after Sluice wrote it. Rollback will not overwrite your changes. ' +
          'Restore manually from the backup if you are sure.',
      );
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(entry.backupPath);
    } catch {
      throw new TransactionError('not-found', 'The backup copy for one file is missing. Nothing was changed.');
    }
    if (sha256(bytes) !== entry.originalHash) {
      throw new TransactionError('not-found', 'The backup copy does not match its recorded hash. Nothing was changed.');
    }
    toRestore.push({ entry, bytes, mode: entry.mode });
  }

  // Restore with a hash recheck immediately before EACH write. If the loop fails part
  // way, report exactly how many files were restored — never claim full recovery.
  let restored = 0;
  try {
    for (const { entry, bytes, mode } of toRestore) {
      hooks?.beforeWrite?.(entry.targetPath);
      const current = sha256(readFileSync(entry.targetPath));
      if (current === entry.originalHash) {
        // Became already-restored externally in the meantime; do not touch it.
        alreadyRestored += 1;
        continue;
      }
      if (current !== entry.afterHash) {
        throw new TransactionError(
          'conflict',
          `The file was edited after Sluice wrote it. Rollback will not overwrite your changes; ` +
            `${restored} of ${toRestore.length} file(s) were restored before this refusal. ` +
            'Restore manually from the backup if you are sure.',
        );
      }
      atomicWrite(entry.targetPath, bytes.toString('utf8'), mode, () => {
        // Recorded the moment the rename completes, before anything fallible.
        restored += 1;
        hooks?.afterReplace?.(entry.targetPath);
      });
    }
  } catch (error) {
    if (error instanceof TransactionError && error.code === 'conflict') {
      throw error;
    }
    throw new TransactionError(
      'io',
      `Rollback restored ${restored} of ${toRestore.length} file(s) before failing. The backup is still in place; re-run the rollback.`,
    );
  }
  return { restored, alreadyRestored };
}

export function readManifest(backupRoot: string, id: string): BackupManifest {
  if (!isValidBackupId(id)) {
    throw new TransactionError('invalid-id', 'That is not a valid backup id.');
  }
  const resolvedRoot = resolve(backupRoot);
  const backupDir = resolve(join(resolvedRoot, id));
  if (!backupDir.startsWith(`${resolvedRoot}${sep}`)) {
    throw new TransactionError('invalid-id', 'That is not a valid backup id.');
  }
  const manifestPath = join(backupDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new TransactionError('not-found', 'No backup with that id exists under the backup directory.');
  }
  return loadManifest(manifestPath, id, backupDir);
}

// ------------------------------------------------------------------ internals

/**
 * Runtime manifest validation: schema, id, and every entry's shape, hash format, and
 * paths. Backup files must really live beneath this backup directory — both the lexical
 * check and a realpath check, so symlinked parent directories cannot escape the backup
 * root — and nothing malformed is ever acted upon.
 */
function loadManifest(manifestPath: string, id: string, backupDir: string): BackupManifest {
  const unreadable = new TransactionError('not-found', 'The backup manifest is not readable. Nothing was changed.');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw unreadable;
  }
  if (!isPlainObject(parsed) || parsed.schema !== MANIFEST_SCHEMA || parsed.id !== id) {
    throw unreadable;
  }
  if (typeof parsed.createdAt !== 'string' || !Array.isArray(parsed.entries) || parsed.entries.length === 0) {
    throw unreadable;
  }
  const resolvedBackupDir = resolve(backupDir);
  let realBackupDir: string;
  try {
    realBackupDir = realpathSync(resolvedBackupDir);
  } catch {
    throw unreadable;
  }
  const entries: BackupEntry[] = [];
  for (const raw of parsed.entries) {
    if (!isPlainObject(raw)) {
      throw unreadable;
    }
    if (typeof raw.targetPath !== 'string' || !isAbsolute(raw.targetPath)) {
      throw unreadable;
    }
    if (typeof raw.originalHash !== 'string' || !HASH_PATTERN.test(raw.originalHash)) {
      throw unreadable;
    }
    if (typeof raw.afterHash !== 'string' || !HASH_PATTERN.test(raw.afterHash)) {
      throw unreadable;
    }
    if (typeof raw.backupPath !== 'string' || raw.backupPath.length === 0) {
      throw unreadable;
    }
    const resolvedBackupPath = resolve(raw.backupPath);
    if (resolvedBackupPath !== backupDir && !resolvedBackupPath.startsWith(`${resolvedBackupDir}${sep}`)) {
      // Lexical traversal or an absolute path outside this backup directory.
      throw unreadable;
    }
    // Realpath containment: a symlinked parent must not be able to move the backup file
    // outside the backup directory even when the lexical path looks contained.
    let realBackupPath: string;
    try {
      realBackupPath = realpathSync(resolvedBackupPath);
    } catch {
      throw unreadable;
    }
    if (realBackupPath !== realBackupDir && !realBackupPath.startsWith(`${realBackupDir}${sep}`)) {
      throw unreadable;
    }
    if (raw.mode !== undefined && (typeof raw.mode !== 'number' || !Number.isInteger(raw.mode) || raw.mode < 0 || raw.mode > 0o7777)) {
      throw unreadable;
    }
    entries.push({
      targetPath: raw.targetPath,
      originalHash: raw.originalHash,
      afterHash: raw.afterHash,
      backupPath: raw.backupPath,
      ...(raw.mode !== undefined ? { mode: raw.mode } : {}),
    });
  }
  return { schema: MANIFEST_SCHEMA, id, createdAt: parsed.createdAt, entries };
}

function isRegularNonSymlink(path: string): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeBaseName(path: string): string {
  const base = basename(path).replace(/[^A-Za-z0-9._-]/g, '_');
  return base.length === 0 ? 'file' : base;
}

/** Exclusive creation with restrictive modes where the platform honors them. */
function writeExclusive(path: string, bytes: Buffer): void {
  // Windows ignores POSIX modes; that limitation is documented. On POSIX this keeps
  // backups private because configurations can contain credentials.
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

/**
 * Same-directory temporary file, atomic rename. The original permission bits are applied
 * to the TEMPORARY file before the rename (umask-proof), so there are no fallible
 * operations after the target has changed. `onReplaced` fires immediately after the
 * rename, BEFORE any other step, so the caller records the target as modified the moment
 * it changes — a failure after that can never miss the bookkeeping.
 */
function atomicWrite(
  targetPath: string,
  text: string,
  mode: number | undefined,
  onReplaced?: () => void,
): void {
  const directory = dirname(targetPath);
  const tempPath = join(directory, `.${basename(targetPath)}.sluice-tmp-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tempPath, text);
    if (mode !== undefined && process.platform !== 'win32') {
      chmodSync(tempPath, mode);
    }
    renameSync(tempPath, targetPath);
    onReplaced?.();
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best effort only; the original error is the honest one.
    }
    throw error;
  }
}

/** Backup and target paths stay private; errors refer to the file without the full path. */
function maskPath(path: string): string {
  const home = homedir();
  if (path.toLowerCase().startsWith(`${home.toLowerCase()}${sep}`) || path.toLowerCase().startsWith(`${home.toLowerCase()}/`)) {
    return `~${path.slice(home.length)}`;
  }
  return basename(path) === '' ? '(file)' : basename(path);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
