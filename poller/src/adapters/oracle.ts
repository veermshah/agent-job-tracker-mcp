import type { PoliteFetcher } from "../http";
import type { FetchedJob } from "../types";

/**
 * Oracle Recruiting Cloud ("Candidate Experience") careers sites, such as JPMorgan Chase's, serve their search from
 * the HCM REST API: GET /hcmRestApi/resources/latest/recruitingCEJobRequisitions with the findReqs finder, newest
 * first, 200 rows a page. Without the expand parameter it returns a count and no rows. A board slug is
 * "{host}|{site}", e.g. "jpmc.fa.oraclecloud.com|CX_1001".
 */
export const ORACLE_PAGE = 200;

type Req = {
  Id?: string | number;
  Title?: string;
  PostedDate?: string;
  PrimaryLocation?: string;
  PrimaryLocationCountry?: string;
  WorkplaceTypeCode?: string;
  WorkplaceType?: string;
  ShortDescriptionStr?: string;
  secondaryLocations?: Array<{ Name?: string }>;
};

export function parseOracleSlug(slug: string): { host: string; site: string } | null {
  const [host, site, ...rest] = slug.split("|");
  if (!host || !site || rest.length || !/^[a-z0-9.-]+\.oraclecloud\.com$/.test(host) || !/^[A-Za-z0-9_-]+$/.test(site)) return null;
  return { host, site };
}

/** https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210 to "jpmc.fa.oraclecloud.com|CX_1001". */
export function oracleSlugFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const site = u.pathname.match(/\/CandidateExperience\/[a-z]{2}(?:-[A-Za-z]{2})?\/sites\/([A-Za-z0-9_-]+)/)?.[1];
  if (!site) return null;
  const slug = `${host}|${site}`;
  return parseOracleSlug(slug) ? slug : null;
}

export async function fetchOracle(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const board = parseOracleSlug(slug);
  if (!board) throw new Error("oracle_400");
  const finder = `findReqs;siteNumber=${board.site},limit=${ORACLE_PAGE},offset=0,sortBy=POSTING_DATES_DESC`;
  const res = await http.get(`https://${board.host}/hcmRestApi/resources/latest/recruitingCEJobRequisitions?onlyData=true&expand=requisitionList.secondaryLocations&finder=${encodeURIComponent(finder)}`);
  if (res.status === 404) throw new Error("oracle_404");
  if (!res.ok) throw new Error(`oracle_${res.status}`);
  const body = (await res.json()) as { items?: Array<{ requisitionList?: Req[] }> };
  const rows = body.items?.[0]?.requisitionList;
  if (!Array.isArray(rows)) throw new Error("oracle_502");
  const jobs: FetchedJob[] = [];
  for (const r of rows) {
    const id = r.Id != null ? String(r.Id) : null;
    if (!id || !r.Title) continue;
    const others = (r.secondaryLocations ?? []).map((l) => l.Name).filter(Boolean);
    const location = [r.PrimaryLocation, ...others].filter(Boolean).join("; ") || null;
    const workplace = `${r.WorkplaceTypeCode ?? ""} ${r.WorkplaceType ?? ""}`;
    jobs.push({
      company: board.host.split(".")[0]!,
      title: r.Title,
      url: `https://${board.host}/hcmUI/CandidateExperience/en/sites/${board.site}/job/${id}`,
      location,
      remote: /remote/i.test(workplace) ? true : workplace.trim() ? false : null,
      postedAt: r.PostedDate ?? null,
      externalId: id,
      descriptionText: r.ShortDescriptionStr ?? "",
      payMin: null,
      payMax: null,
      currency: null,
      experience: null,
    });
  }
  return { companyName: null, jobs };
}
