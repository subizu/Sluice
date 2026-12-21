# Sluice

[![CI](https://github.com/subizu/Sluice/actions/workflows/ci.yml/badge.svg)](https://github.com/subizu/Sluice/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@subizu/sluice)](https://www.npmjs.com/package/@subizu/sluice)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-green.svg)](https://nodejs.org)

**A drop-in proxy for MCP servers that controls what tool responses cost your
context window.** Sluice sits between any MCP (Model Context Protocol) client and
any MCP server, and shapes every tool response before it reaches the model:

1. **Trim** — per-tool `drop`/`keep` rules cut verbose JSON fields before anything
   is counted against the context budget.
2. **Mask** — emails, phone numbers, cards, API keys, JWTs and high-entropy tokens
   become stable placeholders like `[EMAIL_1]` before anything reaches the model —
   or the disk.
3. **Spill** — anything still over the byte limit goes into a local, searchable
   SQLite store, and the model receives a short notice with two tools to read back
   only what the task actually needs.

No account, no paid API calls, no telemetry, no native modules. One command between
your client and any server:

```
sluice wrap -- <server>
```

Everything runs locally; nothing leaves the machine.

## Quick start

```
sluice doctor                                          # 1. is the engine healthy here?
sluice init --client generic --config ./.mcp.json --server everything   # 2. preview (dry run, nothing changes)
sluice init --client generic --config ./.mcp.json --server everything --apply   # 3. wrap it, with a backup
sluice doctor --verify --json                          # 4. prove it works with synthetic data only
sluice init --rollback <backup-id-from-step-3>          # 5. undo everything, any time
```

`init` never mutates without `--apply`, an explicit `--config` path, and at least
one `--server` selection. The dry run shows exactly what would change and prints no
configuration contents. Supported clients: generic `.mcp.json` (`mcpServers`) and
OpenCode V2 (`mcp.servers`, type `local`, command array) in `opencode.json` or
`opencode.jsonc`. Unsupported client shapes are reported as unsupported instead of
guessed at.

## Install

```sh
npm install -g @subizu/sluice
```

or run it without installing:

```sh
npx -y @subizu/sluice wrap -- <command> [args...]
```

Requires Node.js 24 or later (the spill store uses Node's built-in SQLite with
FTS5 — no native modules involved).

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

## How it works

Every tool response passes three stations before it reaches the model:

1. **Projection** — per-tool `drop`/`keep` rules trim verbose JSON first, which can
   bring a response under the limit so it passes in full.
2. **Redaction** — secrets and personal data become stable placeholders; the same
   value keeps its placeholder for the whole session. The local store only ever
   sees masked text.
3. **Budget** — anything still over the limit (default 8 KB) is stored locally and
   replaced by a short notice with a preview and the spill id.

Two extra tools are injected into `tools/list` so the model can retrieve what it
needs on demand:

- `sluice_fetch_page(spill_id, page, page_size?)` — read one page of the stored response
- `sluice_search_spill(spill_id, query, limit?)` — find text in it, with the page each match is on

Spills expire after 24 hours. The store is local SQLite (WAL + FTS5); nothing leaves
the machine. If the store cannot be opened, the proxy degrades to a pure relay.

## Measured results

All numbers below are from real runs, measured with the proxy's own counters
(2026-12-12 to 2026-12-14). They measure what entered the context window. They are
**not** evidence that task outcomes improve — that question is evaluated separately
in [docs/EFFICACY.md](docs/EFFICACY.md), with model-in-the-loop tasks that have
known answers, and the first recorded results are in
[eval/EFFICACY-RESULTS-2026-12-21.md](eval/EFFICACY-RESULTS-2026-12-21.md).

| Scenario | Tool response | Delivered to the model | Kept out of context |
|---|---:|---:|---:|
| Deterministic 50 KB listing (bundled mock server) | 50,215 bytes | 621-byte notice | 99%+ |
| Official `everything` server, 30 KB echo | 30,045 bytes | 632-byte notice | 97.9% |
| **Real session: a 1,695-file directory listing** | **127,642 bytes** | **878-byte notice** | **126,764 bytes (99.3%)** |

In the real session, 97 random-looking filename fragments were also masked before
storage, and the full listing stayed readable to the model through
`sluice_fetch_page` and searchable via `sluice_search_spill`.

Rough token terms, clearly an estimate (about 4 characters per token): the directory
listing above is about 32,000 tokens of context that never entered the window,
replaced by about 220 tokens of notice. Bytes are the exact, measured figure; token
counts are approximate by design (the proxy does not call any tokenizer service).

The proxy has been verified against the official
[`@modelcontextprotocol/server-everything`](https://www.npmjs.com/package/@modelcontextprotocol/server-everything)
server, launched the way an end user would: the upstream's own tools listed
unchanged plus the two Sluice tools, and a 30,045-byte `echo` result reached the
model as a 632-byte notice with the content still retrievable. A step-by-step
walkthrough for trying Sluice in your own editor — what to click, what to ask the
assistant, and what to report back — is in
[docs/DOGFOOD_GUIDE.md](docs/DOGFOOD_GUIDE.md).

## Configuration

`--config PATH` — a `sluice.yaml` file (see [`sluice.example.yaml`](sluice.example.yaml)):
projection rules, per-tool redaction toggles, page size, TTL. CLI flags override it.

```
sluice wrap [--env KEY=VALUE]... [--config PATH] [--db PATH] [--max-bytes N] [--http-port N] -- <command> [args...]
sluice init [--config PATH] [--client generic|opencode] [--server NAME]... [--launcher npx|global] [--apply]
sluice init --rollback BACKUP_ID
sluice doctor [--verify] [--json] [--report PATH]
sluice stats [--db PATH] [--json]
sluice inspect <spill-id> [--db PATH] [--page N] [--size N]
```

- `--db PATH` — where spilled responses are kept. Default: `<home>/.sluice/spills.db`
- `--max-bytes N` — spill tool responses larger than this. Default: 8192

## Observing what happened

Same database as the running proxy:

```
sluice stats                 # spills by tool, redaction totals, bytes kept out of context
sluice stats --json          # the same, machine-readable
sluice inspect s7            # metadata plus the first page of the stored (masked) text
```

`sluice wrap --http-port 7900` also serves a read-only local REST API on 127.0.0.1:
`/health`, `/metrics`, and `/spills/:id?page=1&size=2000`.

## Docker

The image is plain Alpine Node (SQLite comes from Node itself, no native modules):

```
docker pull subizu/sluice
docker run --rm -i subizu/sluice wrap -- <upstream-mcp-command> [args...]
docker run --rm -i -v sluice-data:/data subizu/sluice wrap --db /data/spills.db -- <command>
```

Building from source: `docker build -t sluice .` The image contains the mock noisy
server as well, so a fresh build can be verified without any external dependency:

```
docker run --rm sluice --version
```

GitHub Actions builds and smoke-tests the image on every push, and the test suite
runs on both Windows and Linux in CI.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how it works, in plain language
- [docs/EFFICACY.md](docs/EFFICACY.md) — the protocol that measures task outcomes,
  not just bytes, and its [first recorded results](eval/EFFICACY-RESULTS-2026-12-21.md)
- [docs/DOGFOOD_GUIDE.md](docs/DOGFOOD_GUIDE.md) — end-to-end walkthrough in a real editor
- [docs/TESTING.md](docs/TESTING.md) — what the test suite covers
- [CHANGELOG.md](CHANGELOG.md) — releases and known issues

## Development

```
npm install
npm test       # builds, then runs all tests
npm run build
```

On Windows PowerShell, use `npm.cmd` (plain `npm` is blocked by the default
execution policy).

Layout:

```
src/adapters/mcpProxy.ts   Relays newline-delimited JSON-RPC between two pairs of streams
src/adapters/cli.ts        Command dispatch: wrap, stats, inspect, init, doctor
src/adapters/initCommand.ts `sluice init`: dry run, backup-protected apply, rollback
src/adapters/doctorCommand.ts `sluice doctor`: diagnostics and synthetic verification
src/adapters/httpApi.ts    Read-only local REST API (Hono), served with --http-port
src/clients/clientConfigs.ts  Pure planning for supported client configuration files
src/core/configTransactions.ts  Backup/apply/rollback for configuration edits
src/core/pipeline.ts       Intercepts tools/list and tools/call; answers the virtual tools
src/core/spillStore.ts     SQLite WAL + FTS5 store for oversized tool responses
src/core/redactor.ts       Deterministic secret/PII masking with session placeholders
src/core/projector.ts      Per-tool JSON field drop/keep rules
src/core/config.ts         Loads and validates sluice.yaml
src/doctor/                Packaged synthetic fixture, verification, sanitized report
test/mockNoisyServer.ts    Mock MCP server with verbose tools, including a 50 KB response
```

## License

MIT — see [LICENSE](LICENSE).
