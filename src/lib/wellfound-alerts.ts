import { normalizeCompany, normalizeTitle } from "@/lib/normalize";
import type { Db } from "@/db/client";
import { classifyNewGrad } from "../../poller/src/classify";
import { safeJobUrl } from "../../poller/src/dedupe";
import { rawHash } from "../../poller/src/hash";
import { syncBoardPostings, upsertListSource } from "../../poller/src/store";
import type { ExperienceHint, NormalizedPosting } from "../../poller/src/types";

/**
 * Wellfound's job-match emails ("New jobs: ... and 6 more jobs") as a posting source. Wellfound blocks automated
 * access to its site, so the tracker reads only the alerts Wellfound already mails the owner, read-only. Each job
 * becomes a posting (title, company, location, pay, link). Nothing else from the email is stored.
 */

export const WELLFOUND_ALERT_QUERY = 'from:(hi.wellfound.com) subject:("New jobs")';
export const WELLFOUND_SOURCE = "wellfound";
const BOARD_SLUG = "wellfound-alerts";

const SLUG_LINK = /<?(https:\/\/wellfound\.com\/jobs\?job_listing_slug=((\d+)-[a-z0-9-]*))>?/i;
const COMPANY_LINE = /^(.+?)\s+\/\s+[\d,]+(?:\s*-\s*[\d,]+|\+)?\s+Employees\b/i;

export type WellfoundJob = {
  title: string;
  company: string;
  location: string | null;
  payMin: number | null;
  payMax: number | null;
  experience: ExperienceHint;
  fullTime: boolean;
  id: string;
  url: string;
};

function paragraphs(text: string): string[] {
  return text
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.replace(/\s*\r?\n\s*/g, " ").trim())
    .filter(Boolean);
}

/** "$98–139k" or "$120k – $200k" to annual dollars. */
export function wellfoundPay(raw: string): { min: number | null; max: number | null } {
  const m = raw.match(/\$\s*(\d+(?:\.\d+)?)\s*k?\s*[–—-]\s*\$?\s*(\d+(?:\.\d+)?)\s*k\b/i);
  if (m) return { min: Math.round(Number(m[1]) * 1000), max: Math.round(Number(m[2]) * 1000) };
  const one = raw.match(/\$\s*(\d+(?:\.\d+)?)\s*k\b/i);
  if (one) return { min: Math.round(Number(one[1]) * 1000), max: null };
  return { min: null, max: null };
}

/** "0 years of exp" is entry level, 3 or more is senior, anything else is left to the title. */
export function wellfoundExperience(raw: string | undefined): ExperienceHint {
  const n = Number(raw?.match(/(\d+)\s*\+?\s*years?/i)?.[1]);
  if (!Number.isFinite(n)) return null;
  if (n === 0) return "entry";
  return n >= 3 ? "senior" : null;
}

/**
 * Parse the plain-text body of a Wellfound alert. Each job is a title paragraph, a "Company / N Employees"
 * paragraph, a "pay | locations | experience | type" paragraph, a blurb, then "Learn More" and its link.
 * Promoted jobs link through a click tracker with no job id; they are skipped.
 */
export function parseWellfoundAlert(text: string): WellfoundJob[] {
  const jobs: WellfoundJob[] = [];
  let block: string[] = [];
  for (const para of paragraphs(text)) {
    if (!/^Learn More\b/i.test(para)) {
      block.push(para);
      continue;
    }
    const current = block;
    block = [];
    const link = para.match(SLUG_LINK);
    const companyAt = current.findIndex((p) => COMPANY_LINE.test(p));
    if (!link || companyAt < 1) continue;
    const title = current[companyAt - 1]!.trim();
    const company = current[companyAt]!.match(COMPANY_LINE)![1]!.trim();
    const meta = (current[companyAt + 1] ?? "").split("|").map((s) => s.trim());
    const pay = wellfoundPay(meta[0] ?? "");
    const location = meta[1] || null;
    jobs.push({
      title,
      company,
      location,
      payMin: pay.min,
      payMax: pay.max,
      experience: wellfoundExperience(meta.find((m) => /years? of exp/i.test(m))),
      fullTime: meta.some((m) => /^full[\s-]?time$/i.test(m)),
      id: link[3]!,
      url: `https://wellfound.com/jobs/${link[2]!.toLowerCase()}`,
    });
  }
  return jobs;
}

export function wellfoundPostings(jobs: WellfoundJob[]): NormalizedPosting[] {
  const out: NormalizedPosting[] = [];
  for (const job of jobs) {
    if (!job.fullTime) continue;
    const urlKey = safeJobUrl(job.url);
    if (!urlKey) continue;
    const verdict = classifyNewGrad(job.title, "", job.experience);
    out.push({
      company: job.company,
      companyNormalized: normalizeCompany(job.company) || job.company.toLowerCase(),
      title: job.title,
      titleNormalized: normalizeTitle(job.title),
      url: job.url,
      urlKey,
      location: job.location,
      remote: job.location ? /\bremote\b/i.test(job.location) : null,
      // The alert says when Wellfound matched it, not when it was posted.
      postedAt: null,
      payMin: job.payMin,
      payMax: job.payMax,
      currency: job.payMin != null || job.payMax != null ? "USD" : null,
      payUnknown: job.payMin == null && job.payMax == null,
      source: WELLFOUND_SOURCE,
      boardSlug: BOARD_SLUG,
      externalId: job.id,
      rawHash: rawHash({ id: job.id, title: job.title, location: job.location, payMin: job.payMin, payMax: job.payMax }),
      isNewGrad: verdict.match,
      newGradReason: verdict.reason,
    });
  }
  return out;
}

/** Store the jobs from one alert. Idempotent: postings are keyed by Wellfound's job id and URL. */
export async function saveWellfoundAlert(db: Db, text: string, now: Date): Promise<{ jobs: number; inserted: number }> {
  const rows = wellfoundPostings(parseWellfoundAlert(text));
  if (!rows.length) return { jobs: 0, inserted: 0 };
  const companyId = await upsertListSource(db, BOARD_SLUG, "Wellfound alerts", now);
  const synced = await syncBoardPostings(db, companyId, { source: WELLFOUND_SOURCE, boardSlug: BOARD_SLUG }, rows, now);
  return { jobs: rows.length, inserted: synced.filter((r) => r.change === "inserted").length };
}
