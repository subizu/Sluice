# Sluice Experiments

Dated, reproducible records of what was built, what was measured, and what remains
unproven. Each phase records its baseline, its evidence, and the open questions it leaves.

---

## Phase: Lean Remediation of Review Blockers (2026-12-21)

Follow-up to the activation phase, closing the independent review's merge blockers on
the `activation-phase` branch in one pass (checklist:
`sluice-activation-lean-fix-checklist.md`). Scope held to the seven blocker groups; no
features added, nothing pushed, tagged or published.

### Result

**Blocker → fix → commit:**

| Blocker | Fix | Commit |
|---|---|---|
| 1. Secret disclosure | Sanitized init summaries (`[upstream arguments hidden]`), sanitized config-load errors, explicit scalar allowlist in doctor reports | `4e7da4c` |
| 2. Transaction drift / rollback safety | Plan-time byte anchoring, pre-write hash rechecks (apply and rollback), runtime manifest validation (traversal/symlink/shape), honest partial-failure reporting, permission preservation, custom `--backup-dir` in rollback guidance | `ecf0577` |
| 3. Doctor cleanup / truthful status | Centralized idempotent bounded cleanup (success/failure/timeout/SIGINT/SIGTERM), truthful wrapped/unwrapped/skipped/problem counts, static failures included in the exit code | `ee47698` |
| 4. JSONC compatibility | Trailing commas accepted, UTF-8 BOM split and restored exactly, byte-shape preservation | `c83a199` |
| 5. Wrapper idempotence / empty inputs / omitted server | Region-before-`--` detection (documented dev form, versioned npx, global), empty-token rejection, apply requires `--server`, dry-run previews all entries (previously a silent no-op) | `69993b3` |
| 6. Deterministic Linux CI | Platform-aware launcher expectations, portable npm invocation, real isolated global-prefix bin smoke | `ed728c3` |
| 7. Bundled correctness / docs | Complete catalog and echo comparison, expected search page, structured-metadata-only spills, applied-config execution proof, DOGFOOD_GUIDE V2 syntax, network-claim correction | `eead908` |

**Regression tests added:** argv-secret disclosure (separate/inline/header forms, preview
and apply), hostile nested report input; plan-time and apply-time drift, rollback-time
drift (all through the injectable `beforeWrite` hook), manifest corruption/traversal/
id-mismatch/symlink, partial-apply recovery, POSIX `0600` preservation; induced connect
timeout proving the hung child is killed and the temp database removed, malformed
discovered config, truthful counts, combined static+verify exit; BOM+CRLF+comments and
trailing-comma+no-final-newline; documented dev-CLI and versioned-npx wrapper forms, empty
tokens, omitted-server behavior; platform-aware launcher assertions and the isolated
global-prefix bin smoke; end-to-end execution of one applied generic and one applied
OpenCode configuration.

**Commands run (Windows, one final gate after focused per-group runs):**
`npm.cmd run typecheck` (clean), `npm.cmd test` — full suite: **238 passed, 3 skipped**
(the usual POSIX-signal and network-dogfood gates), `node dist/src/adapters/cli.js
doctor --verify --json` (PASS, exit 0), `npm.cmd pack --dry-run` (exit 0, fixture ships
under `dist/src/doctor`), and the packed-tarball global-prefix install smoke from
`test/packageSmoke.e2e.test.ts` (part of the suite run).

**Remaining risks requiring human judgment:**

- Linux/Ubuntu and Docker CI evidence comes from the PR (the branch is unpushed per the
  no-push instruction); the portable npm and bin paths are written for both platforms but
  executed here only on Windows.
- SIGINT/SIGTERM cleanup wiring is exercised by design review and the bounded-cleanup
  unit path, not by local kill tests (the existing POSIX-gated signal suites stay in CI).
- Automatic-restoration failure (backup intact, restore write fails) reports honestly and
  points at the rollback command, but is not e2e-tested — inducing a mid-restore write
  failure portably proved too flaky to automate; the path is small and code-reviewed.
- The `sluice.doctor/v1` report gained additive fields (`unwrapped`, `problems` in
  `config`; `cleanup` in `verification`); consumers of the earlier unpublished draft
  must tolerate them.

**Commit range for the scoped reviewer:** `b664a85..HEAD` on `activation-phase`.

### Follow-up (2026-12-21): review blockers closed

The scoped review of the remediation returned NO-MERGE with two targeted blockers and
two small corrections; all four were closed in one focused pass:

