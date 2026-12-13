import { normalizeCompany, normalizeTitle } from "@/lib/normalize";
import { classifyNewGrad } from "./classify";
import { safeJobUrl } from "./dedupe";
import { rawHash } from "./hash";
import { mergePay } from "./pay";
import type { Ats, FetchedJob, NormalizedPosting } from "./types";

export function parsePostedAt(value: string | number | null | undefined): Date | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function toNormalized(job: FetchedJob, ats: Ats, slug: string, companyName: string): NormalizedPosting | null {
  const urlKey = safeJobUrl(job.url);
  if (!urlKey || !job.externalId || !job.title) return null;
  const company = companyName || job.company || slug;
  const pay = mergePay({ min: job.payMin, max: job.payMax, currency: job.currency }, job.descriptionText);
  const verdict = classifyNewGrad(job.title, job.descriptionText, job.experience);
  return {
    company,
    companyNormalized: normalizeCompany(company) || company.toLowerCase(),
    title: job.title,
    titleNormalized: normalizeTitle(job.title),
    url: job.url,
    urlKey,
    location: job.location,
    remote: job.remote,
    postedAt: parsePostedAt(job.postedAt),
    payMin: pay.min,
    payMax: pay.max,
    currency: pay.currency,
    payUnknown: pay.min == null && pay.max == null,
    source: ats,
    boardSlug: slug,
    externalId: job.externalId,
    rawHash: rawHash({
      id: job.externalId,
      title: job.title,
      location: job.location,
      url: urlKey,
      postedAt: job.postedAt,
      payMin: pay.min,
      payMax: pay.max,
      description: job.descriptionText.slice(0, 20_000),
    }),
    isNewGrad: verdict.match,
    newGradReason: verdict.reason,
  };
}
