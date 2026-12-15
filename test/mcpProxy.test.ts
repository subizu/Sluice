import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createProxy, MAX_PARSED_LINE_BYTES, pump } from '../src/adapters/mcpProxy.js';
import type { BidirectionalHook, MessageHook } from '../src/adapters/mcpProxy.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';

function setup(hook?: MessageHook) {
  const source = new PassThrough();
  const sink = new PassThrough();
  const chunks: Buffer[] = [];
  sink.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  const handle = pump(source, sink, hook ? { direction: 'toClient', hook } : { direction: 'toClient' });
  return {
    source,
    sink,
    handle,
    output: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

async function endAndSettle(handle: { finished: Promise<void> }): Promise<void> {
  await handle.finished;
  await new Promise((resolve) => setImmediate(resolve));
}

function parseLines(text: string): unknown[] {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

const REQUEST = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n';
const RESPONSE = '{"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n';

describe('pump.send', () => {
  it('writes proxy-generated messages without offering them to the hook', async () => {
    const seen: string[] = [];
    const source = new PassThrough();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const handle = pump(source, sink, {
      direction: 'toClient',
      hook: (message) => {
        seen.push(String((message as { id?: number }).id));
        return undefined;
      },
    });

    handle.send({ jsonrpc: '2.0', id: 41, result: {} } as unknown as JSONRPCMessage);
    source.end('{"jsonrpc":"2.0","id":42,"result":{}}\n');
    await endAndSettle(handle);

    expect(seen).toEqual(['42']);
    expect(Buffer.concat(chunks).toString('utf8')).toBe(
      '{"jsonrpc":"2.0","id":41,"result":{}}\n{"jsonrpc":"2.0","id":42,"result":{}}\n',
    );
  });
});

describe('createProxy', () => {
  function setupProxy(hook?: BidirectionalHook) {
    const client = { source: new PassThrough(), sink: new PassThrough() };
    const upstream = { source: new PassThrough(), sink: new PassThrough() };
    const toClient: Buffer[] = [];
    const toUpstream: Buffer[] = [];
    client.sink.on('data', (chunk: Buffer) => toClient.push(chunk));
    upstream.sink.on('data', (chunk: Buffer) => toUpstream.push(chunk));
    const proxy = createProxy({
      downstream: client,
      upstream,
      ...(hook !== undefined ? { hook } : {}),
    });
    return {
      proxy,
      client,
      upstream,
      clientText: () => Buffer.concat(toClient).toString('utf8'),
      upstreamText: () => Buffer.concat(toUpstream).toString('utf8'),
    };
  }

  it('relays in both directions when no hook is given', async () => {
    const { proxy, client, upstream, clientText, upstreamText } = setupProxy();

    client.source.end('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    upstream.source.end('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    await Promise.all([proxy.toUpstream.finished, proxy.toClient.finished]);

    expect(upstreamText()).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    expect(clientText()).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
    expect(client.sink.writableEnded).toBe(true);
    expect(upstream.sink.writableEnded).toBe(true);
  });

  it('lets the hook answer a request towards the client', async () => {
    const seen: JSONRPCMessage[] = [];
    const hook: BidirectionalHook = (message, direction, reply) => {
      seen.push(message);
      if (direction === 'toUpstream' && (message as { method?: string }).method === 'tools/call') {
        reply({ jsonrpc: '2.0', id: (message as { id: number }).id, result: { intercepted: true } });
        return null;
      }
      return undefined;
    };
    const { proxy, client, upstream, clientText, upstreamText } = setupProxy(hook);

    client.source.end('{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"x"}}\n');
    await proxy.toUpstream.finished;

    expect(upstreamText()).toBe('');
    expect(clientText()).toBe('{"jsonrpc":"2.0","id":5,"result":{"intercepted":true}}\n');
    // The proxy-generated reply is not offered to the hook again.
    expect(seen).toHaveLength(1);
    expect(client.sink.writableEnded).toBe(false);
  });

  it('supports async hooks in both directions without reordering', async () => {
    const hook: BidirectionalHook = async (message, direction) => {
      await new Promise((resolve) => setImmediate(resolve));
      if (direction === 'toClient' && 'result' in message) {
        return { ...message, result: { ...(message as { result: object }).result, marked: true } };
      }
      return undefined;
    };
    const { proxy, client, upstream, clientText, upstreamText } = setupProxy(hook);

    client.source.end('{"jsonrpc":"2.0","id":1,"method":"a"}\n{"jsonrpc":"2.0","id":2,"method":"b"}\n');
    upstream.source.end('{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","id":2,"result":{}}\n');
    await Promise.all([proxy.toUpstream.finished, proxy.toClient.finished]);

    expect(upstreamText()).toBe('{"jsonrpc":"2.0","id":1,"method":"a"}\n{"jsonrpc":"2.0","id":2,"method":"b"}\n');
    expect(JSON.parse(clientText().split('\n')[0]!)).toEqual({ jsonrpc: '2.0', id: 1, result: { marked: true } });
    expect(JSON.parse(clientText().split('\n')[1]!)).toEqual({ jsonrpc: '2.0', id: 2, result: { marked: true } });
  });
});

describe('pump without a hook', () => {
  it('forwards bytes exactly as received, including unusual whitespace and blank lines', async () => {
    const input = '{ "jsonrpc" : "2.0" , "id":1, "method":"tools/list" }\n\n' + RESPONSE;

    const { source, text, handle } = setup();
    source.end(input);
    await endAndSettle(handle);

    expect(text()).toBe(input);
  });

  it('forwards lines that are not JSON instead of dropping them', async () => {
    const input = 'not json at all\n[1,2]\n"quoted"\nnull\n' + RESPONSE;

    const { source, text, handle } = setup();
    source.end(input);
    await endAndSettle(handle);

    expect(text()).toBe(input);
  });

  it('reassembles a message whose bytes arrive in several pieces', async () => {
    const input = '{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"café 世界 🚚"}]}}\n' + RESPONSE;
    const bytes = Buffer.from(input, 'utf8');

    const { source, text, handle } = setup();
    // Cut inside a multi-byte character to be sure nothing is decoded too early.
    const cut = bytes.indexOf(Buffer.from('é', 'utf8')) + 1;
    source.write(bytes.subarray(0, cut));
    source.write(bytes.subarray(cut, bytes.length - 10));
    source.end(bytes.subarray(bytes.length - 10));
    await endAndSettle(handle);

    expect(text()).toBe(input);
  });

  it('keeps CRLF line endings and handles several messages in one chunk', async () => {
    const input = REQUEST.trimEnd() + '\r\n' + RESPONSE.trimEnd() + '\r\n';

    const { source, text, handle } = setup();
    source.end(input);
    await endAndSettle(handle);

    expect(text()).toBe(input);
  });

  it('forwards trailing bytes that are not terminated by a newline', async () => {
    const { source, text, handle } = setup();
    source.end(REQUEST + '{"partial"');
    await endAndSettle(handle);

    expect(text()).toBe(REQUEST + '{"partial"');
  });

  it('ends the sink when the source ends', async () => {
    const { source, sink, handle } = setup();
    source.end(REQUEST);
    await endAndSettle(handle);

    expect(sink.writableEnded).toBe(true);
  });

  it('leaves the sink open when endSink is false', async () => {
    const source = new PassThrough();
    const sink = new PassThrough();
    sink.resume();
    const handle = pump(source, sink, { direction: 'toClient', endSink: false });

    source.end(REQUEST);
    await endAndSettle(handle);

    expect(sink.writableEnded).toBe(false);
  });

  it('delivers everything even when the sink applies back-pressure', async () => {
    const source = new PassThrough();
    const received: string[] = [];
    // A tiny buffer makes every write report back-pressure.
    const sink = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        received.push(chunk.toString('utf8'));
        callback();
      },
    });
    const handle = pump(source, sink, { direction: 'toClient' });

    const input = REQUEST + RESPONSE + REQUEST + RESPONSE;
    source.write(input.slice(0, 20));
    source.end(input.slice(20));
    await endAndSettle(handle);

    expect(received.join('')).toBe(input);
  });

  it('forwards a line longer than the parse limit untouched and keeps working afterwards', async () => {
    const { source, text, handle } = setup(() => undefined);
    const oversized = `{"pad":"${'x'.repeat(MAX_PARSED_LINE_BYTES)}"}\n`;

    source.write(oversized.slice(0, 1000));
    source.end(oversized.slice(1000) + RESPONSE);
    await endAndSettle(handle);

    expect(text()).toBe(oversized + RESPONSE);
  });
});

describe('pump with a hook', () => {
  it('receives every JSON object message in arrival order', async () => {
    const seen: JSONRPCMessage[] = [];
    const { source, handle } = setup((message) => {
      seen.push(message);
      return undefined;
    });

    source.end(REQUEST + 'ignored\n' + RESPONSE);
    await endAndSettle(handle);

    expect(seen).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 1, result: { tools: [] } },
    ]);
  });

  it('tells the hook which direction the message is travelling', async () => {
    const directions: string[] = [];
    const hook: MessageHook = (_message, direction) => {
      directions.push(direction);
      return undefined;
    };
    const toClient = setup(hook);
    toClient.source.end(RESPONSE);
    await endAndSettle(toClient.handle);

    const source = new PassThrough();
    const sink = new PassThrough();
    sink.resume();
    const toUpstream = pump(source, sink, { direction: 'toUpstream', hook });
    source.end(REQUEST);
    await endAndSettle(toUpstream);

    expect(directions).toEqual(['toClient', 'toUpstream']);
  });

  it('forwards the original bytes when the hook returns undefined', async () => {
    const input = '{ "jsonrpc":"2.0", "id" : 1, "result":{} }\n';

    const { source, text, handle } = setup(() => undefined);
    source.end(input);
    await endAndSettle(handle);

    expect(text()).toBe(input);
  });

  it('replaces a message when the hook returns another one', async () => {
    const { source, text, handle } = setup((message) =>
      'result' in message ? { ...message, result: { replaced: true } } : undefined,
    );
    source.end(RESPONSE);
    await endAndSettle(handle);

    expect(parseLines(text())).toEqual([{ jsonrpc: '2.0', id: 1, result: { replaced: true } }]);
  });

  it('drops a message when the hook returns null', async () => {
    const { source, text, handle } = setup((message) => ('result' in message ? null : undefined));
    source.end(REQUEST + RESPONSE + REQUEST);
    await endAndSettle(handle);

    expect(text()).toBe(REQUEST + REQUEST);
  });

  it('keeps message order when hooks finish out of order', async () => {
    const hook: MessageHook = async (message) => {
      const id = 'id' in message ? Number(message.id) : 0;
      await new Promise((resolve) => {
        setTimeout(resolve, id === 1 ? 40 : 0);
      });
      return { ...message, result: { id } };
    };

    const { source, text, handle } = setup(hook);
    source.end('{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","id":2}\n{"jsonrpc":"2.0","id":3}\n');
    await endAndSettle(handle);

    expect(parseLines(text())).toEqual([
      { jsonrpc: '2.0', id: 1, result: { id: 1 } },
      { jsonrpc: '2.0', id: 2, result: { id: 2 } },
      { jsonrpc: '2.0', id: 3, result: { id: 3 } },
    ]);
  });

  it('continues relaying after a hook throws', async () => {
    const errors: unknown[] = [];
    const source = new PassThrough();
    const sink = new PassThrough();
    const chunks: Buffer[] = [];
    sink.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    const handle = pump(source, sink, {
      direction: 'toClient',
      onError: (error) => {
        errors.push(error);
      },
      hook: (message) => {
        if ('id' in message && message.id === 1) {
          throw new Error('hook failure');
        }
        return undefined;
      },
    });

    source.end('{"jsonrpc":"2.0","id":1}\n' + '{"jsonrpc":"2.0","id":2}\n');
    await endAndSettle(handle);

    expect(errors).toHaveLength(1);
    expect(Buffer.concat(chunks).toString('utf8')).toBe('{"jsonrpc":"2.0","id":2}\n');
  });
});
