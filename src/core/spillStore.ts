import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Local store for tool responses that were too large to hand to the model.
 *
 * Design notes:
 * - One row in `spills` per stored response, with the full text in `spill_text`.
 * - The text is also split into fixed-size chunks and indexed by FTS5, so a search can report
 *   which on-demand page each match falls on without re-scanning the body.
 * - Pages are sliced on demand (code point boundaries, never inside a character), so a page can
 *   be any size the caller asks for.
 * - Rows expire (`ttlMs`) and are removed by `sweep()`, which also drops orphaned text, chunk
 *   and index rows.
 *
 * Security invariant: callers must mask secrets and personal data BEFORE calling `spill`.
 * Nothing unmasked may ever reach this store. The redaction stage that enforces this lands
 * with the Day-3 pipeline work.
 */

export const DEFAULT_PAGE_CHARS = 2_000;
export const DEFAULT_CHUNK_CHARS = 4_000;
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

export interface SpillStoreOptions {
  /** SQLite file path, or `:memory:`. Parent directories are created as needed. */
  readonly dbPath: string;
  /** Default characters per page, recorded with each spill. */
  readonly pageChars?: number;
  /** Characters per FTS5 chunk. */
  readonly chunkChars?: number;
  /** How long a spill is kept. */
  readonly ttlMs?: number;
  /** Injectable clock for tests. */
  readonly now?: () => number;
}

export interface SpillSummary {
  /** Short public identifier, for example `s7`. */
  readonly id: string;
  readonly toolName: string;
  readonly charCount: number;
  readonly pageCount: number;
  readonly pageChars: number;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
}

/** Live-spill counts for `stats` and `/metrics`. */
export interface SpillStoreStats {
  readonly spillCount: number;
  readonly charCount: number;
  readonly byTool: readonly { readonly tool: string; readonly count: number; readonly charCount: number }[];
}

export interface SpillPage {
  readonly text: string;
  readonly page: number;
  /** Page count for the page size actually used, not necessarily the spill's default. */
  readonly pageCount: number;
  readonly charStart: number;
  readonly charCount: number;
}

export interface SpillSearchMatch {
  /** First page (for the spill's default page size) the matching chunk falls on. */
  readonly page: number;
  /** Matching text with `[[` `]]` around the matched terms. */
  readonly snippet: string;
}

export interface SpillSearchResult {
  readonly pageChars: number;
  readonly pageCount: number;
  readonly matches: readonly SpillSearchMatch[];
}

/** Thrown when a search query is not valid FTS5 syntax. */
export class SpillQueryError extends Error {}

