import { normalizeCompany, titleSimilarity } from "@/lib/normalize";
import { isSamePosting, safeJobUrl } from "./dedupe";
import { decidePay } from "./pay";
import type { Listing } from "./lists";
import { namesMatch } from "./names";
import type { NormalizedPosting } from "./types";

const SUPPORTED = ["greenhouse.io", "lever.co", "ashbyhq.com", "workable.com", "smartrecruiters.com", "myworkdayjobs.com", "eightfold.ai", "oraclecloud.com", "amazon.jobs", "lifeattiktok.com", "careers.microsoft.com", "jobs.apple.com"];
const UNSUPPORTED = ["myworkdaysite.com", "myworkday.com", "workday.com", "icims.com", "successfactors.com", "metacareers.com", "jobs.netflix.net"];

export type MissReason = "intern_out_of_scope" | "missing_company" | "unsupported_ats" | "not_on_board";

export type CompareExample = { company: string; title: string; url: string | null; postedAt: string | null; source?: string; reason?: MissReason };

export type CompareReport = {
  ourPostings: number;
  ourNewGrad: number;
  newGradPayUnknown: number;
  newGradBelowBar: number;
  newGradActionable: number;
  listRows: number;
  listRowsCompared: number;
  overlap: number;
  onlyOurs: number;
  onlyTheirs: number;
  missReasons: Record<MissReason, number>;
  datedOverlap: number;
  medianLeadHours: number | null;
  earlierBy12h: number;
  onlyOursExamples: CompareExample[];
  missExamples: CompareExample[];
  bySource: Array<{ source: string; rows: number; overlap: number }>;
};

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function endsWithHost(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

export function atsKind(url: string | null): "supported" | "unsupported" | "unknown" {
  const host = hostOf(url);
  if (!host) return "unknown";
  if (SUPPORTED.some((suffix) => endsWithHost(host, suffix))) return "supported";
  if (UNSUPPORTED.some((suffix) => endsWithHost(host, suffix))) return "unsupported";
  return "unknown";
}

function greenhouseId(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get("gh_jid") || parsed.searchParams.get("token") || parsed.pathname.match(/\/jobs\/(\d+)/)?.[1] || null;
  } catch {
    return null;
  }
}

function sameRole(posting: NormalizedPosting, listing: Listing): boolean {
  const leftId = greenhouseId(posting.url);
  const rightId = greenhouseId(listing.url);
  if (leftId && rightId && leftId === rightId) return true;
  if (isSamePosting(posting, { url: listing.url, company: listing.company, title: listing.title })) return true;
  const left = safeJobUrl(posting.url)?.replace(/\/application$/, "") ?? null;
  const right = safeJobUrl(listing.url)?.replace(/\/application$/, "") ?? null;
  if (left && right && left === right) return true;
  const company = normalizeCompany(posting.company) === normalizeCompany(listing.company) || namesMatch(posting.company, listing.company);
  return company && titleSimilarity(posting.title, listing.title) >= 0.75;
}

function inRegistry(company: string, names: string[]): boolean {
  return names.some((name) => normalizeCompany(name) === normalizeCompany(company) || namesMatch(name, company));
}

