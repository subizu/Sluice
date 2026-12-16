import { Buffer } from 'node:buffer';
import { z } from 'zod';
import type {
  JSONRPCMessage,
  JSONRPCRequest,
  JSONRPCResultResponse,
} from '@modelcontextprotocol/sdk/types.js';
import { isJSONRPCErrorResponse, isJSONRPCNotification, isJSONRPCRequest, isJSONRPCResponse } from '@modelcontextprotocol/sdk/types.js';
import type { BidirectionalHook, HookResult, ReplyFn } from '../adapters/mcpProxy.js';
import { Projector } from './projector.js';
import type { ProjectionRule } from './projector.js';
import { Redactor } from './redactor.js';
import { SpillQueryError, SpillStore } from './spillStore.js';

/**
 * MCP-aware interception stage, wired between the two relay pumps by the CLI.
 *
 * For every `tools/call` response that can be attributed to a client request, the stages run in
 * this order:
 *
 * 1. Project: drop or keep JSON fields per `sluice.yaml` rules.
 * 2. Redact: replace secrets and personal data with stable placeholders.
 * 3. Budget: results still over `maxResponseBytes` are spilled to the store, and the client
 *    receives a short notice pointing at the two virtual tools.
 *
 * The security invariant is enforced here: the spill store only ever receives text that has
 * already passed through redaction, so raw secrets never reach disk.
 */

export const SLUICE_FETCH_PAGE = 'sluice_fetch_page';
export const SLUICE_SEARCH_SPILL = 'sluice_search_spill';
export const VIRTUAL_TOOL_NAMES = [SLUICE_FETCH_PAGE, SLUICE_SEARCH_SPILL] as const;

export const DEFAULT_MAX_RESPONSE_BYTES = 8_192;
export const DEFAULT_PREVIEW_CHARS = 300;
/** Upper bound for a caller-requested page size, so one call cannot drag a whole spill back in. */
export const MAX_PAGE_CHARS = 100_000;
/** Upper bound for search results per call. */
export const MAX_SEARCH_LIMIT = 50;

export interface PipelineOptions {
  readonly store: SpillStore;
  /** Responses larger than this are spilled. Defaults to {@link DEFAULT_MAX_RESPONSE_BYTES}. */
  readonly maxResponseBytes?: number;
  /** Characters of preview shown in a spill notice. */
  readonly previewChars?: number;
  /** Masks secrets and personal data in tool responses. Absent means no redaction. */
  readonly redactor?: Redactor;
  /**
   * Per-tool redaction override: returns whether masking applies to a tool. The global
   * default applies when absent. Example use: exempt `list_directory`, where the model
   * needs exact filenames, while keeping file contents masked.
   */
  readonly redactionFilter?: (toolName: string) => boolean;
  /** Applies per-tool JSON field rules. Absent means no projection. */
  readonly projector?: Projector;
}

const fetchPageArgs = z.object({
  spill_id: z.string().min(1),
  page: z.number().int().min(1).default(1),
  page_size: z.number().int().min(1).max(MAX_PAGE_CHARS).optional(),
});

const searchSpillArgs = z.object({
  spill_id: z.string().min(1),
  query: z.string().min(1),
  limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(10),
});

interface TextContent {
  readonly type: 'text';
  readonly text: string;
}

interface ToolDefinition {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

/**
 * Deliberately lean: these two tools are appended to every tools/list, so their
 * descriptions and schemas are a per-turn tax on the context budget. Measured at
 * ~1,363 bytes in v0.1.0; every word here is paid for on every turn (see the
 * roadmap's "Schema bill" open point).
 */
const sluiceToolDefinitions: readonly ToolDefinition[] = [
  {
    name: SLUICE_FETCH_PAGE,
    description:
      'Read one page of a stored spill (spill_id from the notice). ' +
      'Appends [sluice page n/m] when the spill has more than one page.',
    inputSchema: {
      type: 'object',
      properties: {
        spill_id: { type: 'string' },
        page: { type: 'integer', minimum: 1 },
        page_size: { type: 'integer', minimum: 1, maximum: MAX_PAGE_CHARS },
      },
      required: ['spill_id'],
    },
  },
  {
    name: SLUICE_SEARCH_SPILL,
    description:
      'Search a stored spill with FTS5 syntax (words, "quoted phrases", OR, prefix*). ' +
      'Returns snippets with the page each match falls on.',
    inputSchema: {
      type: 'object',
      properties: {
        spill_id: { type: 'string' },
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_SEARCH_LIMIT },
      },
      required: ['spill_id', 'query'],
    },
  },
];

