// Resolution orchestration: stages 2-4 between discovery and the daily refresh.
//
//   discover (LLM, news) → resolveCandidates (domains) → ingest (pure rules)
//     → resolveCareersFor (job boards) → daily refresh
//   runMaintenance: retries the no_domain backlog and re-checks companies without a
//   readable board, on a backoff, so the watchlist heals without manual work.
//
// Network access is injected (ResolveDeps) so every stage is testable offline.

import { config } from "../config.ts";
import { fetchBoard } from "../fetchers/ats/index.ts";
import { FetchBudgetError, fetchPage, nowIso } from "../fetchers/http.ts";
import { companyKey, mergeAliases, nameKey } from "../lib/identity.ts";
import type { Store } from "../db/db.ts";
import type { Candidate, Company, DomainCandidateSummary, ReviewItem } from "../types.ts";
import { findCareers, type BoardFetcher, type CareersResult } from "./careers.ts";
import { contextKeywords, hostMatchesName, OTHER_TITLE, resolveDomain, verifyDomain, type PageFetcher, type ResolveInput, type SearchHit, type VerifiedCandidate } from "./domain.ts";
import { configuredSearch } from "./search.ts";

export interface ResolveDeps {
  fetchPage: PageFetcher;
  fetchBoard: BoardFetcher;
  search?: (input: ResolveInput) => Promise<SearchHit[]>;
}

export function liveResolveDeps(): ResolveDeps {
  return { fetchPage, fetchBoard, search: configuredSearch() };
}

const DAY_MS = 86_400_000;

function summaries(candidates: VerifiedCandidate[]): DomainCandidateSummary[] {
  return candidates.map(({ domain, confidence, method, evidenceUrl }) => ({ domain, confidence, method, evidenceUrl }));
}

function candidateInput(c: Candidate): ResolveInput {
  return {
    displayName: c.displayName,
    description: c.description,
    category: c.category,
    website: c.website,
    websiteSourceUrl: c.websiteSourceUrl,
    sources: c.sources ?? [],
  };
}

const sameName = (company: Company, key: string) => [company.displayName, ...company.aliases].some((name) => nameKey(name) === key);

/**
 * The tracked company a name already refers to: same name (display name or alias) and
 * its live site still names it and shares context with this story. Without this a known
 * company re-seen in the news resolves afresh, to a redirect alias (rogo.ai → rogo.com)
 * or a same-named stranger's site, and is tracked twice. A name match alone is never
 * enough (E4): the known site must verify against the new evidence.
 */
export async function knownCompanyFor(store: Store, input: ResolveInput, fetchPage: PageFetcher): Promise<Company | undefined> {
  const key = nameKey(input.displayName);
  if (!key) return undefined;
  const needsContext = contextKeywords(input).length > 0;
  for (const company of store.allCompanies()) {
    if (company.duplicateOf || !sameName(company, key)) continue;
    const check = await verifyDomain(company.domain, "cache", input, fetchPage);
    if (!check?.signals.some((signal) => signal.startsWith("name"))) continue;
    if (needsContext && !check.signals.some((signal) => signal.includes("context keyword"))) continue;
    return company;
  }
  return undefined;
}

/** Fold a re-sighting into the company it belongs to. */
function absorbSighting(store: Store, company: Company, name: string, evidence: Company["evidence"], sightings = 1): void {
  company.aliases = mergeAliases(company.aliases, [name]);
  for (const item of evidence) if (!company.evidence.some((e) => e.sourceUrl === item.sourceUrl)) company.evidence.push(item);
  company.sightings += sightings;
  store.upsertCompany(company);
  store.rememberNameDomain(name, company.domain, "cache", 1);
}

export interface CandidateResolutionSummary {
  verified: number;
  resolved: number;
  unresolved: number;
}

/**
 * Stage 2/3 for fresh discovery output: give each candidate a verified domain where
 * possible. Mutates candidates (domain + resolution) so ingest can stay pure.
 */
