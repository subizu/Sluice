# Changelog

## 0.3.0 (2026-12-21) — Activation and efficacy validation

On top of 0.2.0 (per-tool redaction toggle, leaner tool injection):

- **`sluice init`** — wraps a server entry inside a supported client configuration
  file: dry run by default (shows what would change, prints no configuration
  contents), `--apply` with a backup, `--rollback <backup-id>` to undo. Supported
  clients: generic `.mcp.json` (`mcpServers`) and OpenCode V2 (`opencode.json` /
  `opencode.jsonc`, `mcp.servers`, type `local`). Unsupported shapes say so
  instead of guessing.
- **`sluice doctor`** — local diagnostics; `--verify` proves shaping, spill
  retrieval, search and redaction using only packaged synthetic data;
  `--json` / `--report PATH` for machine-readable sanitized output.
- **Efficacy protocol and first recorded results** — the model-in-the-loop
  protocol (`docs/EFFICACY.md`) has been run and recorded
  (`eval/EFFICACY-RESULTS-2026-12-21.md`): measured against native harness output
  handling, task outcomes were preserved-to-improved (5/5 vs 4/5 with one false
  success caused by native truncation hiding the needle record that
  `sluice_search_spill` found on the first query) at ~10% of the delivered
  context bytes, with redaction proven end-to-end. Honest limits are recorded in
  the results file — byte reduction remains a separate measurement from task
  outcomes, and neither number is proof of product-market fit.

### Known issues (maintainer notes)

- One intermittent test-suite flake observed during release staging: 2 tests
  failed once in seven suite runs (under back-to-back load), unreproduced in
  four isolated runs. Suspected timing-sensitive process tests on Windows. Not
  shipped-code behavior; tracked for a deterministic fix.
- If the upstream command cannot be spawned (for example a `.js` path given as
  the command on Windows), the proxy exits 1 without a stderr diagnostic —
  fail-closed but mute; a diagnostic line is a small follow-up.
