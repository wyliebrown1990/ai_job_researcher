# src — build scaffold

TypeScript + bun implementation of the research loop. See
[../docs/AGENT_LOOP_DESIGN.md](../docs/AGENT_LOOP_DESIGN.md) for the node graph.

## Layout

```
src/
  config.ts            # budgets, staleness, target roles + exclusions, score weights
  types.ts             # Company, JobPosting, FundingEvent, GrowthScore, ReviewItem, …
  pipeline.ts          # daily loop: ingest→refresh→job-scan→verify→rank→deliver
  discover.ts          # DISCOVER (N3) — Claude + web search → Candidate[] (LLM edge)
  ingest.ts            # pure boundary: Candidate[] → watchlist/review (dedup, rumor gate)
  digest.ts            # RANK & DIGEST — renders the daily markdown (N9)
  deliver.ts           # PERSIST & DELIVER — writes digests/ + emails via Resend (N10)
  mailer.ts            # Resend send (this project's own key; graceful no-op if unset)
  seed.ts              # bootstrap watchlist + review items from data/seed.json
  db/db.ts             # bun:sqlite state store (idempotency, review queue)
  fetchers/
    http.ts            # fetch w/ per-run budget + timeout (design §6)
    ats/ashby.ts       # Ashby posting API (validated, E1)
    ats/greenhouse.ts  # Greenhouse board API (validated, E3)
    ats/lever.ts       # Lever postings API
    ats/index.ts       # unified fetchBoard() + detectBoard()
  lib/
    identity.ts        # domain-based dedup + aliases (E4)
    fundingLanguage.ts # rumor≠round classifier + amount/stage parse (E5)
    roleMatch.ts       # title-first role matching + fit_caveat (E1/E3)
    relevance.ts       # explainable personal fit; separate from Growth Score
    scoring.ts         # growth score + buckets (funding≠growth, E2)
    enrich.ts          # ENRICH & SCORE + JOB SCAN for one company (N5/N6)
  cli.ts               # entry: run / seed / jobs / detect / review / list
```

## The daily run

`bun run scan run` executes the full deterministic loop over the watchlist:
ingest state → refresh each company's ATS board (open-roles + hiring-velocity delta +
role matches) → score & bucket → verify the evidence gate → render
`digests/digest-YYYY-MM-DD.md` → persist. Runs are idempotent per calendar day
(`--force` to re-run). Email delivery is the remaining last-mile TODO in `deliver.ts`.

**State & audit trail:** the human-readable record is `data/seed.json` + the committed
`digests/`. The SQLite store under `state/` is a rebuildable local cache (gitignored).

## Email + schedule

Delivery uses **Resend** with **this project's own** API key (never another
project's). Copy `.env.example` → `.env`, set `RESEND_API_KEY` + `AJR_EMAIL_FROM`
(a Resend-verified sender); recipient defaults to `wyliebrown1990@gmail.com`. Without
a key, runs still produce the digest file and skip email gracefully. The daily
schedule (macOS launchd, 7:00 AM) lives in [`deploy/`](../deploy/README.md).

## What is deterministic vs LLM

**Deterministic (implemented, unit-tested):** ATS fetching, domain dedup, funding-
language classification, title-first role matching, growth scoring + bucketing,
SQLite persistence + run idempotency. These are the parts we can verify reliably.

**LLM edge (implemented, key-gated):** DISCOVER (`discover.ts`) — Claude with the
server-side web-search tool surfaces fresh candidates; the **pure** `ingest.ts`
boundary applies the deterministic rules before anything reaches the watchlist.

**Company resolution (`resolve/`, deterministic first):** discovery returns news, so
each name is resolved before ingest — links in the source articles, then name-based
domains (`acme.ai`, `acme.com`, `getacme.com`…), then a search fallback — and a domain
is used only after its live homepage verifies (reachable, not parked, names the
company, matches the story). Below `config.resolve.autoAcceptConfidence` the company
goes to review with its best verified domains as one-click promotes. Job boards are
read from the company's own homepage/careers page (Ashby, Greenhouse, Lever, Workable,
Rippling); a guessed board slug is used only if its postings mention the company.
`scan resolve` (also run before every `scan run`) retries the no_domain backlog on a
1/3/7/14/30-day backoff, re-checks boardless companies weekly, and re-detects boards
that keep failing. Repeat review items merge instead of duplicating.

Guarding against duplicates and namesakes: a name already on the watchlist resolves to
that company when its site still verifies against the new story (so `rogo.ai` isn't
re-added as `rogo.com`). Story context is matched on whole words, ignoring generic
business vocabulary, and a guessed/searched domain with no story overlap is capped
below auto-accept. A board already read by another company is never attached to a
second one. Maintenance archives existing duplicates (same board, or same name plus a
redirect or a guessed domain), keeping the older record and setting `duplicateOf`. It
also re-checks, once each (15 per run), domains accepted from a guess or search under
the current rules: one that no longer verifies moves to the verified site or goes back
to review, and its remembered name→domain entry is dropped. Pinned, annotated, or
saved/applied companies are never moved automatically.

Role scope: `config.locationScope` keeps NYC and US-open remote roles (Ashby's
`workplaceType` decides remote — its `isRemote` flag is also set on hybrid roles — and
secondary locations and the stated country count). `config.postSales` drops post-sales
work under pre-sales titles. `bun run scripts/eval-roles.ts --live --near` re-runs the
matcher over every tracked board to check changes against real postings.

Search fallback: `BRAVE_SEARCH_API_KEY` (optional) enables Brave Search; otherwise a
short Claude web-search call (`AJR_RESOLVE_MODEL`, default `claude-opus-5-5`, low effort,
up to 6 searches per lookup since news rarely links the site; lookups capped at `config.resolve.maxSearchLookupsPerRun` per run). Set `AJR_RESOLVE_WITH_LLM=0`
to turn the Claude fallback off.

**Still deferred to the LLM:** semantic body-level role fit and richer
traction/product-momentum scoring (design §"kept manual").

## Run

```bash
bun install
bun test            # unit tests (identity, funding, roleMatch, scoring, digest, ingest, resolve, …)
bun run typecheck   # tsc --noEmit, strict
bun run scan seed                            # bootstrap watchlist from data/seed.json
bun run scan discover                        # LLM finds fresh companies (needs ANTHROPIC_API_KEY)
bun run scan run                             # run the full daily loop → digests/
bun run scan run --discover                  # discover fresh companies, then run
bun run scan run --force                     # re-run same day (idempotency override)
bun run scan run --no-email                  # refresh and persist without sending email
bun run scan serve                           # local dashboard at http://127.0.0.1:3000
bun run scan jobs happyrobot.ai              # live JOB SCAN one board (auto-detect ATS)
bun run scan jobs anthropic --provider greenhouse
bun run scan detect <slug>                   # which ATS a slug uses
bun run scan list                            # watchlist
bun run scan review                          # review queue
bun run scan resolve                         # retry unresolved domains + missing job boards
```

## Config knobs

All tunable behavior — budgets, staleness windows, score weights, bucket thresholds,
target-role forms, and the title exclusion list — lives in `config.ts`.

The dashboard persists editable search criteria in SQLite's `search_profile` record.
The current profile is passed into `discoverCandidates()` for both `scan discover`
and `scan run --discover`; `buildDiscoveryContext()` is also the in-product preview,
so no separate prompt/context file can become stale. Required criteria exclude only
from the primary queue, while preferred criteria remain visible when public facts are
unknown. Back up `state/ajr.db` before resetting local state or moving machines.
