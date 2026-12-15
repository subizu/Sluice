/**
 * Mock MCP server used only by tests and manual checks.
 *
 * It answers on stdio like any real server and exposes deliberately verbose tools, so the
 * proxy can be exercised without a network connection or a third-party server.
 *
 * Run it directly:
 *   node dist/test/mockNoisyServer.js
 */
import process from 'node:process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { buildNoisyPayload, NOISY_DEFAULT_MIN_BYTES } from './noisyPayload.js';
import { MOCK_READY_MARKER, MOCK_SERVER_NAME, MOCK_SERVER_VERSION } from './mockContract.js';

const server = new McpServer({ name: MOCK_SERVER_NAME, version: MOCK_SERVER_VERSION });

server.registerTool(
  'echo',
  {
    title: 'Echo',
    description: 'Returns the given text unchanged. A small control response.',
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: 'text', text }],
  }),
);

server.registerTool(
  'fail',
  {
    title: 'Fail',
    description: 'Always reports a tool error.',
    inputSchema: {},
  },
  async () => ({
    isError: true,
    content: [{ type: 'text', text: 'mock-noisy-server: this tool always fails' }],
  }),
);

server.registerTool(
  'noisy_list',
  {
    title: 'Noisy list',
    description: `Returns a JSON list of issues of at least the requested size (default ${NOISY_DEFAULT_MIN_BYTES} bytes), including fake secrets and personal data.`,
    inputSchema: { minBytes: z.number().int().positive().optional() },
  },
  async ({ minBytes }) => ({
    content: [{ type: 'text', text: JSON.stringify(buildNoisyPayload({ minBytes })) }],
  }),
);

process.stderr.write(`${MOCK_READY_MARKER}\n`);

await server.connect(new StdioServerTransport());
