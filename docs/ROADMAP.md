# Sluice Roadmap

Sluice is a drop-in MCP proxy that shapes verbose tool JSON responses, moves oversized
outputs into cursor-paged SQLite FTS5 storage, and masks secrets and personal data before
payloads enter the model's context window. It runs locally, needs no account, and makes
no model calls of its own. For how it works in plain language, see
[ARCHITECTURE.md](ARCHITECTURE.md).

## Shipped

- **Transparent stdio proxying** — `sluice wrap -- <command>` relays newline-delimited
  JSON-RPC between client and server in both directions, preserving message order. Every
  tool response passes three stations: projection (per-tool `drop`/`keep` field rules
  from `sluice.yaml`), deterministic redaction (emails, phone numbers, Luhn-valid cards,
  prefixed API keys, JWTs, high-entropy tokens — no LLM involved), then a byte budget
  that spills oversized answers to a local store and delivers a short notice instead.
- **Per-tool redaction toggle** — `redaction: { tools: { <name>: false } }` exempts a
  tool from masking; an exempted tool stores and delivers raw text, and its spill notice
  says so. A preset for the official filesystem server (listings unmasked, file contents
  masked) and example projection rules for common tools ship in `sluice.example.yaml`.
- **Spill store and retrieval tools** — SQLite (WAL + FTS5) at `<home>/.sluice/spills.db`,
  overridable with `--db`; entries expire after 24 hours. `tools/list` gains
  `sluice_fetch_page` and `sluice_search_spill` (never duplicated, never when the
  upstream owns the name) so the model can read back or search spilled content page by
  page. If the store cannot be opened, the proxy logs once and degrades to a pure
  pass-through.
- **Security invariant: redact before storing** — sensitive values are masked before
  anything is written to SQLite, so raw secrets and personal data never reach disk; the
  same value maps to the same placeholder for the whole session. Enforced in the
  pipeline and covered by end-to-end tests.
- **`sluice init`** — dry-run/apply/rollback for one explicitly selected client
  configuration file: generic `.mcp.json` (`mcpServers`) and OpenCode V2 (`mcp.servers`,
  type `local`, command array) in `opencode.json(c)`. Targeted JSONC edits preserve
  comments, unrelated settings and secrets in place; every apply is backed up before the
  write; rollback refuses to overwrite later user edits; a crashed apply is recoverable
  from the manifest. Unsupported shapes are reported as unsupported instead of guessed.
- **`sluice doctor`** — non-invasive static checks (versions, in-memory FTS5 capability,
  aggregate configuration inspection), plus `--verify`: a direct-vs-proxied verification
  against the packaged synthetic fixture and a temporary database, with exact byte
  accounting reconciled against the proxy's own metrics. The optional
  `sluice.doctor/v1` report is allowlisted and shareable voluntarily; nothing is
  uploaded.
- **`sluice stats` / `sluice inspect`** — live spills by tool, response counters,
  redaction totals, and bytes kept out of context; both work against a running proxy's
  database thanks to WAL.
- **Read-only local REST API** — `sluice wrap --http-port N` serves `/health`,
  `/metrics` and `/spills/:id` on 127.0.0.1, off unless requested.
- **Docker image** — multi-stage Alpine Node, no native modules, non-root; the image
  carries the mock noisy server so any build can be verified end to end without
  external dependencies.
- **CI on Windows and Linux** — the full test suite runs on both platforms; a docker job
  builds and smoke-tests the whole chain inside the container; a manual dogfood job runs
  the real third-party server suite.
- **Published as `@subizu/sluice` on npm** (the installed command is `sluice`), with the
  Docker image on Docker Hub.

## Current focus

Efficacy validation with real tool servers. Byte counters measure the context window, not
task quality, and the product hypothesis is explicitly unproven until it is tested:

> Sluice preserves or improves task outcomes while reducing context consumption enough to
> justify its setup overhead relative to native client output handling.

- The evaluation protocol is defined in [EFFICACY.md](EFFICACY.md): small, manual,
  model-in-the-loop tasks with known expected answers, run through the same model in
  three conditions (direct, Sluice-wrapped, native client handling).