1. **Atomic replacement bookkeeping.** `atomicWrite` now applies the original
   permission bits to the temporary file BEFORE the rename, so no fallible operation
   remains after the target has changed; each target is recorded as modified the instant
   its rename completes (before anything else can fail), restoring correct bookkeeping
   for any future post-rename step. Regression: a fault injected after the second
   target's rename still restores every file.
2. **Doctor cleanup race and silent failure.** Cleanup is one shared, memoized promise:
   every caller (success, failure, signal) awaits the same complete operation, so a
   concurrent cleanup joins instead of returning early and removing the temporary
   directory while children are active. Close and temp-removal failures are tracked and
   surfaced as a sanitized outcome — a verification never reports success when cleanup
   failed (`cleanup: 'failed'`, `failureCode: 'cleanup-failed'`, reported through the
   same allowlisted report field). Regressions: concurrent-cleanup sharing and the
   cleanup-failure outcome.
3. **Rollback preflight.** Rollback now lstats the manifest file and every target
   (regular, non-symlink) before hashing or restoring, and checks realpath containment
   for the backup directory and each backup file, so symlinked parents cannot escape the
   backup root. Regressions: missing/symlinked targets, symlinked manifest, symlinked
   backup directory (POSIX-gated where creation needs privileges).
4. **`--sluice-config` path resolution.** The path is resolved once; the absolute path
   is validated AND written into the wrapper (so it works from any launch directory),
   and the dry-run launcher summary masks it. Regressions: unit masking test and an e2e
   test proving the applied config carries the absolute path with a masked summary.

Final gate for this pass: `npm.cmd run typecheck` clean; `npm.cmd test` **246 passed,
3 skipped**; `doctor --verify --json` PASS with `"cleanup":"ok"`; `npm.cmd pack --dry-run`
exit 0. Nothing pushed, tagged or published.

### Follow-up 2 (2026-12-21): PR CI findings closed

PR CI (the first run on Linux runners) caught two issues the Windows-local gate could
not: the POSIX globally-installed `bin/sluice` symlink made the CLI's direct-run
detection fail (argv[1] kept the symlink path while the module resolved to the real
file), so `sluice --version` exited 0 with no output; and the Windows package smoke's
hand-built cmd.exe quoting broke `npm pack`. Fixed by comparing real paths on both sides
(with a lexical fallback and case-insensitive Windows comparison, extracted as
`isSameEntryPath` with unit tests including a POSIX symlink case) and by spawning npm
and the installed bins through the existing `cross-spawn` dependency, with captured
stdout/stderr embedded in any pack/install assertion failure so CI annotations show the
underlying error. Full suite: **248 passed, 3 skipped**. The second CI pass exposed one
test-harness slip in the new symlink test (it created `bin/sluice` without the `bin/`
directory, an ENOENT on Ubuntu; invisible locally because the test early-returns on
Windows) — fixed by creating the directory first (commit `748508b` follow-up).

---

## Phase: Activation and Efficacy Validation (2026-12-16)

### Baseline

- Base commit: `dda6c44` ("v0.2.0: per-tool redaction toggle and a 46% leaner tool injection")
- Environment: Windows, Node 24, npm via `npm.cmd`
- `npm ci`: clean
- `npm test`: **158 passed, 3 skipped, 12 test files** (2 POSIX-only signal tests and the
  opt-in network dogfood test are skipped on Windows by design)

### Objective

Test whether Sluice can become easy to activate and can demonstrate useful behavior without
promotional claims.

### Engineering hypotheses

1. **Activation hypothesis:** a new user can wrap a supported local MCP server, verify it,
   and roll it back in under five minutes without manually reconstructing the command.
2. **Demonstration hypothesis:** a self-contained synthetic demo can prove response shaping,
   spill retrieval, and redaction without exposing real user data.

### Product hypothesis (explicitly UNPROVEN)

> Sluice preserves or improves task outcomes while reducing context consumption enough to
> justify its setup overhead relative to native client output handling.

This remains unproven until real users run real tasks through the manual efficacy protocol
(`docs/EFFICACY.md`). Unit tests and byte counters do not prove it and must not be cited as
if they did.

### Non-goals for this phase

No hosted proxy, accounts, OAuth, telemetry, registry/marketplace automation, universal
client support, remote-server rewriting, real-tool execution during diagnostics, model calls
in CI, generic benchmark platform, wholesale rewrites, or publication (npm/Docker/CI pushes
require explicit maintainer approval).

### Acceptance evidence (what this phase must show)

