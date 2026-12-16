import { afterAll, describe, expect, it } from 'vitest';
import type { ReplyFn } from '../src/adapters/mcpProxy.js';
import type { JSONRPCMessage, JSONRPCRequest, JSONRPCResultResponse } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  Pipeline,
  SLUICE_FETCH_PAGE,
  SLUICE_SEARCH_SPILL,
  VIRTUAL_TOOL_NAMES,
} from '../src/core/pipeline.js';
import { Projector } from '../src/core/projector.js';
import { Redactor } from '../src/core/redactor.js';
import { SpillQueryError, SpillStore } from '../src/core/spillStore.js';

/** Drives the pipeline in isolation: no processes, no streams, just messages. */

const BIG_TEXT = `{"items":[${'"the inbound shipment is delayed",'.repeat(600)}"end"]}`;

function makePipeline(options: { maxResponseBytes?: number; ttlMs?: number; redactor?: boolean; projection?: Record<string, { drop?: string[]; keep?: string[] }> } = {}): {
  pipeline: Pipeline;
  store: SpillStore;
  replies: JSONRPCMessage[];
  reply: ReplyFn;
} {
  const store = new SpillStore({
    dbPath: ':memory:',
    ...(options.ttlMs !== undefined ? { ttlMs: options.ttlMs } : {}),
  });
  const pipeline = new Pipeline({
    store,
    ...(options.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {}),
    ...(options.redactor === false ? {} : { redactor: new Redactor() }),
    ...(options.projection !== undefined ? { projector: new Projector(options.projection) } : {}),
  });
  const replies: JSONRPCMessage[] = [];
  const reply: ReplyFn = (message) => {
    replies.push(message);
  };
  return { pipeline, store, replies, reply };
}