- The first recorded run — synthetic fixture, direct and Sluice arms — is in
  [eval/EFFICACY-RESULTS-2026-12-21.md](../eval/EFFICACY-RESULTS-2026-12-21.md): task
  outcomes preserved to improved (5/5 vs 4/5, with one false success caused by native
  truncation hiding the record `sluice_search_spill` found on the first query) at
  roughly 10% of the delivered context bytes. Honest limits of that run: one model, five
  tasks, a synthetic fixture, one run per cell, and the direct arm could not be measured
  untruncated in the harness used.
- Next steps: graduate from synthetic fixtures to real tool servers, and use a harness
  or transport where an untruncated direct arm is representable. Manual runs and their
  evidence are recorded in [EXPERIMENTS.md](EXPERIMENTS.md).

## Next

Candidate directions, in no committed order:

- **Real-server hardening.** Wrap real MCP servers day to day, fix stdio edge cases, and
  add projection presets for common servers such as GitHub, Postgres and the filesystem.
- **More client configuration shapes.** VS Code's `servers` shape and the older OpenCode
  shape are explicitly unsupported today (`sluice init` reports them as unsupported
  instead of guessing); wrapping more client shapes is a natural extension.
- **Remote Streamable HTTP gateway (phase 2).** Docker behind Caddy TLS, authentication,
  OpenTelemetry metrics. Remote exposure is deliberately out of scope for the local
  proxy today.
- **Ongoing.** Issue triage, SemVer releases, optional compliance features.

## Non-goals

- No hosted service and no account — everything runs locally; nothing leaves the
  machine.
- No telemetry and no usage data collection.
- No paid model calls — detection and redaction are deterministic; the proxy calls no AI
  service and no tokenizer.
- No local ML or NER models for detection.
- No unmasking tool — spilled content is stored masked and stays masked.
- No Kubernetes or other distributed infrastructure.

## Design notes

- **One shared core.** The CLI, the MCP proxy and the HTTP API all use the same
  pipeline, store, redactor and configuration code.
- **Spill store location.** `<home>/.sluice/spills.db`, overridable with `--db`. The test
  suite always passes `--db` pointing at a throwaway directory.
- **Masking is session-stable.** Within a session the same value always maps to the same
  placeholder (for example `alice@acme.com` becomes `[EMAIL_1]`), so the model can still
  reason across turns without seeing the real value.
- **Entropy threshold.** The redactor masks a shapeless token only when it is at least 24
  characters with at least 4.0 bits/char of entropy. UUIDs, hex hashes and long words
  stay visible on purpose: they are usually identifiers the model needs. When masking
  hides names the model needs for follow-up calls (observed with random-looking filename
  fragments in directory listings), the remedy is the per-tool redaction toggle in
  `sluice.yaml`, not a change to the default threshold.
- **Schema bill (the other half of the budget).** A mid-size server's `tools/list`
  catalog runs ~22–27 KB per turn (Playwright MCP: 21,882 bytes; the official
  everything-server plus Sluice's two tools: 27,118). Sluice shapes tool *responses*
  but not the catalog itself, and the two injected tools add 735 bytes to every turn
  (slimmed from 1,363, with a regression test keeping them under budget). Possible
  directions: slimmer injected-tool schemas, or an injection opt-out for
  catalog-sensitive clients.
- **Secrets stay in the file, never on screen.** During `sluice init`, environment
  entries are preserved in place, never copied into CLI arguments, and never printed in
  any summary, backup notice or report; upstream *argument* values are hidden too, since
  tokens and headers ride in args as easily as in env. Backups live under
  `<home>/.sluice/backups` with restrictive permissions where the platform honors them.

## Further reading

- [ARCHITECTURE.md](ARCHITECTURE.md) — how it works, in plain language
- [EFFICACY.md](EFFICACY.md) — the model-in-the-loop protocol for task outcomes
- [EXPERIMENTS.md](EXPERIMENTS.md) — dated, reproducible records of what was measured
- [TESTING.md](TESTING.md) — what the automated suite covers
- [DOGFOOD_GUIDE.md](DOGFOOD_GUIDE.md) — step-by-step walkthrough in a real editor
