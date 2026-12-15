import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SpillQueryError, SpillStore } from '../src/core/spillStore.js';

const TEXT =
  'the inbound shipment is delayed because the carrier invoice was not paid. ' +
  'customs paperwork lists forty pallets of planner parts. ';

function makeStore(options: { ttlMs?: number; now?: () => number; pageChars?: number } = {}): SpillStore {
  return new SpillStore({
    dbPath: ':memory:',
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.pageChars !== undefined ? { pageChars: options.pageChars } : {}),
  });
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const tempDirs: string[] = [];

describe('SpillStore paging', () => {
  it('reconstructs the original text from all pages', () => {
    const store = makeStore();
    const body = TEXT.repeat(100);
    const charCount = Array.from(body).length;
    const pageCount = Math.max(1, Math.ceil(charCount / 2_000));
    const summary = store.spill('noisy_list', body);

    expect(summary.charCount).toBe(charCount);
    expect(summary.pageCount).toBe(pageCount);
    expect(summary.id).toMatch(/^s\d+$/);

    const collected: string[] = [];
    for (let page = 1; page <= summary.pageCount; page += 1) {
      const result = store.fetchPage(summary.id, page);
      expect(result).not.toBeNull();
      collected.push(result!.text);
    }
    expect(collected.join('')).toBe(body);
    store.close();
  });

  it('slices at code point boundaries, never inside a character', () => {
    const store = makeStore();
    const body = 'a'.repeat(1_999) + '😀' + 'b'.repeat(500);
    const summary = store.spill('t', body);

    const firstPage = store.fetchPage(summary.id, 1)!;
    expect(Array.from(firstPage.text)).toHaveLength(2_000);
    expect(firstPage.text.endsWith('😀')).toBe(true);
    expect(store.fetchPage(summary.id, 2)!.text.startsWith('b')).toBe(true);
    store.close();
  });

  it('supports a caller-chosen page size', () => {
    const store = makeStore();
    const body = TEXT.repeat(10);
    const summary = store.spill('t', body);

    const page = store.fetchPage(summary.id, 1, 100)!;
    expect(page.text).toBe(Array.from(body).slice(0, 100).join(''));
    expect(page.pageCount).toBe(Math.ceil(Array.from(body).length / 100));
    store.close();
  });

  it('returns null for out-of-range pages and malformed ids', () => {
    const store = makeStore();
    const summary = store.spill('t', TEXT);
    const pageCount = summary.pageCount;

    expect(store.fetchPage(summary.id, pageCount + 1)).toBeNull();
    expect(store.fetchPage(summary.id, 0)).toBeNull();
    expect(store.fetchPage(summary.id, -1)).toBeNull();
    expect(store.fetchPage(summary.id, 1.5)).toBeNull();
    expect(store.fetchPage('bogus', 1)).toBeNull();
    expect(store.fetchPage('s999999', 1)).toBeNull();
    store.close();
  });

  it('accepts an empty body', () => {
    const store = makeStore();
    const summary = store.spill('t', '');
    expect(summary.pageCount).toBe(1);
    expect(store.fetchPage(summary.id, 1)!.text).toBe('');
    expect(store.search(summary.id, 'anything', 10)!.matches).toHaveLength(0);
    store.close();
  });
});

describe('SpillStore search', () => {
  it('finds matches with the page they fall on', () => {
    const store = makeStore();
    const filler = 'x'.repeat(9_000);
    const body = `${filler} the needle is here ${'y'.repeat(500)}`;
    const summary = store.spill('t', body);

    const result = store.search(summary.id, 'needle', 10)!;
    expect(result.matches).toHaveLength(1);
    // The match is at char 9_000+4... it sits on page floor(9000/2000)+1 = 5.
    expect(result.matches[0]!.page).toBe(5);
    expect(result.matches[0]!.snippet).toContain('[[needle]]');
    store.close();
  });

  it('honours the limit and reports zero matches', () => {
    const store = makeStore();
    // One match per 4,000-char chunk: FTS5 reports matching rows, not occurrences.
    const block = `alpha ${'x'.repeat(3_994)}`;
    const body = block.repeat(3);
    const summary = store.spill('t', body);

    expect(store.search(summary.id, 'alpha', 2)!.matches).toHaveLength(2);
    expect(store.search(summary.id, 'alpha', 50)!.matches).toHaveLength(3);
    expect(store.search(summary.id, 'zeta', 10)!.matches).toHaveLength(0);
    store.close();
  });

  it('returns null for unknown spills and salvages broken queries as phrases', () => {
    const store = makeStore();
    expect(store.search('s999999', 'x', 10)).toBeNull();

    const summary = store.spill('t', TEXT);
    // Not valid FTS5 syntax on its own, but the quoted fallback makes it a plain search.
    expect(() => store.search(summary.id, '"unclosed', 10)).not.toThrow();
    expect(store.search(summary.id, '"unclosed', 10)!.matches).toHaveLength(0);
    store.close();
  });

  it('falls back to a quoted phrase when the query is not valid FTS5 syntax', () => {
    const store = makeStore();
    const body = 'the token sk-proj-abc123 appears here';
    const summary = store.spill('t', body);

    // The hyphen breaks the raw query; the quoted fallback still finds it.
    const result = store.search(summary.id, 'sk-proj-abc123', 10)!;
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.snippet).toContain('[[sk-proj-abc123]]');
    // A quoted query keeps working through the fallback too.
    expect(store.search(summary.id, '"sk-proj-abc123"', 10)!.matches).toHaveLength(1);
    store.close();
  });
});