interface SpillRow {
  readonly id: number;
  readonly tool_name: string;
  readonly created_at_ms: number;
  readonly expires_at_ms: number;
  readonly char_count: number;
  readonly page_chars: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tool_name TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  char_count INTEGER NOT NULL,
  page_chars INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS spill_text (
  spill_id INTEGER PRIMARY KEY,
  body TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS spill_chunks USING fts5(body);
CREATE TABLE IF NOT EXISTS spill_chunk_map (
  fts_rowid INTEGER PRIMARY KEY,
  spill_id INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
  char_start INTEGER NOT NULL,
  UNIQUE (spill_id, chunk_index)
);
CREATE TABLE IF NOT EXISTS metrics (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
`;

const SEARCH_SQL = `
SELECT m.char_start AS char_start,
       snippet(spill_chunks, 0, '[[', ']]', ' … ', 12) AS snippet
FROM spill_chunks
JOIN spill_chunk_map m ON m.fts_rowid = spill_chunks.rowid
WHERE spill_chunks MATCH ? AND m.spill_id = ?
ORDER BY m.char_start
LIMIT ?
`;

export class SpillStore {
  readonly ttlMs: number;
  private readonly db: DatabaseSync;
  private readonly pageChars: number;
  private readonly chunkChars: number;
  private readonly now: () => number;
  private sweeper: ReturnType<typeof setInterval> | undefined;

  constructor(options: SpillStoreOptions) {
    this.pageChars = positiveInt(options.pageChars, DEFAULT_PAGE_CHARS, 'pageChars');
    this.chunkChars = positiveInt(options.chunkChars, DEFAULT_CHUNK_CHARS, 'chunkChars');
    this.ttlMs = positiveInt(options.ttlMs, DEFAULT_TTL_MS, 'ttlMs');
    this.now = options.now ?? Date.now;

    if (options.dbPath !== ':memory:') {
      mkdirSync(dirname(options.dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(options.dbPath);
    // Harmless on :memory: (reports "memory" there); durable and concurrent-safe on disk.
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec(SCHEMA);
    // Drop anything left over by a previous run.
    this.sweep();
  }

  /**
   * Stores `body` (already masked by the caller) and returns its summary.
   */
  spill(toolName: string, body: string): SpillSummary {
    const chars = Array.from(body);
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + this.ttlMs;
    const pageCount = Math.max(1, Math.ceil(chars.length / this.pageChars));

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const spillInfo = this.db
        .prepare(
          'INSERT INTO spills (tool_name, created_at_ms, expires_at_ms, char_count, page_chars) VALUES (?, ?, ?, ?, ?)',
        )
        .run(toolName, createdAtMs, expiresAtMs, chars.length, this.pageChars);
      const spillId = Number(spillInfo.lastInsertRowid);
      this.db.prepare('INSERT INTO spill_text (spill_id, body) VALUES (?, ?)').run(spillId, body);

      const insertChunk = this.db.prepare('INSERT INTO spill_chunks (body) VALUES (?)');
      const insertMap = this.db
        .prepare('INSERT INTO spill_chunk_map (fts_rowid, spill_id, chunk_index, char_start) VALUES (?, ?, ?, ?)');
      for (let index = 0; index * this.chunkChars < chars.length; index += 1) {
        const chunkBody = chars.slice(index * this.chunkChars, (index + 1) * this.chunkChars).join('');
        const chunkInfo = insertChunk.run(chunkBody);
        insertMap.run(Number(chunkInfo.lastInsertRowid), spillId, index, index * this.chunkChars);
      }
      this.db.exec('COMMIT');

      return {
        id: `s${spillId}`,
        toolName,
        charCount: chars.length,
        pageCount,
        pageChars: this.pageChars,
        createdAtMs,
        expiresAtMs,
      };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Returns one page of a stored spill, or `null` when the spill does not exist, has expired,
   * or the page is out of range.
   */
  fetchPage(id: string, page: number, pageChars?: number): SpillPage | null {
    if (!Number.isInteger(page) || page < 1) {
      return null;
    }
    const row = this.findLiveSpill(id);
    if (!row) {
      return null;
    }
    const size = pageChars ?? row.page_chars;
    const bodyRow = this.db.prepare('SELECT body FROM spill_text WHERE spill_id = ?').get(row.id) as
      | { readonly body: string }
      | undefined;
    if (!bodyRow) {
      this.deleteSpill(row.id);
      return null;
    }

    const chars = Array.from(bodyRow.body);
    const pageCount = Math.max(1, Math.ceil(chars.length / size));
    if (page > pageCount) {
      return null;
    }
    const charStart = (page - 1) * size;
    const text = chars.slice(charStart, charStart + size).join('');
    return { text, page, pageCount, charStart, charCount: Array.from(text).length };
  }

  /**
   * Full-text search inside one spill. Returns `null` when the spill does not exist or has
   * expired, and throws {@link SpillQueryError} when the query is not valid FTS5 syntax.
   *
   * Hyphens and other punctuation break FTS5 query syntax, and values worth searching for
   * (tokens such as `sk-proj-...`) are full of them. When the query does not parse, it is
   * retried once as a quoted phrase, so plain searches always work; explicit FTS5 syntax
   * still works because it is tried first.
   */
  search(id: string, query: string, limit: number): SpillSearchResult | null {
    const row = this.findLiveSpill(id);
    if (!row) {
      return null;
    }
    let rows: { readonly char_start: number; readonly snippet: string }[];
    try {
      rows = this.matchChunks(row.id, query, limit);
    } catch (error) {
      const quoted = `"${query.replaceAll('"', '""')}"`;
      try {
        rows = this.matchChunks(row.id, quoted, limit);
      } catch {
        throw new SpillQueryError(
          `Invalid FTS5 query: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const pageChars = row.page_chars;
    const pageCount = Math.max(1, Math.ceil(row.char_count / pageChars));
    return {
      pageChars,
      pageCount,
      matches: rows.map((match) => ({
        page: Math.floor(match.char_start / pageChars) + 1,
        snippet: match.snippet,
      })),
    };
  }

  private matchChunks(spillId: number, query: string, limit: number): { readonly char_start: number; readonly snippet: string }[] {
    return this.db.prepare(SEARCH_SQL).all(query, spillId, limit) as {
      readonly char_start: number;
      readonly snippet: string;
    }[];
  }

  /** Deletes expired spills and their orphaned rows. Returns how many spills were removed. */
  sweep(): number {
    const info = this.db.prepare('DELETE FROM spills WHERE expires_at_ms <= ?').run(this.now());
    const deleted = Number(info.changes);
    if (deleted === 0) {
      return 0;
    }
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM spill_chunk_map WHERE spill_id NOT IN (SELECT id FROM spills)');
      this.db.exec('DELETE FROM spill_chunks WHERE rowid NOT IN (SELECT fts_rowid FROM spill_chunk_map)');
      this.db.exec('DELETE FROM spill_text WHERE spill_id NOT IN (SELECT id FROM spills)');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return deleted;
  }

  /** Starts periodic sweeping on an unref'd timer. Returns a stop function. */
  startSweeper(intervalMs = 60_000): () => void {
    this.stopSweeper();
    this.sweeper = setInterval(() => {
      this.sweep();
    }, intervalMs);
    this.sweeper.unref();
    return () => this.stopSweeper();
  }

  stopSweeper(): void {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = undefined;
    }
  }

  close(): void {
    this.stopSweeper();
    this.db.close();
  }

  /** Metadata for one live spill, or `null` when it does not exist or has expired. */
  summary(id: string): SpillSummary | null {
    const row = this.findLiveSpill(id);
    if (!row) {
      return null;
    }
    return {
      id: `s${row.id}`,
      toolName: row.tool_name,
      charCount: row.char_count,
      pageCount: Math.max(1, Math.ceil(row.char_count / row.page_chars)),
      pageChars: row.page_chars,
      createdAtMs: row.created_at_ms,
      expiresAtMs: row.expires_at_ms,
    };
  }

  /** Live-spill counts, overall and per tool. */
  stats(): SpillStoreStats {
    const total = this.db
      .prepare('SELECT COUNT(*) AS count, COALESCE(SUM(char_count), 0) AS chars FROM spills WHERE expires_at_ms > ?')
      .get(this.now()) as { readonly count: number; readonly chars: number };
    const byTool = this.db
      .prepare(
        'SELECT tool_name AS tool, COUNT(*) AS count, COALESCE(SUM(char_count), 0) AS charCount ' +
          'FROM spills WHERE expires_at_ms > ? GROUP BY tool_name ORDER BY count DESC, tool ASC',
      )
      .all(this.now()) as { readonly tool: string; readonly count: number; readonly charCount: number }[];
    return { spillCount: total.count, charCount: total.chars, byTool };
  }

  /**
   * Adds `delta` to a named counter (for example `responses_spilled` or `redacted_EMAIL`).
   * Counters persist in the database, so `sluice stats` and `/metrics` see totals across
   * proxy sessions, not just the current one.
   */
  incrementMetric(key: string, delta = 1): void {
    this.db
      .prepare(
        'INSERT INTO metrics (key, value) VALUES (?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET value = value + excluded.value',
      )
      .run(key, delta);
  }

  /** All persistent counters as a plain object. */
  metrics(): Record<string, number> {
    const rows = this.db.prepare('SELECT key, value FROM metrics').all() as {
      readonly key: string;
      readonly value: number;
    }[];
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  /** Finds a spill that still exists and has not expired; deletes it if it has. */
  private findLiveSpill(id: string): SpillRow | null {
    const match = /^s(\d+)$/.exec(id);
    if (!match) {
      return null;
    }
    const row = this.db
      .prepare(
        'SELECT id, tool_name, created_at_ms, expires_at_ms, char_count, page_chars FROM spills WHERE id = ?',
      )
      .get(Number(match[1])) as SpillRow | undefined;
    if (!row) {
      return null;
    }
    if (row.expires_at_ms <= this.now()) {
      this.deleteSpill(row.id);
      return null;
    }
    return row;
  }

  private deleteSpill(spillId: number): void {
    this.db.exec('BEGIN');
    try {
      const rowids = this.db
        .prepare('SELECT fts_rowid FROM spill_chunk_map WHERE spill_id = ?')
        .all(spillId) as { readonly fts_rowid: number }[];
      const deleteChunk = this.db.prepare('DELETE FROM spill_chunks WHERE rowid = ?');
      for (const { fts_rowid } of rowids) {
        deleteChunk.run(fts_rowid);
      }
      this.db.prepare('DELETE FROM spill_chunk_map WHERE spill_id = ?').run(spillId);
      this.db.prepare('DELETE FROM spill_text WHERE spill_id = ?').run(spillId);
      this.db.prepare('DELETE FROM spills WHERE id = ?').run(spillId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function positiveInt(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}
