import type { PoliteFetcher } from "../http";
import type { FetchedJob } from "../types";

/**
 * jobs.apple.com searches through POST /api/v1/search, 20 rows a page, `sort: "newest"`. Both `filters` and `format`
 * have to be present: without `format` every page answers 200 with no rows, which looks like "no jobs today", so an
 * empty first page is an error here. The site's CSRF token is fetched first and sent back when the site gives one.
 */
export const APPLE_ORIGIN = "https://jobs.apple.com";
export const APPLE_PAGES = 5;

type Row = {
  id?: string | number;
  positionId?: string | number;
  postingTitle?: string;
  transformedPostingTitle?: string;
  postDateInGMT?: string | number;
  postingDate?: string;
  locations?: Array<{ name?: string; countryName?: string; city?: string; stateProvince?: string }>;
  homeOffice?: boolean;
  jobSummary?: string;
};

export async function fetchApple(_slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  let csrf: string | null = null;
  try {
    const token = await http.get(`${APPLE_ORIGIN}/api/v1/CSRFToken`);
    csrf = token.headers.get("x-apple-csrf-token");
  } catch {
    csrf = null;
  }
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  for (let page = 1; page <= APPLE_PAGES; page += 1) {
    const res = await http.request(`${APPLE_ORIGIN}/api/v1/search`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(csrf ? { "x-apple-csrf-token": csrf } : {}) },
      body: JSON.stringify({ query: "", filters: {}, page, locale: "en-us", sort: "newest", format: { longDate: "MMMM D, YYYY", mediumDate: "MMM D, YYYY" } }),
    });
    if (!res.ok) throw new Error(`apple_${res.status}`);
    const raw = (await res.json()) as { res?: { searchResults?: Row[]; totalRecords?: number }; searchResults?: Row[]; totalRecords?: number };
    const body = raw.res ?? raw;
    const rows = body.searchResults;
    if (!Array.isArray(rows) || (page === 1 && rows.length === 0)) throw new Error("apple_502");
    for (const r of rows) {
      const id = String(r.positionId ?? r.id ?? "").replace(/^PIPE-/, "");
      const title = r.postingTitle;
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);
      const location = (r.locations ?? []).map((l) => [l.name ?? l.city, l.stateProvince, l.countryName].filter(Boolean).join(", ")).filter(Boolean).join("; ") || null;
      const posted = typeof r.postDateInGMT === "number" ? (r.postDateInGMT > 0 ? r.postDateInGMT : null) : (r.postDateInGMT ?? r.postingDate ?? null);
      jobs.push({
        company: "Apple",
        title,
        url: `${APPLE_ORIGIN}/en-us/details/${id}${r.transformedPostingTitle ? `/${r.transformedPostingTitle}` : ""}`,
        location,
        remote: r.homeOffice ?? (location ? /remote/i.test(location) : null),
        postedAt: posted,
        externalId: id,
        descriptionText: r.jobSummary ?? "",
        payMin: null,
        payMax: null,
        currency: null,
        experience: null,
      });
    }
    if (rows.length < 20 || (body.totalRecords != null && page * 20 >= body.totalRecords)) break;
  }
  return { companyName: "Apple", jobs };
}
