# Sluice in Plain Language

For readers who do not need the code, only the product: what it is, how it works, where data
lives, and what the limits are. The technical counterpart lives in the code comments and
`AGENTS.md`; progress and open decisions live in the [roadmap](ROADMAP.md).

## The problem being solved

When an AI assistant (VS Code, Cline, Open Code, Claude Desktop) calls a tool — an "MCP
server" — the answer often arrives as a giant dump of raw text. It lands in the model's
**context window**, which is expensive and small. One oversized tool answer can crowd out
the actual conversation, and it can contain secrets or personal data that nobody meant to
show the model.

## What Sluice does

Sluice is a **gatekeeper between the assistant and the tools**. Tools are not modified; they
are simply launched *through* Sluice. Every tool answer passes three stations:

1. **Trim.** Fields the user declared unnecessary (per tool, in `sluice.yaml`) are removed.
   A well-trimmed answer can be small enough to simply pass through.
2. **Mask.** Secrets and personal data — keys, passwords, emails, phone numbers, cards — are
   replaced by stable labels like `[EMAIL_1]`. The same value always gets the same label, so
   the model can still reason across turns without ever seeing the real value.
3. **Weigh.** Anything still larger than the limit (default 8 KB) is not delivered. Instead
   the model receives a short note — with a preview and a spill number — and two new tools to
   fetch back only what it needs, page by page, or to search the stored text.

```
 Your AI assistant (VS Code / Cline / OpenCode)
        │  "run this tool for me"
        ▼
 ┌──────────────────────────────────────────────┐
 │  SLUICE — the gatekeeper                      │
 │  1. TRIM   drop fields you never need         │
 │  2. MASK   secrets/PII become [EMAIL_1]       │
 │  3. WEIGH  still too big? don't deliver it    │
 │       └─▶ WAREHOUSE: local SQLite,            │
 │          searchable, auto-expires in 24 h     │
 │  The AI gets 2 new tools to fetch back         │
 │  only what it needs, page by page:            │
 │     sluice_fetch_page   "give me page 3"      │
 │     sluice_search_spill "search it for X"     │
 └──────────────────────────────────────────────┘
        │  small, clean, masked answer
        ▼
   The model's context window
```

## A real, measured example

Against the official `@modelcontextprotocol/server-everything` server (2026-12-12):

- A tool answered with **30,045 characters**. The model received a **632-character note**
  instead — about 95% less — and could still retrieve any part exactly, and search it.
- In a demonstration call, **52 sensitive values** (fake keys, emails, phones, cards) were
  masked before anything was stored.
- `sluice stats` reports the running total: bytes seen, bytes delivered, and **bytes kept
  out of context** — the number that represents saved context and tokens.

## Where data lives

- **Code:** this repository (`C:\Repos\Sluice`).
- **The warehouse:** one small SQLite database at `C:\Users\<you>\.sluice\spills.db`
  (movable with `--db`). Stored text is already masked. Entries expire after 24 hours.
- **Nothing leaves the machine.** No account, no cloud, no AI calls for detection.

## The building blocks

| Part | Plain-language role |
|---|---|
| `sluice wrap` | The reception desk: starts the real tool behind the gatekeeper. |
| The relay (`mcpProxy`) | The courier lane: carries messages between assistant and tool, in both directions, without changing them. |
| The pipeline | The gatekeeper itself: trim, mask, weigh, in that order, on every tool answer. |
| The warehouse (`spillStore`) | Where oversized answers are kept: local, searchable, self-expiring. |
| The masker (`redactor`) | Replaces secrets and personal data with stable labels. Deterministic; no AI involved. |
| The trimmer (`projector`) | Removes or keeps JSON fields per tool, according to `sluice.yaml`. |
| `sluice stats` / `sluice inspect` | The observation window: what was stored, what was masked, how much context was saved. |
| `--http-port` | The same numbers, readable as a small local web page (127.0.0.1 only). |

## Rules we hold ourselves to

- **Mask before storing.** The warehouse only ever contains masked text; tests prove it.
- **Never make things worse.** If the warehouse cannot open, Sluice logs one line and becomes
  a pure pass-through — your tools keep working.
- **Clear mistakes.** A broken configuration file stops with a readable error instead of
  silently behaving differently than configured.

## Current limits (honest)

- Only text answers are shaped; pictures and file attachments inside answers pass through
  untouched (planned later).
- Detection of "shapeless" secrets (random tokens with no recognizable prefix) is deliberately
  conservative: UUIDs, hashes and identifiers stay visible because the model usually needs
  them. See "Entropy threshold" in the roadmap's open points.
- The demand for this product has not yet been validated with real users; that is the point
  of the launch (Day 7 of the plan in the [roadmap](ROADMAP.md)).
