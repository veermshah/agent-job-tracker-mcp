import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { ExperienceHint, FetchedJob } from "../types";

type RecruiteeSalary = {
  min?: string | number | null;
  max?: string | number | null;
  currency?: string | null;
  period?: string | null;
};

type RecruiteeOffer = {
  id?: number | string;
  slug?: string;
  title?: string;
  company_name?: string;
  location?: string | null;
  city?: string | null;
  state_name?: string | null;
  country?: string | null;
  remote?: boolean | null;
  careers_url?: string | null;
  published_at?: string | null;
  created_at?: string | null;
  status?: string | null;
  experience_code?: string | null;
  description?: string | null;
  requirements?: string | null;
  salary?: RecruiteeSalary | null;
};

function hintOf(code: string | null | undefined): ExperienceHint {
  if (!code) return null;
  if (/intern|student/i.test(code)) return "intern";
  if (/entry|junior|graduate/i.test(code)) return "entry";
  if (/senior|executive|director/i.test(code)) return "senior";
  return null;
}

function toNumber(v: string | number | null | undefined): number | null {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).replace(/,/g, ""));
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function parseSalary(salary: RecruiteeSalary | null | undefined): { payMin: number | null; payMax: number | null; currency: string | null } {
  if (!salary) return { payMin: null, payMax: null, currency: null };
  const period = (salary.period ?? "yearly").toLowerCase();
  if (period && !/year|annual/.test(period)) return { payMin: null, payMax: null, currency: null };
  const payMin = toNumber(salary.min);
  const payMax = toNumber(salary.max);
  if (payMin == null && payMax == null) return { payMin: null, payMax: null, currency: null };
  return { payMin, payMax, currency: salary.currency ? salary.currency.toUpperCase() : null };
}

export async function fetchRecruitee(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const res = await http.get(`https://${encodeURIComponent(slug)}.recruitee.com/api/offers`);
  if (res.status === 404) return { companyName: null, jobs: [] };
  if (!res.ok) throw new Error(`recruitee_${res.status}`);
  const body = (await res.json()) as { offers?: RecruiteeOffer[] };
  const offers = body.offers ?? [];
  const companyName = offers.find((o) => o.company_name)?.company_name ?? null;
  const jobs: FetchedJob[] = [];

  for (const offer of offers) {
    if (offer.id == null || !offer.title) continue;
    if (offer.status && offer.status !== "published") continue;
    const location =
      offer.location?.trim() ||
      [offer.city, offer.state_name, offer.country].filter(Boolean).join(", ") ||
      null;
    const url = offer.careers_url || (offer.slug ? `https://${slug}.recruitee.com/o/${offer.slug}` : null);
    if (!url) continue;
    const { payMin, payMax, currency } = parseSalary(offer.salary);
    const descriptionText = [offer.description, offer.requirements].filter((s): s is string => Boolean(s)).map(stripHtml).join("\n");

    jobs.push({
      company: offer.company_name ?? companyName ?? slug,
      title: offer.title,
      url,
      location,
      remote: typeof offer.remote === "boolean" ? offer.remote : location ? /\bremote\b/i.test(location) : null,
      postedAt: offer.published_at ?? offer.created_at ?? null,
      externalId: String(offer.id),
      descriptionText,
      payMin,
      payMax,
      currency,
      experience: hintOf(offer.experience_code),
    });
  }

  return { companyName, jobs };
}