1. Default `init` performs no mutation.
2. A supported local server can be wrapped and restored using an explicit config path.
3. Comments, unrelated settings, and secrets are preserved and never exposed in output.
4. Rollback refuses to overwrite subsequent user edits.
5. `doctor --verify` passes using only packaged synthetic data and a temporary database.
6. Verification proves shaping, complete paging, searching, redaction, catalog differences,
   and exact byte accounting — not merely a savings percentage.
7. A sanitized local report can be shared voluntarily; there is no upload behavior.
8. The packed npm artifact supports the same flow.
9. Existing and new tests pass on Windows and Linux.
10. Documentation claims nothing about task efficacy or universal client support.

### Result

Implemented 2026-12-16 on the `activation-phase` branch, in the plan's WP order.

**Changed files (new):** `src/clients/clientConfigs.ts`, `src/core/configTransactions.ts`,
`src/adapters/initCommand.ts`, `src/adapters/doctorCommand.ts`, `src/adapters/configLoader.ts`,
`src/doctor/fixturePayload.ts`, `src/doctor/fixtureServer.ts`, `src/doctor/checks.ts`,
`src/doctor/verify.ts`, `src/doctor/report.ts`, `docs/EFFICACY.md`,
`eval/EFFICACY-RESULTS.template.md`, `test/clientConfigs.test.ts`,
`test/configTransactions.test.ts`, `test/doctor.test.ts`, `test/init.e2e.test.ts`,
`test/doctor.e2e.test.ts`, `test/packageSmoke.e2e.test.ts`.

**Changed files (modified):** `src/adapters/cli.ts` (dispatch for init/doctor; config
loading extracted to `configLoader.ts` so commands share one implementation — this fixed
a latent exit-code bug where config errors were reported as fatal instead of usage),
`README.md`, `docs/ARCHITECTURE.md`, `docs/TESTING.md`, `docs/DOGFOOD_GUIDE.md`,
`docs/ROADMAP.md`, `.github/workflows/ci.yml`, `test/framing.e2e.test.ts` (suite-owned
temporary database; the suite no longer touches the default home store),
`package.json` (+`jsonc-parser`).

**Commands run (Windows):** `npm.cmd ci`, `npm.cmd run typecheck`, `npm.cmd test`
(210 passed, 3 skipped — the usual POSIX-signal and network-dogfood gates),
`npm.cmd run build`, `node dist/src/adapters/cli.js doctor --verify --json` (PASS),
`npm.cmd pack --dry-run` (fixture ships under `dist/src/doctor`), and the packed-tarball
install smoke from `test/packageSmoke.e2e.test.ts` (pack, install into isolated
temporary directory, `--version`, `doctor --verify --json` from the installed tree).

**Remaining risks:** CI coverage for the new suites on Linux is written into
`.github/workflows/ci.yml` (doctor gate step in the test job; doctor verification inside
the Docker smoke) but has not yet executed on a Linux runner — the branch is unpushed per
the no-push instruction, so Linux execution happens when the maintainer merges. Windows
symlink rejection in `applyTransaction` is code-covered and asserted on POSIX; on
Windows, creating the test symlink requires privileges, so the negative assertion there
runs only where the platform allows creating one. Verification of catalog overhead
counts the two injected tools and nothing else; a client that paginates `tools/list`
would see the injected tools on the page where they were appended, which matches
behavior today but is not yet pinned by a paginated-catalog test.

**Maintainer validation commands** (from a clean checkout of this branch):

```
npm.cmd ci
npm.cmd run typecheck
npm.cmd test
node dist\src\adapters\cli.js doctor --verify --json
npm.cmd pack --dry-run
```

Then the product checks from the plan, at your own pace:

1. Time three fresh dry-run/apply/demo/rollback sessions (`sluice init` then
   `sluice doctor --verify` then `sluice init --rollback`); target under five minutes.
2. Ask three to five target users to try the same flow without live assistance.
3. Collect only sanitized `doctor` reports and interview notes.
4. Run the efficacy protocol (three arms, same model) per `docs/EFFICACY.md` and record
   results in this file.

### Maintainer validation steps (run after implementation, not by the build agent)

1. Time three fresh dry-run/apply/demo/rollback sessions; target under five minutes each.
2. Ask three to five target users to try the flow without live assistance.
3. Collect only sanitized reports and interview notes.
4. Run the small efficacy protocol with the same model across arms.
5. Record results in this file.

Continuation evidence to look for: at least five users complete a real session, at least
three want to repeat usage, task outcomes preserved or improved, and no serious redaction,
cleanup, or configuration-loss issue remains. If native client handling is equally useful
with less friction, stop and reposition rather than adding more channels or features.
