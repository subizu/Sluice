import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyTransaction,
  defaultBackupRoot,
  isValidBackupId,
  newBackupId,
  readManifest,
  rollbackTransaction,
} from '../src/core/configTransactions.js';

/**
 * Transactional backup/apply/rollback. Everything happens in throwaway temp
 * directories; the default home backup root is never touched by these tests.
 *
 * Drift races are injected deterministically through the `beforeWrite` hook, which runs
 * immediately before each guarded replacement write.
 */

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTemp(): { root: string; backupRoot: string } {
  const root = mkdtempSync(join(tmpdir(), 'transactions-'));
  tempDirs.push(root);
  return { root, backupRoot: join(root, 'backups') };
}

function makeConfig(root: string, name = 'mcp.json', text = '{ "mcpServers": {} }'): string {
  const path = join(root, name);
  writeFileSync(path, text, 'utf8');
  return path;
}

/** Reads the single backup id present under the backup root, if any. */
function onlyBackupId(backupRoot: string): string | undefined {
  if (!existsSync(backupRoot)) {
    return undefined;
  }
  const ids = readdirSync(backupRoot).filter((name) => name.startsWith('b-'));
  return ids.length === 1 ? ids[0] : undefined;
}

describe('applyTransaction', () => {
  it('backs up, writes atomically, and returns a rollback command that reproduces a custom --backup-dir', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'a.json', '{"v":1}');
    const result = await applyTransaction([{ path, newText: '{"v":2}', originalText: '{"v":1}' }], backupRoot);

    expect(result.id).toMatch(/^b-/);
    expect(result.rollbackCommand).toBe(`sluice init --rollback ${result.id} --backup-dir "${backupRoot}"`);
    expect(readFileSync(path, 'utf8')).toBe('{"v":2}');
    const manifest = readManifest(backupRoot, result.id);
    expect(manifest.schema).toBe('sluice.backup/1');
    expect(manifest.entries).toHaveLength(1);
    // The backup contains the ORIGINAL bytes.
    expect(readFileSync(manifest.entries[0]!.backupPath, 'utf8')).toBe('{"v":1}');
  });

  it('omits --backup-dir guidance when the default backup root is used', async () => {
    // The suffix logic is anchored to defaultBackupRoot(); asserted here without
    // touching the real home directory by pointing homedir() at an isolated fake home.
    // (A custom root always reproduces itself — previous test; the default must not
    // print the home path.)
    const { root } = makeTemp();
    const path = makeConfig(root, 'default-root-probe.json', '{"v":1}');
    const fakeHome = join(root, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    try {
      const fakeDefault = defaultBackupRoot();
      expect(fakeDefault.startsWith(fakeHome)).toBe(true);
      mkdirSync(fakeDefault, { recursive: true });
      const result = await applyTransaction([{ path, newText: '{"v":2}', originalText: '{"v":1}' }], fakeDefault);
      expect(result.rollbackCommand).toBe(`sluice init --rollback ${result.id}`);
      expect(readFileSync(path, 'utf8')).toBe('{"v":2}');
    } finally {
      process.env.HOME = previousHome;
      process.env.USERPROFILE = previousUserProfile;
    }
  });

  it('refuses missing files in preflight, and symlinks where the platform allows creating them', async () => {
    const { root, backupRoot } = makeTemp();
    await expect(
      applyTransaction([{ path: join(root, 'missing.json'), newText: '{}', originalText: '{}' }], backupRoot),
    ).rejects.toMatchObject({ code: 'preflight' });
    if (process.platform !== 'win32') {
      const real = makeConfig(root, 'real.json');
      const link = join(root, 'link.json');
      symlinkSync(real, link);
      await expect(
        applyTransaction([{ path: link, newText: '{}', originalText: '{}' }], backupRoot),
      ).rejects.toMatchObject({ code: 'preflight' });
    }
  });

  it('refuses plan-time drift: a file that changed since the dry run is never written, and no backup is created', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'drift.json', '{"v":1}');
    await expect(
      applyTransaction([{ path, newText: '{"v":2}', originalText: '{"v":0}' }], backupRoot),
    ).rejects.toMatchObject({ code: 'drift' });
    // Nothing was written and nothing was backed up.
    expect(readFileSync(path, 'utf8')).toBe('{"v":1}');
    expect(onlyBackupId(backupRoot)).toBeUndefined();
  });

  it('detects apply-time drift injected immediately before a write, and restores the files it already changed', async () => {
    const { root, backupRoot } = makeTemp();
    const first = makeConfig(root, 'first.json', '{"a":1}');
    const second = makeConfig(root, 'second.json', '{"b":1}');
    // Drift the second target right before its guarded write; the first is already written.
    await expect(
      applyTransaction(
        [
          { path: first, newText: '{"a":2}', originalText: '{"a":1}' },
          { path: second, newText: '{"b":2}', originalText: '{"b":1}' },
        ],
        backupRoot,
        {
          beforeWrite: (targetPath) => {
            if (targetPath === second) {
              writeFileSync(second, '{"b":"externally-changed"}', 'utf8');
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'drift' });
    // The already-written first file was restored to its original bytes.
    expect(readFileSync(first, 'utf8')).toBe('{"a":1}');
    // The externally changed second file was never touched by Sluice.
    expect(readFileSync(second, 'utf8')).toBe('{"b":"externally-changed"}');
  });

  it('records a replaced target the moment it changes: a post-rename fault still restores every file', async () => {
    const { root, backupRoot } = makeTemp();
    const first = makeConfig(root, 'f1.json', '{"a":1}');
    const second = makeConfig(root, 'f2.json', '{"b":1}');
    // A fault AFTER the second file's rename: the bookkeeping must already include it,
    // so the recovery loop restores BOTH files and never claims a partial recovery.
    await expect(
      applyTransaction(
        [
          { path: first, newText: '{"a":2}', originalText: '{"a":1}' },
          { path: second, newText: '{"b":2}', originalText: '{"b":1}' },
        ],
        backupRoot,
        {
          afterReplace: (targetPath) => {
            if (targetPath === second) {
              throw new Error('injected post-rename failure');
            }
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'io' });
    expect(readFileSync(first, 'utf8')).toBe('{"a":1}');
    expect(readFileSync(second, 'utf8')).toBe('{"b":1}');
  });

  it('restores every already-modified file when a later target fails preflight', async () => {
    const { root, backupRoot } = makeTemp();
    const good = makeConfig(root, 'good.json', '{"g":1}');
    const missing = join(root, 'not-there.json');
    await expect(
      applyTransaction(
        [
          { path: good, newText: '{"g":2}', originalText: '{"g":1}' },
          { path: missing, newText: '{}', originalText: '{}' },
        ],
        backupRoot,
      ),
    ).rejects.toMatchObject({ code: 'preflight' });
    // Preflight happens before any write: the good file is untouched.
    expect(readFileSync(good, 'utf8')).toBe('{"g":1}');
  });

  it('preserves original file permissions across an apply (POSIX)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'private.json', '{"secret":1}');
    chmodSync(path, 0o600);
    await applyTransaction([{ path, newText: '{"secret":2}', originalText: '{"secret":1}' }], backupRoot);
    const { mode } = (await import('node:fs')).lstatSync(path);
    expect(mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe('{"secret":2}');
  });
});

describe('rollbackTransaction', () => {
  it('restores the original bytes and reports both states', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'r.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);

    const result = await rollbackTransaction(id, backupRoot);
    expect(result.restored).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe('original');

    // A second rollback recognizes the already-restored state.
    const again = await rollbackTransaction(id, backupRoot);
    expect(again.restored).toBe(0);
    expect(again.alreadyRestored).toBe(1);
    // Backups are deliberately kept after rollback.
    expect(existsSync(join(backupRoot, id))).toBe(true);
  });

  it('refuses to overwrite user edits made after apply', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'edited.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);
    writeFileSync(path, 'user-edited', 'utf8');

    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'conflict' });
    // The user's edit is intact.
    expect(readFileSync(path, 'utf8')).toBe('user-edited');
  });

  it('refuses rollback-time drift injected immediately before the restore write', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'racy.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);

    await expect(
      rollbackTransaction(id, backupRoot, {
        beforeWrite: () => {
          // The file drifts between classification and the guarded restore write.
          writeFileSync(path, 'externally-edited-mid-rollback', 'utf8');
        },
      }),
    ).rejects.toMatchObject({ code: 'conflict' });
    // The external edit survives; Sluice never overwrote it.
    expect(readFileSync(path, 'utf8')).toBe('externally-edited-mid-rollback');
  });

  it('supports crash recovery: a half-applied file is still restorable', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'crash.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);
    // Simulate a crash AFTER apply but with the file left at some other state:
    // rollback must classify by hash, not assume.
    writeFileSync(path, 'wrapped', 'utf8');
    const result = await rollbackTransaction(id, backupRoot);
    expect(result.restored).toBe(1);
    expect(readFileSync(path, 'utf8')).toBe('original');
  });

  it('preserves original file permissions across a rollback (POSIX)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'private-r.json', 'original');
    chmodSync(path, 0o600);
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);
    await rollbackTransaction(id, backupRoot);
    const { mode } = (await import('node:fs')).lstatSync(path);
    expect(mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).toBe('original');
  });

  it('rejects invalid or escaping backup ids', async () => {
    const { backupRoot } = makeTemp();
    await expect(rollbackTransaction('../escape', backupRoot)).rejects.toMatchObject({ code: 'invalid-id' });
    await expect(rollbackTransaction('..\\windows', backupRoot)).rejects.toMatchObject({ code: 'invalid-id' });
    await expect(rollbackTransaction('no-slash/here', backupRoot)).rejects.toMatchObject({ code: 'invalid-id' });
    await expect(rollbackTransaction('does-not-exist', backupRoot)).rejects.toMatchObject({ code: 'not-found' });
    expect(isValidBackupId(newBackupId())).toBe(true);
    expect(isValidBackupId('../bad')).toBe(false);
  });
});

