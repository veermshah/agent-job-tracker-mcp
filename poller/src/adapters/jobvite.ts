import type { PoliteFetcher } from "../http";
import { stripHtml } from "../text";
import type { FetchedJob } from "../types";

function parseCompanyName(html: string): string | null {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m?.[1]) return null;
  const raw = stripHtml(m[1]).trim();
  if (/jobvite/i.test(raw) && /support|faq/i.test(raw)) return null;
  const cleaned = raw.replace(/\s*[-|–]?\s*(?:Careers|Jobs|Open Positions|Job Board)\s*$/i, "").trim();
  return cleaned || null;
}

function parseDetailDescription(html: string): string {
  const m = html.match(
    /<div[^>]*class="[^"]*jv-job-detail-description[^"]*"[^>]*>([\s\S]*?)(?:<\/section>|<div[^>]*class="[^"]*jv-job-detail-bottom|<\/body>|$)/i,
  );
  return m?.[1] ? stripHtml(m[1]) : "";
}

export async function fetchJobvite(slug: string, http: PoliteFetcher, opts: { details: boolean }): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const res = await http.get(`https://jobs.jobvite.com/${encodeURIComponent(slug)}/jobs`, { headers: { accept: "text/html" } });
  if (res.status === 404) return { companyName: null, jobs: [] };
  if (!res.ok) throw new Error(`jobvite_${res.status}`);
  const html = await res.text();
  if (!html.includes("jv-job-list")) return { companyName: null, jobs: [] };

  const companyName = parseCompanyName(html);
  const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  let detailsLeft = opts.details ? 40 : 0;

  for (const row of rows) {
    if (!row.includes("jv-job-list-name")) continue;
    const linkMatch = row.match(/<a\b[^>]*href="([^"]*\/job\/([^/?#"]+))"[^>]*>([\s\S]*?)<\/a>/i);
    if (!linkMatch?.[1] || !linkMatch[2]) continue;
    const href = linkMatch[1].replace(/&amp;/g, "&");
    const externalId = linkMatch[2];
    if (seen.has(externalId)) continue;
    seen.add(externalId);

    const title = stripHtml(linkMatch[3] ?? "").trim();
    if (!title) continue;
    const locMatch = row.match(/<td[^>]*class="[^"]*jv-job-list-location[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    const location = locMatch?.[1] ? stripHtml(locMatch[1]).replace(/\s*,\s*/g, ", ").trim() || null : null;
    const url = href.startsWith("http") ? href : `https://jobs.jobvite.com${href.startsWith("/") ? "" : "/"}${href}`;

    let descriptionText = "";
    if (detailsLeft > 0) {
      detailsLeft -= 1;
      const detail = await http.get(url, { headers: { accept: "text/html" } });
      if (detail.ok) descriptionText = parseDetailDescription(await detail.text());
    }

    jobs.push({
      company: companyName ?? slug,
      title,
      url,
      location,
      remote: location ? /\bremote\b/i.test(location) : null,
      postedAt: null,
      externalId,
      descriptionText,
      payMin: null,
      payMax: null,
      currency: null,
      experience: null,
    });
  }

  return { companyName, jobs };
}