interface PendingCall {
  readonly method: 'tools/call' | 'tools/list';
  readonly toolName?: string;
}

/** Safety cap so abandoned requests cannot grow the map forever. */
const MAX_PENDING = 4_096;

export class Pipeline {
  readonly maxResponseBytes: number;
  private readonly store: SpillStore;
  private readonly previewChars: number;
  private readonly redactor?: Redactor | undefined;
  private readonly redactionFilter?: ((toolName: string) => boolean) | undefined;
  private readonly projector?: Projector | undefined;
  private readonly pending = new Map<string, PendingCall>();
  /** Tool names the upstream itself defines; a name owned by the upstream is never intercepted. */
  private readonly upstreamToolNames = new Set<string>();

  constructor(options: PipelineOptions) {
    this.store = options.store;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.previewChars = options.previewChars ?? DEFAULT_PREVIEW_CHARS;
    this.redactor = options.redactor;
    this.redactionFilter = options.redactionFilter;
    this.projector = options.projector;
  }

  /** The hook passed to `createProxy`. */
  readonly handle: BidirectionalHook = (message, direction, reply): HookResult | Promise<HookResult> => {
    if (direction === 'toUpstream') {
      return this.handleFromClient(message, reply);
    }
    return this.handleFromUpstream(message);
  };

  private async handleFromClient(message: JSONRPCMessage, reply: ReplyFn): Promise<HookResult> {
    if (isJSONRPCRequest(message)) {
      return this.handleClientRequest(message, reply);
    }
    if (isJSONRPCNotification(message) && message.method === 'notifications/cancelled') {
      const requestId = (message.params as { readonly requestId?: unknown } | undefined)?.requestId;
      if (requestId !== undefined) {
        this.pending.delete(JSON.stringify(requestId));
      }
    }
    return undefined;
  }

  private handleClientRequest(request: JSONRPCRequest, reply: ReplyFn): HookResult {
    if (request.method === 'tools/list' && request.id !== undefined) {
      this.recordPending(JSON.stringify(request.id), { method: 'tools/list' });
      return undefined;
    }
    if (request.method !== 'tools/call') {
      return undefined;
    }
    const params = request.params as { readonly name?: unknown; readonly arguments?: unknown } | undefined;
    const name = params?.name;

    if (
      typeof name === 'string' &&
      (VIRTUAL_TOOL_NAMES as readonly string[]).includes(name) &&
      !this.upstreamToolNames.has(name)
    ) {
      this.answerVirtualCall(request, name, params?.arguments, reply);
      return null;
    }

    if (typeof name === 'string' && request.id !== undefined) {
      this.recordPending(JSON.stringify(request.id), { method: 'tools/call', toolName: name });
    }
    return undefined;
  }

  private async handleFromUpstream(message: JSONRPCMessage): Promise<HookResult> {
    // Only responses to client requests are ever rewritten; errors pass through untouched.
    if (!isJSONRPCResponse(message) && !isJSONRPCErrorResponse(message)) {
      return undefined;
    }
    if (message.id === undefined || message.id === null) {
      return undefined;
    }
    const key = JSON.stringify(message.id);
    const entry = this.pending.get(key);
    if (!entry) {
      return undefined;
    }
    this.pending.delete(key);
    if (isJSONRPCErrorResponse(message) || !isJSONRPCResponse(message)) {
      return undefined;
    }
    if (entry.method === 'tools/list') {
      return this.injectVirtualTools(message);
    }
    return this.shapeToolResponse(message, entry.toolName);
  }

  /** Appends the two Sluice tools to a `tools/list` result, unless the upstream owns the names. */
  private injectVirtualTools(response: JSONRPCResultResponse): HookResult {
    const result = response.result as { readonly tools?: unknown } | undefined;
    if (!result || !Array.isArray(result.tools)) {
      return undefined;
    }
    const tools = result.tools as ToolDefinition[];
    for (const tool of tools) {
      if (typeof tool?.name === 'string') {
        this.upstreamToolNames.add(tool.name);
      }
    }
    const missing = sluiceToolDefinitions.filter(
      (definition) => !this.upstreamToolNames.has(definition.name),
    );
    if (missing.length === 0) {
      return undefined;
    }
    return {
      ...response,
      result: { ...result, tools: [...tools, ...missing.map((tool) => ({ ...tool }))] },
    };
  }