const request = (id: number | string, method: string, params?: object): JSONRPCRequest =>
  ({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) as unknown as JSONRPCRequest;

const callRequest = (id: number | string, name: string, args?: object): JSONRPCRequest =>
  request(id, 'tools/call', { name, arguments: args ?? {} });

const response = (id: number | string, result: object): JSONRPCResultResponse =>
  ({ jsonrpc: '2.0', id, result }) as unknown as JSONRPCResultResponse;

const firstReplyText = (replies: readonly JSONRPCMessage[]): string => {
  const message = replies[0] as { readonly result?: { readonly content?: { readonly type: string; readonly text: string }[] } };
  return message.result!.content![0]!.text;
};

const stores: SpillStore[] = [];

afterAll(() => {
  for (const store of stores) {
    store.close();
  }
});

type PipelineTestOptions = Parameters<typeof makePipeline>[0];

function trackedPipeline(options: PipelineTestOptions = {}): ReturnType<typeof makePipeline> {
  const made = makePipeline(options);
  stores.push(made.store);
  return made;
}

describe('Pipeline virtual tool injection', () => {
  it('appends both tools to a tools/list response', async () => {
    const { pipeline, reply } = trackedPipeline();
    await pipeline.handle(request(1, 'tools/list'), 'toUpstream', reply);

    const replaced = await pipeline.handle(
      response(1, { tools: [{ name: 'echo', description: 'd', inputSchema: { type: 'object' } }] }),
      'toClient',
      reply,
    );

    const tools = (replaced as JSONRPCResultResponse).result.tools as {
      name: string;
      inputSchema?: Record<string, unknown>;
    }[];
    expect(tools.map((tool) => tool.name)).toEqual(['echo', ...VIRTUAL_TOOL_NAMES]);
    expect(tools[1]!.inputSchema).toBeDefined();
  });

  it('does not inject tools the upstream already owns', async () => {
    const { pipeline, reply } = trackedPipeline();
    await pipeline.handle(request(1, 'tools/list'), 'toUpstream', reply);
    const upstreamTools = VIRTUAL_TOOL_NAMES.map((name) => ({ name, inputSchema: { type: 'object' } }));

    const replaced = await pipeline.handle(response(1, { tools: upstreamTools }), 'toClient', reply);

    expect(replaced).toBeUndefined();
    // And a call to the upstream-owned name must be forwarded, not answered locally.
    const forwarded = await pipeline.handle(callRequest(2, SLUICE_FETCH_PAGE, { spill_id: 's1' }), 'toUpstream', reply);
    expect(forwarded).toBeUndefined();
  });

  it('leaves tools/list responses it cannot attribute alone', async () => {
    const { pipeline, reply } = trackedPipeline();
    const unattributed = response(9, { tools: [{ name: 'echo' }] });
    expect(await pipeline.handle(unattributed, 'toClient', reply)).toBeUndefined();
  });
});

describe('Pipeline virtual tool calls', () => {
  it('answers sluice_fetch_page from the store and drops the request', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline();
    const summary = store.spill('noisy_list', 'first page content second page content');

    const result = await pipeline.handle(
      callRequest(7, SLUICE_FETCH_PAGE, { spill_id: summary.id, page: 1, page_size: 6 }),
      'toUpstream',
      reply,
    );

    expect(result).toBeNull();
    expect(firstReplyText(replies)).toContain('first ');
    expect(firstReplyText(replies)).toMatch(/\[sluice page 1\/7 of spill/);
    expect(replies[0]).toMatchObject({ jsonrpc: '2.0', id: 7 });
  });

  it('appends a page marker only when there is more than one page', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline();
    const summary = store.spill('t', 'one two three four');

    await pipeline.handle(callRequest(1, SLUICE_FETCH_PAGE, { spill_id: summary.id, page: 1, page_size: 4 }), 'toUpstream', reply);
    expect(firstReplyText(replies)).toMatch(/\[sluice page 1\/5 of spill/);

    replies.length = 0;
    await pipeline.handle(callRequest(2, SLUICE_FETCH_PAGE, { spill_id: summary.id, page: 2, page_size: 4 }), 'toUpstream', reply);
    expect(firstReplyText(replies)).toContain('two ');
    expect(firstReplyText(replies)).toMatch(/\[sluice page 2\/5/);

    replies.length = 0;
    await pipeline.handle(callRequest(3, SLUICE_FETCH_PAGE, { spill_id: summary.id, page: 1, page_size: 100 }), 'toUpstream', reply);
    expect(firstReplyText(replies)).toBe('one two three four');
  });

  it('answers sluice_search_spill with page-mapped snippets', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline();
    const filler = 'x'.repeat(4_100);
    const summary = store.spill('t', `${filler} the needle is here`);

    await pipeline.handle(
      callRequest(5, SLUICE_SEARCH_SPILL, { spill_id: summary.id, query: 'needle' }),
      'toUpstream',
      reply,
    );

    const parsed = JSON.parse(firstReplyText(replies)) as { matches: { page: number; snippet: string }[] };
    expect(parsed.matches[0]!.page).toBe(3);
    expect(parsed.matches[0]!.snippet).toContain('[[needle]]');
  });

  it('reports no matches as plain text', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline();
    const summary = store.spill('t', 'nothing to see');

    await pipeline.handle(callRequest(5, SLUICE_SEARCH_SPILL, { spill_id: summary.id, query: 'needle' }), 'toUpstream', reply);
    expect(firstReplyText(replies)).toMatch(/No matches/);
  });

  it('rejects invalid arguments, unknown spills and invalid queries', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline();
    const summary = store.spill('t', 'some content here');

    const fetchCases: object[] = [
      { spill_id: summary.id, page: 0 },
      { spill_id: summary.id, page: '1' },
      { spill_id: 's424242', page: 1 },
      { spill_id: summary.id, page: 1, page_size: 0 },
    ];
    for (const args of fetchCases) {
      await pipeline.handle(callRequest(1, SLUICE_FETCH_PAGE, args), 'toUpstream', reply);
      expect(firstReplyText(replies)).toMatch(/^\[sluice\]/);
      replies.length = 0;
    }

    const searchCases: object[] = [
      { spill_id: 's424242', query: 'needle' },
      { spill_id: summary.id, query: '' },
      { spill_id: summary.id, query: 'needle', limit: 0 },
    ];
    for (const args of searchCases) {
      await pipeline.handle(callRequest(2, SLUICE_SEARCH_SPILL, args), 'toUpstream', reply);
      expect(firstReplyText(replies)).toMatch(/^\[sluice\]/);
      replies.length = 0;
    }
  });
});

