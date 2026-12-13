import type { Db } from "@/db/client";
import { atsCompanies } from "@/db/schema";
import { log } from "@/lib/log";
import { normalizeCompany } from "@/lib/normalize";
import { stablePollerId } from "./hash";
import { boardFromUrl, boardKey } from "./list-source";
import type { Board } from "./types";

/**
 * Simplify keeps every posting its lists have ever carried in a public listings.json (company, url, date posted).
 * Each apply link on a supported ATS names a company board, so the file is a registry of about 2,900 boards that
 * have hired new grads or interns. Those boards are saved to ats_companies and polled directly from then on, which
 * is how the poller sees a role minutes after it is posted instead of when a list editor gets to it.
 *
 * The files are 12 to 14 MB, so they are read at most every DISCOVERY_EVERY_MS, not on every 15-minute run.
 */

export const SIMPLIFY_LISTINGS = [
  { source: "SimplifyJobs/New-Grad-Positions", url: "https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json", newGrad: true },
  { source: "SimplifyJobs/Summer2027-Internships", url: "https://raw.githubusercontent.com/SimplifyJobs/Summer2027-Internships/dev/.github/scripts/listings.json", newGrad: false },
];

/** The pseudo board whose last_polled_at records the last discovery pass. */
export const DISCOVERY_SLUG = "simplify-listings-json";
export const DISCOVERY_EVERY_MS = 6 * 3_600_000;
/** Boards with no posting on either list for this long are left out. */
export const DISCOVERY_MAX_AGE_DAYS = 365;
/** A new-grad posting in this window makes a board tier 2; everything else found here is tier 3. */
export const HOT_DAYS = 180;

export type SimplifyListing = { company_name?: string; url?: string; date_posted?: number; date_updated?: number; active?: boolean; is_visible?: boolean };

export function boardsFromSimplify(files: Array<{ newGrad: boolean; rows: SimplifyListing[] }>, now: Date): Board[] {
  const out = new Map<string, Board>();
  const nowSec = now.getTime() / 1000;
  for (const file of files) {
    for (const row of file.rows) {
      if (!row.url || !row.company_name || row.is_visible === false) continue;
      const posted = row.date_posted ?? row.date_updated ?? 0;
      const ageDays = (nowSec - posted) / 86_400;
      if (ageDays > DISCOVERY_MAX_AGE_DAYS) continue;
      const found = boardFromUrl(row.url);
      if (!found) continue;
      const key = boardKey(found.ats, found.slug);
      const tier = file.newGrad && ageDays <= HOT_DAYS ? 2 : 3;
      const prev = out.get(key);
      if (prev && prev.tier <= tier) continue;
      out.set(key, { name: row.company_name.trim().slice(0, 200), ats: found.ats, slug: found.slug, domain: null, source: "list", tier });
    }
  }
  return [...out.values()];
}

export async function fetchSimplifyBoards(fetchImpl: typeof fetch, now: Date, userAgent: string): Promise<Board[]> {
  const files = await Promise.all(
    SIMPLIFY_LISTINGS.map(async (list) => {
      try {
        const res = await fetchImpl(list.url, { headers: { "user-agent": userAgent, accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
        if (!res.ok) throw new Error(`simplify_${res.status}`);
        const rows = (await res.json()) as unknown;
        return { newGrad: list.newGrad, rows: Array.isArray(rows) ? (rows as SimplifyListing[]) : [] };
      } catch {
        log.error("poll.simplify_listings_failed", { status: "error" });
        return { newGrad: list.newGrad, rows: [] };
      }
    }),
  );
  return boardsFromSimplify(files, now);
}

export function discoveryDue(lastRun: Date | null | undefined, now: Date): boolean {
  return !lastRun || now.getTime() - lastRun.getTime() >= DISCOVERY_EVERY_MS;
}

/**
 * Save boards the registry does not have. Existing rows (including dead ones and their tiers) are left alone, so a
 * board that went 404 stays off. Rows go in batches so one Neon HTTP request never carries thousands of values.
 */
export async function saveDiscoveredBoards(db: Db, boards: Board[], now: Date): Promise<number> {
  let added = 0;
  for (let i = 0; i < boards.length; i += 250) {
    const rows = boards.slice(i, i + 250).map((b) => ({
      id: stablePollerId("bd", `${b.ats}:${b.slug}`),
      name: b.name,
      normalized: normalizeCompany(b.name) || b.name.toLowerCase(),
      ats: b.ats,
      slug: b.slug,
      domain: b.domain ?? null,
      source: "list",
      tier: b.tier,
      status: "active",
      verifiedAt: null,
      createdAt: now,
    }));
    const inserted = await db.insert(atsCompanies).values(rows).onConflictDoNothing().returning({ id: atsCompanies.id });
    added += inserted.length;
  }
  return added;
}

export async function markDiscoveryRun(db: Db, now: Date) {
  const id = stablePollerId("bd", `list:${DISCOVERY_SLUG}`);
  await db
    .insert(atsCompanies)
    .values({ id, name: "Simplify listings", normalized: DISCOVERY_SLUG, ats: "list", slug: DISCOVERY_SLUG, domain: null, source: "list", tier: 3, status: "active", verifiedAt: now, lastPolledAt: now, createdAt: now })
    .onConflictDoUpdate({ target: [atsCompanies.ats, atsCompanies.slug], set: { lastPolledAt: now, lastError: null } });
}
