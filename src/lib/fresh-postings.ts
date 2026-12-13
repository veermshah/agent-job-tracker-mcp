import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { jobClaims, postings, seenPostings } from "@/db/schema";
import type { Ctx } from "./tracker";
import { usVerdict, type UsVerdict } from "./us-location";

/** What kind of role a title is. Order matters: an "ML Infrastructure Engineer" is ML, not SWE. */
export type RoleCategory = "ai" | "ml" | "data" | "swe" | "other";

export const ROLE_LABELS: Record<RoleCategory, string> = { ai: "AI", ml: "ML", data: "Data", swe: "SWE", other: "Other" };

const AI = /\b(ai|a\.i\.|llm|llms|genai|generative|applied scientist|agents?|nlp|large language|foundation model|prompt)\b/i;
const ML = /\b(machine learning|ml|mle|deep learning|computer vision|perception|recommend(ation|er)|research (engineer|scientist)|ranking|inference|training)\b/i;
const DATA = /\b(data (engineer|scientist|platform|infrastructure)|analytics engineer|quantitative)\b/i;
const SWE = /\b(software|swe|developer|engineer|engineering|full[- ]?stack|front[- ]?end|back[- ]?end|backend|frontend|mobile|ios|android|platform|infrastructure|sre|devops|systems|security engineer|forward deployed|founding)\b/i;
const NOT_TECH = /\b(sales|account (executive|manager)|recruit(er|ing)|marketing|designer|counsel|legal|finance|accountant|operations manager|customer success|support specialist|hr\b|people partner)\b/i;

export function roleCategory(title: string): RoleCategory {
  if (NOT_TECH.test(title) && !/engineer/i.test(title)) return "other";
  if (AI.test(title)) return "ai";
  if (ML.test(title)) return "ml";
  if (DATA.test(title)) return "data";
  if (SWE.test(title)) return "swe";
  return "other";
}

/** Words that put a title above new grad. "2027" and "Engineer I" pass; "II", "Senior", "Staff" and the like do not. */
const ABOVE_ENTRY = /\b(senior|sr|staff|principal|lead|leader|manager|director|head|vp|architect|ii|iii|iv|mid[- ]?level|experienced)\b|\b(engineer|developer|scientist|swe)\s*(2|3|4)\b/i;
const INTERN = /\b(intern|internship|co-?op|apprentice)\b/i;
const FIT_CATEGORIES = new Set<RoleCategory>(["ai", "ml", "swe"]);

/**
 * Why a fresh posting does not fit the owner's job rules (US, full-time new grad, SWE / ML / AI engineering, posted base
 * above the pay bar or not listed). An empty list means it fits. Pay that is not listed passes, as job_rules says.
 */
export function misfits(p: { title: string; category: RoleCategory; country: UsVerdict; belowBar: boolean }): string[] {
  const out: string[] = [];
  if (!FIT_CATEGORIES.has(p.category)) out.push(p.category === "data" ? "data role" : "not engineering");
  if (ABOVE_ENTRY.test(p.title)) out.push("above entry level");
  if (INTERN.test(p.title)) out.push("internship");
  if (p.country === "non_us") out.push("outside the US");
  if (p.belowBar) out.push("pay below the bar");
  return out;
}

