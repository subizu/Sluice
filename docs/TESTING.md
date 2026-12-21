# Testing, in Plain Language

What the automated tests are, how to run them yourself, and what each part of the suite
guards. No code knowledge required.

## What a "test" is

A test is a small automated proof: a program that performs an action and checks that the
result matches the promise. Example promise: "a tool answer larger than 8 KB is never
delivered to the model." The test produces a 20 KB answer, checks what came out, and fails
loudly if the full answer went through.

The suite currently holds **152 proofs**. They run in about half a minute.

## The one command you need

In `C:\Repos\Sluice`, in PowerShell:

```
npm.cmd test
```

- **Green:** `Tests 152 passed` (or similar). The product keeps all its promises. This is the
  acceptance gate before any release.
- **Red:** any `×` line names a broken promise. You do not need to fix anything — copy the
  output and hand it to whoever (or whatever agent) is working on the code.

`npm.cmd` (with `.cmd`) is required on this machine; plain `npm` is blocked by PowerShell.

## Three depths of testing

1. **Parts alone** (fast, majority of tests). Each building block is exercised on its own
   with prepared input: does the masker mask every kind of secret? Does the warehouse page
   through stored text exactly? Do bad configurations produce readable errors?
2. **Parts together.** The gatekeeper stations run as a team: trim, then mask, then weigh,
   and the counters update — without any process being started.
3. **End to end.** The full, real chain: a real MCP client, the Sluice proxy, and a real
   tool server, as three separate programs on the machine — the same shape as production.
   This is where "the model can retrieve exactly what was withheld" is proven with bytes.

## What each file guards

| File | The promise it guards |
|---|---|
| `spillStore.test.ts` | The warehouse stores, pages, searches and expires correctly; pages never cut a character in half. |
| `redactor.test.ts` | Every secret shape is masked; ordinary text, URLs and identifiers are left alone; the same value always gets the same label. |
| `projector.test.ts` | Trim rules remove exactly the fields named — no more, no less. |
| `config.test.ts` | The shipped `sluice.example.yaml` is valid; invalid values produce errors naming the offending field. |
| `pipeline.test.ts` | The three stations run in order; nothing unmasked is ever stored; counters are honest. |
| `mcpProxy.test.ts` | The courier lane relays bytes untouched — split messages, odd line endings, junk lines — and keeps message order. |
| `httpApi.test.ts` | The local status page reports health and numbers, and refuses nonsense requests. |
| `cli.test.ts` | Command arguments are parsed exactly; wrong ones produce helpful errors. |
| `clientConfigs.test.ts` | Client-configuration planning: generic and OpenCode V2 transformations, Windows and POSIX launchers, already-wrapped detection, unsupported shapes reported instead of guessed, comments and unrelated settings preserved, secrets absent from display summaries. |
| `configTransactions.test.ts` | Backup/apply/rollback: hashes and drift checks, restore-on-failure, refusal to overwrite user edits, crash recovery from the manifest, backup-id validation. |
| `doctor.test.ts` | The synthetic fixture (determinism, size bounds, canaries and needle), the in-memory FTS5 check, and the allowlisted report: only permitted fields exist, and hostile extra input cannot smuggle into the report. |
| `proxy.e2e.test.ts` | The whole chain with the mock tool: injection of the two tools, spill and exact reconstruction, search, thresholds, clean shutdown. |
| `init.e2e.test.ts` | The real `sluice init` process: preview changes nothing, apply backs up and changes exactly the plan, idempotent second apply, rollback, refusal to roll back over user edits, comment preservation, secret non-disclosure. |
| `doctor.e2e.test.ts` | The real `sluice doctor --verify --json` against the built CLI: catalog difference, control echo, paging, search, redaction, exact byte accounting, report file creation and overwrite refusal. |
| `packageSmoke.e2e.test.ts` | The npm tarball itself: packs, installs it into isolated temporary directories (once as a plain dependency, once globally with an isolated `--prefix`), and runs `--version` and the full doctor verification through the installed tree and the installed `sluice` bin. The dependency install uses the npm registry; the commands stay deterministic. |
| `framing.e2e.test.ts` | Hostile conditions with raw bytes: cut messages, garbage, blank lines, a one-megabyte answer, hard-kill of the proxy — no orphaned tool server left behind. Every proxy in this suite runs on a suite-owned temporary database, never the default home store. |
| `proxy.e2e.test.ts` | The whole chain with the mock tool: injection of the two tools, spill and exact reconstruction, search, thresholds, clean shutdown. |
| `framing.e2e.test.ts` | Hostile conditions with raw bytes: cut messages, garbage, blank lines, a one-megabyte answer, hard-kill of the proxy — no orphaned tool server left behind. |
| `dogfood.e2e.test.ts` | Same, but against the official third-party `everything` server over npx. Opt-in only (`SLUICE_DOGFOOD=1`) because it downloads from the internet. |

Three tests are *intentionally skipped* on this Windows machine: two check signal handling
(SIGINT/SIGTERM) that only exists as real events on Linux/macOS — the cloud CI runs them —
and the dogfood one, gated as described above. The final line of a healthy full run
therefore reads a `passed | 3 skipped` count, and that is the expected state.

## Deterministic versus model-in-the-loop

The automated suite is **deterministic**: same bytes in, same bytes out, no model calls,
no paid APIs. This is deliberate — it makes every claim reproducible on any machine,
including CI.

Two suites are honest exceptions on the network point, and they are the only ones:

- `packageSmoke.e2e.test.ts` installs the packed tarball's *dependencies* from the npm
  registry (the tarball itself is packed locally). The commands it runs stay
  deterministic; the install step needs the network.
- `dogfood.e2e.test.ts` (opt-in, `SLUICE_DOGFOOD=1`) downloads the third-party
  `everything` server over npx.

Everything else — including the whole `doctor --verify` chain and the synthetic fixture —
runs with no network access at all.

What the deterministic suite cannot tell you is whether Sluice preserves or improves *task
outcomes* for a real model doing real work. That is a separate, manual,
**model-in-the-loop** evaluation defined in
[EFFICACY.md](EFFICACY.md): five small tasks with known expected answers, run through the
same model in three conditions (direct, Sluice-wrapped, native client handling), with the
results recorded by hand in the `eval/` template. It is never automated and never part of
CI, because its purpose is judgment, not regression.

## Seeing it with your own eyes (no tests)

Paste the `.mcp.json` snippet from the README's *Dogfooding* section into VS Code or Cline,
ask your assistant to call the `echo` tool with a long message, and watch the short
`[sluice]` note arrive. Then run:

```
node dist\src\adapters\cli.js stats
```

to see what was kept out of the model's context.
