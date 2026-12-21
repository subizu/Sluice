# Efficacy Results — <date, model, harness>

Fill one copy of this file per evaluation run. Copy the template; never overwrite a
previous run's results. Record honestly, including false successes.

- Date:
- Model (exact id):
- Harness (OpenCode / other) and its context budget setting:
- Sluice build (git commit or version):
- Fixture: `sluice-doctor-fixture/1` (packaged synthetic data; no real data involved)
- Arms run: direct / sluice / native (mark which were run and any skipped, with why)

## Per-task results

### Task 1 — find the needle record's id

| Arm | Success (S/F) | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | | | | | | |
| sluice | | | | | | |
| native | | | | | | |

Retrieval (sluice arm): did the first `sluice_fetch_page` / `sluice_search_spill`
locate the needle? First try / after retries / failed:

### Task 2 — total_count

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | | | | | | |
| sluice | | | | | | |
| native | | | | | | |

### Task 3 — known record marker

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | | | | | | |
| sluice | | | | | | |
| native | | | | | | |

### Task 4 — count of records with id below 50

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | | | | | | |
| sluice | | | | | | |
| native | | | | | | |

### Task 5 — email detection and placeholder

| Arm | Success | False success | Tokens | Tool calls | Elapsed | Notes |
|---|---|---|---|---|---|---|
| direct | | | | | | |
| sluice | | | | | | |
| native | | | | | | |

Redaction problems observed (anything that survived masking, or anything essential
wrongly masked):

## Summary

- Task outcomes: preserved / degraded / improved (compare arms; cite the tasks).
- Context consumption: tokens per arm, with retrieval included.
- Qualitative friction per arm:

## Conclusion for this run

One of, in the maintainer's own words:

- Hypothesis survives: outcomes preserved and consumption meaningfully lower.
- Hypothesis damaged: name the failing tasks and what broke.
- Native handling is equally useful with less friction: reposition rather than add
  features.
