import { Hono } from 'hono';
import type { SpillStore } from '../core/spillStore.js';

/**
 * Local REST API for a running proxy, on `sluice wrap --http-port N`.
 *
 * Routes:
 * - `GET /health`       — liveness and version
 * - `GET /metrics`      — persistent counters plus live spill stats
 * - `GET /spills/:id`   — one stored spill; `?page=N&size=C` returns that page's text
 *
 * The API is read-only: spills are already masked, and nothing here can modify proxy rules.
 * It binds to loopback only; remote exposure arrives with the Phase-2 gateway.
 */

export interface HttpApiOptions {
  readonly store: SpillStore;
  readonly version: string;
}

/** Maximum page size served over HTTP, so one request cannot drag a whole spill back in. */
const MAX_PAGE_CHARS = 100_000;

export function createHttpApi(options: HttpApiOptions): Hono {
  const { store, version } = options;
  const app = new Hono();

  app.get('/health', (context) => context.json({ ok: true, version }));

  app.get('/metrics', (context) => {
    const metrics = store.metrics();
    const savedBytes = (metrics.bytes_seen ?? 0) - (metrics.bytes_delivered ?? 0);
    return context.json({ store: store.stats(), metrics, savedBytes });
  });

  app.get('/spills/:id', (context) => {
    const id = context.req.param('id');
    const summary = store.summary(id);
    if (!summary) {
      return context.json({ error: `No spill "${id}", or it has expired.` }, 404);
    }
    const page = positiveInt(context.req.query('page'), 1);
    const size = positiveInt(context.req.query('size'), summary.pageChars);
    if (page === null || size === null) {
      return context.json({ error: 'page and size must be positive whole numbers.' }, 400);
    }
    const result = store.fetchPage(id, page, Math.min(size, MAX_PAGE_CHARS));
    if (!result) {
      return context.json({ error: `No page ${page} in spill "${id}".` }, 404);
    }
    return context.json({ ...summary, page: result });
  });

  return app;
}

function positiveInt(raw: string | undefined, fallback: number): number | null {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  if (!/^\d+$/.test(raw) || Number(raw) < 1) {
    return null;
  }
  return Number(raw);
}
