import { and, eq, inArray, sql } from "drizzle-orm";
import { DEFAULT_OWNER_ID } from "./owner";
import type { Db } from "@/db/client";
import { applications, atsCompanies, companies, jobClaims, postingTrackerLinks, postings, user } from "@/db/schema";
import { compareTitles } from "@/lib/normalize";
import { normalizePostingId, reqIdsConflict } from "@/lib/posting-key";
import { isUnknownTitle, matchApplication } from "@/lib/tracker";
import { stablePollerId } from "./hash";
import type { RegistryCompany } from "./registry";
import type { NormalizedPosting } from "./types";

export async function upsertCompany(db: Db, company: RegistryCompany, now: Date): Promise<string> {
  const id = stablePollerId("bd", `${company.ats}:${company.slug}`);
  await db
    .insert(atsCompanies)
    .values({
      id,
      name: company.name,
      normalized: company.normalized,
      ats: company.ats,
      slug: company.slug,
      domain: company.domain,
      source: company.source,
      tier: company.tier,
      status: "active",
      verifiedAt: now,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [atsCompanies.ats, atsCompanies.slug],
      set: {
        name: sql`excluded.name`,
        normalized: sql`excluded.normalized`,
        domain: sql`coalesce(${atsCompanies.domain}, excluded.domain)`,
        tier: sql`least(${atsCompanies.tier}, excluded.tier)`,
        source: sql`case when ${atsCompanies.source} = 'tracker' or excluded.source = 'tracker' then 'tracker' else excluded.source end`,
        status: "active",
        verifiedAt: now,
        lastError: null,
      },
    });
  const [row] = await db.select({ id: atsCompanies.id }).from(atsCompanies).where(and(eq(atsCompanies.ats, company.ats), eq(atsCompanies.slug, company.slug)));
  return row!.id;
}

export async function markCompanyPolled(db: Db, companyId: string, now: Date, error: string | null) {
  await db
    .update(atsCompanies)
    .set(error ? { lastPolledAt: now, lastError: error, status: error === "404" ? "dead" : "active" } : { lastPolledAt: now, lastError: null, status: "active" })
    .where(eq(atsCompanies.id, companyId));
}

const mutable = (posting: NormalizedPosting, companyId: string, now: Date) => ({
  companyId,
  companyName: posting.company,
  companyNormalized: posting.companyNormalized,
  title: posting.title,
  titleNormalized: posting.titleNormalized,
  url: posting.url,
  urlKey: posting.urlKey,
  location: posting.location,
  remote: posting.remote,
  postedAt: posting.postedAt,
  payMin: posting.payMin,
  payMax: posting.payMax,
  currency: posting.currency,
  payUnknown: posting.payUnknown,
  rawHash: posting.rawHash,
  isNewGrad: posting.isNewGrad,
  newGradReason: posting.newGradReason,
  updatedAt: now,
});

/** Insert or refresh one posting. first_seen_at is set only on the first insert. Distinct external ids stay distinct. */
export async function upsertPosting(db: Db, companyId: string, posting: NormalizedPosting, now: Date): Promise<{ outcome: "inserted" | "updated"; id: string }> {
  const [byExt] = await db
    .select()
    .from(postings)
    .where(and(eq(postings.source, posting.source), eq(postings.boardSlug, posting.boardSlug), eq(postings.externalId, posting.externalId)));
  const [byUrl] = byExt ? [] : await db.select().from(postings).where(eq(postings.urlKey, posting.urlKey));
  const existing = byExt ?? byUrl;
  if (existing) {
    await db.update(postings).set(mutable(posting, companyId, now)).where(eq(postings.id, existing.id));
    return { outcome: "updated", id: existing.id };
  }
  const id = stablePollerId("po", `${posting.source}:${posting.boardSlug}:${posting.externalId}`);
  await db
    .insert(postings)
    .values({ id, ...mutable(posting, companyId, now), source: posting.source, boardSlug: posting.boardSlug, externalId: posting.externalId, firstSeenAt: now })
    .onConflictDoUpdate({
      target: [postings.source, postings.boardSlug, postings.externalId],
      set: mutable(posting, companyId, now),
    });
  return { outcome: "inserted", id };
}

