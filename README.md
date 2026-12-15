# Sluice

[![CI](https://github.com/subizu/Sluice/actions/workflows/ci.yml/badge.svg)](https://github.com/subizu/Sluice/actions/workflows/ci.yml)

A drop-in proxy for MCP servers that controls what tool responses reach the model. It is being
built to shape verbose JSON responses, move oversized outputs into a searchable local store, and
mask secrets and personal data before they enter the context window.

Sluice is one command between your client and any MCP server: `sluice wrap -- <server>`.
See the [roadmap](https://github.com/subizu/Sluice/blob/main/docs/ROADMAP.md) for the plan
and what is done, and [docs/ARCHITECTURE.md](https://github.com/subizu/Sluice/blob/main/docs/ARCHITECTURE.md)
for how it works in plain language.

## Status

Days 1 to 6 of the week-1 plan are done, and the package is published to npm as
`@subizu/sluice`. The proxy relays MCP traffic; every tool response is
projected (per-tool `drop`/`keep` rules), redacted (secrets and personal data become stable
placeholders), and budgeted: results over the byte limit are stored locally and replaced by a
short notice, with `sluice_fetch_page` and `sluice_search_spill` for the model to read back only
what it needs. `sluice stats` and `sluice inspect` show what was stored and kept out of context,
and `--http-port` exposes the same data as a local REST API. Framing, shutdown and
hard-kill behaviour are covered by process-level tests on both Windows and Linux in CI, and the
proxy has been dogfooded against a real MCP server in a real editor (see "Measured, not
promised" below).

## Requirements

- Node.js 24 or later (the local store uses the built-in `node:sqlite`, which includes FTS5)

## Use

```
sluice wrap [--env KEY=VALUE]... [--config PATH] [--db PATH] [--max-bytes N] [--http-port N] -- <command> [args...]
sluice stats [--db PATH] [--json]
sluice inspect <spill-id> [--db PATH] [--page N] [--size N]
```

- `--config PATH` — `sluice.yaml` file (see `sluice.example.yaml`): projection rules, redaction
  toggle, page size, TTL. CLI flags override it.
- `--db PATH` — where spilled responses are kept. Default: `<home>/.sluice/spills.db`
- `--max-bytes N` — spill tool responses larger than this. Default: 8192

Every tool response is shaped before it reaches the model:

1. **Projection** — per-tool `drop`/`keep` rules trim verbose JSON first, which can bring a
   response under the limit so it passes in full.
2. **Redaction** — emails, phone numbers, cards, API keys, JWTs and high-entropy tokens become
   stable placeholders like `[EMAIL_1]`; the same value keeps its placeholder for the whole
   session. The local store only ever sees masked text.
3. **Budget** — anything still over the limit is stored locally and replaced by a short notice
   with a preview and the spill id.

Extra tools the model can use on spills (injected into `tools/list`):

- `sluice_fetch_page(spill_id, page, page_size?)` — read one page of the stored response
- `sluice_search_spill(spill_id, query, limit?)` — find text in it, with the page each match is on

Example entry for an MCP client configuration such as `.mcp.json`:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "sluice",
      "args": ["wrap", "--env", "API_TOKEN=...", "--", "npx", "-y", "some-mcp-server"]
    }
  }
}
```

Spills expire after 24 hours. The store is local SQLite; nothing leaves the machine.

**Observing what happened** (same database as the running proxy):

```
sluice stats                 # spills by tool, redaction totals, bytes kept out of context
sluice stats --json          # the same, machine-readable
sluice inspect s7            # metadata plus the first page of the stored (masked) text
```

`sluice wrap --http-port 7900` also serves a read-only local REST API on 127.0.0.1:
`/health`, `/metrics`, and `/spills/:id?page=1&size=2000`.

## Install

```
npx -y @subizu/sluice wrap -- <command> [args...]   # run without installing
npm install -g @subizu/sluice                        # or install for the `sluice` command
```

The `.mcp.json` example above assumes the global install; with npx, use
`"command": "npx"` and `"args": ["-y", "@subizu/sluice", "wrap", "--", ...]`.
Docker users: `docker pull subizu/sluice` (see the Docker section below).

Node 24 or later is required (the spill store uses Node's built-in SQLite with FTS5).

## Measured, not promised

All numbers below are from real runs, measured with the proxy's own counters (2026-12-12 to
2026-12-14).

| Scenario | Tool response | Delivered to the model | Kept out of context |
|---|---:|---:|---:|
| Mock server, deterministic 50 KB listing | 50,215 bytes | 621-byte notice | 99%+ |
| Official `everything` server, 30 KB echo | 30,045 bytes | 632-byte notice | 97.9% |
| **Real session: the author's own 1,695-file Downloads listing** | **127,642 bytes** | **878-byte notice** | **126,764 bytes (99.3%)** |

In the real session, 97 random-looking filename fragments were also masked before storage, and
the full listing stayed readable to the model through `sluice_fetch_page` and searchable via
`sluice_search_spill`.

Rough token terms, clearly an estimate (about 4 characters per token): the Downloads listing is
about 32,000 tokens of context that never entered the window, replaced by about 220 tokens of
notice. Bytes are the exact, measured figure; token counts are approximate by design (the proxy
does not call any tokenizer service).

## Docker

No native modules are involved (SQLite comes from Node itself), so the image is plain Alpine
Node:

```
docker pull subizu/sluice
docker run --rm -i subizu/sluice wrap -- <upstream-mcp-command> [args...]
docker run --rm -i -v sluice-data:/data subizu/sluice wrap --db /data/spills.db -- <command>
```

Building from source instead: `docker build -t sluice .` works the same way.

The image contains the mock noisy server as well, so a fresh build can be verified without any
external dependency:

```
docker run --rm sluice --version
```

GitHub Actions builds and smoke-tests the image on every push (see the badge above), since the
development machine does not run Docker itself.

## Dogfooding

The proxy has been tested against the official
[`@modelcontextprotocol/server-everything`](https://www.npmjs.com/package/@modelcontextprotocol/server-everything)
server, launched the way an end user would (measured 2026-12-12, Windows):

- A 30,045-byte `echo` result reached the model as a **632-byte notice**; 29,364 bytes were kept
  out of context and stayed readable through `sluice_fetch_page` / `sluice_search_spill`.
- The upstream's own tools listed unchanged, plus the two Sluice tools.

To try it in your own MCP client (VS Code, Cline, OpenCode), add this to `.mcp.json`:

```json
{
  "mcpServers": {
    "everything": {
      "command": "node",
      "args": [
        "C:/Repos/Sluice/dist/src/adapters/cli.js",
        "wrap",
        "--",
        "npx.cmd",
        "-y",
        "@modelcontextprotocol/server-everything"
      ]
    }
  }
}
```

On Windows use `npx.cmd` (plain `npx` no longer resolves on modern Node); on macOS and Linux
use `npx`.

A step-by-step walkthrough for trying this in your own editor — including what to click, what
to ask the assistant, and what to report back — is in
[docs/DOGFOOD_GUIDE.md](https://github.com/subizu/Sluice/blob/main/docs/DOGFOOD_GUIDE.md).

## Develop

On Windows PowerShell, use `npm.cmd` (the plain `npm` command is blocked by execution policy).

```
npm.cmd install
npm.cmd test       # builds, then runs all tests
npm.cmd run build
```

Layout:

```
src/adapters/mcpProxy.ts   Relays newline-delimited JSON-RPC between two pairs of streams
src/adapters/cli.ts        `sluice wrap`, `sluice stats`, `sluice inspect`
src/adapters/httpApi.ts    Read-only local REST API (Hono), served with --http-port
src/core/pipeline.ts       Intercepts tools/list and tools/call; answers the virtual tools
src/core/spillStore.ts     SQLite WAL + FTS5 store for oversized tool responses
src/core/redactor.ts       Deterministic secret/PII masking with session placeholders
src/core/projector.ts      Per-tool JSON field drop/keep rules
src/core/config.ts         Loads and validates sluice.yaml
test/mockNoisyServer.ts    Mock MCP server with verbose tools, including a 50 KB response
```
