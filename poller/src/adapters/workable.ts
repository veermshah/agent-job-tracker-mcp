import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { FetchedJob } from "../types";

type WorkableJob = {
  shortcode?: string;
  title?: string;
  remote?: boolean;
  location?: { city?: string; region?: string; country?: string };
  state?: string;
  isInternal?: boolean;
  published?: string;
  workplace?: string;
  description?: string;
  requirements?: string;
  benefits?: string;
};

function locationOf(job: WorkableJob): string | null {
  const parts = [job.location?.city, job.location?.region, job.location?.country].map((part) => part?.trim()).filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

export async function fetchWorkable(slug: string, http: PoliteFetcher, opts: { details: boolean }): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const account = await http.get(`https://apply.workable.com/api/v1/accounts/${encodeURIComponent(slug)}`);
  if (account.status === 404) return { companyName: null, jobs: [] };
  if (!account.ok) throw new Error(`workable_${account.status}`);
  const companyName = ((await account.json()) as { name?: string }).name ?? null;
  const listed: WorkableJob[] = [];
  let token: string | undefined;
  for (let page = 0; page < 20; page++) {
    const body: Record<string, unknown> = { query: "", location: [], department: [], worktype: [], remote: [] };
    if (token) body.token = token;
    const res = await http.post(`https://apply.workable.com/api/v3/accounts/${encodeURIComponent(slug)}/jobs`, body);
    if (!res.ok) throw new Error(`workable_${res.status}`);
    const json = (await res.json()) as { results?: WorkableJob[]; nextPage?: string };
    listed.push(...(json.results ?? []));
    if (!json.nextPage) break;
    token = json.nextPage;
  }
  const jobs: FetchedJob[] = [];
  let detailsLeft = opts.details ? 40 : 0;
  for (const job of listed) {
    if (!job.shortcode || !job.title || job.isInternal || (job.state && job.state !== "published")) continue;
    let full = job;
    if (detailsLeft > 0 && !job.description) {
      detailsLeft -= 1;
      const detail = await http.get(`https://apply.workable.com/api/v2/accounts/${encodeURIComponent(slug)}/jobs/${encodeURIComponent(job.shortcode)}`);
      if (detail.ok) full = { ...job, ...((await detail.json()) as WorkableJob) };
    }
    const title = full.title ?? job.title;
    const shortcode = full.shortcode ?? job.shortcode;
    if (!title || !shortcode) continue;
    const location = locationOf(full);
    jobs.push({
      company: companyName ?? slug,
      title,
      url: `https://apply.workable.com/${slug}/j/${shortcode}`,
      location,
      remote: full.remote ?? (full.workplace === "remote" ? true : full.workplace ? false : null),
      postedAt: full.published ?? null,
      externalId: shortcode,
      descriptionText: stripHtml([full.description, full.requirements, full.benefits].filter(Boolean).join("\n")),
      payMin: null,
      payMax: null,
      currency: null,
      experience: null,
    });
  }
  return { companyName, jobs };
}
