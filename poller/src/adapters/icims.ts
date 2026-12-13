import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { ExperienceHint, FetchedJob } from "../types";

const MAX_PAGES = 20;

function hintOf(value: string | null): ExperienceHint {
  if (!value) return null;
  if (/intern/i.test(value)) return "intern";
  if (/entry|associate|new\s*grad|junior/i.test(value)) return "entry";
  if (/senior|director|executive|principal|lead/i.test(value)) return "senior";
  return null;
}

function parseCompanyName(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m?.[1]) return null;
  const raw = stripHtml(m[1]).trim();
  const atMatch = raw.match(/(?:Job Listings|Careers|Jobs)\s+at\s+(.+)$/i);
  if (atMatch?.[1]) return atMatch[1].trim();
  const stripped = raw.replace(/\s*[-|–]\s*(?:Careers|Jobs|Job Listings).*$/i, "").trim();
  return stripped || null;
}

function canonicalJobUrl(href: string, host: string): string {
  const resolved = href.startsWith("http") ? href : `https://${host}${href.startsWith("/") ? "" : "/"}${href}`;
  try {
    const u = new URL(resolved);
    u.searchParams.delete("in_iframe");
    u.searchParams.delete("ss");
    return u.toString();
  } catch {
    return resolved;
  }
}

function parseLocation(card: string): string | null {
  const headerLoc = card.match(/Job\s+Locations?<\/span>[\s\S]*?<dd[^>]*class="[^"]*iCIMS_JobHeaderData[^"]*"[^>]*>([\s\S]*?)<\/dd>/i);
  if (headerLoc?.[1]) {
    const clean = stripHtml(headerLoc[1]).trim();
    if (clean) return clean;
  }
  const inlineLoc = card.match(/Job\s+Locations?<\/span>\s*<span[^>]*>([\s\S]*?)<\/span>/i);
  if (inlineLoc?.[1]) {
    const clean = stripHtml(inlineLoc[1]).trim();
    if (clean) return clean;
  }
  return null;
}

function parseHeaderField(card: string, label: string): string | null {
  const re = new RegExp(`<dt[^>]*>\\s*${label}\\s*</dt>\\s*<dd[^>]*>([\\s\\S]*?)</dd>`, "i");
  const m = card.match(re);
  if (!m?.[1]) return null;
  const clean = stripHtml(m[1]).trim();
  return clean || null;
}

function parseCard(card: string, host: string, companyName: string): FetchedJob | null {
  const linkMatch =
    card.match(/<a\b[^>]*href="([^"]*\/jobs\/(\d+)\/[^"]*)"[^>]*>([\s\S]*?)<\/a>/i) ??
    card.match(/<a\b[^>]*href='([^']*\/jobs\/(\d+)\/[^']*)'[^>]*>([\s\S]*?)<\/a>/i);
  if (!linkMatch?.[1] || !linkMatch[2]) return null;
  const href = linkMatch[1].replace(/&amp;/g, "&");
  const externalId = linkMatch[2];
  const headingMatch = linkMatch[3]?.match(/<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i);
  const title = stripHtml(headingMatch?.[1] ?? linkMatch[3] ?? "").replace(/^Title\s+/i, "").trim();
  if (!title) return null;

  const descMatch = card.match(/<div[^>]*class="[^"]*\bdescription\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
  const descriptionText = descMatch?.[1] ? stripHtml(descMatch[1]) : "";
  const postedMatch = card.match(/Posted Date<\/span>\s*<span[^>]*title="([^"]+)"/i);
  const location = parseLocation(card);
  const experience = hintOf(parseHeaderField(card, "Experience Level"));

  return {
    company: companyName,
    title,
    url: canonicalJobUrl(href, host),
    location,
    remote: location ? /\bremote\b/i.test(location) : null,
    postedAt: postedMatch?.[1] ?? null,
    externalId,
    descriptionText,
    payMin: null,
    payMax: null,
    currency: null,
    experience,
  };
}

export async function fetchIcims(slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const host = slug.includes(".") ? slug : `${slug}.icims.com`;
  let companyName: string | null = null;
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();

  for (let page = 0; page < MAX_PAGES; page += 1) {
    const res = await http.get(`https://${host}/jobs/search?pr=${page}&ss=1&in_iframe=1`, { headers: { accept: "text/html" } });
    if (res.status === 404 && page === 0) return { companyName: null, jobs: [] };
    if (!res.ok) throw new Error(`icims_${res.status}`);
    const html = await res.text();
    if (!html.includes("iCIMS_JobCardItem") && !html.includes("iCIMS_JobsTable")) {
      if (page === 0) return { companyName: null, jobs: [] };
      break;
    }
    companyName ??= parseCompanyName(html);
    const cards = html.match(/<li[^>]*class="[^"]*iCIMS_JobCardItem[^"]*"[^>]*>[\s\S]*?<\/li>/gi) ?? [];
    let added = 0;
    for (const card of cards) {
      const job = parseCard(card, host, companyName ?? slug);
      if (!job || seen.has(job.externalId)) continue;
      seen.add(job.externalId);
      jobs.push(job);
      added += 1;
    }
    if (added === 0 || !new RegExp(`[?&]pr=${page + 1}(?:[&#"']|$)`).test(html)) break;
  }

  return { companyName, jobs };
}
