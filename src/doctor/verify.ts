import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { SpillStore, DEFAULT_CHUNK_CHARS, DEFAULT_PAGE_CHARS } from '../core/spillStore.js';
import {
  buildExpectedRedactedPayload,
  FIXTURE_CANARIES,
  FIXTURE_ECHO_TEXT,
  FIXTURE_EXPECTED_PLACEHOLDERS,
  FIXTURE_NEEDLE,
  FIXTURE_TOOL_ECHO,
  FIXTURE_TOOL_NOISY,
  rawCanaries,
} from './fixturePayload.js';

/**
 * Direct-vs-proxied subprocess verification using only the packaged synthetic fixture
 * and a temporary database. Proves: the wrapped catalog plus Sluice's two tools, an
 * unchanged control echo, oversized-response shaping, complete default-size paging,
 * large-page retrieval of the exact redacted payload, a page-mapped search hit, canary
 * redaction in everything delivered or stored, and exact byte accounting against the
 * proxy's own metrics.
 *
 * Cleanup is centralized and idempotent: whatever happens — success, failure, timeout —
 * every client is closed (which escalates EOF, then SIGTERM, then SIGKILL on the child
 * tree, bounded by a timeout so a hung child cannot hang the doctor), and the temporary
 * database directory is removed with bounded retries. Callers receive the cleanup
 * routine through `onCleanup` so they can wire process signals to it.
 *
 * Never relays child stdout into the caller's stdout; the SDK clients consume it. Every
 * failure is reported as a stable code, never a raw error or child log.
 */

const HANDSHAKE_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 20_000;
/** Client/transport close internally escalates SIGTERM then SIGKILL over ~4 s; bound the whole wait. */
const CLOSE_TIMEOUT_MS = 15_000;

export interface VerificationNumbers {
  readonly directBytes: number;
  readonly initialProxiedBytes: number;
  readonly savedBytes: number;
  readonly retrievedBytes: number;
  readonly catalogOverheadBytes: number;
  readonly pagesFetched: number;
}

export interface VerificationFlags {
  readonly catalogDiffOnlySluiceTools: boolean;
  readonly echoUnchanged: boolean;
  readonly pagingComplete: boolean;
  readonly searchMatched: boolean;
  readonly redactionOk: boolean;
  readonly metricsReconciled: boolean;
}

export interface VerifyOutcome {
  readonly ok: boolean;
  readonly numbers?: VerificationNumbers;
  readonly flags?: VerificationFlags;
  readonly failureCode?: string;
  /** Sanitized cleanup status: 'failed' when closing clients or removing the temporary database did not fully succeed. */
  readonly cleanup?: 'ok' | 'failed';
}

/** Test-facing overrides: short timeouts induce the failure/timeout cleanup paths. */
export interface VerifyOptions {
  readonly handshakeTimeoutMs?: number | undefined;
  readonly callTimeoutMs?: number | undefined;
  /** Receives the idempotent cleanup routine as soon as it exists, for signal wiring. */
  readonly onCleanup?: ((cleanup: () => Promise<void>) => void) | undefined;
  /**
   * Test hook only: simulates a cleanup failure (a close or temp-removal that did not
   * fully succeed) so the sanitized failure outcome can be asserted deterministically.
   */
  readonly simulateCleanupFailure?: boolean | undefined;
}

interface ToolResult {
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly structuredContent?: unknown;
}

const SLUICE_TOOLS = ['sluice_fetch_page', 'sluice_search_spill'] as const;

