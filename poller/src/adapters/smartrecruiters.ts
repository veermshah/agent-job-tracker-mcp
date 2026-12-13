import type { PoliteFetcher } from "../http";
import { textFromUnknown } from "../text";
import type { ExperienceHint, FetchedJob } from "../types";

type SrJob = {
  id?: string;
  name?: string;
  releasedDate?: string;
  company?: { name?: string };
  location?: { fullLocation?: string; remote?: boolean };
  visibility?: string;
  experienceLevel?: { id?: string };
  postingUrl?: string;
  jobAd?: unknown;
};

function hintOf(id: string | undefined): ExperienceHint {
  if (!id) return null;
  if (/intern/i.test(id)) return "intern";
  if (/entry|associate/i.test(id)) return "entry";
  if (/senior|director|executive/i.test(id)) return "senior";
  return null;
}

export async function fetchSmartRecruiters(slug: string, http: PoliteFetcher, opts: { details: boolean }): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const listed: SrJob[] = [];
  let companyName: string | null = null;
  for (let offset = 0; offset < 2_000; offset += 100) {
    const res = await http.get(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings?limit=100&offset=${offset}`);
    if (res.status === 404 && offset === 0) return { companyName: null, jobs: [] };
    if (!res.ok) throw new Error(`smartrecruiters_${res.status}`);
    const body = (await res.json()) as { totalFound?: number; content?: SrJob[] };
    const batch = body.content ?? [];
    companyName ??= batch.find((job) => job.company?.name)?.company?.name ?? null;
    listed.push(...batch);
    if (!batch.length || listed.length >= (body.totalFound ?? listed.length)) break;
  }
  const jobs: FetchedJob[] = [];
  let detailsLeft = opts.details ? 40 : 0;
  for (const job of listed) {
    if (!job.id || !job.name || (job.visibility && job.visibility !== "PUBLIC")) continue;
    let descriptionText = "";
    if (detailsLeft > 0) {
      detailsLeft -= 1;
      const detail = await http.get(`https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(slug)}/postings/${encodeURIComponent(job.id)}`);
      if (detail.ok) {
        const full = (await detail.json()) as SrJob;
        descriptionText = textFromUnknown(full.jobAd);
        companyName ??= full.company?.name ?? null;
        job.postingUrl ??= full.postingUrl;
      }
    }
    const location = job.location?.fullLocation ?? null;
    jobs.push({
      company: companyName ?? slug,
      title: job.name,
      url: job.postingUrl ?? `https://jobs.smartrecruiters.com/${slug}/${job.id}`,
      location,
      remote: job.location?.remote ?? (location ? /\bremote\b/i.test(location) : null),
      postedAt: job.releasedDate ?? null,
      externalId: job.id,
      descriptionText,
      payMin: null,
      payMax: null,
      currency: null,
      experience: hintOf(job.experienceLevel?.id),
    });
  }
  return { companyName, jobs };
}
