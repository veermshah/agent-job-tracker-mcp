import type { Db } from "@/db/client";
import { promoteFreshLeads } from "@/lib/auto-leads";
import { linkClaimsToApplications } from "@/lib/claim-links";
import { loadCaps } from "@/lib/claims";
import { log } from "@/lib/log";
import { normalizeCompany } from "@/lib/normalize";
import { PUSH_CATCH_UP_MS, readVapidConfig, recentUnalertedPostings, sendPushAlertsForPostings, type PushPostingInput } from "@/lib/push-alerts";
import { resolveFilterConfig } from "./config";
import { PoliteFetcher, USER_AGENT } from "./http";
import { LIST_SOURCES, parseListings, type Listing } from "./lists";
import { boardFromUrl, boardKey, discoverBoards, LIST_BACKUP_ATS, listPostings } from "./list-source";
import { BIG_BOARDS } from "./big-boards";
import { pollBoards, type PollStats } from "./poll";
import { isAts, toBoards, type RegistryCompany, type RegistryFile } from "./registry";
import { resolveOwnerId, storedBoards, syncBoardPostings, upsertListSource } from "./store";
import type { NormalizedPosting } from "./types";
import { discoveryDue, DISCOVERY_SLUG, fetchSimplifyBoards, markDiscoveryRun, saveDiscoveredBoards } from "./simplify-source";
import { fetchYcHiring, fetchYcListingSlugs, planYcBoards, YC_BATCH } from "./yc-source";

type Env = Record<string, string | undefined>;

