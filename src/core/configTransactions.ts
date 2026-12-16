import { createHash, randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Transactional backup/apply/rollback for one or more configuration files, independent of
 * any client schema. Safety properties:
 *
 * - Preflight rejects symlinks and non-regular files before anything is written.
 * - Original bytes are copied into a unique backup under the backup root, with an
 *   exclusive-create manifest written BEFORE any target is modified.
 * - The target hash is rechecked immediately before replacement to detect external drift.
 * - Writes go to a same-directory temporary file and are renamed atomically.
 * - A multi-file failure restores every already-modified file from the original bytes.
 * - Backups stay in place after apply and rollback, so a crashed apply can always be
 *   recovered from the manifest.
 * - Rollback restores only Sluice-created transactions: a target whose current hash
 *   matches the planned-after hash is restored; one matching the original hash is treated
 *   as already restored; any other hash is external drift and is never overwritten.
 *
 * Backups can contain credentials: restrictive modes are applied where the platform
 * supports them (Windows ignores POSIX modes; documented limitation). Manifests, backup
 * paths, and file contents are never printed by this module.
 */

const MANIFEST_SCHEMA = 'sluice.backup/1' as const;

export interface BackupEntry {
  /** Absolute target path. Stored in the manifest, never displayed. */
  readonly targetPath: string;
  readonly originalHash: string;
  readonly afterHash: string;
  /** Absolute backup file path. Stored in the manifest, never displayed. */
  readonly backupPath: string;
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
): Promise<ApplyResult> {
  if (targets.length === 0) {
    throw new TransactionError('preflight', 'No files to change.');
  }
  const resolvedRoot = resolve(backupRoot);

  // 1. Preflight every target before writing anything.
  for (const target of targets) {
    const absolute = resolveTarget(target.path);
    let stat;
    try {
      stat = lstatSync(absolute);
    } catch {
      throw new TransactionError('preflight', `The configuration file does not exist: ${maskPath(absolute)}`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new TransactionError('preflight', `Not a regular file: ${maskPath(absolute)}. Symlinks are not supported in this phase.`);
    }
  }

  // 2. Read originals and compute both hashes.
  const originals = targets.map((target) => {
    const absolute = resolveTarget(target.path);
    const bytes = readFileSync(absolute);
    return {
      absolute,
      bytes,
      originalHash: sha256(bytes),
      afterHash: sha256(Buffer.from(target.newText, 'utf8')),
      newText: target.newText,
    };
  });

  // 3. Copy original bytes into a unique backup with exclusive creation, then write the
  //    versioned manifest before touching any target.
  const id = newBackupId();
  const backupDir = join(resolvedRoot, id);
  mkdirSync(backupDir, { recursive: true });
  const entries: BackupEntry[] = [];
  originals.forEach((item, index) => {
    const backupPath = join(backupDir, `${index}-${safeBaseName(item.absolute)}`);
    writeExclusive(backupPath, item.bytes);
    entries.push({
      targetPath: item.absolute,
      originalHash: item.originalHash,
      afterHash: item.afterHash,
      backupPath,
    });
  });
  const manifest: BackupManifest = {
    schema: MANIFEST_SCHEMA,
    id,
    createdAt: new Date().toISOString(),
    entries,
  };
  writeExclusive(join(backupDir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));

  // 4. Recheck every target hash immediately before replacement.
  for (const item of originals) {
    const current = sha256(readFileSync(item.absolute));
    if (current !== item.originalHash) {
      throw new TransactionError(
        'drift',
        'The file changed while Sluice was preparing the edit. Nothing was written; nothing was lost. Re-run the command.',
      );
    }
  }

  // 5. Write targets atomically; on failure restore everything already modified.
  const modified: typeof originals = [];
  try {
    for (const item of originals) {
      atomicWrite(item.absolute, item.newText);
      modified.push(item);
    }
  } catch (error) {
    for (const item of modified) {
      atomicWrite(item.absolute, item.bytes.toString('utf8'));
    }
    throw new TransactionError('io', 'Writing the configuration failed; the original content was restored. Try again.');
  }

  return {
    id,
    rollbackCommand: `sluice init --rollback ${id}`,
  };
}

export async function rollbackTransaction(id: string, backupRoot: string): Promise<RollbackResult> {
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
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  if (manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.entries)) {
    throw new TransactionError('not-found', 'The backup manifest is not readable. Nothing was changed.');
  }

  // Classify every target first; any external drift aborts the whole rollback.
  const toRestore: { entry: BackupEntry; bytes: Buffer }[] = [];
  let alreadyRestored = 0;
  for (const entry of manifest.entries) {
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
    toRestore.push({ entry, bytes });
  }

  for (const { entry, bytes } of toRestore) {
    atomicWrite(entry.targetPath, bytes.toString('utf8'));
  }
  return { restored: toRestore.length, alreadyRestored };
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
  return JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
}

// ------------------------------------------------------------------ internals

function resolveTarget(path: string): string {
  return isAbsolute(path) ? resolve(path) : resolve(path);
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

function atomicWrite(targetPath: string, text: string): void {
  const directory = dirname(targetPath);
  const tempPath = join(directory, `.${basename(targetPath)}.sluice-tmp-${randomBytes(4).toString('hex')}`);
  writeFileSync(tempPath, text);
  renameSync(tempPath, targetPath);
}

/** Backup and target paths stay private; errors refer to the file without the full path. */
function maskPath(path: string): string {
  const home = homedir();
  if (path.toLowerCase().startsWith(`${home.toLowerCase()}${sep}`) || path.toLowerCase().startsWith(`${home.toLowerCase()}/`)) {
    return `~${path.slice(home.length)}`;
  }
  return basename(path) === '' ? '(file)' : basename(path);
}
