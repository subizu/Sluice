import type { Readable, Writable } from 'node:stream';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

/**
 * Which way a message is travelling:
 * - `toUpstream`: from the MCP client (our stdin) to the wrapped server.
 * - `toClient`: from the wrapped server to the MCP client (our stdout).
 */
export type ProxyDirection = 'toUpstream' | 'toClient';

/**
 * Return values of a {@link MessageHook}:
 * - `undefined`: forward the original line, byte for byte.
 * - a message: forward this message instead of the original.
 * - `null`: drop the message.
 */
export type HookResult = JSONRPCMessage | null | undefined;

export type MessageHook = (
  message: JSONRPCMessage,
  direction: ProxyDirection,
) => HookResult | Promise<HookResult>;

/**
 * Hook used by {@link createProxy}: like {@link MessageHook}, plus a way to queue a message in
 * the opposite direction. The proxy answers intercepted calls with `reply` instead of letting
 * them reach the other side.
 */
export type BidirectionalHook = (
  message: JSONRPCMessage,
  direction: ProxyDirection,
  reply: ReplyFn,
) => HookResult | Promise<HookResult>;

/** Queues a message on the stream that leads to the other end of the proxy. */
export type ReplyFn = (message: JSONRPCMessage) => void;

export interface PumpOptions {
  readonly direction: ProxyDirection;
  /** Called for every parseable JSON-RPC line. Without it, bytes are forwarded untouched. */
  readonly hook?: MessageHook;
  /** Call `sink.end()` once the source has ended. Defaults to `true`. */
  readonly endSink?: boolean;
  readonly onError?: (error: unknown) => void;
}

export interface Pump {
  /** Resolves when the source has ended and every buffered line has been written (or dropped). */
  readonly finished: Promise<void>;
  /**
   * Queues a message written by the proxy itself, in order with relayed messages. Messages
   * sent this way are never offered to the hook again, so proxy-generated replies cannot be
   * re-intercepted.
   */
  readonly send: (message: JSONRPCMessage) => void;
}

/**
 * Largest line, in bytes, that is parsed as a single message. Matches the buffer limit of the
 * MCP SDK. Longer lines are forwarded raw and untouched instead of being rejected.
 */
export const MAX_PARSED_LINE_BYTES = 10 * 1024 * 1024;

const NEWLINE = 10;

/**
 * Copies newline-delimited JSON-RPC messages from `source` to `sink`, one line at a time.
 *
 * Lines are handed to `options.hook` strictly in arrival order, even when the hook is
 * asynchronous, so request and response ordering never changes.
 *
 * This function only uses the streams it is given, so it can be exercised with in-memory
 * streams in tests and with `process.stdin` / a child's stdin in the CLI.
 */
