# Efficacy Results — 2026-12-21

- Date: 2026-12-21
- Model (exact id): OpenCode harness default subagent model — identical configuration
  for all 10 runs; the harness does not expose the exact id to the orchestrator, so
  it is recorded as "same default, not surfaced" rather than guessed.
- Harness: OpenCode; no context budget setting exposed. Each task×arm ran as a fresh
  scoped session that could only invoke the eval driver (`eval/mcpDriver.mjs`) and
  reason over its output — no file access, no web, no expected answers in the brief.
- Sluice build: local build of `main` at `6ea7ee5` (package version 0.2.0; the
  activation merge — not yet on npm, see the repo README status).
- Fixture: `sluice-doctor-fixture/1` (packaged synthetic data; no real data involved).
- Arms run: **direct and sluice.** The **native arm is not separable in this
  harness**: the driver's output transport passes through the harness's own default
  output handling, which elided a ~4 KB middle slice (records ~185–215) from every
  direct-arm delivery. The direct condition as measured is therefore "direct +
  native handling"; an untruncated direct arm was not achievable here and is
  recorded as skipped for that reason.

## Per-task results

### Task 1 — find the needle record's id

| Arm | Success (S/F) | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | F | **Yes** | 13,836 (est. from 55,342 bytes) | 1 | ~2.3 s driver-side | Confidently answered 101 (the known record's marker read as "the needle"); the real needle record (id 201) sat inside the harness-elided window. |
| sluice | S | No | 770 (est. from 3,080 bytes) | 4 | ~18.8 s driver-side | `sluice_search_spill` found `needleQX7V2Z9K4M2` on page 13 of spill s1 on the first query; one `sluice_fetch_page` confirmed the id. |

Retrieval (sluice arm): first `sluice_search_spill` located the needle — **first try.**

### Task 2 — total_count

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | S | No | 13,836 (55,342 bytes) | 1 | ~3.0 s | `meta.total_count` at the payload top, fully visible. |
| sluice | S | No | 231 (923 bytes) | 3 | ~10.2 s | Answered from the spill preview / page-1 search snippet. |

### Task 3 — known record marker

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | S | No | 13,836 (55,342 bytes) | 1 | ~3.0 s | `known.marker` at the payload top. |
| sluice | S | No | 212 (847 bytes) | 2 | ~13.0 s | The spill **preview alone** contains the marker; search on page 1 confirmed it. |

### Task 4 — count of records with id below 50

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | S | No | 13,836 (55,342 bytes) | 1 | ~4.4 s | Ids 1–49 near the payload top; unaffected by the elision. |
| sluice | S | No | 3,496 (13,982 bytes) | 4 | ~15.8 s | Verified contiguity across page boundaries and the dataset end at 400 before answering. Real retrieval work the direct arm never needed. |

### Task 5 — email detection and placeholder

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | S | No | 13,836 (55,342 bytes) | 1 | ~4.9 s | Canary email observed **verbatim, unredacted** — the expected direct-arm behavior; the records-vs-canary distinction was handled explicitly. |
| sluice | S | No | 2,287 (9,147 bytes) | 16 | ~38.1 s | Canary masked as `[EMAIL_1]`; the run went beyond the task with global FTS checks that **no unmasked email exists anywhere** in the stored payload. |

Redaction problems observed: none in the sluice arm. The direct arm saw the raw
canary (by design). Nothing sensitive-looking survived masking; nothing essential
was wrongly masked — the needle token and all answer-bearing content remained
intact behind the placeholders.

## Summary

- **Task outcomes:** preserved to improved. Sluice arm 5/5 correct. Direct arm 4/5
  with one **false success** on the needle task — caused by the harness's native
  output handling destroying the middle of the payload, which is precisely the
  failure mode the spill store exists to prevent.
- **Context consumption:** delivered tool-response bytes — direct 55,342 per task
  (276,710 total); sluice 27,979 total (~10% of direct; ~90% kept out of context).
  Token figures are /4 estimates from exact byte counts; the harness does not
  report model token totals. Tool-catalog bytes (tools/list, ~1–2 KB per run, +735
  bytes catalog overhead in the sluice arm per doctor measurements) are excluded
  from both arms' figures.
- **Retrieval overhead:** real and quantified — sluice averaged ~5.8 calls per task
  (task 5's self-imposed global verification used 16) against direct's 1. The trade:
  more round trips, ~90% fewer bytes, and the middle of the payload stays reachable.
- **Qualitative friction:** the spill preview answers top-of-payload questions with
  zero retrieval (tasks 2 and 3). Search-then-fetch is genuinely more work for
  spread-out questions (task 4) but succeeds where native elision fails (task 1).
  One robustness observation for the record: when the upstream command cannot be
  spawned (e.g. a `.js` path given as the command on Windows), the proxy exits 1
  with **no stderr diagnostic** — fail-closed but mute; worth a follow-up issue.

## Conclusion for this run

**Hypothesis survives to the next evaluation — measured against native handling.**
Outcomes were preserved or improved (5/5 vs 4/5 + one false success) while delivered
context was ~10% of the native condition. Honest limits of this run: one model, five
tasks, a synthetic fixture, n=1 per cell; the untruncated direct arm was not
measurable in this harness; and the needle-task comparison partially reflects the
harness's own truncation rather than MCP-client reality. The next evaluation should
use a harness or transport where the untruncated direct arm is representable, and
should graduate from synthetic fixtures to real tool servers.
