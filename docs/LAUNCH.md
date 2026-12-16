# Launch Kit

Everything needed to announce Sluice, in one place: the launch post, the directory submission
text, and the checklist with owners. Keep the numbers in sync with the README's
"Measured, not promised" table.

## Launch post (draft)

Title options:

1. "I measured what verbose MCP tool responses do to your context window, then built the gatekeeper I wished existed"
2. "Sluice: a drop-in MCP proxy that stops oversized tool responses from flooding your context"

Body:

---

I kept watching my agent's context window fill with tool responses nobody asked for. A single
directory listing of my Downloads folder — 1,695 files — was 127,642 bytes. That's roughly
32,000 tokens of context for one `list_directory` call, plus whatever secrets and personal
data happened to be in the listing.

So I built **Sluice**, a drop-in MCP proxy. It sits between your client (VS Code, Cline,
Claude Desktop, Open Code) and any MCP server. One line of config, no server changes, no
account, no AI calls:

```
sluice wrap -- npx -y your-mcp-server
```

Every tool response passes three stations:

1. **Trim** — drop JSON fields you never need, per tool (`sluice.yaml`, dot-path rules).
2. **Mask** — emails, cards, API keys, JWTs and high-entropy tokens become stable
   placeholders like `[EMAIL_1]` before anything reaches the model *or the disk*.
3. **Weigh** — anything still over the limit (default 8 KB) is stored in local SQLite
   (FTS5, expires in 24 h) and the model receives a ~600-byte note instead.

The model then gets two extra tools to fetch back only what it needs, page by page, or to
search the stored text and jump to the right page.

Measured on my own machine, with the real responses above:

| Scenario | Response | Delivered to the model | Kept out |
|---|---:|---:|---:|
| My Downloads folder listing (1,695 files) | 127,642 B | 878 B | 99.3% |
| Official everything-server, 30 KB echo | 30,045 B | 632 B | 97.9% |

The same masking that protects the model also protects the store: the security rule is
"mask before storing", and the tests prove it — raw values exist only in the direct
(unproxied) response.

There's also `sluice stats` (what was kept out of context, per session), `sluice inspect`
(read any stored page), an optional read-only localhost API (`--http-port`), and a
Docker image. MIT licensed. Node 24+ (uses Node's built-in SQLite — no native modules).

Honest limits: only text content is shaped today (images pass through); shapeless-secret
detection is deliberately conservative (UUIDs and hashes stay visible — the model usually
needs them); and MCP `tools/call` pagination still doesn't exist upstream, which is the
gap this fills.

Install:

```
npx -y @subizu/sluice wrap -- <command>
```

Five landmines I hit while dogfooding it in my own editor are documented in the repo's
dogfood guide, including two that are really client-side traps (agents preferring their
built-in tools over MCP servers, and npx cache corruption).

Ask me anything — and if you have a favorite noisy MCP server, wrap it and tell me what
your numbers look like.

---

## MCP directory submissions

**Glama (glama.ai/mcp/servers)** — "Register server" form, or submit via their registry.
Text to paste:

> Name: Sluice
> Description: A drop-in MCP proxy that trims verbose tool responses, masks secrets and PII
> with stable placeholders, and spills oversized answers to a searchable local store with
> fetch/search tools.
> Install: `npx -y @subizu/sluice wrap -- <mcp-server-command>`
> Source: https://github.com/subizu/Sluice
> License: MIT

**Smithery (smithery.ai)** — "Register a server" from their dashboard; it typically reads
the repository (Dockerfile or package) directly. Point it at the GitHub repo once it is
public.

**Official MCP servers list (github.com/modelcontextprotocol/servers)** — a PR adding
Sluice under "community servers" once there are a few real users and issues to point at;
early submission tends to be rejected without traction.

## Launch checklist

| Item | Owner | State |
|---|---|---|
| npm package `@subizu/sluice` | done | Published 2026-12-15, verified from the registry |
| GitHub repo public | done | Public since 2026-12-15, clean single-commit history, anonymous verification done |
| Docker Hub image | done | `subizu/sluice:0.1.0` and `:latest`, built and in-container smoke-tested by CI, pushed by the tag `v0.1.0` workflow |
| Git tag `v0.1.0` | done | Pushed 2026-12-15; marks the first release |
| Launch post (Reddit r/mcp) | blocked | The account was banned by Reddit's anti-spam (new account + external links + retries — a pattern the bot filter cannot distinguish from spam). Appeal filed through the official channel; channel parked for a month. Lesson recorded: never retry into a filter, and never use a second account to promote the same link (ban evasion risks flagging the project URL sitewide) |
| Launch post (Show HN) | done | [Submitted 2026-12-15](https://news.ycombinator.com/item?id=50910967) |
| Launch article (dev.to) | done | [Published 2026-12-15](https://dev.to/subizu/i-measured-what-verbose-mcp-tool-responses-do-to-my-context-window-then-built-the-gatekeeper-3oia) |
| Glama directory | done | Submitted 2026-12-15; manually reviewed, so listing lands in their own time |
| Smithery directory | skipped | Their connection services shut down on 2026-10-31 and the registry is winding down into Arcade.dev; not worth a submission |
| Optional extras (mcp.directory, mcpservers.org) | maintainer | Free one-form listings; only if the mood strikes after Glama lands |

## What we are measuring after launch

- npm weekly downloads (`api.npmjs.org/downloads`) and GitHub clones/stars.
- Real issues: the two known open design points (per-tool redaction toggle, non-text
  content) are the first things to watch for in user reports.
- The scheduled GitHub Action that collects these numbers for the projects hub (see the
  roadmap's "Post-launch tracking hub" decision) gets built after launch, not before.
