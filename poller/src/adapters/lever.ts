import type { PoliteFetcher } from "../http";
import type { FetchedJob } from "../types";

type LeverJob = {
  id?: string;
  text?: string;
  hostedUrl?: string;
  createdAt?: number;
  descriptionPlain?: string;
  workplaceType?: string;
  categories?: { location?: string; allLocations?: string[] };
};

export async function fetchLever(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const jobs: FetchedJob[] = [];
  for (let skip = 0; skip < 2_000; skip += 100) {
    let res = await http.get(`https://api.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json&limit=100&skip=${skip}`);
    if (res.status === 404 && skip === 0) res = await http.get(`https://api.eu.lever.co/v0/postings/${encodeURIComponent(slug)}?mode=json&limit=100&skip=${skip}`);
    if (res.status === 404 && skip === 0) return { companyName: null, jobs: [] };
    if (!res.ok) throw new Error(`lever_${res.status}`);
    const batch = (await res.json()) as LeverJob[];
    if (!Array.isArray(batch) || !batch.length) break;
    for (const job of batch) {
      if (!job.id || !job.text) continue;
      const location = job.categories?.allLocations?.filter(Boolean).join(" | ") || job.categories?.location || null;
      const workplace = (job.workplaceType ?? "").toLowerCase();
      jobs.push({
        company: slug,
        title: job.text,
        url: job.hostedUrl ?? `https://jobs.lever.co/${slug}/${job.id}`,
        location,
        remote: workplace === "remote" ? true : workplace ? false : location ? /\bremote\b/i.test(location) : null,
        postedAt: job.createdAt ?? null,
        externalId: job.id,
        descriptionText: job.descriptionPlain ?? "",
        payMin: null,
        payMax: null,
        currency: null,
        experience: null,
      });
    }
    if (batch.length < 100) break;
  }
  return { companyName: null, jobs };
}
