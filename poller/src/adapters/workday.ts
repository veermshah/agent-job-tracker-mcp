import type { PoliteFetcher } from "../http";
import type { ExperienceHint, FetchedJob } from "../types";

/**
 * Workday career sites (`{tenant}.wd{N}.myworkdayjobs.com/{site}`) all load their jobs from the same public JSON
 * the careers page calls: POST /wday/cxs/{tenant}/{site}/jobs. A board slug is "{tenant}:{wdN}:{site}", so one
 * company can have several sites (external, university) without colliding.
 *
 * The list has no description, only title, location, a relative "Posted ..." date and the req id. That is enough
 * for the new-grad title rules; pay stays unknown, as it does for list rows. Results come newest first, so paging
 * stops at the first page with nothing newer than 30 days, or at MAX_PAGES.
 */

export const WORKDAY_PAGE = 20;
export const WORKDAY_MAX_PAGES = 5;

export type WorkdayBoard = { tenant: string; wd: string; site: string };

type WdPosting = { title?: string; externalPath?: string; locationsText?: string; postedOn?: string; bulletFields?: string[]; remoteType?: string };

export function parseWorkdaySlug(slug: string): WorkdayBoard | null {
  const [tenant, wd, site, ...rest] = slug.split(":");
  if (!tenant || !wd || !site || rest.length || !/^wd\d+$/.test(wd) || !/^[a-z0-9-]+$/.test(tenant) || !/^[A-Za-z0-9_-]+$/.test(site)) return null;
  return { tenant, wd, site };
}

export function workdaySlug(board: WorkdayBoard): string {
  return `${board.tenant}:${board.wd}:${board.site}`;
}

const LOCALE = /^[a-z]{2}-[A-Z]{2}$/;

/** https://acme.wd5.myworkdayjobs.com/en-US/External/job/... to { tenant: acme, wd: wd5, site: External }. */
export function workdayBoardFromUrl(url: string | null | undefined): WorkdayBoard | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase().match(/^([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com$/);
  if (!host) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts[0] && LOCALE.test(parts[0])) parts.shift();
  const site = parts[0];
  if (!site || site === "wday" || site === "job" || !/^[A-Za-z0-9_-]+$/.test(site)) return null;
  return { tenant: host[1]!, wd: host[2]!, site };
}

/** "Posted Today", "Posted Yesterday", "Posted 3 Days Ago", "Posted 30+ Days Ago" to a date and an age in days. */
export function workdayPostedAt(postedOn: string | undefined, now: Date): { postedAt: Date | null; ageDays: number | null } {
  const text = (postedOn ?? "").toLowerCase();
  let days: number | null = null;
  if (/\btoday\b/.test(text)) days = 0;
  else if (/\byesterday\b/.test(text)) days = 1;
  else {
    const m = text.match(/(\d+)\+?\s*days?\s*ago/);
    if (m) days = Number(m[1]);
  }
  if (days == null) return { postedAt: null, ageDays: null };
  const plus = /\d+\+/.test(text);
  return { postedAt: plus ? null : new Date(now.getTime() - days * 86_400_000), ageDays: plus ? Math.max(days, 31) : days };
}

function hintOf(title: string): ExperienceHint {
  if (/\bintern(ship)?\b|\bco-?op\b/i.test(title)) return "intern";
  return null;
}

export async function fetchWorkday(slug: string, http: PoliteFetcher, now: () => Date = () => new Date()): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const board = parseWorkdaySlug(slug);
  if (!board) throw new Error("workday_400");
  const origin = `https://${board.tenant}.${board.wd}.myworkdayjobs.com`;
  const api = `${origin}/wday/cxs/${board.tenant}/${board.site}/jobs`;
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  let total: number | null = null;
  for (let page = 0; page < WORKDAY_MAX_PAGES; page += 1) {
    const offset = page * WORKDAY_PAGE;
    const res = await http.post(api, { appliedFacets: {}, limit: WORKDAY_PAGE, offset, searchText: "" });
    // A renamed or removed site answers 404 (sometimes 422 for a bad site id); either way the board is gone.
    if ((res.status === 404 || res.status === 422) && page === 0) throw new Error("workday_404");
    if (!res.ok) throw new Error(`workday_${res.status}`);
    const body = (await res.json()) as { total?: number; jobPostings?: WdPosting[] };
    // Workday only fills in total on the first page.
    if (page === 0) total = typeof body.total === "number" ? body.total : null;
    const batch = body.jobPostings ?? [];
    let fresh = 0;
    for (const p of batch) {
      if (!p.title || !p.externalPath) continue;
      const when = workdayPostedAt(p.postedOn, now());
      if (when.ageDays == null || when.ageDays <= 30) fresh += 1;
      const externalId = (p.bulletFields?.find((f) => /\d/.test(f) && !/\s/.test(f)) ?? p.externalPath).slice(0, 200);
      if (seen.has(externalId)) continue;
      seen.add(externalId);
      const location = p.locationsText ?? null;
      jobs.push({
        company: board.tenant,
        title: p.title,
        // The en-US form is what the careers page and the GitHub lists link to, so the same posting gets the same URL key.
        url: `${origin}/en-US/${board.site}${p.externalPath}`,
        location,
        remote: /remote/i.test(`${p.remoteType ?? ""} ${location ?? ""}`) ? true : location ? false : null,
        postedAt: when.postedAt ? when.postedAt.toISOString() : null,
        externalId,
        descriptionText: "",
        payMin: null,
        payMax: null,
        currency: null,
        experience: hintOf(p.title),
      });
    }
    if (batch.length < WORKDAY_PAGE || fresh === 0) break;
    if (total != null && offset + WORKDAY_PAGE >= total) break;
  }
  return { companyName: null, jobs };
}
