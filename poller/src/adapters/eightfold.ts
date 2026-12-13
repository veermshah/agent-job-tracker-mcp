import type { PoliteFetcher } from "../http";
import type { FetchedJob } from "../types";

/**
 * Eightfold careers sites (Microsoft, Qualcomm, Eaton, PayPal and others) answer GET /api/pcsx/search?domain=..., ten
 * rows a page. Tenants not yet moved to PCSX answer 403 there and serve the older /api/apply/v2/jobs instead.
 * A board slug is "{host}|{domain}", e.g. "apply.careers.microsoft.com|microsoft.com".
 */
export const EIGHTFOLD_PAGES = 6;

type Position = {
  id?: string | number;
  name?: string;
  locations?: string[];
  location?: string;
  postedTs?: number;
  t_create?: number;
  t_update?: number;
  positionUrl?: string;
  canonicalPositionUrl?: string;
  workLocationOption?: string;
  displayJobId?: string;
  atsJobId?: string;
};

export function parseEightfoldSlug(slug: string): { host: string; domain: string } | null {
  const [host, domain, ...rest] = slug.split("|");
  if (!host || !domain || rest.length) return null;
  if (!/^[a-z0-9.-]+$/.test(host) || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain)) return null;
  if (!host.endsWith(".eightfold.ai") && host !== "apply.careers.microsoft.com") return null;
  return { host, domain };
}

/** https://acme.eightfold.ai/careers/job/123?domain=acme.com to "acme.eightfold.ai|acme.com". */
export function eightfoldSlugFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (host === "apply.careers.microsoft.com") return "apply.careers.microsoft.com|microsoft.com";
  const tenant = host.match(/^([a-z0-9-]+)\.eightfold\.ai$/)?.[1];
  if (!tenant || tenant === "app" || tenant === "www") return null;
  const domain = (u.searchParams.get("domain") ?? `${tenant}.com`).toLowerCase();
  return parseEightfoldSlug(`${host}|${domain}`) ? `${host}|${domain}` : null;
}

function toJob(p: Position, host: string, company: string): FetchedJob | null {
  const id = p.id != null ? String(p.id) : null;
  if (!id || !p.name) return null;
  const location = p.locations?.length ? p.locations.join("; ") : (p.location ?? null);
  const posted = p.postedTs ?? p.t_create ?? null;
  const path = p.positionUrl ?? p.canonicalPositionUrl ?? `/careers/job/${id}`;
  return {
    company,
    title: p.name,
    url: path.startsWith("http") ? path : `https://${host}${path.startsWith("/") ? "" : "/"}${path}`,
    location,
    remote: p.workLocationOption ? /remote/i.test(p.workLocationOption) : location ? /\bremote\b/i.test(location) : null,
    postedAt: posted,
    externalId: id,
    descriptionText: "",
    payMin: null,
    payMax: null,
    currency: null,
    experience: null,
  };
}

export async function fetchEightfold(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const board = parseEightfoldSlug(slug);
  if (!board) throw new Error("eightfold_400");
  const company = board.domain.split(".")[0]!;
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  const add = (rows: Position[]) => {
    for (const p of rows) {
      const job = toJob(p, board.host, company);
      if (job && !seen.has(job.externalId)) {
        seen.add(job.externalId);
        jobs.push(job);
      }
    }
  };
  // Newest first; ten rows a page is fixed by the API.
  for (let page = 0; page < EIGHTFOLD_PAGES; page += 1) {
    const res = await http.get(`https://${board.host}/api/pcsx/search?domain=${encodeURIComponent(board.domain)}&query=&location=&start=${page * 10}`);
    if (res.status === 403 && page === 0) return fetchEightfoldV2(board, http, add, jobs);
    if (res.status === 404 && page === 0) throw new Error("eightfold_404");
    if (!res.ok) throw new Error(`eightfold_${res.status}`);
    const body = (await res.json()) as { data?: { positions?: Position[]; count?: number } };
    const rows = body.data?.positions;
    if (!Array.isArray(rows)) throw new Error("eightfold_502");
    add(rows);
    if (rows.length < 10 || (body.data?.count != null && (page + 1) * 10 >= body.data.count)) break;
  }
  return { companyName: null, jobs };
}

async function fetchEightfoldV2(board: { host: string; domain: string }, http: PoliteFetcher, add: (rows: Position[]) => void, jobs: FetchedJob[]) {
  for (let page = 0; page < EIGHTFOLD_PAGES; page += 1) {
    const res = await http.get(`https://${board.host}/api/apply/v2/jobs?domain=${encodeURIComponent(board.domain)}&start=${page * 10}&num=10&sort_by=relevance`);
    if (!res.ok) throw new Error(`eightfold_${res.status}`);
    const body = (await res.json()) as { positions?: Position[]; count?: number };
    const rows = body.positions ?? [];
    add(rows);
    if (rows.length < 10) break;
  }
  return { companyName: null, jobs };
}
