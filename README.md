# ai_job_researcher

An automated daily agent loop that researches the AI industry to identify companies
experiencing **real, quantifiable growth** — and surfaces the ones worth following
and the roles worth considering.

Each morning the loop:

1. **Discovers** newly founded / newly funded AI companies.
2. **Refreshes** growth signals on companies already tracked.
3. **Scans** for open technical pre-sales roles (Sales/Solutions Engineer, Solutions
   Consultant/Architect, Applied AI Architect/Consultant, and Director/Head of Sales
   Engineering or Solutions Consulting) located in **New York City or remote in the US**.
   Post-sales work is excluded even under a pre-sales title (implementation, onboarding,
   integrations, support, or a JD that is all delivery work with no selling motion), as
   are product management, partnerships and forward-deployed roles.
4. **Scores** each company on quantifiable growth — not hype (every claim needs a
   dated source).
5. **Emails** a curated digest that's a delta on the day before: industry pulse,
   new entrants, top movers, funding in the last 24–48h, and roles for you.

## Local dashboard

Run `bun run scan serve` and open `http://127.0.0.1:3000` for the local-only AI
Career Intelligence Console. Tune the search profile, inspect company evidence,
save/hide individual roles, keep a lightweight opportunity pipeline, read past
digests, and resolve the review queue. Personal state is in `state/ajr.db`; back it
up before a machine migration or reset.

### Search criteria

The Search criteria page stores an editable local profile for role families and
custom title phrases, work arrangement/location, sectors/themes, company stage and
size, equity context, avoid lists, signal interests, and an optional short brief.
Blank criteria are neutral. The NYC-or-remote location scope (`config.locationScope`)
is always enforced; the profile can narrow it (e.g. remote only) but not widen it. Required rules keep incompatible roles out of the primary
queue; preferred rules rank matches without hiding public facts that are unknown.
Locations are selected from an on-device type-ahead backed by the MIT-licensed
Countries States Cities Database (150k+ cities), so each saved location is a
canonical city/region/country value rather than free text.

The same normalized profile is used to render the dashboard's “Tomorrow’s research
brief” preview and to build the user-specific context for `scan discover` and the
scheduled `scan run --discover` path. It does not alter the evidence-backed Growth
Score; personal fit is a separate, explainable ranking.

## How companies get domains and job boards

Discovery finds companies in funding news, which rarely states a company's website.
A resolver then finds and **verifies** each domain (press-release links → obvious
name-based domains → search fallback), reads the job board straight from the
company's own careers page, and keeps the list healthy: unresolved names are retried
on a backoff, boardless companies are re-checked weekly, and repeat review items merge.
Only names it can't verify reach the review queue, with likely domains offered as
one-click choices. A name already on the watchlist is matched to that company rather
than resolved again, a same-named site that shares nothing with the story is never
auto-accepted, and a job board belongs to one company only; maintenance archives any
company already tracked twice (`duplicateOf`). Details in [src/README.md](src/README.md).

## Design

The full loop design (goal, node graph, verification, evals, budgets, human-approval
gates) lives in **[docs/AGENT_LOOP_DESIGN.md](docs/AGENT_LOOP_DESIGN.md)**.

## Status

🚧 Early build. Design approved and validated against live data (5/5 eval cases pass).
The full loop is wired end to end. The deterministic core — ATS fetchers (Ashby /
Greenhouse / Lever), domain-based dedup, funding-language classifier, title-first
role matching, growth scoring + bucketing, SQLite state — is implemented and
unit-tested (33 tests). The **LLM DISCOVER node** (`scan discover`) uses Claude with
web search to surface fresh companies, feeding a **pure ingest boundary** that applies
the dedup/rumor/evidence rules before anything reaches the watchlist. The daily run
(`scan run --discover`) discovers, refreshes, scores, renders a digest, and **emails
it via Resend** (this project's own key) to wyliebrown1990@gmail.com on a **7:00 AM
launchd schedule** (see [deploy/](deploy/README.md)). Use `scan run --no-email` for a
safe local refresh that persists the digest but intentionally skips delivery. See
[src/README.md](src/README.md).

## Stack

- **TypeScript + bun** deterministic fetchers (job-board APIs, GitHub, RSS/news)
- **Claude Code** agent run for discovery, scoring, and digest synthesis
- **Free/public data sources** (WebSearch/WebFetch, Greenhouse/Lever/Ashby, GitHub)
- State in a committed SQLite/JSON store · daily digest delivered by email
