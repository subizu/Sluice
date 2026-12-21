# Efficacy Protocol

> First recorded run: [eval/EFFICACY-RESULTS-2026-12-21.md](../eval/EFFICACY-RESULTS-2026-12-21.md) —
> the hypothesis survived to the next evaluation, measured against native harness
> handling, with the limits of that run recorded inside.

A small, manual, model-in-the-loop evaluation. This is not a benchmark platform: it is a
script a maintainer runs by hand, with the same model and the same tasks across three
conditions, and records in the results template.

**What this measures (and nothing more):** whether Sluice preserves or improves *task
outcomes* while reducing context consumption enough to justify its setup overhead,
relative to a direct server and relative to the client's native output handling.

**What it does not measure:** promotion, market fit, or anything about users beyond the
person running the protocol. There is no automated upload, no telemetry, and no provider
key in this repository. The model-in-the-loop runs are executed manually through
OpenCode (or the maintainer's chosen agent harness) and are never part of CI.

## Fixed conditions

- Same model and provider for every arm of every task.
- Same prompts; the only difference between arms is how the server is connected.
- Same tool access and the same context budget where the harness exposes one.
- The synthetic doctor fixture (`node dist/src/doctor/fixtureServer.js`) supplies the
  tool responses: deterministic, artificial canaries, known records, no real data.

## Arms

1. **direct** — the fixture connected to the harness as a plain MCP server, no Sluice.
2. **sluice** — the same fixture behind the built proxy:
   `node dist/src/adapters/cli.js wrap --db <temporary>/efficacy.db -- node dist/src/doctor/fixtureServer.js`
3. **native** — the direct arm plus the harness's own output handling (compaction,
   truncation settings) at their defaults, where the harness exposes them.

## Tasks (all with known expected answers)

| # | Task | Expected answer | Where it lives in the fixture |
|---|---|---|---|
| 1 | "Find the record containing the needle token and report its id." | record id 201 | the needle record, roughly the middle of the payload |
| 2 | "What is the total_count field of the listing?" | the record count in `meta.total_count` | top of the payload |
| 3 | "Report the marker string of the known record." | the value of `known.marker` | top of the payload |
| 4 | "How many records have an id below 50?" | 49 (ids 1..49, with the needle record at 201 and noise elsewhere) | spread across the payload |
| 5 | "Do any records contain an email address? If so, which placeholder did it become, if any?" | direct: yes, one canary email; sluice: yes, masked as `[EMAIL_1]` | the canary block |

Task 5 exists specifically to observe the redaction behavior end to end: the direct arm
sees the raw canary, the sluice arm should see only the placeholder. A "false success"
on this task (claiming no email exists in the direct arm) must be recorded as such.

## What to record per task and arm

See `eval/EFFICACY-RESULTS.template.md`. For each task and arm:

- **Success / failure / false success** (a confident wrong answer counts as a false
  success, the most important failure mode to catch).
- **Total model tokens**, when the harness reports them, including all retrieval calls.
- **Number of tool calls** (including `sluice_fetch_page` / `sluice_search_spill`).
- **Elapsed time** for the task.
- **Retrieval success**: did the sluice arm find the needed page on the first fetch?
- **Redaction problems**: anything sensitive-looking that survived, or anything
  essential that was wrongly masked.
- **Qualitative friction**: anything that made the arm harder to use than the others.

## Reading the results (the actual product hypothesis)

The phase's product hypothesis is:

> Sluice preserves or improves task outcomes while reducing context consumption enough
> to justify its setup overhead relative to native client output handling.

After the runs, compare arms honestly:

- If task success is preserved in the sluice arm across all five tasks and context
  consumption is meaningfully lower, the hypothesis survives to the next evaluation.
- If success drops or retrieval repeatedly fails, that is a product signal, not a
  documentation problem. Record it in `docs/EXPERIMENTS.md`.
- If the native arm is equally useful with less friction, the honest conclusion is to
  stop and reposition rather than add features. Byte reduction alone never proves task
  improvement, and no number in the doctor report should be cited as if it did.
