// Re-run role matching over the tracked companies' postings and print what matches
// (and, with --near, in-scope sales/solutions titles that were rejected). Read-only:
// a quick way to check matcher changes against real boards.
//   bun run scripts/eval-roles.ts [--live] [--near]
//   --live  re-fetch every tracked board instead of reading the local role cache
import { Database } from "bun:sqlite";
import { config } from "../src/config.ts";
import { fetchBoard, type AtsRef } from "../src/fetchers/ats/index.ts";
import { matchJob } from "../src/lib/roleMatch.ts";
import { inLocationScope } from "../src/lib/locations.ts";
import type { JobPosting } from "../src/types.ts";

const db = new Database(config.dbPath, { readonly: true });
const near = process.argv.includes("--near");
const NEAR_RE = /sales engineer|solution|pre-?sales|applied ai|field cto|customer engineer/i;

const boards = new Map<string, JobPosting[]>();
if (process.argv.includes("--live")) {
  const rows = db.query("select domain, data from companies where status != 'archived'").all() as { domain: string; data: string }[];
  const seen = new Set<string>();
  for (const { domain, data } of rows) {
    const ats = (JSON.parse(data) as { ats?: AtsRef }).ats;
    if (!ats || seen.has(`${ats.provider}:${ats.slug}`)) continue;
    seen.add(`${ats.provider}:${ats.slug}`);
    boards.set(domain, await fetchBoard(ats).catch(() => []));
  }
} else {
  for (const { domain, data } of db.query("select domain, data from role_cache").all() as { domain: string; data: string }[]) {
    boards.set(domain, [...(boards.get(domain) ?? []), JSON.parse(data) as JobPosting]);
  }
}

let matched = 0;
let total = 0;
for (const [domain, jobs] of [...boards].sort(([a], [b]) => a.localeCompare(b))) {
  for (const job of jobs) {
    total++;
    const m = matchJob(job);
    if (m) { matched++; console.log(`MATCH ${domain} | ${m.role} | ${job.title} | ${job.location}${job.isRemote ? " (remote)" : ""}`); }
    else if (near && NEAR_RE.test(job.title) && inLocationScope(job)) console.log(`  skip ${domain} | ${job.title} | ${job.location}`);
  }
}
console.log(`\n${matched} match(es) across ${total} postings`);
