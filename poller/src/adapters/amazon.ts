import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { FetchedJob } from "../types";

/**
 * amazon.jobs runs its own careers system and serves its search as JSON: GET /en/search.json, 100 rows a page,
 * `sort=recent` for newest first. Rows carry the description and qualifications, which hold the US pay line.
 * Only the newest AMAZON_PAGES pages are read: at 15 to 30 minutes between polls that is far more than Amazon posts.
 */
export const AMAZON_ORIGIN = "https://www.amazon.jobs";
export const AMAZON_PAGES = 5;

type AmazonJob = {
  id_icims?: string | number;
  id?: string;
  title?: string;
  job_path?: string;
  location?: string;
  normalized_location?: string;
  country_code?: string;
  posted_date?: string;
  description?: string;
  basic_qualifications?: string;
  preferred_qualifications?: string;
  company_name?: string;
};

export async function fetchAmazon(_slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < AMAZON_PAGES; page += 1) {
    const res = await http.get(`${AMAZON_ORIGIN}/en/search.json?offset=${page * 100}&result_limit=100&sort=recent&base_query=`);
    if (!res.ok) throw new Error(`amazon_${res.status}`);
    const body = (await res.json()) as { jobs?: AmazonJob[] | null; error?: string };
    if (body.error && page === 0) throw new Error("amazon_502");
    const batch = body.jobs ?? [];
    for (const j of batch) {
      const id = j.id_icims != null ? String(j.id_icims) : j.id;
      if (!id || !j.title || seen.has(id)) continue;
      seen.add(id);
      const location = j.normalized_location ?? j.location ?? null;
      jobs.push({
        company: j.company_name || "Amazon",
        title: j.title,
        url: `${AMAZON_ORIGIN}${j.job_path ?? `/en/jobs/${id}`}`,
        location,
        remote: location ? /\bvirtual\b|\bremote\b/i.test(location) : null,
        postedAt: j.posted_date ?? null,
        externalId: id,
        descriptionText: stripHtml([j.description, j.basic_qualifications, j.preferred_qualifications].filter(Boolean).join("\n")),
        payMin: null,
        payMax: null,
        currency: null,
        experience: null,
      });
    }
    if (batch.length < 100) break;
  }
  return { companyName: "Amazon", jobs };
}