export async function runVerification(
  cliPath: string,
  fixturePath: string,
  options: VerifyOptions = {},
): Promise<VerifyOutcome> {
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const callTimeoutMs = options.callTimeoutMs ?? CALL_TIMEOUT_MS;

  const workDir = mkdtempSync(join(tmpdir(), 'sluice-doctor-'));
  const dbPath = join(workDir, 'verify.db');
  const pairs: { client: Client; transport: StdioClientTransport }[] = [];

  // Centralized, bounded cleanup, SHARED as a single memoized promise: every caller —
  // success path, failure path, timeout, signal handler — awaits the same complete
  // operation, so cleanup can never run twice or interleave. A second call while a
  // cleanup is in flight joins it instead of returning early (which previously let a
  // concurrent cleanup remove the temporary directory while children were still active).
  let cleanupFailed = false;
  let closePromise: Promise<boolean> | undefined;
  const closeClients = (): Promise<boolean> => {
    if (closePromise === undefined) {
      closePromise = (async (): Promise<boolean> => {
        let allClosed = true;
        for (const pair of pairs) {
          try {
            await withTimeout(pair.client.close(), CLOSE_TIMEOUT_MS, 'cleanup-close');
          } catch {
            try {
              await withTimeout(pair.transport.close(), CLOSE_TIMEOUT_MS, 'cleanup-transport');
            } catch {
              // Bounded and sanitized: the failure is tracked, raw errors never leak.
              allClosed = false;
            }
          }
        }
        return allClosed;
      })();
    }
    return closePromise;
  };
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (cleanupPromise === undefined) {
      cleanupPromise = (async (): Promise<void> => {
        const closed = await closeClients();
        const removed = removeTempDir(workDir);
        cleanupFailed = !closed || !removed || options.simulateCleanupFailure === true;
      })();
    }
    return cleanupPromise;
  };
  options.onCleanup?.(cleanup);

  const attempt = async (): Promise<VerifyOutcome> => {
    // 1-2. Two real subprocess chains: direct, and through the built CLI. Child stderr is
    // piped and discarded so fixture diagnostics never reach the doctor's own streams.
    const direct = new Client({ name: 'sluice-doctor', version: '0' });
    const directTransport = new StdioClientTransport({
      command: process.execPath,
      args: [fixturePath],
      stderr: 'pipe',
    });
    consumeStderr(directTransport);
    pairs.push({ client: direct, transport: directTransport });
    await withTimeout(direct.connect(directTransport), handshakeTimeoutMs, 'connect-direct');

    const proxied = new Client({ name: 'sluice-doctor', version: '0' });
    const proxiedTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'wrap', '--db', dbPath, '--', process.execPath, fixturePath],
      stderr: 'pipe',
    });
    consumeStderr(proxiedTransport);
    pairs.push({ client: proxied, transport: proxiedTransport });
    await withTimeout(proxied.connect(proxiedTransport), handshakeTimeoutMs, 'connect-proxied');

    // 3. Complete catalog comparison: every shared tool's full descriptor (name,
    //    description, input schema) is identical through the proxy, the only additions
    //    are exactly Sluice's two tools, and nothing is missing. Overhead is measured
    //    on the injected descriptors alone.
    const [directTools, proxiedTools] = await Promise.all([
      withTimeout(direct.listTools(), callTimeoutMs, 'catalog-direct'),
      withTimeout(proxied.listTools(), callTimeoutMs, 'catalog-proxied'),
    ]);
    const describeTool = (tool: { name: string; description?: string | undefined; inputSchema?: unknown }): string =>
      JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema });
    const descriptorOf = (tool: { name: string; description?: string | undefined; inputSchema?: unknown }): object => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    });
    const directCatalog = new Map(directTools.tools.map((tool) => [tool.name, describeTool(tool)] as const));
    const proxiedCatalog = new Map(proxiedTools.tools.map((tool) => [tool.name, describeTool(tool)] as const));
    const extra = proxiedTools.tools.map((tool) => tool.name).filter((name) => !directCatalog.has(name)).sort();
    const missing = [...directCatalog.keys()].filter((name) => !proxiedCatalog.has(name));
    const sharedUnchanged = [...directCatalog].every(
      ([name, descriptor]) => proxiedCatalog.get(name) === descriptor,
    );
    const catalogDiffOnlySluiceTools =
      sharedUnchanged &&
      extra.length === SLUICE_TOOLS.length &&
      missing.length === 0 &&
      extra.every((name, index) => name === [...SLUICE_TOOLS].sort()[index]);
    const catalogOverheadBytes = Buffer.byteLength(
      JSON.stringify(proxiedTools.tools.filter((tool) => !directCatalog.has(tool.name)).map(descriptorOf)),
      'utf8',
    );

    // 4. The control echo is exactly unchanged through the proxy: the COMPLETE result
    //    (content and every other field, serialized) must match, not just the text.
    const echoDirect = await callTool(direct, FIXTURE_TOOL_ECHO, { text: FIXTURE_ECHO_TEXT }, callTimeoutMs);
    const echoProxied = await callTool(proxied, FIXTURE_TOOL_ECHO, { text: FIXTURE_ECHO_TEXT }, callTimeoutMs);
    const echoUnchanged =
      firstText(echoDirect) === FIXTURE_ECHO_TEXT &&
      firstText(echoProxied) === FIXTURE_ECHO_TEXT &&
      serializedBytes(echoDirect) === serializedBytes(echoProxied) &&
      JSON.stringify(echoDirect) === JSON.stringify(echoProxied);
    const echoBytes = serializedBytes(echoDirect);

    // 5. The noisy payload: exact direct bytes vs the initial proxied delivery.
    const noisyDirect = await callTool(direct, FIXTURE_TOOL_NOISY, {}, callTimeoutMs);
    const directBytes = serializedBytes(noisyDirect);
    if (directBytes < 50_000) {
      return { ok: false, failureCode: 'fixture-too-small' };
    }
    const noisyProxied = await callTool(proxied, FIXTURE_TOOL_NOISY, {}, callTimeoutMs);
    const initialProxiedBytes = serializedBytes(noisyProxied);
    const notice = firstText(noisyProxied);
    const spillId = spillIdFrom(noisyProxied);
    const pageCount = pageCountFrom(noisyProxied);
    if (spillId === undefined || pageCount === undefined) {
      return { ok: false, failureCode: 'missing-spill-metadata' };
    }
    if (initialProxiedBytes >= directBytes / 10) {
      return { ok: false, failureCode: 'not-shaped' };
    }

    // 6. Complete default-size paging reconstructs the expected redacted body.
    const expected = buildExpectedRedactedPayload();
    let reconstructed = '';
    let pagesFetched = 0;
    let retrievedBytes = 0;
    for (let page = 1; page <= pageCount; page += 1) {
      const pageResult = await callTool(proxied, 'sluice_fetch_page', { spill_id: spillId, page }, callTimeoutMs);
      retrievedBytes += serializedBytes(pageResult);
      pagesFetched += 1;
      reconstructed += stripPageMarker(firstText(pageResult), page, pageCount, spillId);
    }

    // 7. One large page returns the whole expected payload with no marker.
    const wholeResult = await callTool(
      proxied,
      'sluice_fetch_page',
      { spill_id: spillId, page: 1, page_size: 100_000 },
      callTimeoutMs,
    );
    retrievedBytes += serializedBytes(wholeResult);
    const whole = firstText(wholeResult);

    // 8. The unique needle is found with a page-mapped match on the page it actually
    //    occupies in the redacted payload — not merely "some match with some page".
    const searchResult = await callTool(proxied, 'sluice_search_spill', { spill_id: spillId, query: FIXTURE_NEEDLE }, callTimeoutMs);
    retrievedBytes += serializedBytes(searchResult);
    const searchText = firstText(searchResult);
    // The store reports the FIRST page of the 4,000-char chunk containing the match,
    // for the default 2,000-char page size; both are deterministic constants, so the
    // expected page is computed from the payload itself.
    const needleIndex = expected.indexOf(FIXTURE_NEEDLE);
    const expectedChunkStart = Math.floor(needleIndex / DEFAULT_CHUNK_CHARS) * DEFAULT_CHUNK_CHARS;
    const expectedNeedlePage = Math.floor(expectedChunkStart / DEFAULT_PAGE_CHARS) + 1;
    let searchMatched = false;
    try {
      const parsed = JSON.parse(searchText) as { matches?: { page?: unknown; snippet?: unknown }[] };
      searchMatched =
        Array.isArray(parsed.matches) &&
        parsed.matches.length > 0 &&
        parsed.matches.every((match) => typeof match.page === 'number' && match.page >= 1) &&
        parsed.matches.some(
          (match) => match.page === expectedNeedlePage && typeof match.snippet === 'string' && match.snippet.includes(FIXTURE_NEEDLE),
        );
    } catch {
      searchMatched = false;
    }

    // 9. Raw canaries never appear in anything delivered (the store is proven by retrieval).
    const redactionOk =
      !containsAny(notice, rawCanaries()) &&
      !containsAny(reconstructed, rawCanaries()) &&
      !containsAny(whole, rawCanaries()) &&
      !containsAny(searchText, rawCanaries()) &&
      whole.includes(FIXTURE_EXPECTED_PLACEHOLDERS.email) &&
      whole.includes(FIXTURE_EXPECTED_PLACEHOLDERS.apiKey) &&
      whole.includes(FIXTURE_EXPECTED_PLACEHOLDERS.jwt) &&
      !whole.includes(FIXTURE_CANARIES.email) &&
      !whole.includes(FIXTURE_CANARIES.apiKey) &&
      !whole.includes(FIXTURE_CANARIES.jwt);

    const pagingComplete = reconstructed === expected && whole === expected;

    // 10. Close both clients and let the child trees exit before touching SQLite files.
    // (Memoized: the final cleanup below reuses the same completed close operation.)
    await closeClients();

    // Fresh database metrics must reconcile exactly, including the echo response.
    const store = new SpillStore({ dbPath });
    let metricsReconciled = false;
    let savedBytes = 0;
    try {
      const metrics = store.metrics();
      const expectedSeen = echoBytes + directBytes;
      const expectedDelivered = echoBytes + initialProxiedBytes;
      savedBytes = expectedSeen - expectedDelivered;
      metricsReconciled =
        metrics.responses_seen === 2 &&
        metrics.responses_spilled === 1 &&
        metrics.bytes_seen === expectedSeen &&
        metrics.bytes_delivered === expectedDelivered;
    } finally {
      store.close();
    }

    const flags: VerificationFlags = {
      catalogDiffOnlySluiceTools,
      echoUnchanged,
      pagingComplete,
      searchMatched,
      redactionOk,
      metricsReconciled,
    };
    const numbers: VerificationNumbers = {
      directBytes,
      initialProxiedBytes,
      savedBytes,
      retrievedBytes,
      catalogOverheadBytes,
      pagesFetched,
    };
    const failedCode = firstFailedFlag(flags);
    return failedCode === undefined ? { ok: true, numbers, flags } : { ok: false, numbers, flags, failureCode: failedCode };
  };

  // Whatever happens — success, failure, or a thrown error — cleanup runs exactly once,
  // completes before the outcome is finalized, and its own failures are never hidden.
  let outcome: VerifyOutcome;
  try {
    outcome = await attempt();
  } catch (error) {
    outcome = { ok: false, failureCode: failureCodeFrom(error) };
  }
  await cleanup();
  if (cleanupFailed) {
    // A verification never reports success when cleanup failed: processes may remain or
    // the temporary database may still exist. Sanitized to a stable code, never a raw error.
    return {
      ...outcome,
      ok: false,
      cleanup: 'failed',
      ...(outcome.failureCode === undefined ? { failureCode: 'cleanup-failed' } : {}),
    };
  }
  return { ...outcome, cleanup: 'ok' };
}

