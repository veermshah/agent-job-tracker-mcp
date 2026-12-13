import { log } from "@/lib/log";
import { YC_ORIGIN, ycCompanySlugs } from "./adapters/yc";
import type { PoliteFetcher } from "./http";
import type { Board } from "./types";

/**
 * Which YC company pages to poll this run.
 *  - Companies on YC's engineering and science listing pages (US cities and remote) are tier 2,
 *    polled every run. Those pages show the most recently active roles, so new posts land fast.
 *  - The rest of YC's hiring companies (yc-oss) are tier 3. Only the `batch` polled longest ago
 *    are taken each run, so the whole list cycles every couple of hours without hammering YC.
 */

export const YC_LISTING_PATHS = [
  "/jobs",
  "/jobs/role/software-engineer",
  ...["san-francisco", "new-york", "los-angeles", "seattle", "boston", "austin", "chicago", "remote"].map((place) => `/jobs/role/software-engineer/${place}`),
  "/jobs/role/science",
];

export const YC_HIRING_URL = "https://yc-oss.github.io/api/companies/hiring.json";
export const YC_BATCH = 150;

export type YcOssCompany = { name?: string; slug?: string; status?: string; regions?: string[]; isHiring?: boolean };

/** Hiring YC companies that could have a US role. A company with no regions is kept. */
export function ycHiringCompanies(companies: YcOssCompany[]): Array<{ name: string; slug: string }> {
  const out = new Map<string, { name: string; slug: string }>();
  for (const c of companies) {
    if (!c.slug || !c.name || c.isHiring === false) continue;
    if (c.status && !/^(active|public)$/i.test(c.status.trim())) continue;
    if (c.regions?.length && !c.regions.some((r) => /united states|america|remote|fully remote/i.test(r))) continue;
    out.set(c.slug.toLowerCase(), { name: c.name, slug: c.slug.toLowerCase() });
  }
  return [...out.values()];
}

export async function fetchYcListingSlugs(http: PoliteFetcher, paths = YC_LISTING_PATHS): Promise<string[]> {
  const slugs = new Set<string>();
  for (const path of paths) {
    try {
      const res = await http.get(`${YC_ORIGIN}${path}`, { headers: { accept: "text/html" } });
      if (!res.ok) {
        log.error("poll.yc_listing_failed", { status: res.status });
        continue;
      }
      for (const slug of ycCompanySlugs(await res.text())) slugs.add(slug);
    } catch {
      log.error("poll.yc_listing_failed", { status: "error" });
    }
  }
  return [...slugs];
}

export async function fetchYcHiring(http: PoliteFetcher, url = YC_HIRING_URL): Promise<Array<{ name: string; slug: string }>> {
  try {
    const res = await http.get(url);
    if (!res.ok) throw new Error(`yc_hiring_${res.status}`);
    return ycHiringCompanies((await res.json()) as YcOssCompany[]);
  } catch {
    log.error("poll.yc_hiring_failed", { status: "error" });
    return [];
  }
}

/**
 * Merge YC companies into this run's boards. `boards` already holds stored YC boards that are
 * active; `deadKeys` are ones that went 404 and stay off. Listing companies are lifted to tier 2.
 * Of the remaining YC boards, only the `batch` polled longest ago (never polled first) are kept.
 */
export function planYcBoards(input: {
  boards: Board[];
  listingSlugs: string[];
  hiring: Array<{ name: string; slug: string }>;
  deadKeys: Set<string>;
  lastPolled: Map<string, number>;
  batch?: number;
}): Board[] {
  const listing = new Set(input.listingSlugs);
  const names = new Map(input.hiring.map((c) => [c.slug, c.name]));
  const others = input.boards.filter((b) => b.ats !== "yc");
  const yc = new Map<string, Board>();
  for (const b of input.boards.filter((x) => x.ats === "yc")) yc.set(b.slug, b);
  for (const slug of [...listing, ...names.keys()]) {
    if (yc.has(slug) || input.deadKeys.has(`yc:${slug}`)) continue;
    yc.set(slug, { name: names.get(slug) ?? slug, ats: "yc", slug, domain: null, source: "yc-oss", tier: 3 });
  }
  const hot: Board[] = [];
  const rest: Board[] = [];
  for (const b of yc.values()) {
    if (listing.has(b.slug)) hot.push({ ...b, tier: 2 });
    else rest.push({ ...b, tier: 3 });
  }
  const age = (b: Board) => input.lastPolled.get(`yc:${b.slug}`) ?? 0;
  rest.sort((a, b) => age(a) - age(b));
  return [...others, ...hot, ...rest.slice(0, input.batch ?? YC_BATCH)];
}