  /** Projects, redacts and budgets a `tools/call` result. Small results pass through. */
  private shapeToolResponse(response: JSONRPCResultResponse, toolName: string | undefined): HookResult {
    const result = response.result as
      | {
          readonly content?: unknown;
          readonly [key: string]: unknown;
        }
      | undefined;
    if (result === undefined || result === null) {
      return undefined;
    }
    if (!Array.isArray(result.content) || result.content.length === 0) {
      return undefined;
    }
    const texts: string[] = [];
    for (const item of result.content) {
      if (typeof item !== 'object' || item === null) {
        return undefined;
      }
      const block = item as { readonly type?: unknown; readonly text?: unknown };
      if (block.type !== 'text' || typeof block.text !== 'string') {
        // Mixed content (images, embedded resources, ...) is left alone until a later day.
        return undefined;
      }
      texts.push(block.text);
    }

    const originalBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    const shouldRedact =
      this.redactor !== undefined && (this.redactionFilter?.(toolName ?? 'unknown') ?? true);
    const redactionBefore = shouldRedact ? this.redactor?.counts() : undefined;

    // Stage 1 and 2: projection, then (when enabled for this tool) redaction.
    const shaped = texts.map((text) => {
      const projected =
        this.projector?.apply(toolName ?? 'unknown', text) ?? { text, changed: false };
      const redacted = shouldRedact && this.redactor ? this.redactor.redact(projected.text) : projected.text;
      return { text: redacted, changed: projected.changed || redacted !== projected.text };
    });
    const shapedChanged = shaped.some((item) => item.changed);

    const candidate = shapedChanged
      ? { ...result, content: shaped.map((item) => ({ type: 'text', text: item.text })) }
      : result;
    const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
    if (bytes <= this.maxResponseBytes) {
      this.recordMetrics(originalBytes, bytes, shapedChanged, redactionBefore);
      return shapedChanged ? { ...response, result: candidate } : undefined;
    }

    // Stage 3: spill the already-shaped text. The store never sees anything unmasked
    // (unless redaction was deliberately disabled for this tool by configuration).
    const body = shaped.map((item) => item.text).join('\n');
    const summary = this.store.spill(toolName ?? 'unknown', body);
    const notice = this.buildNotice(summary, bytes, shouldRedact);
    const { content: _content, structuredContent: _structuredContent, ...rest } = candidate;
    const spilled = {
      ...response,
      result: {
        ...rest,
        content: [{ type: 'text', text: notice } satisfies TextContent],
        structuredContent: { sluice: this.spillMetadata(summary, bytes) },
      },
    };
    // Measure the result the model actually receives. The original structuredContent (which
    // this replacement drops) must not count as delivered.
    const deliveredBytes = Buffer.byteLength(JSON.stringify(spilled.result), 'utf8');
    this.recordMetrics(originalBytes, deliveredBytes, shapedChanged, redactionBefore, true);
    return spilled;
  }

  /**
   * Persists per-response counters. Keys: `responses_seen`, `responses_rewritten`,
   * `responses_spilled`, `bytes_seen`, `bytes_delivered`, `redacted_<CATEGORY>`.
   * `bytes_seen - bytes_delivered` is the context the proxy kept out of the model.
   */
  private recordMetrics(
    originalBytes: number,
    deliveredBytes: number,
    rewritten: boolean,
    redactionBefore: Readonly<Record<string, number>> | undefined,
    spilled = false,
  ): void {
    this.store.incrementMetric('responses_seen');
    this.store.incrementMetric('bytes_seen', originalBytes);
    this.store.incrementMetric('bytes_delivered', deliveredBytes);
    if (rewritten) {
      this.store.incrementMetric('responses_rewritten');
    }
    if (spilled) {
      this.store.incrementMetric('responses_spilled');
    }
    if (redactionBefore && this.redactor) {
      const after = this.redactor.counts();
      for (const [category, count] of Object.entries(after)) {
        const delta = count - (redactionBefore[category] ?? 0);
        if (delta > 0) {
          this.store.incrementMetric(`redacted_${category}`, delta);
        }
      }
    }
  }