/** Source labels for the filter: every Workday tenant is "workday", every GitHub list is "list". */
export const SOURCE_LABELS: Record<string, string> = { greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby", workday: "Workday", workable: "Workable", smartrecruiters: "SmartRecruiters", icims: "iCIMS", jobvite: "Jobvite", recruitee: "Recruitee", yc: "YC", wellfound: "Wellfound", list: "GitHub lists" };

export type FreshPosting = {
  id: string;
  company: string;
  title: string;
  category: RoleCategory;
  location: string | null;
  /** "unknown" means no readable location; those stay in the feed for an applier to check. */
  country: UsVerdict;
  remote: boolean | null;
  url: string;
  source: string;
  postedAt: string | null;
  firstSeenAt: string;
  /** Minutes from the posting's own date to when the poller saw it. Null without a posting date. */
  lagMinutes: number | null;
  payMin: number | null;
  payMax: number | null;
  currency: string | null;
  payUnknown: boolean;
  belowBar: boolean;
  claim: { id: string; by: string | null; status: string } | null;
  seen: boolean;
  /** Why it does not fit the job rules; empty when it fits. */
  misfits: string[];
};

export type FreshFilter = {
  hours?: number;
  categories?: RoleCategory[];
  newGradOnly?: boolean;
  hideBelowBar?: boolean;
  hideClaimed?: boolean;
  /** Only roles that fit the job rules (see misfits). */
  fitOnly?: boolean;
  /** Only these sources (greenhouse, workday, yc, list, ...). */
  sources?: string[];
  /** Only roles whose posted USD base top reaches this. Roles with no listed pay are dropped when this is set. */
  minPayUsd?: number;
  /** Only roles that list pay. */
  listedPayOnly?: boolean;
  /** Only remote roles. */
  remoteOnly?: boolean;
  /** Case-insensitive text in the company, title or location. */
  search?: string;
  /** Default true: drop roles whose location is clearly outside the US. */
  usOnly?: boolean;
  limit?: number;
};

/**
 * Postings the poller found recently, newest first. "Fresh" is first_seen_at (when the poller saw
 * the role), not the posted date, because boards often backdate or omit it.
 */
export async function listFreshPostings(ctx: Ctx, q: FreshFilter, opts: { payBarUsd: number }): Promise<{ total: number; postings: FreshPosting[]; counts: Record<RoleCategory, number>; nonUsHidden: number; fitCount: number; sourceCounts: Record<string, number> }> {
  const hours = Math.min(Math.max(q.hours ?? 72, 1), 24 * 30);
  const since = new Date(ctx.now().getTime() - hours * 3_600_000);
  const rows = await ctx.db
    .select({
      id: postings.id,
      company: postings.companyName,
      companyKey: postings.companyNormalized,
      title: postings.title,
      location: postings.location,
      remote: postings.remote,
      url: postings.url,
      urlKey: postings.urlKey,
      source: postings.source,
      postedAt: postings.postedAt,
      firstSeenAt: postings.firstSeenAt,
      payMin: postings.payMin,
      payMax: postings.payMax,
      currency: postings.currency,
      payUnknown: postings.payUnknown,
      isNewGrad: postings.isNewGrad,
    })
    .from(postings)
    .where(and(gte(postings.firstSeenAt, since), sql`(${postings.postedAt} is null or ${postings.postedAt} >= ${since})`, q.newGradOnly === false ? undefined : eq(postings.isNewGrad, true)))
    .orderBy(desc(postings.firstSeenAt), desc(postings.postedAt))
    .limit(2000);

  const urlKeys = [...new Set(rows.map((r) => r.urlKey))];
  const claims = new Map<string, { id: string; by: string | null; status: string }>();
  const seen = new Set<string>();
  for (let i = 0; i < urlKeys.length; i += 500) {
    const chunk = urlKeys.slice(i, i + 500);
    const [c, s] = await Promise.all([
      ctx.db.select({ id: jobClaims.id, urlKey: jobClaims.urlKey, by: jobClaims.claimedBy, status: jobClaims.status }).from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), inArray(jobClaims.urlKey, chunk))),
      ctx.db.select({ key: seenPostings.postingKey }).from(seenPostings).where(and(eq(seenPostings.userId, ctx.userId), inArray(seenPostings.postingKey, chunk.map((k) => `url:${k}`)))),
    ]);
    for (const row of c) if (row.urlKey) claims.set(row.urlKey, { id: row.id, by: row.by, status: row.status });
    for (const row of s) seen.add(row.key.replace(/^url:/, ""));
  }

  // The same role on a list and on its own board shows once, the board copy first.
  const dedupe = new Set<string>();
  const all: FreshPosting[] = [];
  for (const r of [...rows].sort((a, b) => Number(a.source === "list") - Number(b.source === "list"))) {
    const key = `${r.companyKey}|${r.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()}`;
    if (dedupe.has(key)) continue;
    dedupe.add(key);
    const usdTop = r.currency && r.currency !== "USD" ? null : (r.payMax ?? r.payMin);
    const claim = claims.get(r.urlKey) ?? null;
    all.push({
      id: r.id,
      company: r.company,
      title: r.title,
      category: roleCategory(r.title),
      location: r.location,
      country: usVerdict(r.location),
      remote: r.remote,
      url: r.url,
      source: r.source,
      postedAt: r.postedAt?.toISOString() ?? null,
      firstSeenAt: r.firstSeenAt.toISOString(),
      lagMinutes: r.postedAt ? Math.max(0, Math.round((r.firstSeenAt.getTime() - r.postedAt.getTime()) / 60_000)) : null,
      payMin: r.payMin,
      payMax: r.payMax,
      currency: r.currency,
      payUnknown: r.payUnknown,
      belowBar: usdTop != null && usdTop < opts.payBarUsd,
      claim,
      seen: seen.has(r.urlKey),
      misfits: [],
    });
    const last = all[all.length - 1]!;
    last.misfits = misfits(last);
  }
  all.sort((a, b) => b.firstSeenAt.localeCompare(a.firstSeenAt));
  const counts: Record<RoleCategory, number> = { ai: 0, ml: 0, data: 0, swe: 0, other: 0 };
  const usOnly = q.usOnly !== false;
  const inCountry = usOnly ? all.filter((p) => p.country !== "non_us") : all;
  const nonUsHidden = all.length - inCountry.length;
  for (const p of inCountry) counts[p.category] += 1;
  const cats = q.categories?.length ? new Set(q.categories) : new Set<RoleCategory>(["ai", "ml", "swe", "data"]);
  const sources = q.sources?.length ? new Set(q.sources) : null;
  const needle = q.search?.trim().toLowerCase() || null;
  const usdTop = (p: FreshPosting) => (p.currency && p.currency !== "USD" ? null : (p.payMax ?? p.payMin));
  const base = inCountry.filter(
    (p) =>
      cats.has(p.category) &&
      !(q.hideBelowBar && p.belowBar) &&
      !(q.hideClaimed && (p.claim || p.seen)) &&
      !(sources && !sources.has(p.source)) &&
      !(q.listedPayOnly && p.payUnknown) &&
      !(q.minPayUsd && (usdTop(p) ?? 0) < q.minPayUsd) &&
      !(q.remoteOnly && !p.remote && !/remote/i.test(p.location ?? "")) &&
      !(needle && !`${p.company} ${p.title} ${p.location ?? ""}`.toLowerCase().includes(needle)),
  );
  const fitCount = base.filter((p) => p.misfits.length === 0).length;
  const filtered = q.fitOnly ? base.filter((p) => p.misfits.length === 0) : base;
  // Per-source counts over the window (before the source filter), so the source menu shows what is there.
  const sourceCounts: Record<string, number> = {};
  for (const p of inCountry) sourceCounts[p.source] = (sourceCounts[p.source] ?? 0) + 1;
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 300);
  return { total: filtered.length, postings: filtered.slice(0, limit), counts, nonUsHidden, fitCount, sourceCounts };
}

/** Median minutes from posted date to poller first seeing it, over the window. A health number for the board. */
export async function detectionLag(ctx: Ctx, hours = 72): Promise<{ medianMinutes: number | null; sample: number }> {
  const since = new Date(ctx.now().getTime() - hours * 3_600_000);
  const rows = await ctx.db
    .select({ lag: sql<number>`extract(epoch from (${postings.firstSeenAt} - ${postings.postedAt})) / 60` })
    .from(postings)
    .where(and(gte(postings.firstSeenAt, since), sql`${postings.postedAt} is not null`, sql`${postings.source} <> 'list'`, sql`${postings.postedAt} > ${since}`));
  const lags = rows.map((r) => Number(r.lag)).filter((n) => Number.isFinite(n) && n >= 0).sort((a, b) => a - b);
  if (!lags.length) return { medianMinutes: null, sample: 0 };
  const mid = Math.floor(lags.length / 2);
  return { medianMinutes: Math.round(lags.length % 2 ? lags[mid]! : (lags[mid - 1]! + lags[mid]!) / 2), sample: lags.length };
}
