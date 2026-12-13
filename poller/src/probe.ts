import { normalizeCompany } from "@/lib/normalize";
import { log } from "@/lib/log";
import { PoliteFetcher, type FetchLike } from "./http";
import { domainOfWebsite, namesMatch } from "./names";
import type { RegistryCompany } from "./registry";
import { cleanSlug, slugCandidates } from "./slugs";
import type { Ats } from "./types";

export type ProbeTarget = {
  name: string;
  website?: string | null;
  ycSlug?: string | null;
  teamSize?: number;
  source: "yc-oss" | "known" | "tracker";
  tier: number;
};

const ORDER: Ats[] = ["greenhouse", "ashby", "lever", "workable", "smartrecruiters"];

type Hit = { ats: Ats; slug: string; name: string };

function pageTitle(html: string): string | null {
  const match = html.match(/<title>([^<]+)<\/title>/i);
  if (!match?.[1]) return null;
  return match[1]
    .replace(/\s+/g, " ")
    .replace(/\s+(\||-)\s+.*$/, "")
    .replace(/\s+(jobs|careers)$/i, "")
    .replace(/^jobs at\s+/i, "")
    .trim();
}

async function verify(ats: Ats, slug: string, expected: string, http: PoliteFetcher): Promise<Hit | null> {
  if (ats === "greenhouse") {
    const res = await http.get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs`);
    if (!res.ok) return null;
    const body = (await res.json()) as { jobs?: Array<{ company_name?: string }> };
    const jobs = body.jobs ?? [];
    const name = jobs.find((job) => job.company_name)?.company_name;
    if (!jobs.length || !name || !namesMatch(expected, name)) return null;
    return { ats, slug, name };
  }
  if (ats === "ashby") {
    const peeked = await http.peek(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}`, 8_000);
    if (!peeked.ok || !/"id"\s*:/.test(peeked.text)) return null;
    const page = await http.peek(`https://jobs.ashbyhq.com/${encodeURIComponent(slug)}`, 6_000);
    const title = pageTitle(page.text);
    if (!title || !namesMatch(expected, title)) return null;
    return { ats, slug, name: title };
  }
  if (ats === "lever") {
    let res = await http.get(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json&limit=1`);
    if (res.status === 404) res = await http.get(`https://api.eu.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json&limit=1`);
    if (!res.ok) return null;
    const body = (await res.json()) as unknown[];
    if (!Array.isArray(body) || !body.length) return null;
    const page = await http.peek(`https://jobs.lever.co/${encodeURIComponent(slug)}`, 6_000);
    const title = pageTitle(page.text);
    if (!title || !namesMatch(expected, title)) return null;
    return { ats, slug, name: title };
  }
  if (ats === "workable") {
    const res = await http.get(`https://apply.workable.com/api/v1/accounts/${encodeURIComponent(slug)}`);
    if (!res.ok) return null;
    const account = (await res.json()) as { name?: string };
    if (!account.name || !namesMatch(expected, account.name)) return null;
    const jobs = await http.post(`https://apply.workable.com/api/v3/accounts/${encodeURIComponent(slug)}/jobs`, {
      query: "",
      location: [],
      department: [],
      worktype: [],
      remote: [],
    });
    if (!jobs.ok) return null;
    const body = (await jobs.json()) as { results?: unknown[]; total?: number };
    if (!(body.results?.length || body.total)) return null;
    return { ats, slug, name: account.name };
  }
  const res = await http.get(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=1`);
  if (!res.ok) return null;
  const body = (await res.json()) as { totalFound?: number; content?: Array<{ company?: { name?: string } }> };
  const name = body.content?.find((job) => job.company?.name)?.company?.name;
  if (!body.totalFound || !name || !namesMatch(expected, name)) return null;
  return { ats, slug, name };
}

export async function resolveCompany(target: ProbeTarget, http: PoliteFetcher): Promise<RegistryCompany | null> {
  const slugs = slugCandidates({ name: target.name, ycSlug: target.ycSlug, website: target.website }).slice(0, target.tier === 1 ? 4 : 3);
  const atsList = target.tier === 1 ? ORDER : ORDER.slice(0, 3);
  for (const slug of slugs) {
    if (!cleanSlug(slug)) continue;
    for (const ats of atsList) {
      try {
        const hit = await verify(ats, slug, target.name, http);
        if (!hit) continue;
        return {
          name: hit.name,
          normalized: normalizeCompany(hit.name) || hit.name.toLowerCase(),
          ats: hit.ats,
          slug: hit.slug,
          domain: domainOfWebsite(target.website),
          source: target.source,
          tier: target.tier,
        };
      } catch (error) {
        log.error("probe.slug_failed", { ats, status: error instanceof Error ? error.name : "error" });
      }
    }
  }
  return null;
}

export async function probeTargets(targets: ProbeTarget[], fetchImpl: FetchLike, opts: { target: number; maxTries: number; concurrency?: number }): Promise<RegistryCompany[]> {
  const http = new PoliteFetcher(fetchImpl);
  const found: RegistryCompany[] = [];
  const seen = new Set<string>();
  let cursor = 0;
  let tries = 0;
  const limit = opts.concurrency ?? 4;
  async function worker() {
    while (cursor < targets.length) {
      const index = cursor;
      cursor += 1;
      const target = targets[index];
      if (!target) return;
      if (target.source !== "known" && target.source !== "tracker" && (found.length >= opts.target || tries >= opts.maxTries)) continue;
      tries += 1;
      const row = await resolveCompany(target, http);
      if (!row) continue;
      const key = `${row.ats}:${row.slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push(row);
      log.info("probe.verified", { ats: row.ats, tier: row.tier, verified: found.length });
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return found.sort((a, b) => a.tier - b.tier || a.name.localeCompare(b.name));
}

export type YcCompany = { name?: string; slug?: string; website?: string; team_size?: number; isHiring?: boolean };

export function targetsFromYc(companies: YcCompany[], known: Array<{ name: string; website: string }>): ProbeTarget[] {
  const knownTargets: ProbeTarget[] = known.map((company) => ({ name: company.name, website: company.website, source: "known", tier: 1 }));
  const knownNames = new Set(known.map((company) => normalizeCompany(company.name)));
  const yc = companies
    .filter((company) => company.name && company.isHiring !== false)
    .filter((company) => !knownNames.has(normalizeCompany(company.name!)))
    .sort((a, b) => (b.team_size ?? 0) - (a.team_size ?? 0))
    .map((company) => ({
      name: company.name!,
      website: company.website,
      ycSlug: company.slug,
      teamSize: company.team_size,
      source: "yc-oss" as const,
      tier: 2,
    }));
  return [...knownTargets, ...yc];
}
