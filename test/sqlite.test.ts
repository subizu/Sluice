import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Day 1 gate from the roadmap: confirm that the built-in `node:sqlite` on this Node version
 * supports everything the spill store needs, so no native addon has to be installed.
 */

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function compileOptions(db: DatabaseSync): string[] {
  return db
    .prepare('PRAGMA compile_options')
    .all()
    .map((row) => String(row.compile_options));
}

describe('node:sqlite', () => {
  it('is compiled with FTS5 full-text search', () => {
    const db = new DatabaseSync(':memory:');
    expect(compileOptions(db)).toContain('ENABLE_FTS5');
    db.close();
  });

  it('creates an FTS5 table and matches a search query', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE VIRTUAL TABLE spills USING fts5(body)');
    db.prepare('INSERT INTO spills (rowid, body) VALUES (?, ?)').run(1, 'the inbound shipment is delayed');
    db.prepare('INSERT INTO spills (rowid, body) VALUES (?, ?)').run(2, 'carrier invoice paid');

    const hits = db
      .prepare('SELECT rowid AS id, highlight(spills, 0, \'[\', \']\') AS snippet FROM spills WHERE spills MATCH ? ORDER BY rowid')
      .all('inbound');

    expect(hits).toEqual([{ id: 1, snippet: 'the [inbound] shipment is delayed' }]);
    db.close();
  });

  it('switches an on-disk database to WAL mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sluice-sqlite-'));
    tempDirs.push(dir);
    const db = new DatabaseSync(join(dir, 'spills.db'));

    db.exec('PRAGMA journal_mode = WAL');
    db.exec('CREATE TABLE spills (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
    db.prepare('INSERT INTO spills (id, body) VALUES (?, ?)').run('a1', 'hello');

    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('SELECT COUNT(*) AS count FROM spills').get()).toEqual({ count: 1 });
    db.close();
  });
});