async function readText(fetchImpl: typeof fetch, url: string): Promise<string | null> {
  const res = await fetchImpl(url, { headers: { "user-agent": USER_AGENT, accept: "text/plain" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`fetch_${res.status}`);
  return res.text();
}

export async function fetchListings(fetchImpl: typeof fetch, now: Date): Promise<Listing[]> {
  const files = await Promise.all(
    LIST_SOURCES.map(async (list) => {
      try {
        const text = await readText(fetchImpl, list.url);
        return text == null ? [] : parseListings(text, list.source, now);
      } catch {
        log.error("poll.list_failed", { status: "error" });
        return [];
      }
    }),
  );
  return files.flat();
}

/** "acme:2,globex:1" to { acme: 2, globex: 1 }, the same format as the server's COMPANY_CAPS. */
export function parseCaps(raw: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (raw ?? "").split(",")) {
    const [k, v] = part.split(":").map((x) => x.trim());
    if (k && v && Number.isInteger(Number(v))) out[k] = Number(v);
  }
  return out;
}

export type PollRunResult = {
  stats: PollStats;
  postings: NormalizedPosting[];
  summary: Record<string, number>;
};

/**
 * One full poll: seed and stored boards, list sources, claim linking, then fresh US roles as leads. Shared by the
 * CLI (GitHub Actions, by hand) and the Vercel schedule at /api/cron/poll, so both behave the same.
 */
export async function runPoll(input: { seed: RegistryFile; env: Env; db?: Db; fetchImpl: typeof fetch; includeLists?: boolean; includeYc?: boolean; limit?: number; budgetMs: number }): Promise<PollRunResult> {
  const started = Date.now();
  const { seed, env, db, fetchImpl } = input;
  const config = resolveFilterConfig(env);
  const now = new Date();
  const listings = input.includeLists === false ? [] : await fetchListings(fetchImpl, now);
  const ownerId = db ? await resolveOwnerId(db, config.ownerId, env.POLLER_OWNER_EMAIL) : config.ownerId;

  // Seed boards, plus boards found earlier (lists, tracker), minus ones that went dead.
  let boards = toBoards(seed);
  const stored = db ? await storedBoards(db) : [];
  const seen = new Set(boards.map((b) => `${b.ats}:${b.slug}`));
  for (const row of stored) {
    const key = `${row.ats}:${row.slug}`;
    if (!isAts(row.ats) || seen.has(key)) continue;
    seen.add(key);
    if (row.status === "active") boards.push({ name: row.name, ats: row.ats, slug: row.slug, domain: row.domain, source: row.source, tier: row.tier });
  }
  // The big companies' own careers sites, polled like any other board.
  for (const b of BIG_BOARDS) {
    const key = `${b.ats}:${b.slug}`;
    if (seen.has(key) || env[`POLLER_${b.ats.toUpperCase()}`] === "off") continue;
    seen.add(key);
    const row = stored.find((r) => r.ats === b.ats && r.slug === b.slug);
    if (!row || row.status === "active") boards.push(b);
  }
  // Every few hours, every board Simplify's full history points at (Workday included) joins the registry.
  let simplifyAdded = 0;
  const discoveryRow = stored.find((r) => r.ats === "list" && r.slug === DISCOVERY_SLUG);
  if (input.includeLists !== false && env.POLLER_DISCOVERY !== "off" && (!db || discoveryDue(discoveryRow?.lastPolledAt, now))) {
    try {
      const simplify = await fetchSimplifyBoards(fetchImpl, now, USER_AGENT);
      const have = new Set([...boards, ...stored].map((b) => boardKey(b.ats, b.slug)));
      const fresh = simplify.filter((b) => !have.has(boardKey(b.ats, b.slug)));
      if (db) {
        simplifyAdded = await saveDiscoveredBoards(db, fresh, now);
        // An empty read (both files failed) is retried next run instead of waiting six hours.
        if (simplify.length) await markDiscoveryRun(db, now);
      } else simplifyAdded = fresh.length;
      boards.push(...fresh);
    } catch {
      log.error("poll.discovery_failed", { status: "error" });
    }
  }
  const discovered = discoverBoards(listings, [...boards, ...stored]);
  boards = [...boards, ...discovered];
  const lastPolled = new Map(stored.filter((r) => r.lastPolledAt).map((r) => [`${r.ats}:${r.slug}`, r.lastPolledAt!.getTime()]));
  // YC's job board: companies on its listing pages every run, the rest of its hiring companies in batches.
  let ycListed = 0;
  if (input.includeYc ?? env.POLLER_YC !== "off") {
    const ycHttp = new PoliteFetcher(fetchImpl);
    const [listingSlugs, hiring] = await Promise.all([fetchYcListingSlugs(ycHttp), fetchYcHiring(ycHttp)]);
    ycListed = listingSlugs.length;
    const deadKeys = new Set(stored.filter((r) => r.ats === "yc" && r.status !== "active").map((r) => `yc:${r.slug}`));
    boards = planYcBoards({ boards, listingSlugs, hiring, deadKeys, lastPolled, batch: Number(env.YC_BATCH) || YC_BATCH });
  }
  // POLLER_WORKDAY=off, POLLER_ORACLE=off and so on turn one system off.
  boards = boards.filter((b) => env[`POLLER_${b.ats.toUpperCase()}`] !== "off");
  if (input.limit) boards = boards.slice(0, input.limit);
  const companies: RegistryCompany[] = [
    ...seed.companies,
    ...boards
      .filter((b) => !seed.companies.some((c) => c.ats === b.ats && c.slug === b.slug))
      .map((b) => ({ name: b.name, normalized: normalizeCompany(b.name) || b.name.toLowerCase(), ats: b.ats, slug: b.slug, domain: b.domain ?? null, source: (b.source === "list" || b.source === "tracker" || b.source === "yc-oss" ? b.source : "known") as RegistryCompany["source"], tier: b.tier })),
  ];
  const { stats, postings, insertedRows } = await pollBoards({
    boards,
    companies,
    fetchImpl,
    now: () => new Date(),
    config,
    db,
    linkOwnerId: db ? ownerId : undefined,
    lastPolled,
    budgetMs: input.budgetMs,
  });

  // Rows the board poll cannot reach (Workday, iCIMS, custom sites) come straight from the lists.
  // A Workday or big-company list row is only kept while its board has not polled cleanly in the last day.
  const healthy = new Set(stored.filter((r) => isAts(r.ats) && LIST_BACKUP_ATS.has(r.ats) && r.status === "active" && !r.lastError && r.lastPolledAt && now.getTime() - r.lastPolledAt.getTime() < 86_400_000).map((r) => `${r.ats}:${r.slug.toLowerCase()}`));
  const fromLists = listPostings(listings).filter((p) => {
    const board = boardFromUrl(p.url);
    return !(board && healthy.has(`${board.ats}:${board.slug.toLowerCase()}`));
  });
  const newlyInserted: PushPostingInput[] = insertedRows.map(({ id, posting }) => ({
    id,
    company: posting.company,
    title: posting.title,
    url: posting.url,
    location: posting.location,
    payMin: posting.payMin,
    payMax: posting.payMax,
    currency: posting.currency,
    payUnknown: posting.payUnknown,
  }));
  const listStats = { inserted: 0, updated: 0, unchanged: 0 };
  if (db && fromLists.length) {
    const bySlug = new Map<string, NormalizedPosting[]>();
    for (const p of fromLists) bySlug.set(p.boardSlug, [...(bySlug.get(p.boardSlug) ?? []), p]);
    for (const [slug, rows] of bySlug) {
      // One bad list never stops the run: claim linking below still has to happen.
      try {
        const companyId = await upsertListSource(db, slug, "GitHub list", new Date());
        for (const row of await syncBoardPostings(db, companyId, { source: "list", boardSlug: slug }, rows, new Date())) {
          listStats[row.change] += 1;
          if (row.change === "inserted") {
            newlyInserted.push({
              id: row.id,
              company: row.posting.company,
              title: row.posting.title,
              url: row.posting.url,
              location: row.posting.location,
              payMin: row.posting.payMin,
              payMax: row.posting.payMax,
              currency: row.posting.currency,
              payUnknown: row.posting.payUnknown,
            });
          }
        }
      } catch {
        log.error("poll.list_sync_failed", { status: "error" });
      }
    }
  }
  let pushSent = 0;
  if (db && readVapidConfig(env)) {
    try {
      // Also pick up recent postings logged without an alert (e.g. by the backup sweep, which has no VAPID keys).
      const seen = new Set(newlyInserted.map((p) => p.id));
      for (const p of await recentUnalertedPostings(db, ownerId, new Date(Date.now() - PUSH_CATCH_UP_MS))) {
        if (!seen.has(p.id)) newlyInserted.push(p);
      }
      const pushRes = await sendPushAlertsForPostings({
        db,
        ownerId,
        postings: newlyInserted,
        payBarUsd: config.payBarUsd,
        env,
      });
      pushSent = pushRes.sent;
    } catch {
      log.error("poll.push_failed", { status: "error" });
    }
  }
  const linked = db ? await linkClaimsToApplications({ db, userId: ownerId, now: () => new Date() }) : { linked: 0 };
  // New roles become unclaimed leads right away, so the appliers can claim them within minutes of posting.
  let leads = { added: 0, existing: 0 };
  if (db && env.POLLER_AUTO_LEADS !== "false") {
    try {
      const ctx = { db, userId: ownerId, now: () => new Date(), actor: "poller" };
      leads = await promoteFreshLeads(ctx, { payBarUsd: config.payBarUsd, caps: await loadCaps(ctx, parseCaps(env.COMPANY_CAPS)), ownerId });
    } catch {
      log.error("poll.auto_leads_failed", { status: "error" });
    }
  }
  const summary = { ...stats, discovered: discovered.length, simplify_boards_added: simplifyAdded, yc_listed: ycListed, list_rows: listings.length, list_inserted: listStats.inserted, list_updated: listStats.updated, push_sent: pushSent, claims_linked: linked.linked, leads_added: leads.added, leads_existing: leads.existing, total_ms: Date.now() - started };
  log.info("poll.done", summary);
  return { stats, postings, summary };
}
