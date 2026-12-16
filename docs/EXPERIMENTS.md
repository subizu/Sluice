# Sluice Experiments

Dated, reproducible records of what was built, what was measured, and what remains
unproven. Each phase records its baseline, its evidence, and the open questions it leaves.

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