describe('Pipeline redaction and projection stages', () => {
  it('redacts a small response in place', async () => {
    const { pipeline, reply } = trackedPipeline();
    await pipeline.handle(callRequest(1, 'get_user'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: 'user alice@acme.test paid with 4242 4242 4242 4242' }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;

    const text = (replaced.result as { content: { text: string }[] }).content[0]!.text;
    expect(text).toBe('user [EMAIL_1] paid with [CARD_1]');
    expect(text).not.toContain('alice@');
  });

  it('stores only redacted text when it spills', async () => {
    const { pipeline, store, reply } = trackedPipeline({ maxResponseBytes: 100 });
    await pipeline.handle(callRequest(1, 'noisy_list'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: `${'x'.repeat(200)} alice@acme.test` }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;
    const spillId = (replaced.result as { structuredContent: { sluice: { spill_id: string } } })
      .structuredContent.sluice.spill_id;

    // The security invariant: nothing raw ever reaches the store.
    const stored = store.fetchPage(spillId, 1, 1_000_000)!;
    expect(stored.text).toContain('[EMAIL_1]');
    expect(stored.text).not.toContain('alice@acme.test');
    // The preview in the notice comes from the redacted body too.
    const notice = (replaced.result as { content: { text: string }[] }).content[0]!.text;
    expect(notice).not.toContain('alice@acme.test');
  });

  it('keeps raw text when no redactor is configured', async () => {
    const made = makePipeline({ maxResponseBytes: 100, redactor: false });
    stores.push(made.store);
    const { pipeline, store, reply } = made;
    await pipeline.handle(callRequest(1, 't'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: `${'x'.repeat(200)} alice@acme.test` }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;
    const spillId = (replaced.result as { structuredContent: { sluice: { spill_id: string } } })
      .structuredContent.sluice.spill_id;

    expect(store.fetchPage(spillId, 1, 1_000_000)!.text).toContain('alice@acme.test');
  });

  it('projects a response under the budget instead of spilling', async () => {
    const payload = JSON.stringify({
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, title: 't', body: 'x'.repeat(100) })),
    });
    // Unprojected the payload is about 5.3 KB (over the budget); projected it is under 1 KB.
    const { pipeline, store, reply } = trackedPipeline({
      maxResponseBytes: 1_500,
      projection: { list: { drop: ['items.*.body'] } },
    });
    await pipeline.handle(callRequest(1, 'list'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: payload }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;

    const text = (replaced.result as { content: { text: string }[] }).content[0]!.text;
    const parsed = JSON.parse(text) as { items: { body?: string }[] };
    expect(replaced).toBeDefined();
    expect(parsed.items.every((item) => item.body === undefined)).toBe(true);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1_500);
    // Under the budget after projection: nothing was spilled.
    expect(store.fetchPage('s1', 1)).toBeNull();
  });

  it('applies redaction per tool when a filter is configured', async () => {
    // The filesystem dogfood finding (2026-12-14): masking random-looking filename
    // fragments can hide names the model needs. The filter lets a config exempt
    // specific tools while keeping the rest masked.
    const { store, reply } = makePipeline({ maxResponseBytes: 100, redactor: false });
    stores.push(store);
    const pipeline = new Pipeline({
      store,
      maxResponseBytes: 100,
      redactor: new Redactor(),
      redactionFilter: (toolName) => toolName !== 'list_directory',
    });

    // The exempt tool: raw text passes through and the notice is honest about it.
    await pipeline.handle(callRequest(1, 'list_directory'), 'toUpstream', reply);
    const exempt = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: `dir listing: alice@acme.test ${'x'.repeat(120)}` }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;
    const exemptNotice = (exempt.result as { content: { text: string }[] }).content[0]!.text;
    expect(exemptNotice).not.toContain('secrets masked');
    const exemptSpillId = (exempt.result as { structuredContent: { sluice: { spill_id: string } } })
      .structuredContent.sluice.spill_id;
    expect(store.fetchPage(exemptSpillId, 1, 1_000_000)!.text).toContain('alice@acme.test');

    // Any other tool: still masked, notice still honest.
    await pipeline.handle(callRequest(2, 'read_file'), 'toUpstream', reply);
    const masked = (await pipeline.handle(
      response(2, { content: [{ type: 'text', text: `file content: alice@acme.test ${'x'.repeat(120)}` }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;
    const maskedNotice = (masked.result as { content: { text: string }[] }).content[0]!.text;
    expect(maskedNotice).toContain('secrets masked');
    const maskedSpillId = (masked.result as { structuredContent: { sluice: { spill_id: string } } })
      .structuredContent.sluice.spill_id;
    expect(store.fetchPage(maskedSpillId, 1, 1_000_000)!.text).toContain('[EMAIL_1]');
  });

  it('keeps the injected tools lean: their schema tax stays under budget', async () => {
    // The injected tools are paid for on every turn (the "Schema bill" open point:
    // 1,363 bytes measured in v0.1.0). This guard fails if they grow fat again.
    const { pipeline, reply } = trackedPipeline();
    await pipeline.handle(request(1, 'tools/list'), 'toUpstream', reply);
    const replaced = (await pipeline.handle(response(1, { tools: [] }), 'toClient', reply)) as JSONRPCResultResponse;
    const tools = (replaced.result as { tools: unknown[] }).tools;
    const injectedBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
    expect(injectedBytes).toBeLessThan(900);
  });

  it('spills the projected text when projection is not enough', async () => {
    const payload = JSON.stringify({
      items: Array.from({ length: 40 }, (_, i) => ({ id: i, body: 'x'.repeat(100) })),
    });
    const { pipeline, store, reply } = trackedPipeline({
      maxResponseBytes: 200,
      projection: { list: { drop: ['items.*.id'] } },
    });
    await pipeline.handle(callRequest(1, 'list'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: payload }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;
    const spillId = (replaced.result as { structuredContent: { sluice: { spill_id: string } } })
      .structuredContent.sluice.spill_id;

    const stored = store.fetchPage(spillId, 1, 1_000_000)!;
    expect(JSON.parse(stored.text).items[0]).toEqual({ body: 'x'.repeat(100) });
  });

  it('applies projection before redaction within one response', async () => {
    const payload = JSON.stringify({
      email: 'alice@acme.test',
      debug: { email: 'bob@acme.test' },
    });
    const { pipeline, reply } = trackedPipeline({ projection: { who: { keep: ['email'] } } });
    await pipeline.handle(callRequest(1, 'who'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: payload }] }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;

    const text = (replaced.result as { content: { text: string }[] }).content[0]!.text;
    expect(JSON.parse(text)).toEqual({ email: '[EMAIL_1]' });
  });
});

describe('Pipeline response budget', () => {
  it('passes small responses through untouched', async () => {
    const { pipeline, reply } = trackedPipeline();
    await pipeline.handle(callRequest(1, 'echo'), 'toUpstream', reply);
    const small = response(1, { content: [{ type: 'text', text: 'hello' }] });

    expect(await pipeline.handle(small, 'toClient', reply)).toBeUndefined();
  });

  it('spills a large text response and points at the pages', async () => {
    const { pipeline, store, replies, reply } = trackedPipeline({ maxResponseBytes: 200 });
    await pipeline.handle(callRequest(1, 'noisy_list'), 'toUpstream', reply);

    const replaced = (await pipeline.handle(
      response(1, { content: [{ type: 'text', text: BIG_TEXT }], isError: false }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;

    const notice = (replaced.result as { content: { type: string; text: string }[] }).content[0]!;
    expect(notice.text).toContain('[sluice]');
    expect(notice.text).toContain('"noisy_list"');
    expect(notice.text).toContain(SLUICE_FETCH_PAGE);
    expect(notice.text).toContain(SLUICE_SEARCH_SPILL);
    const spillId = (replaced.result as { structuredContent: { sluice: { spill_id: string } } }).structuredContent
      .sluice.spill_id;
    expect(spillId).toMatch(/^s\d+$/);
    expect(notice.text).toContain(spillId);
    expect(notice.text).toContain('200-byte limit');

    // The stored body is exactly the original text.
    const page = store.fetchPage(spillId, 1, 1_000_000);
    expect(page!.text).toBe(BIG_TEXT);

    // And the virtual tools can read it back through the pipeline.
    replies.length = 0;
    await pipeline.handle(callRequest(2, SLUICE_FETCH_PAGE, { spill_id: spillId, page: 1, page_size: 100_000 }), 'toUpstream', reply);
    expect(firstReplyText(replies)).toBe(BIG_TEXT);
  });

  it('never spills responses it cannot attribute to a tools/call', async () => {
    const { pipeline, reply } = trackedPipeline({ maxResponseBytes: 10 });
    const huge = response(99, { content: [{ type: 'text', text: BIG_TEXT }] });
    expect(await pipeline.handle(huge, 'toClient', reply)).toBeUndefined();
  });

  it('passes large non-text responses through unchanged', async () => {
    const { pipeline, reply } = trackedPipeline({ maxResponseBytes: 10 });
    await pipeline.handle(callRequest(1, 'screenshot'), 'toUpstream', reply);
    const mixed = response(1, {
      content: [
        { type: 'text', text: 'a caption' },
        { type: 'image', data: 'x'.repeat(20_000), mimeType: 'image/png' },
      ],
    });
    expect(await pipeline.handle(mixed, 'toClient', reply)).toBeUndefined();
  });

  it('passes upstream error responses through and forgets the request', async () => {
    const { pipeline, reply } = trackedPipeline({ maxResponseBytes: 10 });
    await pipeline.handle(callRequest(4, 'boom'), 'toUpstream', reply);
    const error = { jsonrpc: '2.0', id: 4, error: { code: -32603, message: 'boom' } } as unknown as JSONRPCMessage;
    expect(await pipeline.handle(error, 'toClient', reply)).toBeUndefined();

    // The id is free again: a second response with it is not rewritten.
    const late = response(4, { content: [{ type: 'text', text: BIG_TEXT }] });
    expect(await pipeline.handle(late, 'toClient', reply)).toBeUndefined();
  });

  it('forgets cancelled requests', async () => {
    const { pipeline, reply } = trackedPipeline({ maxResponseBytes: 10 });
    await pipeline.handle(callRequest(42, 'slow'), 'toUpstream', reply);
    const cancelled = {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 42 },
    } as unknown as JSONRPCMessage;
    await pipeline.handle(cancelled, 'toUpstream', reply);

    const late = response(42, { content: [{ type: 'text', text: BIG_TEXT }] });
    expect(await pipeline.handle(late, 'toClient', reply)).toBeUndefined();
  });

  it('uses the default byte limit when none is given', async () => {
    const { pipeline, store, reply } = trackedPipeline();
    await pipeline.handle(callRequest(1, 't'), 'toUpstream', reply);
    const justUnder = response(1, { content: [{ type: 'text', text: 'x'.repeat(DEFAULT_MAX_RESPONSE_BYTES - 60) }] });
    expect(await pipeline.handle(justUnder, 'toClient', reply)).toBeUndefined();

    await pipeline.handle(callRequest(2, 't'), 'toUpstream', reply);
    const over = response(2, { content: [{ type: 'text', text: 'x'.repeat(DEFAULT_MAX_RESPONSE_BYTES + 100) }] });
    const replaced = await pipeline.handle(over, 'toClient', reply);
    expect(replaced).toBeDefined();
    expect(store.sweep()).toBe(0); // the spilled row is live, not expired
  });

  it('records counters for seen, rewritten and spilled responses', async () => {
    const { pipeline, store, reply } = trackedPipeline({ maxResponseBytes: 200 });

    // Clean small response: seen only.
    await pipeline.handle(callRequest(1, 'clean'), 'toUpstream', reply);
    await pipeline.handle(response(1, { content: [{ type: 'text', text: 'hello' }] }), 'toClient', reply);
    // Small response with an email: seen and rewritten (redaction).
    await pipeline.handle(callRequest(2, 'dirty'), 'toUpstream', reply);
    await pipeline.handle(
      response(2, { content: [{ type: 'text', text: 'mail alice@acme.test now' }] }),
      'toClient',
      reply,
    );
    // Large response: seen and spilled.
    await pipeline.handle(callRequest(3, 'big'), 'toUpstream', reply);
    await pipeline.handle(response(3, { content: [{ type: 'text', text: 'x'.repeat(2_000) }] }), 'toClient', reply);

    const metrics = store.metrics();
    expect(metrics.responses_seen).toBe(3);
    expect(metrics.responses_rewritten).toBe(1);
    expect(metrics.responses_spilled).toBe(1);
    expect(metrics.redacted_EMAIL).toBe(1);
    expect(metrics.bytes_seen ?? 0).toBeGreaterThan(metrics.bytes_delivered ?? 0);
    expect((metrics.bytes_seen ?? 0) - (metrics.bytes_delivered ?? 0)).toBeGreaterThan(300);
  });

  it('counts only what the model actually receives when a response spills', async () => {
    // The filesystem server sends its listing twice: once as text content and once as
    // structuredContent. The delivered replacement drops structuredContent, and the
    // bytes_delivered counter must drop it too (found in a real client session, 2026-12-14).
    const { pipeline, store, reply } = trackedPipeline({ maxResponseBytes: 200 });
    await pipeline.handle(callRequest(1, 'list_directory'), 'toUpstream', reply);

    const entries = Array.from({ length: 400 }, (_, i) => `file-${i}.txt`);
    const replaced = (await pipeline.handle(
      response(1, {
        content: [{ type: 'text', text: `listing: ${entries.join('\n')}` }],
        structuredContent: { entries },
      }),
      'toClient',
      reply,
    )) as JSONRPCResultResponse;

    const delivered = (replaced.result as { content: { text: string }[] }).content[0]!.text;
    const metrics = store.metrics();
    expect(delivered).toMatch(/^\[sluice\]/);
    expect(metrics.bytes_seen ?? 0).toBeGreaterThan(4_000);
    // The small notice is what reached the model; the mirrored structuredContent is not.
    expect(metrics.bytes_delivered).toBeLessThan(1_000);
    expect((metrics.bytes_seen ?? 0) - (metrics.bytes_delivered ?? 0)).toBeGreaterThan(4_000);
  });
});