/** Resolves the built CLI and fixture paths, working from both dist and vitest contexts. */
export function resolveRuntimePaths(): { cliPath: string; fixturePath: string } {
  const moduleDir = fileURLToPath(new URL('.', import.meta.url));
  const cliCandidates = [
    join(moduleDir, '..', 'adapters', 'cli.js'),
    join(moduleDir, '..', '..', 'dist', 'src', 'adapters', 'cli.js'),
  ];
  const fixtureCandidates = [
    join(moduleDir, 'fixtureServer.js'),
    join(moduleDir, '..', '..', 'dist', 'src', 'doctor', 'fixtureServer.js'),
  ];
  const cliPath = cliCandidates.find((candidate) => existsSync(candidate));
  const fixturePath = fixtureCandidates.find((candidate) => existsSync(candidate));
  if (cliPath === undefined || fixturePath === undefined) {
    throw new Error('Built artifacts not found; run the build first.');
  }
  return { cliPath, fixturePath };
}

// ------------------------------------------------------------------ internals

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  callTimeoutMs: number,
): Promise<ToolResult> {
  return withTimeout(
    client.callTool({ name, ...(Object.keys(args).length > 0 ? { arguments: args } : {}) }),
    callTimeoutMs,
    `call-${name}`,
  ) as Promise<ToolResult>;
}

