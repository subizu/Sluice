import { describe, expect, it } from 'vitest';
import { createHttpApi } from '../src/adapters/httpApi.js';
import { SpillStore } from '../src/core/spillStore.js';

/**
 * The API is exercised through Hono's `app.request`, which runs the real routing and
 * handlers without a socket; the serve/loopback wiring itself is covered by the e2e suite.
 */

const VERSION = '0.0.1-test';

function makeApi(seed?: (store: SpillStore) => void): { api: ReturnType<typeof createHttpApi>; store: SpillStore } {
  const store = new SpillStore({ dbPath: ':memory:' });
  seed?.(store);
  return { api: createHttpApi({ store, version: VERSION }), store };
}

const asJson = async (response: Response): Promise<Record<string, unknown>> =>
  (await response.json()) as Record<string, unknown>;

describe('GET /health', () => {
  it('reports ok with the version', async () => {
    const { api } = makeApi();

    const response = await api.request('/health');

    expect(response.status).toBe(200);
    expect(await asJson(response)).toEqual({ ok: true, version: VERSION });
  });
});

describe('GET /metrics', () => {
  it('reports live spill stats, counters and savings', async () => {
    const { api } = makeApi((store) => {
      store.spill('noisy_list', 'x'.repeat(1_000));
      store.incrementMetric('responses_seen', 3);
      store.incrementMetric('bytes_seen', 10_000);
      store.incrementMetric('bytes_delivered', 1_000);
    });

    const body = await asJson(await api.request('/metrics'));

    expect(body.store).toEqual({
      spillCount: 1,
      charCount: 1_000,
      byTool: [{ tool: 'noisy_list', count: 1, charCount: 1_000 }],
    });
    expect(body.metrics).toMatchObject({ responses_seen: 3, bytes_seen: 10_000, bytes_delivered: 1_000 });
    expect(body.savedBytes).toBe(9_000);
  });

  it('is valid on an empty store', async () => {
    const { api } = makeApi();

    const body = await asJson(await api.request('/metrics'));

    expect(body.store).toEqual({ spillCount: 0, charCount: 0, byTool: [] });
    expect(body.savedBytes).toBe(0);
  });
});

describe('GET /spills/:id', () => {
  it('returns the summary and the first page by default', async () => {
    const { api } = makeApi((store) => {
      store.spill('noisy_list', 'x'.repeat(5_000));
    });

    const body = await asJson(await api.request('/spills/s1'));

    expect(body.toolName).toBe('noisy_list');
    expect(body.pageCount).toBe(3);
    expect((body.page as { text: string }).text).toBe('x'.repeat(2_000));
  });

  it('honours ?page and ?size', async () => {
    const { api } = makeApi((store) => {
      store.spill('t', 'abcdefghij');
    });

    const body = await asJson(await api.request('/spills/s1?page=2&size=3'));

    expect((body.page as { text: string; page: number }).text).toBe('def');
  });

  it('caps the page size', async () => {
    const { api } = makeApi((store) => {
      store.spill('t', 'x'.repeat(300));
    });

    const body = await asJson(await api.request('/spills/s1?size=100000'));

    expect((body.page as { text: string }).text).toHaveLength(300);
  });

  it('answers 404 for unknown spills and out-of-range pages', async () => {
    const { api } = makeApi((store) => {
      store.spill('t', 'x'.repeat(10));
    });

    expect((await api.request('/spills/s99')).status).toBe(404);
    expect((await api.request('/spills/nope')).status).toBe(404);
    expect((await api.request('/spills/s1?page=5')).status).toBe(404);
  });

  it('answers 400 for malformed paging parameters', async () => {
    const { api } = makeApi((store) => {
      store.spill('t', 'x'.repeat(10));
    });

    expect((await api.request('/spills/s1?page=0')).status).toBe(400);
    expect((await api.request('/spills/s1?page=abc')).status).toBe(400);
    expect((await api.request('/spills/s1?size=-1')).status).toBe(400);
  });

  it('hides expired spills', async () => {
    let now = 1_000;
    const store = new SpillStore({ dbPath: ':memory:', ttlMs: 1_000, now: () => now });
    const api = createHttpApi({ store, version: VERSION });
    store.spill('t', 'x'.repeat(10));
    now = 5_000;

    expect((await api.request('/spills/s1')).status).toBe(404);
    store.close();
  });
});
