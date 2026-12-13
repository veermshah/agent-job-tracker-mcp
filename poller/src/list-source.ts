import { normalizeCompany, normalizeTitle } from "@/lib/normalize";
import { safeJobUrl } from "./dedupe";
import { rawHash } from "./hash";
import type { Listing } from "./lists";
import { classifyNewGrad } from "./classify";
import type { Ats, Board, NormalizedPosting } from "./types";
import { eightfoldSlugFromUrl } from "./adapters/eightfold";
import { oracleSlugFromUrl } from "./adapters/oracle";
import { workdayBoardFromUrl, workdaySlug } from "./adapters/workday";

/**
 * Boards on these systems are newer to the poller, so their GitHub list rows are kept as postings too until the
 * board itself has polled cleanly (see runPoll). On Greenhouse, Lever, Ashby and Workable the board poll is trusted.
 */
export const LIST_BACKUP_ATS = new Set<Ats>(["workday", "amazon", "apple", "tiktok", "eightfold", "oracle", "icims", "jobvite", "recruitee"]);

/** One-company careers systems: every link on the host is the same board. */
const SINGLE_HOSTS: Array<{ ats: Ats; slug: string; re: RegExp }> = [
  { ats: "amazon", slug: "amazon", re: /^https?:\/\/(?:www\.)?amazon\.jobs\//i },
  { ats: "apple", slug: "apple", re: /^https?:\/\/jobs\.apple\.com\//i },
  { ats: "tiktok", slug: "tiktok", re: /^https?:\/\/(?:www\.)?lifeattiktok\.com\//i },
];

/**
 * The community GitHub lists (SimplifyJobs and friends) as a backup source.
 *  - A list row whose apply link is a Greenhouse, Lever, Ashby or Workable board tells us about a
 *    company the poller does not know yet (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Workday). That board is added and polled directly from then on,
 *    which is faster than waiting for the list to be updated next time.
 *  - A row on an ATS the poller cannot read (iCIMS, Oracle, a custom site) is stored as a
 *    posting with source "list", so it still shows up on the board.
 */

const BOARD_PATTERNS: Array<{ ats: Ats; re: RegExp }> = [
  { ats: "greenhouse", re: /^https?:\/\/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io\/(?:embed\/job_app\?for=)?([a-z0-9_-]+)/i },
  { ats: "lever", re: /^https?:\/\/jobs(?:\.eu)?\.lever\.co\/([a-z0-9_.-]+)/i },
  { ats: "ashby", re: /^https?:\/\/jobs\.ashbyhq\.com\/([^/?#]+)/i },
  { ats: "workable", re: /^https?:\/\/apply\.workable\.com\/([a-z0-9_-]+)/i },
  { ats: "smartrecruiters", re: /^https?:\/\/jobs\.smartrecruiters\.com\/([a-z0-9_-]+)\/\d/i },
  { ats: "icims", re: /^https?:\/\/(careers-[a-z0-9-]+)\.icims\.com\/jobs\b/i },
  { ats: "jobvite", re: /^https?:\/\/jobs\.jobvite\.com\/([a-z0-9_-]+)\/job\b/i },
  { ats: "recruitee", re: /^https?:\/\/([a-z0-9-]+)\.recruitee\.com\/o\//i },
];

const NOT_SLUGS = new Set(["embed", "api", "v1", "jobs", "j"]);

export function boardFromUrl(url: string | null | undefined): { ats: Ats; slug: string } | null {
  if (!url) return null;
  const workday = workdayBoardFromUrl(url);
  // Workday site names are case sensitive in the API path, so the slug keeps its case.
  if (workday) return { ats: "workday", slug: workdaySlug(workday) };
  for (const { ats, slug, re } of SINGLE_HOSTS) if (re.test(url)) return { ats, slug };
  const eightfold = eightfoldSlugFromUrl(url);
  if (eightfold) return { ats: "eightfold", slug: eightfold };
  const oracle = oracleSlugFromUrl(url);
  if (oracle) return { ats: "oracle", slug: oracle };
  for (const { ats, re } of BOARD_PATTERNS) {
    const m = url.match(re);
    if (!m?.[1]) continue;
    const slug = decodeURIComponent(m[1]).toLowerCase();
    if (NOT_SLUGS.has(slug)) return null;
    return { ats, slug };
  }
  return null;
}

/**
 * Identity of a board for discovery. An Oracle host's search ignores the site number, so one site per host is
 * enough; every other system is one board per slug.
 */
export function boardKey(ats: string, slug: string): string {
  if (ats === "oracle") return `oracle:${slug.split("|")[0]!.toLowerCase()}`;
  return `${ats}:${slug.toLowerCase()}`;
}

/** Boards the lists point at that the poller does not already poll. */
export function discoverBoards(listings: Listing[], known: Iterable<{ ats: string; slug: string }>): Board[] {
  const have = new Set([...known].map((b) => boardKey(b.ats, b.slug)));
  const found = new Map<string, Board>();
  for (const row of listings) {
    const board = boardFromUrl(row.url);
    if (!board) continue;
    const key = boardKey(board.ats, board.slug);
    if (have.has(key) || found.has(key)) continue;
    found.set(key, { name: row.company, ats: board.ats, slug: board.slug, domain: null, source: "list", tier: 2 });
  }
  return [...found.values()];
}

/** Short, stable board slug for a list source, e.g. "simplifyjobs-new-grad-positions". */
export function listSlug(source: string): string {
  return source
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
}

/** Rows on hosts the poller cannot read, plus rows on LIST_BACKUP_ATS systems, as postings. Other supported boards are left to the board poll. */
export function listPostings(listings: Listing[], maxAgeDays = 30): NormalizedPosting[] {
  const out: NormalizedPosting[] = [];
  for (const row of listings) {
    // Workday and big-company rows stay as list postings as well: cheap insurance while a tenant's board waits its turn in the
    // rotation. The run drops rows whose board polled cleanly, and a board poll adopts a list row with its URL.
    const board = row.url ? boardFromUrl(row.url) : null;
    if (!row.url || (board && !LIST_BACKUP_ATS.has(board.ats))) continue;
    if (row.ageDays != null && row.ageDays > maxAgeDays) continue;
    const urlKey = safeJobUrl(row.url);
    if (!urlKey) continue;
    const verdict = classifyNewGrad(row.title, "", null);
    // The files are new-grad lists; only a title that says intern or senior overrides that.
    if (!verdict.match && /intern|senior|staff|principal|\bsr\b/i.test(row.title)) continue;
    out.push({
      company: row.company,
      companyNormalized: normalizeCompany(row.company) || row.company.toLowerCase(),
      title: row.title,
      titleNormalized: normalizeTitle(row.title),
      url: row.url,
      urlKey,
      location: row.location,
      remote: row.location ? /remote/i.test(row.location) : null,
      postedAt: row.postedAt,
      payMin: null,
      payMax: null,
      currency: null,
      payUnknown: true,
      source: "list",
      boardSlug: listSlug(row.source),
      externalId: rawHash({ url: urlKey }).slice(0, 24),
      rawHash: rawHash({ title: row.title, location: row.location, url: urlKey, company: row.company }),
      isNewGrad: true,
      newGradReason: `list:${row.source}`,
    });
  }
  return out;
}