/**
 * Links a posting to an application or job claim when the tracker's own matcher
 * says it is the same role. A different title, or a conflicting posting id, does not link.
 */
export async function linkTracked(db: Db, ownerId: string, postingId: string, posting: NormalizedPosting, now: Date): Promise<boolean> {
  const ctx = { db, userId: ownerId, now: () => now };
  let applicationId: string | null = null;
  const owned = await db.select().from(companies).where(and(eq(companies.userId, ownerId), eq(companies.normalized, posting.companyNormalized)));
  for (const company of owned) {
    const match = await matchApplication(ctx, { companyId: company.id, title: posting.title, jobUrl: posting.url });
    if (match && "application" in match) {
      applicationId = match.application.id;
      break;
    }
  }
  const claims = await db.select().from(jobClaims).where(and(eq(jobClaims.userId, ownerId), eq(jobClaims.companyKey, posting.companyNormalized)));
  const claim = claims.find((row) => {
    if (posting.urlKey && (row.urlKey === posting.urlKey || row.postingKey === `url:${posting.urlKey}`)) return true;
    if (reqIdsConflict(row.postingId, posting.externalId)) return false;
    return compareTitles(row.role, posting.title).verdict === "same";
  });
  if (!applicationId && !claim) return false;
  await db
    .insert(postingTrackerLinks)
    .values({ ownerId, postingId, applicationId, claimId: claim?.id ?? null, createdAt: now })
    .onConflictDoNothing();
  return true;
}

export type SyncedPosting = { id: string; posting: NormalizedPosting; change: "inserted" | "updated" | "unchanged" };

const CHUNK = 200;

/**
 * Sync one board's postings in a few queries instead of a few per posting.
 * Unchanged postings (same raw hash) are not written. New ones go in as one batch per 200.
 * first_seen_at is only set on insert, so it marks when the poller first saw the role.
 */
export async function syncBoardPostings(db: Db, companyId: string, board: { source: string; boardSlug: string }, list: NormalizedPosting[], now: Date): Promise<SyncedPosting[]> {
  if (!list.length) return [];
  const existing = await db
    .select({ id: postings.id, externalId: postings.externalId, rawHash: postings.rawHash, companyId: postings.companyId })
    .from(postings)
    .where(and(eq(postings.source, board.source), eq(postings.boardSlug, board.boardSlug)));
  const byExt = new Map(existing.map((row) => [row.externalId, row]));
  const out: SyncedPosting[] = [];
  const fresh: NormalizedPosting[] = [];
  // adopt: a GitHub list row the board itself now carries becomes the board's row, so later runs match it by id.
  const changed: Array<{ id: string; posting: NormalizedPosting; adopt?: boolean }> = [];
  const seenExt = new Set<string>();
  for (const posting of list) {
    if (seenExt.has(posting.externalId)) continue;
    seenExt.add(posting.externalId);
    const row = byExt.get(posting.externalId);
    if (!row) fresh.push(posting);
    else if (row.rawHash === posting.rawHash && row.companyId === companyId) out.push({ id: row.id, posting, change: "unchanged" });
    else changed.push({ id: row.id, posting });
  }
  // A new external id whose URL is already stored is the same posting under a new id: refresh that row.
  const urlKeys = [...new Set(fresh.map((p) => p.urlKey))];
  const byUrl = new Map<string, { id: string; source: string }>();
  for (let i = 0; i < urlKeys.length; i += CHUNK) {
    const rows = await db.select({ id: postings.id, urlKey: postings.urlKey, source: postings.source }).from(postings).where(inArray(postings.urlKey, urlKeys.slice(i, i + CHUNK)));
    for (const row of rows) byUrl.set(row.urlKey, { id: row.id, source: row.source });
  }
  const inserts: NormalizedPosting[] = [];
  const seenUrl = new Set<string>();
  for (const posting of fresh) {
    const hit = byUrl.get(posting.urlKey);
    // A list row never overwrites what a board poll stored; the board's data is fresher and has pay and dates.
    if (hit && posting.source === "list" && hit.source !== "list") out.push({ id: hit.id, posting, change: "unchanged" });
    else if (hit) changed.push({ id: hit.id, posting, adopt: hit.source === "list" && posting.source !== "list" });
    else if (!seenUrl.has(posting.urlKey)) {
      seenUrl.add(posting.urlKey);
      inserts.push(posting);
    }
  }
  for (let i = 0; i < inserts.length; i += CHUNK) {
    const batch = inserts.slice(i, i + CHUNK).map((posting) => ({
      id: stablePollerId("po", `${posting.source}:${posting.boardSlug}:${posting.externalId}`),
      ...mutable(posting, companyId, now),
      source: posting.source,
      boardSlug: posting.boardSlug,
      externalId: posting.externalId,
      firstSeenAt: now,
    }));
    const saved = await db
      .insert(postings)
      .values(batch)
      .onConflictDoNothing()
      .returning({ id: postings.id, externalId: postings.externalId });
    const savedExt = new Set(saved.map((row) => row.externalId));
    for (const posting of inserts.slice(i, i + CHUNK)) {
      if (savedExt.has(posting.externalId)) out.push({ id: stablePollerId("po", `${posting.source}:${posting.boardSlug}:${posting.externalId}`), posting, change: "inserted" });
      else {
        // Lost a race or hit a URL another board already stores: fall back to the careful path.
        const one = await upsertPosting(db, companyId, posting, now).catch(() => null);
        if (one) out.push({ id: one.id, posting, change: one.outcome });
      }
    }
  }
  for (const { id, posting, adopt } of changed) {
    const set = adopt ? { ...mutable(posting, companyId, now), source: posting.source, boardSlug: posting.boardSlug, externalId: posting.externalId } : mutable(posting, companyId, now);
    await db.update(postings).set(set).where(eq(postings.id, id));
    out.push({ id, posting, change: "updated" });
  }
  return out;
}

