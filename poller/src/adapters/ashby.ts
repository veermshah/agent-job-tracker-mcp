import type { PoliteFetcher } from "../http";
import { payFromAshby } from "../pay";
import type { FetchedJob } from "../types";

type AshbyJob = {
  id?: string;
  title?: string;
  location?: string;
  isListed?: boolean;
  isRemote?: boolean;
  publishedAt?: string;
  jobUrl?: string;
  descriptionPlain?: string;
  compensation?: { summaryComponents?: Array<{ compensationType?: string; interval?: string; currencyCode?: string; minValue?: number | null; maxValue?: number | null }> };
};

export async function fetchAshby(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const res = await http.get(`https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(slug)}?includeCompensation=true`);
  if (res.status === 404) return { companyName: null, jobs: [] };
  if (!res.ok) throw new Error(`ashby_${res.status}`);
  const body = (await res.json()) as { jobs?: AshbyJob[] };
  const jobs: FetchedJob[] = [];
  for (const job of body.jobs ?? []) {
    if (!job.id || !job.title || job.isListed === false) continue;
    const pay = payFromAshby(job.compensation);
    jobs.push({
      company: slug,
      title: job.title,
      url: job.jobUrl ?? `https://jobs.ashbyhq.com/${slug}/${job.id}`,
      location: job.location ?? null,
      remote: job.isRemote ?? (job.location ? /\bremote\b/i.test(job.location) : null),
      postedAt: job.publishedAt ?? null,
      externalId: job.id,
      descriptionText: job.descriptionPlain ?? "",
      payMin: pay.min,
      payMax: pay.max,
      currency: pay.currency,
      experience: null,
    });
  }
  return { companyName: null, jobs };
}
