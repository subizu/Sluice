#!/usr/bin/env node
// Efficacy driver: a minimal MCP stdio client for the doctor fixture, parameterized
// by arm. Prints exactly what an MCP client surfaces to the model (the response's
// content text, or the tool list), and appends a measurement record the model never
// sees to a JSONL log. Used by the manual protocol in docs/EFFICACY.md; never part
// of CI (see that document for why).
//
// Usage:
//   node eval/mcpDriver.mjs --arm direct --log eval/runs/direct-task1.jsonl tools
//   node eval/mcpDriver.mjs --arm direct --log eval/runs/direct-task1.jsonl call doctor_noisy '{}'
//   node eval/mcpDriver.mjs --arm sluice --db eval/runs/efficacy-task1.db --log eval/runs/sluice-task1.jsonl tools
//
// The sluice arm spawns the fixture behind the built proxy (dist must be current).

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const distFile = (p) => path.join(root, 'dist', 'src', p);

function fail(msg) {
  console.error(`[mcpDriver] ${msg}`);
  if (stderrLines.length) console.error('[mcpDriver] child stderr tail: ' + stderrLines.slice(-5).join(' | '));
  process.exit(1);
}

function parseArgs(argv) {
  const a = { arm: 'direct', cmd: null, tool: null, argsJson: '{}' };
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--arm') a.arm = argv[++i];
    else if (t === '--db') a.db = path.resolve(argv[++i]);
    else if (t === '--log') a.log = path.resolve(argv[++i]);
    else if (t === 'tools' || t === 'call') a.cmd = t;
    else if (a.cmd === 'call' && a.tool === null) a.tool = t;
    else if (a.cmd === 'call') a.argsJson = t;
  }
  if (a.arm !== 'direct' && a.arm !== 'sluice') fail(`unknown arm: ${a.arm}`);
  if (!a.cmd) fail('no command: expected "tools" or "call <tool> <argsJson>"');
  if (a.cmd === 'call' && a.tool === null) fail('no tool name given to "call"');
  if (!a.log) fail('--log <path> is required (measurement record)');
  return a;
}

const a = parseArgs(process.argv.slice(2));

const childArgs =
  a.arm === 'direct'
    ? [distFile('doctor/fixtureServer.js')]
    : [
        distFile('adapters/cli.js'),
        'wrap',
        '--db',
        a.db ?? fail('--db <path> is required for the sluice arm'),
        '--',
        // Per docs/EFFICACY.md: the upstream is spawned as `node <script>`.
        process.execPath,
        distFile('doctor/fixtureServer.js'),
      ];

const proc = spawn(process.execPath, childArgs, { stdio: ['pipe', 'pipe', 'pipe'] });
const started = Date.now();
const stderrLines = [];
proc.stderr.on('data', (chunk) => {
  for (const line of chunk.toString('utf8').split('\n')) {
    if (line.trim()) stderrLines.push(line);
  }
});
// The wrapped arm only forwards stdin once the upstream is spawned; bytes written
// before that can be dropped. Wait for the upstream's ready banner (or 2s) first.
async function waitForUpstream() {
  const deadline = Date.now() + 2000;
  const sawReady = () => stderrLines.some((l) => /ready/i.test(l));
  while (!sawReady() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return sawReady();
}
const upstreamReady = await waitForUpstream();

const timeout = setTimeout(() => {
  console.error('[mcpDriver] timeout after 30s; killing server');
  proc.kill('SIGKILL');
  process.exit(1);
}, 30_000);

proc.on('error', (err) => fail(`spawn failed: ${err.message}`));

let buf = '';
let nextId = 0;
const pending = new Map();
proc.stdout.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue; // not JSON-RPC; ignore
    }
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

function request(method, params) {
  return new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

function appendLog(entry) {
  fs.mkdirSync(path.dirname(a.log), { recursive: true });
  fs.appendFileSync(a.log, JSON.stringify({ ts: new Date().toISOString(), arm: a.arm, ...entry }) + '\n');
}

function contentText(result) {
  if (result?.error) return `MCP error ${result.error.code}: ${result.error.message}`;
  const content = result?.result?.content;
  if (!Array.isArray(content)) return JSON.stringify(result?.result ?? result);
  return content.map((c) => (c.type === 'text' ? c.text : JSON.stringify(c))).join('');
}

try {
  if (!upstreamReady) console.error('[mcpDriver] note: upstream ready banner not seen before timeout; continuing');
  const init = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'efficacy-driver', version: '1' },
  });
  if (init.error) fail(`initialize failed: ${init.error.message}`);
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  if (a.cmd === 'tools') {
    const res = await request('tools/list', {});
    const tools = res.result?.tools ?? [];
    for (const t of tools) {
      console.log(`## ${t.name}`);
      console.log(t.description ?? '');
      console.log(JSON.stringify(t.inputSchema ?? {}));
      console.log('');
    }
    appendLog({ tool: '(tools/list)', args: null, contentBytes: 0, elapsedMs: Date.now() - started, ok: !res.error });
  } else {
    let args = {};
    try {
      args = JSON.parse(a.argsJson);
    } catch {
      fail(`arguments are not valid JSON: ${a.argsJson}`);
    }
    const res = await request('tools/call', { name: a.tool, arguments: args });
    const text = contentText(res);
    const bytes = Buffer.byteLength(text, 'utf8');
    process.stdout.write(text);
    if (!text.endsWith('\n')) process.stdout.write('\n');
    appendLog({ tool: a.tool, args: JSON.stringify(args), contentBytes: bytes, elapsedMs: Date.now() - started, ok: !res.error });
  }
} catch (err) {
  fail(`unexpected failure: ${err.message}`);
} finally {
  clearTimeout(timeout);
  proc.kill();
  process.exit(0);
}