export async function resolveCandidates(store: Store, candidates: Candidate[], deps: ResolveDeps): Promise<CandidateResolutionSummary> {
  const summary: CandidateResolutionSummary = { verified: 0, resolved: 0, unresolved: 0 };
  for (const c of candidates) {
    try {
      const known = await knownCompanyFor(store, candidateInput(c), deps.fetchPage);
      if (known) {
        // Ingest refreshes the existing record instead of creating a second one.
        c.domain = known.domain;
        c.resolution = { method: "cache", confidence: 1, candidates: [] };
        summary.verified++;
        continue;
      }
      // A domain from discovery is kept when its page names the company, when the domain
      // is built from the name (JS-rendered sites can hide the name), or when the page
      // can't be read at all (bot walls) — but dropped when a reachable page is clearly
      // someone else's.
      const provided = companyKey(c.domain);
      if (provided) {
        const check = await verifyDomain(provided, "provided", candidateInput(c), deps.fetchPage, c.websiteSourceUrl);
        if (!check || check.confidence >= config.resolve.suggestConfidence || (hostMatchesName(check.domain, c.displayName) && !check.signals.includes(OTHER_TITLE))) {
          c.domain = check?.domain ?? provided;
          c.resolution = { method: "provided", confidence: check?.confidence ?? 0, evidenceUrl: c.websiteSourceUrl, candidates: check ? summaries([check]) : [] };
          summary.verified++;
          continue;
        }
        c.domain = undefined;
      }
      const result = await resolveDomain(candidateInput(c), { fetchPage: deps.fetchPage, search: deps.search, cachedDomain: store.getNameDomain(c.displayName) });
      c.resolution = { method: result.method, confidence: result.confidence, evidenceUrl: result.evidenceUrl, candidates: summaries(result.candidates) };
      if (result.domain) {
        c.domain = result.domain;
        store.rememberNameDomain(c.displayName, result.domain, result.method ?? "guess", result.confidence);
        summary.resolved++;
      } else {
        summary.unresolved++;
      }
    } catch (error) {
      if (error instanceof FetchBudgetError) break;
      summary.unresolved++;
    }
  }
  return summary;
}

/** Record a careers lookup on the company; returns true when a readable board was found. */
export function applyCareers(store: Store, company: Company, result: CareersResult, now = nowIso()): boolean {
  company.atsCheckedAt = now;
  company.careersUrl = result.careersUrl ?? company.careersUrl;
  company.unsupportedAts = result.unsupportedAts;
  // A board another tracked company already reads is theirs: a guessed slug that
  // happens to exist (ashby:adaptive for a second "Adaptive") must not be shared.
  if (result.ats && !boardOwner(store, result.ats, company.domain)) {
    company.ats = result.ats;
    company.atsSource = result.source;
    company.atsDetection = "available";
    company.atsFailures = 0;
    company.openRolesCount = result.jobs?.length ?? company.openRolesCount;
    store.upsertCompany(company);
    if (result.jobs?.length) store.replaceCachedJobs(company.domain, result.jobs);
    return true;
  }
  company.atsDetection = "not-detected";
  store.upsertCompany(company);
  return false;
}

const boardKey = (ats: { provider: string; slug: string }) => `${ats.provider}:${ats.slug.toLowerCase()}`;

function boardOwner(store: Store, ats: { provider: string; slug: string }, except: string): Company | undefined {
  return store.allCompanies().find((other) => other.domain !== except && !other.duplicateOf && other.status !== "archived"
    && other.ats !== undefined && boardKey(other.ats) === boardKey(ats));
}

/** Stage 2b for specific companies (new from discovery, promoted, or manually added). */
export async function resolveCareersFor(store: Store, domains: string[], deps: ResolveDeps): Promise<number> {
  let found = 0;
  for (const domain of domains) {
    const company = store.getCompany(domain);
    if (!company || company.ats) continue;
    try {
      if (applyCareers(store, company, await findCareers(domain, company.displayName, deps))) found++;
    } catch (error) {
      if (error instanceof FetchBudgetError) break;
    }
  }
  return found;
}

function retryDue(item: ReviewItem, now: Date): boolean {
  const attempts = item.resolveAttempts ?? 0;
  const backoff = config.resolve.retryBackoffDays;
  if (attempts >= backoff.length + 1) return false;
  if (!item.lastResolveAt) return true;
  return now.getTime() - Date.parse(item.lastResolveAt) >= backoff[Math.min(attempts - 1, backoff.length - 1)]! * DAY_MS;
}

function atsRecheckDue(company: Company, now: Date): boolean {
  if (company.status === "archived" || company.ats || company.unsupportedAts) return false;
  return !company.atsCheckedAt || now.getTime() - Date.parse(company.atsCheckedAt) >= config.resolve.atsRecheckDays * DAY_MS;
}

export interface MaintenanceSummary {
  duplicatesArchived: number;
  domainsAudited: number;
  domainsCorrected: number;
  backlogTried: number;
  backlogResolved: number;
  atsChecked: number;
  atsFound: number;
}

