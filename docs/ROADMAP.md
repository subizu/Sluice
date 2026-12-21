# Sluice Roadmap

Sluice is a drop-in MCP proxy that shapes verbose tool JSON responses, moves oversized outputs
into cursor-paged SQLite FTS5 tables, and masks secrets and personal data before payloads enter
the model's context window.

The project was briefly prototyped under the working name **ContextSieve** before being renamed
**Sluice** on 2026-12-10.

| Working name (pre-rename) | This repository |
|---|---|
| `@contextsieve/cli` | `@subizu/sluice` (npm; the installed command is `sluice`) |
| `sieve wrap`, `sieve.yaml` | `sluice wrap`, `sluice.yaml` |
| `sieve_fetch_page`, `sieve_search_spill` | `sluice_fetch_page`, `sluice_search_spill` |

## Goals and constraints

- One shared core, used by the CLI, the MCP proxy and the HTTP API.
- No account, and no paid model calls, needed to run it.
- Solo-maintainable, with a realistic week-1 MVP.
- No Kubernetes or distributed infrastructure.

## Progress

| Day | Scope | State |
|---:|---|---|
| 1 | Project scaffold, SQLite FTS5 check, mock noisy MCP server, transparent stdio proxy | Done on 2026-12-10 |
| 2 | Spill store (SQLite WAL + FTS5 + TTL), `sluice_fetch_page`, `sluice_search_spill`, intercepting `tools/call` | Done on 2026-12-12 |
| 3 | Secret and PII redactor, field projection rules from `sluice.yaml` | Done on 2026-12-12 |
| 4 | CLI (`wrap`, `stats`, `inspect`) and local HTTP API (`/health`, `/metrics`, `/spills/:id`) | Done on 2026-12-12 |
| 5 | Windows and Linux stdio framing and signal handling, test with a real MCP client | Done on 2026-12-12 |
| 6 | Dockerfile, CI, `sluice.example.yaml`, README with measured before/after token counts | Done on 2026-12-14 |
| 7 | Publish to npm, push the Docker image, submit to MCP directories, launch post | **npm done on 2026-12-15; Docker Hub, directories and post pending** (see [LAUNCH.md](LAUNCH.md)) |

### What Day 1 delivered

- `src/adapters/mcpProxy.ts`: relays newline-delimited JSON-RPC between two pairs of streams and
  keeps message order. It has a hook point that later days use to inspect and replace messages.
- `src/adapters/cli.ts`: `sluice wrap [--env KEY=VALUE]... -- <command> [args...]`. It starts the
  server, relays stdin and stdout, passes the server's stderr through, and shuts the server down
  when the client disconnects.
- `test/mockNoisyServer.ts`: a deterministic mock MCP server with a tool that returns about 50 KB
  of JSON containing fake secrets and personal data.
- 38 tests. They cover the relay logic with in-memory streams and the real three-process chain
  (MCP client, proxy, mock server), and confirm that `node:sqlite` has FTS5 on this machine.

### What Day 2 delivered

- `src/core/spillStore.ts`: SQLite (WAL) store for oversized tool responses. Pages are sliced on
  demand at code-point boundaries; bodies are indexed in FTS5 chunks so a search reports the page
  each match falls on; spills expire after 24 h and are swept by an unref'd timer.
- `src/core/pipeline.ts`: the interception stage. `tools/list` results gain the two Sluice tools
  (never duplicated, never when the upstream owns the name); calls to them are answered locally
  against the store; `tools/call` results over the byte budget are replaced by a short notice
  with a preview and the spill id. Responses that are errors, non-text, or unattributable pass
  through untouched.
- `src/adapters/mcpProxy.ts`: a `createProxy` helper that gives the hook a `reply` channel to
  the far side; proxy-generated replies are never re-offered to the hook.
- `sluice wrap` gained `--db PATH` (default `<home>/.sluice/spills.db`) and `--max-bytes N`
  (default 8192). If the store cannot be opened, the proxy logs once and degrades to a pure
  pass-through.
- 74 tests. New coverage: the store (paging, search, expiry, persistence), the pipeline (all
  interception paths), and end-to-end spill, reconstruct, search, and threshold flows.

Two findings worth keeping:

- Hyphens break raw FTS5 query syntax, and the strings users most want to find (`sk-proj-...`)
  are full of them. `search` tries the query as given, then falls back to a quoted phrase.
- The fail-open path was verified by hand: a bad `--db` logs one stderr line and the proxy keeps
  relaying.

### What Day 3 delivered