describe('SpillStore expiry', () => {
  it('hides and deletes expired spills', () => {
    let now = 1_000;
    const store = makeStore({ ttlMs: 5_000, now: () => now });
    const summary = store.spill('t', TEXT);

    now = 5_999;
    expect(store.fetchPage(summary.id, 1)).not.toBeNull();
    now = 6_000;
    expect(store.fetchPage(summary.id, 1)).toBeNull();
    expect(store.search(summary.id, 'inbound', 10)).toBeNull();
    // The expired row is gone for good, not just hidden.
    expect(store.sweep()).toBe(0);
    store.close();
  });

  it('sweeps expired spills and leaves live ones alone', () => {
    let now = 1_000;
    const store = makeStore({ ttlMs: 7_000, now: () => now });
    const stale = store.spill('stale', TEXT);
    now = 2_000;
    const live = store.spill('live', TEXT);

    // stale expires at 8_000, live at 9_000.
    now = 8_000;
    expect(store.sweep()).toBe(1);
    expect(store.fetchPage(live.id, 1)).not.toBeNull();
    expect(store.fetchPage(stale.id, 1)).toBeNull();
    store.close();
  });
});

describe('SpillStore metrics and stats', () => {
  it('increments counters and reads them back', () => {
    const store = makeStore();
    store.incrementMetric('responses_seen', 3);
    store.incrementMetric('responses_seen');
    store.incrementMetric('redacted_EMAIL', 2);

    expect(store.metrics()).toEqual({ responses_seen: 4, redacted_EMAIL: 2 });
    store.close();
  });

  it('persists counters across store instances in a file database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sluice-store-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'metrics.db');

    const first = new SpillStore({ dbPath });
    first.incrementMetric('responses_spilled', 7);
    first.close();

    const second = new SpillStore({ dbPath });
    expect(second.metrics()).toEqual({ responses_spilled: 7 });
    second.close();
  });

  it('summarizes live spills per tool and hides expired ones', () => {
    let now = 1_000;
    const store = makeStore({ ttlMs: 10_000, now: () => now });
    store.spill('noisy_list', 'x'.repeat(3_000));
    store.spill('noisy_list', 'y'.repeat(2_000));
    now = 2_000;
    store.spill('echo', 'z'.repeat(1_000));
    now = 20_000; // everything expired now, but stats() counts only live rows at "now"

    expect(store.stats()).toEqual({ spillCount: 0, charCount: 0, byTool: [] });

    now = 5_000; // all three live again
    const stats = store.stats();
    expect(stats.spillCount).toBe(3);
    expect(stats.charCount).toBe(6_000);
    expect(stats.byTool).toEqual([
      { tool: 'noisy_list', count: 2, charCount: 5_000 },
      { tool: 'echo', count: 1, charCount: 1_000 },
    ]);
    store.close();
  });

  it('exposes a summary for inspect and the API', () => {
    let now = 1_000;
    const store = makeStore({ ttlMs: 10_000, now: () => now });
    const summary = store.spill('noisy_list', 'x'.repeat(5_000));

    expect(store.summary(summary.id)).toEqual({
      id: summary.id,
      toolName: 'noisy_list',
      charCount: 5_000,
      pageCount: 3,
      pageChars: 2_000,
      createdAtMs: 1_000,
      expiresAtMs: 11_000,
    });
    expect(store.summary('s999999')).toBeNull();
    expect(store.summary('bogus')).toBeNull();
    store.close();
  });
});

describe('SpillStore persistence', () => {
  it('keeps spills across store instances in a file database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sluice-store-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'nested', 'spills.db');

    const first = new SpillStore({ dbPath });
    const summary = first.spill('noisy_list', TEXT);
    first.close();

    const second = new SpillStore({ dbPath });
    expect(second.fetchPage(summary.id, 1)!.text).toBe(TEXT);
    second.close();
  });
});