/** Stage 4: heal the backlog and stale boards, bounded per run. */
export async function runMaintenance(store: Store, deps: ResolveDeps, now = new Date()): Promise<MaintenanceSummary> {
  const summary: MaintenanceSummary = { duplicatesArchived: 0, domainsAudited: 0, domainsCorrected: 0, backlogTried: 0, backlogResolved: 0, atsChecked: 0, atsFound: 0 };
  const nowStamp = now.toISOString();
  try {
    summary.duplicatesArchived = await archiveDuplicates(store, deps.fetchPage);
    const audit = await auditGuessedDomains(store, deps, now);
    summary.domainsAudited = audit.audited;
    summary.domainsCorrected = audit.corrected;
    const due = store.openReviewRows()
      .filter((row) => row.item.reason === "no_domain" && retryDue(row.item, now))
      .slice(0, config.resolve.maxBacklogPerRun);
    for (const { id, item } of due) {
      summary.backlogTried++;
      const input: ResolveInput = {
        displayName: item.displayName,
        description: item.context?.description ?? item.evidence[0]?.claim,
        category: item.context?.category,
        sources: item.evidence.map((e) => ({ url: e.sourceUrl })),
      };
      const known = await knownCompanyFor(store, input, deps.fetchPage);
      if (known) {
        absorbSighting(store, known, item.displayName, item.evidence, item.sightings ?? 1);
        store.resolveReviewItem(id);
        summary.backlogResolved++;
        continue;
      }
      const result = await resolveDomain(input, { fetchPage: deps.fetchPage, search: deps.search, cachedDomain: store.getNameDomain(item.displayName) });
      if (result.domain) {
        if (!store.getCompany(result.domain)) {
          store.upsertCompany({
            domain: result.domain, displayName: item.displayName, aliases: [item.displayName],
            description: input.description, category: input.category, status: "watching", roleWatches: [],
            evidence: item.evidence, firstSeen: nowStamp, lastUpdated: nowStamp, sightings: item.sightings ?? 1,
            domainSource: { method: result.method ?? "guess", confidence: result.confidence, evidenceUrl: result.evidenceUrl },
          });
        }
        store.rememberNameDomain(item.displayName, result.domain, result.method ?? "guess", result.confidence);
        store.resolveReviewItem(id);
        summary.backlogResolved++;
        continue;
      }
      const candidates = summaries(result.candidates);
      store.updateReviewItem(id, {
        ...item,
        candidates: candidates.length ? candidates : item.candidates,
        resolveAttempts: (item.resolveAttempts ?? 0) + 1,
        lastResolveAt: nowStamp,
      });
    }

    const stale = store.allCompanies().filter((company) => atsRecheckDue(company, now)).slice(0, config.resolve.maxAtsRechecksPerRun);
    for (const company of stale) {
      summary.atsChecked++;
      if (applyCareers(store, company, await findCareers(company.domain, company.displayName, deps), nowStamp)) summary.atsFound++;
    }
  } catch (error) {
    if (!(error instanceof FetchBudgetError)) throw error;
  }
  return summary;
}

const hostOf = (url: string) => companyKey(url) ?? "";

/**
 * Repair: the same company tracked under two domains. The older record is kept (it
 * holds the history) and the newer one archived with duplicateOf, when they read the
 * same job board, or share a name and one domain redirects to the other or the newer
 * one was only a name guess. A different company that merely took a guessed board
 * loses the board instead. Name memory is pointed at the kept domain so the wrong
 * domain isn't offered again.
 */
export async function archiveDuplicates(store: Store, fetchPage: PageFetcher): Promise<number> {
  const active = store.allCompanies()
    .filter((company) => company.status !== "archived" && !company.duplicateOf)
    .sort((a, b) => a.firstSeen.localeCompare(b.firstSeen));
  const archived = new Set<string>();
  const archive = (dup: Company, keep: Company) => {
    dup.duplicateOf = keep.domain;
    dup.status = "archived";
    store.upsertCompany(dup);
    absorbSighting(store, keep, dup.displayName, dup.evidence, 0);
    for (const alias of dup.aliases) store.rememberNameDomain(alias, keep.domain, "cache", 1);
    archived.add(dup.domain);
  };

  const byBoard = new Map<string, Company>();
  for (const company of active) {
    if (!company.ats) continue;
    const keep = byBoard.get(boardKey(company.ats));
    if (!keep) { byBoard.set(boardKey(company.ats), company); continue; }
    if (sameName(keep, nameKey(company.displayName))) { archive(company, keep); continue; }
    company.ats = undefined;
    company.atsSource = undefined;
    company.atsDetection = "not-detected";
    store.upsertCompany(company);
  }

  const finalHost = async (domain: string) => hostOf((await fetchPage(`https://${domain}/`))?.url ?? domain) || domain;
  const sameSite = async (a: string, b: string) => {
    const [hostA, hostB] = [await finalHost(a), await finalHost(b)];
    return hostA === hostB || hostA === b || hostB === a;
  };
  const byName = new Map<string, Company[]>();
  for (const company of active) {
    if (archived.has(company.domain)) continue;
    const key = nameKey(company.displayName);
    if (key) byName.set(key, [...(byName.get(key) ?? []), company]);
  }
  for (const group of byName.values()) {
    const [keep, ...rest] = group;
    for (const dup of rest) {
      if (["guess", "search", "llm"].includes(dup.domainSource?.method ?? "") || await sameSite(keep!.domain, dup.domain)) archive(dup, keep!);
    }
  }
  return archived.size;
}

