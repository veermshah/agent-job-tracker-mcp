import type { PoliteFetcher } from "../http";
import type { ExperienceHint, FetchedJob } from "../types";

/**
 * Y Combinator's job board (ycombinator.com/jobs, the public face of Work at a Startup).
 * There is no JSON API: each page is server-rendered with its data in the `data-page`
 * attribute of the root element (Inertia). A company's own page, /companies/<slug>/jobs,
 * lists every open role it has, with salary range and minimum experience.
 */

export const YC_ORIGIN = "https://www.ycombinator.com";

export type YcPosting = {
  id?: number | string;
  title?: string;
  url?: string;
  location?: string | null;
  type?: string | null;
  role?: string | null;
  salaryRange?: string | null;
  minExperience?: string | null;
  companyName?: string | null;
  companyUrl?: string | null;
  createdAt?: string | null;
};

type YcPage = { component?: string; props?: { company?: { name?: string; slug?: string }; jobPostings?: YcPosting[] } };

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|quot|amp|lt|gt|apos|#39);/gi, (_, code: string) => {
    const c = code.toLowerCase();
    if (c === "quot") return '"';
    if (c === "amp") return "&";
    if (c === "lt") return "<";
    if (c === "gt") return ">";
    if (c === "apos" || c === "#39") return "'";
    const n = c.startsWith("#x") ? parseInt(c.slice(2), 16) : Number(c.slice(1));
    return Number.isFinite(n) ? String.fromCodePoint(n) : "";
  });
}

/** The Inertia page object embedded in a ycombinator.com page, or null when there is none. */
export function parseYcPage(html: string): YcPage | null {
  const match = html.match(/data-page="([^"]*)"/);
  if (!match?.[1]) return null;
  try {
    return JSON.parse(decodeEntities(match[1])) as YcPage;
  } catch {
    return null;
  }
}

/** "Any (new grads ok)" is entry level. Three or more years is senior. One or two years is left to the title. */
export function ycExperience(minExperience: string | null | undefined): ExperienceHint {
  if (!minExperience) return null;
  if (/new grads?|any/i.test(minExperience)) return "entry";
  const years = Number(minExperience.match(/(\d+)\s*\+?\s*years?/i)?.[1]);
  if (Number.isFinite(years) && years >= 3) return "senior";
  return null;
}

/**
 * YC shows age as "25 days" or "4 months". Only hours and days are precise enough to keep, and
 * they are rounded to the day so the stored hash does not change on every poll.
 */
export function ycPostedAt(createdAt: string | null | undefined, now: Date): string | null {
  const m = createdAt?.match(/(\d+|an?|about an?)\s*(hours?|days?)\b/i);
  if (!m) return null;
  const n = /^\d+$/.test(m[1]!) ? Number(m[1]) : 1;
  const days = /^hour/i.test(m[2]!) ? n / 24 : n;
  return new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10);
}

/** Company slugs linked from a YC listing page (role, location or landing page). */
export function ycCompanySlugs(html: string): string[] {
  const page = parseYcPage(html);
  const slugs = new Set<string>();
  for (const job of page?.props?.jobPostings ?? []) {
    const m = (job.companyUrl ?? job.url ?? "").match(/^\/companies\/([a-z0-9_-]+)/i);
    if (m?.[1]) slugs.add(m[1].toLowerCase());
  }
  return [...slugs];
}

export function ycJobs(page: YcPage, slug: string, now: Date): FetchedJob[] {
  const jobs: FetchedJob[] = [];
  for (const job of page.props?.jobPostings ?? []) {
    if (job.id == null || !job.title || !job.url) continue;
    // Contract, part-time and intern roles are out of scope.
    if (job.type && !/full[\s-]?time/i.test(job.type)) continue;
    const location = job.location?.trim() || null;
    jobs.push({
      company: job.companyName || slug,
      title: job.title,
      url: job.url.startsWith("http") ? job.url : `${YC_ORIGIN}${job.url}`,
      location,
      remote: location ? /\bremote\b/i.test(location) : null,
      postedAt: ycPostedAt(job.createdAt, now),
      externalId: String(job.id),
      // Only the salary range: mergePay reads it, and nothing else from YC is a description.
      descriptionText: job.salaryRange ?? "",
      payMin: null,
      payMax: null,
      currency: null,
      experience: ycExperience(job.minExperience),
    });
  }
  return jobs;
}

export async function fetchYc(slug: string, http: PoliteFetcher, now: () => Date = () => new Date()): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const res = await http.get(`${YC_ORIGIN}/companies/${encodeURIComponent(slug)}/jobs`, { headers: { accept: "text/html" } });
  if (!res.ok) throw new Error(`yc_${res.status}`);
  const page = parseYcPage(await res.text());
  if (!page) throw new Error("yc_unparsed_422");
  return { companyName: page.props?.company?.name ?? null, jobs: ycJobs(page, slug, now()) };
}
