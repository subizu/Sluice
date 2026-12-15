/**
 * Raw line-based echo target for framing tests. NOT an MCP server: it does not parse
 * JSON-RPC with a schema or use the SDK, so it can receive hostile input without dying,
 * and it reports exactly what arrived on stdin.
 *
 * Protocol: for every complete line that parses as JSON and carries an `id` (and is not
 * itself a response), it writes one line back:
 *   {"jsonrpc":"2.0","id":<same>,"result":{"ok":true,"chars":<characters in the line>}}
 * Every received line is logged to stderr with its character count (and content when short),
 * which the tests read through the proxy's inherited stderr. On stdin end it logs a marker
 * and exits, proving that EOF reached it.
 *
 * Run it directly:
 *   node dist/test/rawEchoServer.js
 */
import process from 'node:process';

let buffer = '';

process.stdin.setEncoding('utf8');

process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index === -1) {
      break;
    }
    const line = buffer.slice(0, index).replace(/\r$/, '');
    buffer = buffer.slice(index + 1);
    handleLine(line);
  }
});

process.stderr.write(`[raw-echo] pid ${process.pid}\n`);

process.stdin.on('end', () => {
  process.stderr.write('[raw-echo] stdin ended\n');
});

function handleLine(line: string): void {
  if (line.length === 0) {
    process.stderr.write('[raw-echo] blank line\n');
    return;
  }
  const shown = line.length <= 200 ? ` content: ${line}` : '';
  process.stderr.write(`[raw-echo] line: ${line.length} chars${shown}\n`);
  try {
    const message: unknown = JSON.parse(line);
    if (
      typeof message === 'object' &&
      message !== null &&
      'id' in message &&
      !('result' in message) &&
      !('error' in message)
    ) {
      const id = (message as { id: unknown }).id;
      const out = `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"ok":true,"chars":${line.length}}}`;
      process.stdout.write(`${out}\n`);
    }
  } catch {
    // Not JSON: already logged, nothing to answer.
  }
}