const MAX_AUDITS_PER_RUN = 15;

/**
 * One-time re-check of domains accepted from a name guess or a search hit, under the
 * current verification rules (earlier rules let namesakes through: leela.ai, a
 * manufacturing vision company, for Leela the compliance startup). A domain that no
 * longer verifies is re-resolved: the company moves to the verified domain (or folds
 * into a company already there), or goes back to review with its evidence. Companies
 * with pins, notes, saved/applied roles or applications are never moved automatically.
 */
export async function auditGuessedDomains(store: Store, deps: ResolveDeps, now = new Date()): Promise<{ audited: number; corrected: number }> {
  const stamp = now.toISOString();
  const due = store.allCompanies().filter((company) => company.status !== "archived" && !company.duplicateOf
    && ["guess", "search", "llm"].includes(company.domainSource?.method ?? "") && !company.domainSource?.auditedAt)
    .slice(0, MAX_AUDITS_PER_RUN);
  let corrected = 0;
  for (const company of due) {
    const markAudited = () => { company.domainSource = { ...company.domainSource!, auditedAt: stamp }; store.upsertCompany(company); };
    const input: ResolveInput = {
      displayName: company.displayName, description: company.description, category: company.category,
      sources: company.evidence.map((e) => ({ url: e.sourceUrl })),
    };
    const check = await verifyDomain(company.domain, company.domainSource!.method, input, deps.fetchPage);
    // Unreadable sites aren't evidence either way; user-curated companies are left alone.
    if (!check || check.confidence >= config.resolve.autoAcceptConfidence || company.pinned || company.notes || store.hasRoleActivity(company.domain)) {
      markAudited();
      continue;
    }
    const result = await resolveDomain(input, { fetchPage: deps.fetchPage, search: deps.search });
    const better = result.domain && result.domain !== company.domain ? result.domain : undefined;
    if (!better) {
      if (result.domain === company.domain) { markAudited(); continue; }
      store.addReviewItem({
        displayName: company.displayName, reason: "no_domain", createdAt: stamp, evidence: company.evidence,
        detail: `${company.domain} no longer verifies as this company's site — confirm the right domain.`,
        candidates: summaries(result.candidates.filter((c) => c.domain !== company.domain)),
        context: { description: company.description, category: company.category },
      });
      company.status = "archived";
      store.forgetNameDomain(company.displayName, company.domain);
      markAudited();
      corrected++;
      continue;
    }
    const target = store.getCompany(better);
    if (target) {
      archiveAs(store, company, target, stamp);
    } else {
      const moved: Company = {
        ...company, domain: better, ats: undefined, atsSource: undefined, atsDetection: undefined, atsCheckedAt: undefined,
        careersUrl: undefined, unsupportedAts: undefined, openRolesCount: undefined, priorOpenRolesCount: undefined,
        domainSource: { method: result.method ?? "search", confidence: result.confidence, evidenceUrl: result.evidenceUrl, auditedAt: stamp },
      };
      store.upsertCompany(moved);
      archiveAs(store, company, moved, stamp);
    }
    store.rememberNameDomain(company.displayName, better, result.method ?? "search", result.confidence);
    corrected++;
  }
  return { audited: due.length, corrected };
}

function archiveAs(store: Store, wrong: Company, right: Company, stamp: string): void {
  wrong.status = "archived";
  wrong.duplicateOf = right.domain;
  wrong.domainSource = { ...wrong.domainSource!, auditedAt: stamp };
  store.upsertCompany(wrong);
}