function exampleRank(posting: NormalizedPosting): number {
  const reason: Record<string, number> = {
    new_college_grad: 0,
    university_grad: 0,
    new_grad: 0,
    early_career: 0,
    entry_level: 1,
    grad_year: 1,
    level_1: 1,
    years_0_to_2: 3,
    description: 4,
  };
  const engineering = /\b(engineer|developer|scientist|swe|sde|mle|forward deployed)\b/i.test(posting.title) ? 0 : 5;
  return engineering + (reason[posting.newGradReason] ?? 4);
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function compareLists(ours: NormalizedPosting[], listings: Listing[], registryNames: string[], payBarUsd = 0): CompareReport {
  const fresh = ours.filter((posting) => posting.isNewGrad);
  let newGradPayUnknown = 0;
  let newGradBelowBar = 0;
  for (const posting of fresh) {
    const pay = decidePay(posting, { payBarUsd, skipIfNoRange: false });
    if (pay.status === "pay_unknown") newGradPayUnknown += 1;
    if (pay.status === "reject_below_bar") newGradBelowBar += 1;
  }
  const byUrl = new Map<string, NormalizedPosting>();
  const buckets = new Map<string, NormalizedPosting[]>();
  for (const posting of fresh) {
    byUrl.set(posting.urlKey, posting);
    const key = normalizeCompany(posting.company).split(" ")[0] ?? "";
    const list = buckets.get(key) ?? [];
    list.push(posting);
    buckets.set(key, list);
  }
  const matchedOurs = new Set<NormalizedPosting>();
  const matchedListings = new Set<Listing>();
  const leads: number[] = [];
  const bySource = new Map<string, { rows: number; overlap: number }>();
  const missReasons: Record<MissReason, number> = { intern_out_of_scope: 0, missing_company: 0, unsupported_ats: 0, not_on_board: 0 };
  const missExamples: CompareExample[] = [];

  for (const listing of listings) {
    const bucket = bySource.get(listing.source) ?? { rows: 0, overlap: 0 };
    bucket.rows += 1;
    bySource.set(listing.source, bucket);
    const urlHit = listing.url ? byUrl.get(safeJobUrl(listing.url) ?? "") : undefined;
    const key = normalizeCompany(listing.company).split(" ")[0] ?? "";
    const hit = urlHit ?? (buckets.get(key) ?? []).find((posting) => sameRole(posting, listing));
    if (hit) {
      matchedOurs.add(hit);
      matchedListings.add(listing);
      bucket.overlap += 1;
      if (hit.postedAt && listing.postedAt) leads.push((listing.postedAt.getTime() - hit.postedAt.getTime()) / 3_600_000);
      continue;
    }
    const intern = /\b(intern(ship)?|co-?op)\b/i.test(listing.title);
    const known = inRegistry(listing.company, registryNames);
    const kind = atsKind(listing.url);
    const reason: MissReason = intern
      ? "intern_out_of_scope"
      : kind === "unsupported"
        ? "unsupported_ats"
        : !known
          ? "missing_company"
          : "not_on_board";
    missReasons[reason] += 1;
    if (missExamples.filter((example) => example.reason === reason).length < 8) {
      missExamples.push({
        company: listing.company,
        title: listing.title,
        url: listing.url,
        postedAt: listing.postedAt?.toISOString() ?? null,
        source: listing.source,
        reason,
      });
    }
  }

  const onlyOurs = fresh.filter((posting) => !matchedOurs.has(posting));
  return {
    ourPostings: ours.length,
    ourNewGrad: fresh.length,
    newGradPayUnknown,
    newGradBelowBar,
    newGradActionable: fresh.length - newGradBelowBar,
    listRows: listings.length,
    listRowsCompared: listings.length - missReasons.intern_out_of_scope,
    overlap: matchedListings.size,
    onlyOurs: onlyOurs.length,
    onlyTheirs: listings.length - matchedListings.size - missReasons.intern_out_of_scope,
    missReasons,
    datedOverlap: leads.length,
    medianLeadHours: median(leads),
    earlierBy12h: leads.filter((hours) => hours >= 12).length,
    onlyOursExamples: [...onlyOurs]
      .sort((a, b) => exampleRank(a) - exampleRank(b))
      .slice(0, 15)
      .map((posting) => ({
      company: posting.company,
      title: posting.title,
      url: posting.url,
      postedAt: posting.postedAt?.toISOString() ?? null,
    })),
    missExamples,
    bySource: [...bySource.entries()].map(([source, stats]) => ({ source, ...stats })),
  };
}

export function renderComparison(report: CompareReport): string {
  const lead = report.medianLeadHours == null ? "n/a" : `${report.medianLeadHours.toFixed(1)} hours`;
  return [
    `This run stored ${report.ourPostings} postings, ${report.ourNewGrad} of them classified new-grad or early-career.`,
    "",
    "| | Count |",
    "| --- | ---: |",
    `| Postings polled | ${report.ourPostings} |`,
    `| New-grad postings | ${report.ourNewGrad} |`,
    `| New-grad with no pay range (kept) | ${report.newGradPayUnknown} |`,
    `| New-grad at or below the pay bar | ${report.newGradBelowBar} |`,
    `| New-grad still actionable | ${report.newGradActionable} |`,
    `| List rows fetched | ${report.listRows} |`,
    `| List rows compared (internships set aside) | ${report.listRowsCompared} |`,
    `| Overlap | ${report.overlap} |`,
    `| New-grad roles we have that the lists lack | ${report.onlyOurs} |`,
    `| List roles we miss | ${report.onlyTheirs} |`,
    `| Misses: company not in the registry | ${report.missReasons.missing_company} |`,
    `| Misses: unsupported ATS (iCIMS, Meta, and others) | ${report.missReasons.unsupported_ats} |`,
    `| Misses: company is polled but the role was not on that board | ${report.missReasons.not_on_board} |`,
    `| Internships on the lists, ignored | ${report.missReasons.intern_out_of_scope} |`,
    `| Overlaps with both dates | ${report.datedOverlap} |`,
    `| Median ATS posted_at lead vs the list date | ${lead} |`,
    `| Overlaps where the ATS timestamp is at least 12h earlier | ${report.earlierBy12h} |`,
    "",
    "The lead is the list's own date minus the ATS `posted_at`. It is how stale the curated list is relative to the board, which is the gap a 15-minute poll closes. `first_seen_at` on this first run is the poll time, so it is not used here.",
    "",
    "### By list",
    "",
    "| List | Rows | Overlap |",
    "| --- | ---: | ---: |",
    ...report.bySource.map((row) => `| ${row.source} | ${row.rows} | ${row.overlap} |`),
    "",
    "### Roles we found that the lists lack",
    "",
    ...report.onlyOursExamples.map((row) => `- ${row.company} — ${row.title} (${row.postedAt ?? "no posted_at"}) ${row.url ?? ""}`),
    "",
    "### Roles they have that we miss",
    "",
    ...report.missExamples.map((row) => `- ${row.reason}: ${row.company} — ${row.title} [${row.source}] ${row.url ?? ""}`),
    "",
  ].join("\n");
}