/**
 * Bounded removal of the temporary database directory. Windows can transiently report
 * EBUSY/EPERM while child processes are exiting, so retries are bounded and failures are
 * reported as a boolean (never a raw filesystem error) so the caller can record them.
 */
function removeTempDir(dir: string): boolean {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      return true;
    } catch {
      // Retry; after the last attempt, report the failure.
    }
  }
  return false;
}

/**
 * Child stderr is piped and discarded through a bounded buffer so diagnostics never
 * reach the doctor's own stderr or stdout.
 */
function consumeStderr(transport: StdioClientTransport): void {
  const stream = transport.stderr;
  if (stream === undefined || stream === null) {
    return;
  }
  const readable = stream as unknown as NodeJS.ReadableStream;
  let buffered = 0;
  readable.on('data', (chunk: Buffer) => {
    buffered += chunk.length;
    if (buffered > 64 * 1024) {
      readable.removeAllListeners('data');
      readable.resume();
    }
  });
  readable.resume();
}

async function withTimeout<T>(promise: Promise<T>, ms: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout:${code}`)), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function firstText(result: ToolResult): string {
  const text = result.content.find((item) => item.type === 'text')?.text;
  return typeof text === 'string' ? text : '';
}

function serializedBytes(result: ToolResult): number {
  return Buffer.byteLength(JSON.stringify(result), 'utf8');
}

function spillIdFrom(result: ToolResult): string | undefined {
  // Structured metadata only. If the proxy did not attach it, verification fails with
  // 'missing-spill-metadata' — notice-text parsing is never relied upon.
  const sluice = (result.structuredContent as { sluice?: { spill_id?: unknown } } | undefined)?.sluice;
  return typeof sluice?.spill_id === 'string' ? sluice.spill_id : undefined;
}

function pageCountFrom(result: ToolResult): number | undefined {
  const sluice = (result.structuredContent as { sluice?: { page_count?: unknown } } | undefined)?.sluice;
  return typeof sluice?.page_count === 'number' ? sluice.page_count : undefined;
}

function stripPageMarker(text: string, page: number, pageCount: number, spillId: string): string {
  if (pageCount <= 1) {
    return text;
  }
  const marker = `\n\n[sluice page ${page}/${pageCount} of spill ${spillId}]`;
  return text.endsWith(marker) ? text.slice(0, text.length - marker.length) : text;
}

function containsAny(text: string, needles: readonly string[]): boolean {
  return needles.some((needle) => text.includes(needle));
}

function firstFailedFlag(flags: VerificationFlags): string | undefined {
  if (!flags.catalogDiffOnlySluiceTools) return 'catalog-mismatch';
  if (!flags.echoUnchanged) return 'echo-changed';
  if (!flags.pagingComplete) return 'retrieval-mismatch';
  if (!flags.searchMatched) return 'search-miss';
  if (!flags.redactionOk) return 'redaction-failed';
  if (!flags.metricsReconciled) return 'metrics-mismatch';
  return undefined;
}

function failureCodeFrom(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith('timeout:')) {
    return message.slice('timeout:'.length);
  }
  if (message.includes('ECONN') || message.includes('Connection closed')) {
    return 'connect';
  }
  return 'verify-error';
}