- `src/core/redactor.ts`: deterministic, no-LLM masking of emails, phone numbers, Luhn-valid
  cards, prefixed API keys (OpenAI, GitHub, Slack, AWS, Google, GitLab, npm), JWTs and
  high-entropy tokens. Same value, same placeholder for the whole session (`[EMAIL_1]`,
  `[SECRET_1]`), so the model can still reason across turns. On by default; turn off with
  `redaction: enabled: false` in `sluice.yaml`.
- `src/core/projector.ts`: per-tool `drop` / `keep` rules in dot-path syntax with `*` wildcards,
  applied to JSON responses before the byte budget, so a shaped response can pass in full
  instead of spilling.
- `src/core/config.ts` + `sluice.example.yaml`: zod-validated `sluice.yaml`, loaded with
  `sluice wrap --config PATH`. Config mistakes are hard errors (exit 2), unlike a bad `--db`.
- Pipeline order is now: project, redact, budget. **The security invariant is enforced: the
  spill store only ever receives masked text**, and the e2e suite proves it (raw values exist in
  the direct response, placeholders in the proxied one).
- 127 tests.

### What Day 4 delivered

- `sluice stats [--db PATH] [--json]`: live spills by tool, response counters, redaction totals,
  and `bytes seen - bytes delivered` ("bytes kept out of context"). Works against a running
  proxy's database, thanks to WAL.
- `sluice inspect <spill-id> [--db PATH] [--page N] [--size N]`: metadata and any page of the
  stored (already masked) text.
- `sluice wrap --http-port N`: a read-only local REST API on 127.0.0.1 (`/health`, `/metrics`,
  `/spills/:id` with `?page=` / `?size=`), built with Hono. Off unless requested; remote exposure
  is Phase-2 gateway work.
- Persistent counters in the spill store (`metrics` table), written by the pipeline per response:
  `responses_seen`, `responses_rewritten`, `responses_spilled`, `bytes_seen`, `bytes_delivered`,
  `redacted_<CATEGORY>`. Totals survive across sessions.
- 145 tests.

### What Day 5 delivered

- `test/rawEchoServer.ts`: a raw line-echo target that survives hostile input and reports
  exactly what reached it, so framing can be tested byte-for-byte without the SDK in the way.
- `test/framing.e2e.test.ts`: process-level framing under hostile input — messages split into
  tiny pieces (including a character cut in half), CRLF frames, several messages in one chunk,
  garbage and blank lines relayed (not swallowed), a one-megabyte message, EOF forwarding, and
  hard-kill behaviour.
- Signal tests (SIGINT -> exit 130, SIGTERM -> exit 143, EOF first) are POSIX-only and skipped
  on Windows, where `kill()` is always a hard termination; the Day-6 Linux CI runs them.
- `test/dogfood.e2e.test.ts` (opt-in via `SLUICE_DOGFOOD=1`): wraps the official
  `@modelcontextprotocol/server-everything` server through npx — a real third-party server —
  and verifies tool injection, untouched small responses, spill + exact reconstruction, and
  search. Verified on 2026-12-12: a 30,045-byte echo arrived as a 632-byte notice
  (29,364 bytes kept out of context).
- Two environment findings worth keeping:
  - On this Windows machine, hard-killing a parent also terminates the whole child tree
    (verified with a plain two-process chain, no Sluice involved). The proxy therefore cannot
    rely on "upstream gets EOF" after SIGKILL here — the tested invariant is "no orphaned
    upstream survives the proxy", which holds on every platform.
  - `npx` must be invoked as `npx.cmd` on Windows (Node no longer auto-resolves `.cmd`);
    cross-spawn handles it, and the dogfood test picks the right name per platform.

### First real-client dogfood (2026-12-14) — COMPLETE

The proxy was run in a real editor against the official filesystem server over a real
Downloads folder (1,695 entries). The listing (129 KB including its structured mirror) was
delivered as a short notice; the masked listing (57,505 chars) went to the local store, and
`sluice_search_spill` found entries in it. The full chain is now validated in a real client:
configuration, launch through npx, spill, retrieval.

Two findings came out of it:

1. **Metrics bug, fixed the same day.** The bytes-delivered counter measured a draft that
   still contained the response's `structuredContent` (many servers mirror the whole payload
   there), understating savings. The counter now measures the message the model actually
   receives. Real savings in the session were about 127 KB, not the 63 KB first reported.
2. **Entropy masking fires on random-looking filename fragments** (97 tokens in the listing).
   For directory listings this can hide names the model needs for follow-up calls. This feeds
   the entropy open point below; the likely remedy is a per-tool redaction toggle in
   `sluice.yaml`.

