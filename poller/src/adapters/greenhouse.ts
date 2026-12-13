import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { FetchedJob } from "../types";

type GhJob = {
  id?: number | string;
  title?: string;
  absolute_url?: string;
  location?: { name?: string };
  content?: string;
  first_published?: string;
  company_name?: string;
};

export async function fetchGreenhouse(slug: string, http: PoliteFetcher, opts: { content: boolean }): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const res = await http.get(`https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(slug)}/jobs${opts.content ? "?content=true" : ""}`);
  if (res.status === 404) return { companyName: null, jobs: [] };
  if (!res.ok) throw new Error(`greenhouse_${res.status}`);
  const body = (await res.json()) as { jobs?: GhJob[] };
  const jobs = body.jobs ?? [];
  const companyName = jobs.find((job) => job.company_name)?.company_name ?? null;
  return {
    companyName,
    jobs: jobs.flatMap((job) => {
      if (job.id == null || !job.title || !job.absolute_url) return [];
      return [
        {
          company: companyName ?? slug,
          title: job.title,
          url: job.absolute_url,
          location: job.location?.name ?? null,
          remote: job.location?.name ? /\bremote\b/i.test(job.location.name) : null,
          postedAt: job.first_published ?? null,
          externalId: String(job.id),
          descriptionText: job.content ? stripHtml(job.content) : "",
          payMin: null,
          payMax: null,
          currency: null,
          experience: null,
        },
      ];
    }),
  };
}
