import { stripHtml } from "./text";

export type Listing = {
  source: string;
  company: string;
  title: string;
  location: string | null;
  url: string | null;
  postedAt: Date | null;
  ageDays: number | null;
};

const MONTHS: Record<string, number> = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

export function parseListDate(raw: string, now: Date): { postedAt: Date | null; ageDays: number | null } {
  const text = raw.trim();
  const age = text.match(/^(\d+)\s*(h|d|w|mo)/i);
  if (age) {
    const n = Number(age[1]);
    const unit = age[2]!.toLowerCase();
    const days = unit === "h" ? n / 24 : unit === "d" ? n : unit === "w" ? n * 7 : n * 30;
    return { ageDays: days, postedAt: new Date(now.getTime() - days * 86_400_000) };
  }
  const monthDay = text.match(/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})/i);
  if (monthDay) {
    const month = MONTHS[monthDay[1]!.slice(0, 3).toLowerCase()]!;
    const day = Number(monthDay[2]);
    const year = now.getUTCFullYear();
    let posted = new Date(Date.UTC(year, month, day));
    if (posted.getTime() > now.getTime() + 2 * 86_400_000) posted = new Date(Date.UTC(year - 1, month, day));
    return { postedAt: posted, ageDays: (now.getTime() - posted.getTime()) / 86_400_000 };
  }
  return { postedAt: null, ageDays: null };
}

function clean(value: string): string {
  return stripHtml(value)
    .replace(/\*\*/g, "")
    // The u flag matters: without it the class matches single UTF-16 halves and leaves broken
    // characters (a half of 🌎) that Postgres rejects.
    .replace(/[🔒🛂🔥🎓]|🇺🇸/gu, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function hrefOf(value: string): string | null {
  const match = value.match(/href="([^"]+)"/i) ?? value.match(/href='([^']+)'/i);
  if (!match?.[1] || match[1].startsWith("#")) return null;
  return match[1];
}

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function listingFrom(header: string[], cells: string[], source: string, now: Date): Listing | null {
  const index = (pattern: RegExp) => header.findIndex((cell) => pattern.test(clean(cell)));
  const companyAt = index(/company/i);
  const titleAt = index(/role|position|title/i);
  const locationAt = index(/location/i);
  const linkAt = index(/application|posting|link/i);
  const whenAt = index(/age|date|posted/i);
  if (companyAt < 0 || titleAt < 0) return null;
  const company = clean(cells[companyAt] ?? "");
  const title = clean(cells[titleAt] ?? "");
  if (!company || !title || /^company$/i.test(company)) return null;
  const when = parseListDate(clean(cells[whenAt] ?? ""), now);
  const linkCell = cells[linkAt] ?? "";
  return {
    source,
    company,
    title,
    location: locationAt >= 0 ? clean(cells[locationAt] ?? "") || null : null,
    url: hrefOf(linkCell) ?? (clean(linkCell).startsWith("http") ? clean(linkCell) : null),
    postedAt: when.postedAt,
    ageDays: when.ageDays,
  };
}

export function parseListings(markdown: string, source: string, now: Date): Listing[] {
  const listings: Listing[] = [];
  let header: string[] | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) {
      header = null;
      continue;
    }
    const cells = cellsOf(line);
    if (cells.every((cell) => /^:?-+:?$/.test(cell.replace(/\s/g, "")))) continue;
    if (!header) {
      header = cells;
      continue;
    }
    const row = listingFrom(header, cells, source, now);
    if (row) listings.push(row);
  }
  for (const table of markdown.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const rows = [...table[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((row) => row[0]);
    const head = rows.find((row) => /<th/i.test(row));
    if (!head) continue;
    const headerCells = [...head.matchAll(/<th[\s\S]*?<\/th>/gi)].map((cell) => cell[0]);
    for (const row of rows) {
      if (/<th/i.test(row)) continue;
      const body = [...row.matchAll(/<td[\s\S]*?<\/td>/gi)].map((cell) => cell[0]);
      const listing = listingFrom(headerCells, body, source, now);
      if (listing) listings.push(listing);
    }
  }
  return listings;
}

export const LIST_SOURCES: Array<{ source: string; url: string }> = [
  { source: "SimplifyJobs/New-Grad-Positions", url: "https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/README.md" },
  { source: "vanshb03/New-Grad-2027", url: "https://raw.githubusercontent.com/vanshb03/New-Grad-2027/main/README.md" },
  { source: "vanshb03/New-Grad-2027 Canada", url: "https://raw.githubusercontent.com/vanshb03/New-Grad-2027/main/Canada.md" },
  { source: "speedyapply/2027-SWE-College-Jobs USA", url: "https://raw.githubusercontent.com/speedyapply/2027-SWE-College-Jobs/main/NEW_GRAD_USA.md" },
  { source: "speedyapply/2027-SWE-College-Jobs international", url: "https://raw.githubusercontent.com/speedyapply/2027-SWE-College-Jobs/main/NEW_GRAD_INTL.md" },
  { source: "speedyapply/2027-AI-College-Jobs USA", url: "https://raw.githubusercontent.com/speedyapply/2027-AI-College-Jobs/main/NEW_GRAD_USA.md" },
  { source: "speedyapply/2027-AI-College-Jobs international", url: "https://raw.githubusercontent.com/speedyapply/2027-AI-College-Jobs/main/NEW_GRAD_INTL.md" },
];