  private buildNotice(
    summary: ReturnType<SpillStore['spill']>,
    bytes: number,
    masked: boolean,
  ): string {
    const preview = this.previewBody(summary);
    const hours = Math.max(1, Math.round(this.store.ttlMs / 3_600_000));
    const maskedClause = masked ? 'secrets masked; ' : '';
    return (
      `[sluice] The "${summary.toolName}" response was ${bytes} bytes, over the ` +
      `${this.maxResponseBytes}-byte limit, so Sluice stored it locally as spill ${summary.id} ` +
      `(${summary.pageCount} pages of ${summary.pageChars} chars; ${maskedClause}expires in ${hours} h).\n` +
      `Preview: ${preview}\n` +
      `Read it with ${SLUICE_FETCH_PAGE} (spill_id "${summary.id}", page 1, optional page_size) ` +
      `or find what you need with ${SLUICE_SEARCH_SPILL} (spill_id "${summary.id}", query "...").`
    );
  }

  private previewBody(summary: ReturnType<SpillStore['spill']>): string {
    // The first page is fetched rather than re-slicing the body here, keeping one code path
    // for what "content" means.
    const page = this.store.fetchPage(summary.id, 1, this.previewChars);
    return page?.text ?? '';
  }

  private spillMetadata(summary: ReturnType<SpillStore['spill']>, bytes: number): Record<string, unknown> {
    return {
      spill_id: summary.id,
      tool: summary.toolName,
      bytes,
      char_count: summary.charCount,
      page_count: summary.pageCount,
      page_chars: summary.pageChars,
      expires_at_ms: summary.expiresAtMs,
    };
  }

  /** Answers a call to one of the virtual tools without contacting the upstream. */
  private answerVirtualCall(
    request: JSONRPCRequest,
    name: string,
    rawArgs: unknown,
    reply: ReplyFn,
  ): void {
    if (request.id === undefined || request.id === null) {
      // Without an id there is no way to answer; drop silently rather than break the stream.
      return;
    }
    const respond = (result: { readonly content: readonly TextContent[]; readonly isError?: boolean }): void => {
      reply({ jsonrpc: '2.0', id: request.id, result });
    };
    const respondError = (text: string): void => {
      respond({ content: [{ type: 'text', text: `[sluice] ${text}` }], isError: true });
    };

    const args = (rawArgs ?? {}) as Record<string, unknown>;
    if (name === SLUICE_FETCH_PAGE) {
      const parsed = fetchPageArgs.safeParse(args);
      if (!parsed.success) {
        respondError(`Invalid arguments for ${SLUICE_FETCH_PAGE}: ${describeIssues(parsed.error.issues)}`);
        return;
      }
      const { spill_id, page, page_size } = parsed.data;
      const result = this.store.fetchPage(spill_id, page, page_size);
      if (!result) {
        respondError(
          `No spill "${spill_id}" page ${page}, or it has expired. Spills are kept for ` +
            `${Math.max(1, Math.round(this.store.ttlMs / 3_600_000))} h after the tool call.`,
        );
        return;
      }
      const marker =
        result.pageCount > 1 ? `\n\n[sluice page ${result.page}/${result.pageCount} of spill ${spill_id}]` : '';
      respond({ content: [{ type: 'text', text: result.text + marker }] });
      return;
    }

    const parsed = searchSpillArgs.safeParse(args);
    if (!parsed.success) {
      respondError(`Invalid arguments for ${SLUICE_SEARCH_SPILL}: ${describeIssues(parsed.error.issues)}`);
      return;
    }
    const { spill_id, query, limit } = parsed.data;
    let search;
    try {
      search = this.store.search(spill_id, query, limit);
    } catch (error) {
      if (error instanceof SpillQueryError) {
        respondError(`${error.message}. Use FTS5 syntax: words, "quoted phrases", OR, prefix*.`);
        return;
      }
      throw error;
    }
    if (!search) {
      respondError(
        `No spill "${spill_id}", or it has expired. Spills are kept for ` +
          `${Math.max(1, Math.round(this.store.ttlMs / 3_600_000))} h after the tool call.`,
      );
      return;
    }
    const text =
      search.matches.length === 0
        ? `[sluice] No matches for that query in spill ${spill_id}.`
        : JSON.stringify({
            spill_id,
            page_chars: search.pageChars,
            page_count: search.pageCount,
            matches: search.matches,
          });
    respond({ content: [{ type: 'text', text }] });
  }

  private recordPending(key: string, entry: PendingCall): void {
    if (this.pending.has(key)) {
      return;
    }
    this.pending.set(key, entry);
    while (this.pending.size > MAX_PENDING) {
      const oldest = this.pending.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.pending.delete(oldest);
    }
  }
}

function describeIssues(issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): string {
  return issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`)
    .join('; ');
}