/** Company keys the owner tracks (applications or claims), so linking only runs where it can match. */
export async function trackedCompanyKeys(db: Db, ownerId: string): Promise<Set<string>> {
  const [owned, claimed] = await Promise.all([
    db.select({ key: companies.normalized }).from(companies).where(eq(companies.userId, ownerId)),
    db.select({ key: jobClaims.companyKey }).from(jobClaims).where(eq(jobClaims.userId, ownerId)),
  ]);
  return new Set([...owned, ...claimed].map((row) => row.key));
}

/** Every board the poller has stored, dead ones included, so discovery does not revive a 404. */
export async function storedBoards(db: Db) {
  return db
    .select({ name: atsCompanies.name, ats: atsCompanies.ats, slug: atsCompanies.slug, domain: atsCompanies.domain, source: atsCompanies.source, tier: atsCompanies.tier, status: atsCompanies.status, lastPolledAt: atsCompanies.lastPolledAt, lastError: atsCompanies.lastError })
    .from(atsCompanies);
}

/** One pseudo company row per GitHub list, so list postings have a parent. The real company is on the posting. */
export async function upsertListSource(db: Db, slug: string, name: string, now: Date): Promise<string> {
  const id = stablePollerId("bd", `list:${slug}`);
  await db
    .insert(atsCompanies)
    .values({ id, name, normalized: slug, ats: "list", slug, domain: null, source: "list", tier: 3, status: "active", verifiedAt: now, createdAt: now })
    .onConflictDoUpdate({ target: [atsCompanies.ats, atsCompanies.slug], set: { lastPolledAt: now, lastError: null } });
  const [row] = await db.select({ id: atsCompanies.id }).from(atsCompanies).where(and(eq(atsCompanies.ats, "list"), eq(atsCompanies.slug, slug)));
  return row!.id;
}

type OwnerApp = { id: string; companyKey: string; title: string; jobUrl: string | null; reqId: string | null; open: boolean };
type OwnerClaim = { id: string; companyKey: string; role: string; urlKey: string | null; postingKey: string; postingId: string | null };

/**
 * The owner's applications and claims, loaded once per poll, so linking a posting is an
 * in-memory match plus one insert when it hits. Same rules as linkTracked: a shared URL or
 * req id links; otherwise exactly one same-title application at that company; a conflicting
 * posting id never links.
 */