describe('manifest validation at rollback time', () => {
  /** Creates a real transaction backup, then hands back its manifest path for tampering. */
  async function makeTamperable(): Promise<{ root: string; backupRoot: string; id: string; manifestPath: string; target: string }> {
    const { root, backupRoot } = makeTemp();
    const target = makeConfig(root, 't.json', 'original');
    const { id } = await applyTransaction([{ path: target, newText: 'wrapped', originalText: 'original' }], backupRoot);
    return { root, backupRoot, id, manifestPath: join(backupRoot, id, 'manifest.json'), target };
  }

  it('rejects a corrupt manifest (not valid JSON)', async () => {
    const { backupRoot, id, manifestPath, target } = await makeTamperable();
    writeFileSync(manifestPath, '{{{ not json', 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
    expect(readFileSync(target, 'utf8')).toBe('wrapped');
  });

  it('rejects a manifest whose id does not match the requested backup', async () => {
    const { backupRoot, id, manifestPath } = await makeTamperable();
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { id: string };
    manifest.id = 'b-someone-else';
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('rejects a manifest entry whose backup path escapes the backup directory', async () => {
    const { root, backupRoot, id, manifestPath } = await makeTamperable();
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { entries: { backupPath: string }[] };
    manifest.entries[0]!.backupPath = join(root, 'escape-outside-backup.json');
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });

    // Traversal form, same refusal.
    manifest.entries[0]!.backupPath = '../../escape.txt';
    writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('rejects malformed hashes, non-absolute target paths, and wrong schemas', async () => {
    const { backupRoot, id, manifestPath } = await makeTamperable();
    const original = readFileSync(manifestPath, 'utf8');

    const badHash = JSON.parse(original) as { entries: { originalHash: string }[] };
    badHash.entries[0]!.originalHash = 'not-a-hash';
    writeFileSync(manifestPath, JSON.stringify(badHash), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });

    const relativeTarget = JSON.parse(original) as { entries: { targetPath: string }[] };
    relativeTarget.entries[0]!.targetPath = 'relative/target.json';
    writeFileSync(manifestPath, JSON.stringify(relativeTarget), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });

    const wrongSchema = JSON.parse(original) as { schema: string };
    wrongSchema.schema = 'sluice.backup/2';
    writeFileSync(manifestPath, JSON.stringify(wrongSchema), 'utf8');
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('rejects a backup copy that is a symlink (POSIX)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, backupRoot, id, manifestPath } = await makeTamperable();
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { entries: { backupPath: string }[] };
    const decoy = join(root, 'decoy.json');
    writeFileSync(decoy, 'original', 'utf8');
    rmSync(manifest.entries[0]!.backupPath);
    symlinkSync(decoy, manifest.entries[0]!.backupPath);
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('refuses to roll back when a target is missing or replaced by a symlink', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'preflight.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped', originalText: 'original' }], backupRoot);

    // Missing target: refused before any hash comparison or write.
    rmSync(path);
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'conflict' });

    if (process.platform !== 'win32') {
      // Target replaced by a symlink: the preflight refuses; Sluice never writes through it.
      const decoy = join(root, 'decoy.json');
      writeFileSync(decoy, 'decoy-content', 'utf8');
      symlinkSync(decoy, path);
      await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'conflict' });
      expect(readFileSync(decoy, 'utf8')).toBe('decoy-content');
    }
  });

  it('rejects a manifest file that is a symlink (POSIX)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, backupRoot, id, manifestPath } = await makeTamperable();
    const decoy = join(root, 'decoy-manifest.json');
    writeFileSync(decoy, readFileSync(manifestPath, 'utf8'), 'utf8');
    rmSync(manifestPath);
    symlinkSync(decoy, manifestPath);
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('rejects a backup directory that is a symlink escaping the backup root (POSIX)', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const { root, backupRoot } = makeTemp();
    const target = makeConfig(root, 'escape.json', 'original');
    const { id } = await applyTransaction([{ path: target, newText: 'wrapped', originalText: 'original' }], backupRoot);
    // Move the real backup elsewhere and symlink its old place: lexically the manifest
    // still sits under the backup root, but realpath reveals the escape.
    const escaped = join(root, 'escaped');
    mkdirSync(escaped, { recursive: true });
    const realBackup = join(backupRoot, id);
    renameSync(realBackup, join(escaped, id));
    symlinkSync(join(escaped, id), realBackup);
    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'invalid-id' });
    expect(readFileSync(target, 'utf8')).toBe('wrapped');
  });
});

describe('default backup root', () => {
  it('lives under the user sluice directory, never in the repo', () => {
    expect(defaultBackupRoot()).toContain(join('.sluice', 'backups'));
    expect(defaultBackupRoot()).not.toContain('Repos');
  });
});