export function pump(source: Readable, sink: Writable, options: PumpOptions): Pump {
  const { direction, endSink = true, onError } = options;
  const hook = options.hook;

  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let pendingHasNewline = false;
  // Set while a line longer than MAX_PARSED_LINE_BYTES is being forwarded raw.
  let bypassing = false;

  let chain: Promise<void> = Promise.resolve();
  let resolveFinished: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const finish = (): void => {
    source.off('data', onData);
    resolveFinished();
  };

  const write = (data: string | Buffer): void => {
    if (sink.destroyed || sink.writableEnded) {
      return;
    }
    try {
      if (!sink.write(data)) {
        source.pause();
        sink.once('drain', () => source.resume());
      }
    } catch (error) {
      onError?.(error);
    }
  };

  const deliver = async (line: Buffer): Promise<void> => {
    if (!hook) {
      write(line);
      return;
    }
    const text = line.toString('utf8').replace(/[\r\n]+$/, '');
    if (text.length === 0) {
      write(line);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not JSON: stay transparent and forward it exactly as received.
      write(line);
      return;
    }
    if (parsed === null || typeof parsed !== 'object') {
      write(line);
      return;
    }
    const result = await hook(parsed as JSONRPCMessage, direction);
    if (result === null) {
      return;
    }
    write(result === undefined ? line : `${JSON.stringify(result)}\n`);
  };

  // Serialize async hooks so that line order is preserved.
  const enqueue = (line: Buffer): void => {
    chain = chain
      .then(() => deliver(line))
      .catch((error: unknown) => {
        onError?.(error);
      });
  };

  const send = (message: JSONRPCMessage): void => {
    const line = Buffer.from(`${JSON.stringify(message)}\n`, 'utf8');
    chain = chain
      .then(() => {
        write(line);
      })
      .catch((error: unknown) => {
        onError?.(error);
      });
  };

  const onData = (rawChunk: unknown): void => {
    let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);

    if (bypassing) {
      const newline = chunk.indexOf(NEWLINE);
      if (newline === -1) {
        write(chunk);
        return;
      }
      write(chunk.subarray(0, newline + 1));
      chunk = chunk.subarray(newline + 1);
      bypassing = false;
      if (chunk.length === 0) {
        return;
      }
    }

    pending.push(chunk);
    pendingBytes += chunk.length;
    pendingHasNewline ||= chunk.includes(NEWLINE);
    if (!pendingHasNewline) {
      if (pendingBytes > MAX_PARSED_LINE_BYTES) {
        // Too large to parse: forward what we have and keep forwarding raw until the line ends.
        write(Buffer.concat(pending));
        pending = [];
        pendingBytes = 0;
        bypassing = true;
      }
      return;
    }

    const buffer = pending.length === 1 ? pending[0]! : Buffer.concat(pending);
    pending = [];
    pendingBytes = 0;
    pendingHasNewline = false;

    let start = 0;
    for (;;) {
      const newline = buffer.indexOf(NEWLINE, start);
      if (newline === -1) {
        break;
      }
      enqueue(buffer.subarray(start, newline + 1));
      start = newline + 1;
    }

    const rest = buffer.subarray(start);
    if (rest.length > MAX_PARSED_LINE_BYTES) {
      write(rest);
      bypassing = true;
    } else if (rest.length > 0) {
      pending = [rest];
      pendingBytes = rest.length;
    }
  };

  const onEnd = (): void => {
    if (pending.length > 0) {
      // Trailing bytes without a newline: not a complete message, but never silently dropped.
      write(Buffer.concat(pending));
      pending = [];
    }
    void chain.then(() => {
      if (endSink && !sink.writableEnded && !sink.destroyed) {
        try {
          sink.end();
        } catch (error) {
          onError?.(error);
        }
      }
      finish();
    });
  };

  source.on('data', onData);
  source.once('end', onEnd);
  source.once('error', (error: unknown) => {
    onError?.(error);
    finish();
  });
  sink.once('error', (error: unknown) => {
    onError?.(error);
    source.destroy();
    finish();
  });

  return { finished, send };
}

export interface StreamPair {
  /** Where messages written by the other side arrive from. */
  readonly source: Readable;
  /** Where messages for this side are written to. */
  readonly sink: Writable;
}

export interface CreateProxyOptions {
  /** The MCP client side: usually `process.stdin` and `process.stdout`. */
  readonly downstream: StreamPair;
  /** The wrapped MCP server side: usually the child's stdout and stdin. */
  readonly upstream: StreamPair;
  readonly hook?: BidirectionalHook;
  /**
   * Whether to end the downstream sink (our stdout) when the upstream source ends. Defaults to
   * `true`, which suits in-memory streams. The CLI passes `false` because `process.stdout`
   * cannot be ended safely on every platform.
   */
  readonly endDownstreamSink?: boolean;
  readonly onError?: (error: unknown) => void;
}

export interface ProxyHandle {
  readonly toUpstream: Pump;
  readonly toClient: Pump;
}

/**
 * Wires two pumps together so that one {@link BidirectionalHook} sees every message in both
 * directions and can reply across them. Streams only: safe to drive with in-memory streams in
 * tests and with `process.stdin` / a child process in the CLI.
 */
export function createProxy(options: CreateProxyOptions): ProxyHandle {
  const { hook, onError } = options;
  // Filled in once both pumps exist; a hook reading them later always sees the real functions.
  const reply: Record<ProxyDirection, ReplyFn> = {
    toUpstream: () => undefined,
    toClient: () => undefined,
  };
  const makePumpOptions = (direction: ProxyDirection, endSink: boolean): PumpOptions => {
    const base = {
      direction,
      endSink,
      ...(onError !== undefined ? { onError } : {}),
    };
    if (hook === undefined) {
      return base;
    }
    // Dereferenced at call time: the real reply functions are installed after both pumps exist.
    const target: ReplyFn =
      direction === 'toUpstream' ? (message) => reply.toClient(message) : (message) => reply.toUpstream(message);
    // Created after the check above, so `hook` is narrowed to a real hook inside this closure.
    return { ...base, hook: (message) => hook(message, direction, target) };
  };

  const toUpstream = pump(options.downstream.source, options.upstream.sink, makePumpOptions('toUpstream', true));
  const toClient = pump(
    options.upstream.source,
    options.downstream.sink,
    makePumpOptions('toClient', options.endDownstreamSink ?? true),
  );
  reply.toUpstream = (message) => toUpstream.send(message);
  reply.toClient = (message) => toClient.send(message);

  return { toUpstream, toClient };
}