export class TrackedIndex {
  private apps = new Map<string, OwnerApp[]>();
  private claims = new Map<string, OwnerClaim[]>();
  private constructor(
    private db: Db,
    private ownerId: string,
  ) {}

  static async load(db: Db, ownerId: string): Promise<TrackedIndex> {
    const index = new TrackedIndex(db, ownerId);
    const [apps, claims] = await Promise.all([
      db
        .select({ id: applications.id, companyKey: companies.normalized, title: applications.title, jobUrl: applications.jobUrl, reqId: applications.reqId, stage: applications.stage })
        .from(applications)
        .innerJoin(companies, eq(companies.id, applications.companyId))
        .where(and(eq(applications.userId, ownerId), eq(applications.archived, false))),
      db
        .select({ id: jobClaims.id, companyKey: jobClaims.companyKey, role: jobClaims.role, urlKey: jobClaims.urlKey, postingKey: jobClaims.postingKey, postingId: jobClaims.postingId })
        .from(jobClaims)
        .where(eq(jobClaims.userId, ownerId)),
    ]);
    for (const a of apps) index.apps.set(a.companyKey, [...(index.apps.get(a.companyKey) ?? []), { ...a, open: !["rejected", "withdrawn", "accepted"].includes(a.stage) }]);
    for (const c of claims) index.claims.set(c.companyKey, [...(index.claims.get(c.companyKey) ?? []), c]);
    return index;
  }

  has(companyKey: string): boolean {
    return this.apps.has(companyKey) || this.claims.has(companyKey);
  }

  match(posting: NormalizedPosting): { applicationId: string | null; claimId: string | null } {
    const strip = (u: string) => u.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
    const apps = (this.apps.get(posting.companyNormalized) ?? []).filter((a) => !reqIdsConflict(a.reqId, posting.externalId));
    let app = apps.find((a) => a.reqId && normalizePostingId(a.reqId) === normalizePostingId(posting.externalId));
    app ??= apps.find((a) => a.jobUrl && strip(a.jobUrl) === strip(posting.url));
    if (!app) {
      const same = apps.filter((a) => !isUnknownTitle(a.title) && compareTitles(a.title, posting.title).verdict === "same");
      const open = same.filter((a) => a.open);
      app = same.length === 1 ? same[0] : open.length === 1 ? open[0] : undefined;
    }
    const claim = (this.claims.get(posting.companyNormalized) ?? []).find((row) => {
      if (posting.urlKey && (row.urlKey === posting.urlKey || row.postingKey === `url:${posting.urlKey}`)) return true;
      if (reqIdsConflict(row.postingId, posting.externalId)) return false;
      return compareTitles(row.role, posting.title).verdict === "same";
    });
    return { applicationId: app?.id ?? null, claimId: claim?.id ?? null };
  }

  async link(postingId: string, posting: NormalizedPosting, now: Date): Promise<boolean> {
    if (!this.has(posting.companyNormalized)) return false;
    const hit = this.match(posting);
    if (!hit.applicationId && !hit.claimId) return false;
    await this.db.insert(postingTrackerLinks).values({ ownerId: this.ownerId, postingId, applicationId: hit.applicationId, claimId: hit.claimId, createdAt: now }).onConflictDoNothing();
    return true;
  }
}

/**
 * The tracker user the poller links for. POLLER_OWNER_ID wins when it is set to a real id.
 * Otherwise POLLER_OWNER_EMAIL, and failing that the only user, since this is a single-owner
 * deployment. The DEFAULT_OWNER_ID placeholder matches no rows, so it is resolved here.
 */
export async function resolveOwnerId(db: Db, configured: string, email?: string | null): Promise<string> {
  if (configured && configured !== DEFAULT_OWNER_ID) return configured;
  if (email?.trim()) {
    const [row] = await db.select({ id: user.id }).from(user).where(eq(user.email, email.trim().toLowerCase()));
    if (row) return row.id;
  }
  const rows = await db.select({ id: user.id }).from(user).limit(2);
  return rows.length === 1 ? rows[0]!.id : configured;
}
