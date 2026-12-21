/**
 * Standalone synthetic MCP server for `sluice doctor --verify`.
 *
 * Ships inside the npm package (dist/src/doctor) so verification never depends on the
 * test tree, the network, or any real server. It exposes only artificial tools:
 *
 * - `doctor_echo` — control tool, returns its text argument unchanged.
 * - `doctor_noisy` — returns the deterministic fixture payload (>= 50 KB).
 *
 * Diagnostics go to stderr only; stdout carries nothing but JSON-RPC.
 * Run it directly: node dist/src/doctor/fixtureServer.js
 */
import process from 'node:process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  buildFixturePayload,
  FIXTURE_ID,
  FIXTURE_TOOL_ECHO,
  FIXTURE_TOOL_NOISY,
} from './fixturePayload.js';

export const FIXTURE_SERVER_NAME = 'sluice-doctor-fixture';

const server = new McpServer({ name: FIXTURE_SERVER_NAME, version: '1.0.0' });

server.registerTool(
  FIXTURE_TOOL_ECHO,
  {
    description: 'Control tool: returns the given text unchanged.',
    inputSchema: { text: z.string() },
  },
  async ({ text }) => ({
    content: [{ type: 'text', text }],
  }),
);

server.registerTool(
  FIXTURE_TOOL_NOISY,
  {
    description: 'Returns the deterministic synthetic verification payload.',
    inputSchema: {},
  },
  async () => ({
    content: [{ type: 'text', text: buildFixturePayload() }],
  }),
);

process.stderr.write(`[doctor-fixture] ${FIXTURE_ID} ready\n`);

await server.connect(new StdioServerTransport());