Five client-side landmines were hit and fixed on the way (config key format, session-scoped
start, built-in tool preference, model-typed bulk, corrupted npx cache); all are documented in
`docs/DOGFOOD_GUIDE.md` under Troubleshooting.

### What Day 6 delivered

- `Dockerfile` (multi-stage Alpine Node, no native modules, non-root user) plus
  `.dockerignore`. The image carries the mock noisy server too, so any build can be verified
  end to end without external dependencies.
- `.github/workflows/ci.yml`: on every push, the full test suite runs on **both Windows and
  Linux** — the Linux runs finally execute the two POSIX-only signal tests — and a **docker**
  job builds the image and smoke-tests the whole chain *inside the container* (proving
  Node's SQLite/FTS5 works in the image). A manual **dogfood** job can be triggered from the
  Actions tab to run the real third-party server suite.
- Docker is not installed on the dev machine by design here: CI does the container work on
  GitHub's isolated runners, which also settles the environment-isolation question.
- README: CI badge, a Docker section, and a "Measured, not promised" table with the three real
  runs, headed by the author's own Downloads listing: 127,642 bytes in, 878 bytes delivered,
  126,764 bytes kept out of context (99.3%). Token figures are given as clearly labeled
  estimates (~4 chars/token) because the proxy deliberately calls no tokenizer service.
- `sluice.example.yaml` already existed from Day 3; it stays as the config reference.

### v0.2.0 (2026-12-16) — the responsive release

Both changes come from real usage: the launch-week dogfood and the dev.to discussion.

- **Per-tool redaction toggle.** `sluice.yaml` now supports
  `redaction: { tools: { list_directory: false } }` — born from the dogfood finding that
  masking random-looking filename fragments can hide names the model needs for follow-up
  calls. A tool exempted by config stores and delivers raw text, and its spill notice says
  so honestly (no "secrets masked" claim). Everything else keeps the default.
- **Injection tax cut by 46%.** The two injected tools cost 1,363 bytes of `tools/list` on
  every turn in v0.1.0; their descriptions and schemas were slimmed to 735 bytes, and a
  regression test keeps them under budget forever.
- First preset added to `sluice.example.yaml`: the official filesystem server (listings
  unmasked, file contents masked).
- 158 tests passing.

### Activation and efficacy validation (2026-12-16)

**Implemented behavior** (test-covered, deterministic):

- `sluice init`: dry-run/apply/rollback for one explicitly selected client configuration
  file. Supported: generic `.mcp.json` (`mcpServers`) and OpenCode V2 (`mcp.servers`,
  type `local`, command array) in `opencode.json(c)`. Targeted JSONC edits preserve
  comments, unrelated settings, and secrets in place. Every apply is backed up before the
  write; rollback refuses to overwrite later user edits; a crashed apply is recoverable
  from the manifest. VS Code's `servers` shape and the older OpenCode shape are reported
  as unsupported instead of guessed.
- `sluice doctor`: non-invasive static checks (versions, in-memory FTS5 capability,
  aggregate configuration inspection limited to the project directory) and `--verify`,
  a direct-vs-proxied subprocess verification against the packaged synthetic fixture and
  a temporary database. Proven: wrapped catalog plus exactly the two Sluice tools,
  unchanged control echo, oversized-response shaping, complete default-size paging,
  whole-payload retrieval, a page-mapped search hit, synthetic canary redaction in
  delivery and storage, and exact byte accounting reconciled against the proxy's own
  metrics. The optional `sluice.doctor/v1` report is allowlisted and shareable
  voluntarily; nothing is uploaded.
- 241 automated tests (238 pass locally; the usual 3 gated/POSIX skips). The packed tarball is
  smoke-tested by installing it into an isolated directory and running the same
  verification from the installed tree.

**Explicitly unproven product hypothesis** (see `docs/EFFICACY.md` for the protocol):

> Sluice preserves or improves task outcomes while reducing context consumption enough to
> justify its setup overhead relative to native client output handling.

Byte counters measure the context window, not task quality. No documentation or report
should present byte reduction as evidence of task improvement, and the hypothesis stands
or falls on the manual model-in-the-loop runs recorded in `docs/EXPERIMENTS.md`.

## Week-1 MVP scope

Included:

1. Transparent stdio MCP proxy (`sluice wrap -- <command>`).
2. `sluice.yaml` with the spill threshold and per-tool field projection rules.
3. SQLite WAL + FTS5 spill store with TTL cleanup.
4. Two tools added to `tools/list`: `sluice_fetch_page(spill_id, page, page_size)` and
   `sluice_search_spill(spill_id, query, limit)`.
5. Deterministic secret and PII redactor (API key prefixes, JWTs, high-entropy tokens, email,
   phone, card numbers), with no model calls.
6. CLI commands `wrap`, `stats` and `inspect`, and a local HTTP API with `/health`, `/metrics`
   and `/spills/:id`.
7. Automated tests, a Dockerfile and a README with real before/after token numbers.

Excluded from week 1:

- Remote Streamable HTTP gateway and OAuth 2.1 (phase 2).
- Local ML or NER models.
- A web dashboard.
- An unmasking tool. Secrets stay masked.

## Security rule

Redact before storing. Sensitive values are masked before anything is written to SQLite, so raw
secrets and personal data never reach disk. Within a session the same value always maps to the
same placeholder (for example `alice@acme.com` becomes `[EMAIL_1]`), so the model can still reason
across turns. This is enforced in the pipeline (stage 2) and covered by end-to-end tests.

## Planned architecture

TypeScript on Node.js 24, `@modelcontextprotocol/sdk`, SQLite through `node:sqlite` (WAL mode,
FTS5), `hono` for the HTTP API, `zod` for validation, `vitest` for tests. Docker and Caddy come
with phase 2 hosting.

```
src/
  core/
    pipeline.ts     Intercept, redact, project, then apply the budget and spill
    redactor.ts     Deterministic secret and PII detection, session placeholder map
    projector.ts    Field allow and drop rules
    spillStore.ts   SQLite WAL + FTS5 storage, paging, search, TTL sweep
    config.ts       Loads and validates sluice.yaml
    metrics.ts      Bytes and tokens saved, redaction counters
  adapters/
    cli.ts          sluice wrap, sluice stats, sluice inspect <id>
    mcpProxy.ts     stdio proxy that adds the two sluice tools
    httpApi.ts      REST API
test/
  mockNoisyServer.ts
  pipeline.test.ts
  proxy.e2e.test.ts
```

## After week 1

The longer phases planned for Sluice:

1. **Dogfooding and hardening:** wrap real MCP servers day to day, fix stdio edge cases, add
   projection presets for common servers such as GitHub, Postgres and the filesystem.
2. **Public release:** npm package, Docker image, MCP directories, a launch post with measured
   counts.
3. **VPS and Streamable HTTP gateway:** Docker behind Caddy TLS, authentication, OpenTelemetry
   metrics.
4. **Ongoing:** issue triage, SemVer releases, optional compliance features.

## Decisions and open points

- **Entropy threshold.** The redactor masks a shapeless token only when it is at least 24
  characters with at least 4.0 bits/char of entropy. UUIDs, hex hashes and long words stay
  visible on purpose: they are usually identifiers the model needs. Real-session evidence
  (2026-12-14): in a directory listing, 97 random-looking filename fragments were masked —
  safe, but it can hide names the model needs for follow-up calls. Likely remedy when it
  matters: a per-tool redaction toggle in `sluice.yaml`, not a change to the default threshold.
  Keep watching when wrapping real servers (GitHub, Postgres, Sentry) in a live client.
- **Spill store location.** Decided on Day 2: `<home>/.sluice/spills.db`, overridable with
  `--db`. Tests must always pass `--db` pointing at a throwaway directory.
- **Post-launch tracking hub.** Decided direction (2026-12-12): after the launch, create a
  separate `projects-hub` repository — Hugo static site on GitHub Pages, no domain, runnable
  locally with `hugo server` — with one page per project (purpose, status, milestones,
  adoption). Adoption numbers (npm downloads, GitHub stars/clones, open issues, Docker pulls)
  are fetched from free public APIs by a scheduled GitHub Action that regenerates the site, so
  tracking requires no manual work. Until then, this roadmap is the hub. Do not build it
  before launch; it would compete with shipping.
- **Schema bill (the other half of the budget).** Measured 2026-12-16: a mid-size server's
  `tools/list` catalog runs ~22-27 KB per turn (Playwright MCP: 21,882 bytes; the official
  everything-server plus Sluice's two tools: 27,118). Sluice shapes tool *responses* but not
  the catalog itself, and the two injected tools add 1,363 bytes to every turn — the
  gatekeeper taxes the meter it defends. Possible futures: slimmer injected-tool schemas, an
  injection opt-out for catalog-sensitive clients, or explicit framing alongside schema-side
  compilers as complementary halves of one context budget (see the dev.to launch article's
  comment thread for the measured discussion).
- **Package name.** Decided on 2026-12-12: `@subizu/sluice` (the installed command stays
  `sluice`). The unscoped `sluice` and the `@sluice` organization were already taken on npm;
  the personal scope keeps the exact name and cannot be taken away. Published 2026-12-15.
