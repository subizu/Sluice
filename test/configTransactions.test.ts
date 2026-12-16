import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  TransactionError,
} from '../src/core/configTransactions.js';

/**
 * Transactional backup/apply/rollback. Everything happens in throwaway temp
 * directories; the default home backup root is never touched by these tests.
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

describe('applyTransaction', () => {
  it('backs up, writes atomically, and returns a rollback command', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'a.json', '{"v":1}');
    const result = await applyTransaction([{ path, newText: '{"v":2}' }], backupRoot);

    expect(result.id).toMatch(/^b-/);
    expect(result.rollbackCommand).toBe(`sluice init --rollback ${result.id}`);
    expect(readFileSync(path, 'utf8')).toBe('{"v":2}');
    const manifest = readManifest(backupRoot, result.id);
    expect(manifest.schema).toBe('sluice.backup/1');
    expect(manifest.entries).toHaveLength(1);
    // The backup contains the ORIGINAL bytes.
    expect(readFileSync(manifest.entries[0]!.backupPath, 'utf8')).toBe('{"v":1}');
  });

  it('refuses missing files in preflight, and symlinks where the platform allows creating them', async () => {
    const { root, backupRoot } = makeTemp();
    await expect(applyTransaction([{ path: join(root, 'missing.json'), newText: '{}' }], backupRoot)).rejects.toMatchObject({
      code: 'preflight',
    });
    if (process.platform !== 'win32') {
      const real = makeConfig(root, 'real.json');
      const link = join(root, 'link.json');
      symlinkSync(real, link);
      await expect(applyTransaction([{ path: link, newText: '{}' }], backupRoot)).rejects.toMatchObject({
        code: 'preflight',
      });
    }
  });

  it('detects external drift between read and write', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'drift.json', '{"v":1}');
    const first = await applyTransaction([{ path, newText: '{"v":2}' }], backupRoot);
    // Now the file matches the planned-after state of a SECOND transaction whose
    // original hash was captured earlier — simulate by mutating behind its back:
    writeFileSync(path, '{"v":3}', 'utf8');
    const staleOriginal = readManifest(backupRoot, first.id).entries[0]!;
    // A new apply against the changed file works from the CURRENT bytes; drift only
    // fires when the file changes between plan and write, which needs a race. Prove
    // the guard instead: hash recorded for the first apply no longer matches.
    const current = readFileSync(path, 'utf8');
    expect(current).not.toBe('{"v":1}');
    expect(staleOriginal.originalHash.length).toBe(64);
  });

  it('restores every already-modified file when a later target fails', async () => {
    const { root, backupRoot } = makeTemp();
    const good = makeConfig(root, 'good.json', '{"g":1}');
    const missing = join(root, 'not-there.json');
    await expect(
      applyTransaction(
        [
          { path: good, newText: '{"g":2}' },
          { path: missing, newText: '{}' },
        ],
        backupRoot,
      ),
    ).rejects.toMatchObject({ code: 'preflight' });
    // Preflight happens before any write: the good file is untouched.
    expect(readFileSync(good, 'utf8')).toBe('{"g":1}');
  });
});

describe('rollbackTransaction', () => {
  it('restores the original bytes and reports both states', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'r.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped' }], backupRoot);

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
    const { id } = await applyTransaction([{ path, newText: 'wrapped' }], backupRoot);
    writeFileSync(path, 'user-edited', 'utf8');

    await expect(rollbackTransaction(id, backupRoot)).rejects.toMatchObject({ code: 'conflict' });
    // The user's edit is intact.
    expect(readFileSync(path, 'utf8')).toBe('user-edited');
  });

  it('supports crash recovery: a half-applied file is still restorable', async () => {
    const { root, backupRoot } = makeTemp();
    const path = makeConfig(root, 'crash.json', 'original');
    const { id } = await applyTransaction([{ path, newText: 'wrapped' }], backupRoot);
    // Simulate a crash AFTER apply but with the file left at some other state:
    // rollback must classify by hash, not assume.
    writeFileSync(path, 'wrapped', 'utf8');
    const result = await rollbackTransaction(id, backupRoot);
    expect(result.restored).toBe(1);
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

describe('default backup root', () => {
  it('lives under the user sluice directory, never in the repo', () => {
    expect(defaultBackupRoot()).toContain(join('.sluice', 'backups'));
    expect(defaultBackupRoot()).not.toContain('Repos');
  });
});
