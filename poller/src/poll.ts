import type { Db } from "@/db/client";
import { log } from "@/lib/log";
import { allowsUs } from "@/lib/us-location";
import { fetchBoard } from "./adapters";
import type { FilterConfig } from "./config";
import { PoliteFetcher, RobotsDenied, type FetchLike } from "./http";
import { toNormalized } from "./normalize-posting";
import { decidePay } from "./pay";
import type { RegistryCompany } from "./registry";
import { markCompanyPolled, syncBoardPostings, TrackedIndex, upsertCompany } from "./store";
import type { Board, NormalizedPosting } from "./types";

export type PollStats = {
  boards: number;
  errors: number;
  postings: number;
  newGrad: number;
  payUnknown: number;
  belowBar: number;
  nonUs: number;
  actionable: number;
  linked: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  ms: number;
};

function tally(stats: PollStats, posting: NormalizedPosting, cfg: FilterConfig) {
  stats.postings += 1;
  if (!posting.isNewGrad) return;
  stats.newGrad += 1;
  const pay = decidePay(posting, cfg);
  if (pay.status === "pay_unknown") stats.payUnknown += 1;
  if (pay.status === "reject_below_bar") stats.belowBar += 1;
  const nonUs = !allowsUs(posting.location);
  if (nonUs) stats.nonUs += 1;
  if (pay.status !== "reject_below_bar" && !nonUs) stats.actionable += 1;
}

/** How often each tier should be polled. A board's priority is how many of these intervals it is overdue. */
export const TIER_INTERVAL_MS: Record<number, number> = { 1: 15 * 60_000, 2: 30 * 60_000, 3: 3 * 3_600_000 };
const intervalOf = (tier: number) => TIER_INTERVAL_MS[tier] ?? 6 * 3_600_000;
/**
 * A board never polled counts as three intervals overdue: new boards go ahead of the regular rotation, but a
 * tier 1 board that has missed three runs (because a big discovery batch arrived) still goes ahead of them.
 */
const NEVER_POLLED_SCORE = 3;

/**
 * Boards go most overdue first, relative to their tier's interval (lower tier first on a tie), so a
 * tier 1 board polled 20 minutes ago goes before a tier 3 board polled two hours ago, but no tier is starved when
 * the registry is bigger than one run's budget. ATS hosts alternate, so parallel workers are not all waiting on
 * the same host's politeness delay.
 */
export function interleaveByAts(boards: Board[], lastPolled: Map<string, number> = new Map(), now = Date.now()): Board[] {
  const score = (b: Board) => {
    const at = lastPolled.get(`${b.ats}:${b.slug}`);
    return at == null ? NEVER_POLLED_SCORE : (now - at) / intervalOf(b.tier);
  };
  const scored = boards.map((b) => ({ b, s: score(b) }));
  scored.sort((x, y) => (x.s === y.s ? x.b.tier - y.b.tier : y.s - x.s));
  const lanes = new Map<string, Board[]>();
  for (const { b } of scored) {
    const lane = lanes.get(b.ats);
    if (lane) lane.push(b);
    else lanes.set(b.ats, [b]);
  }
  const queues = [...lanes.keys()].sort().map((k) => lanes.get(k)!);
  const out: Board[] = [];
  const pos = queues.map(() => 0);
  for (let left = boards.length; left > 0; ) {
    for (let i = 0; i < queues.length; i += 1) {
      if (pos[i]! < queues[i]!.length) {
        out.push(queues[i]![pos[i]!]!);
        pos[i] = pos[i]! + 1;
        left -= 1;
      }
    }
  }
  return out;
}

/** Boards fetched at once per ATS host. Requests to one host are still spaced by the polite fetcher. */
export const POLL_PER_HOST = 2;
/**
 * More workers where one worker would mostly sit waiting: the CDN-backed APIs answer fast with a short gap, and
 * every Workday tenant is a separate host, so Workday workers never wait on each other's politeness delay.
 */
export const POLL_WORKERS: Partial<Record<Board["ats"], number>> = { greenhouse: 6, lever: 4, ashby: 6, smartrecruiters: 3, icims: 4, jobvite: 2, recruitee: 4, workday: 12, oracle: 6, eightfold: 4 };
/** A board that takes longer than this is skipped for the run and marked as timed out. */
export const BOARD_TIMEOUT_MS = 90_000;
/**
 * Per-job detail requests (Workable, SmartRecruiters) are one request each, so they are only
 * made for tier 1 boards. Greenhouse and Ashby include descriptions in the one board request.
 */
const detailsFor = (board: Board) => board.ats === "greenhouse" || board.tier === 1;

/**
 * Poll every board, several at a time, tier 1 first. Each board is synced in a few queries,
 * and unchanged postings are not written, so a full pass takes minutes, not half an hour.
 * The owner id is only used when linking rows the tracker already has.
 */
export async function pollBoards(input: {
  boards: Board[];
  companies: RegistryCompany[];
  fetchImpl: FetchLike;
  now: () => Date;
  config: FilterConfig;
  db?: Db;
  linkOwnerId?: string;
  minIntervalMs?: number;
  perHost?: number;
  boardTimeoutMs?: number;
  /** Board key (ats:slug) to last poll time in ms, for ordering. */
  lastPolled?: Map<string, number>;
  /** Stop starting new boards after this long. The GitHub job limit is 14 minutes. */
  budgetMs?: number;
}): Promise<{ stats: PollStats; postings: NormalizedPosting[]; inserted: NormalizedPosting[]; insertedRows: Array<{ id: string; posting: NormalizedPosting }> }> {
  const runStarted = Date.now();
  const http = new PoliteFetcher(input.fetchImpl, undefined, undefined, input.minIntervalMs ?? 1000);
  const stats: PollStats = { boards: 0, errors: 0, postings: 0, newGrad: 0, payUnknown: 0, belowBar: 0, nonUs: 0, actionable: 0, linked: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, ms: 0 };
  const found: NormalizedPosting[] = [];
  const inserted: NormalizedPosting[] = [];
  const insertedRows: Array<{ id: string; posting: NormalizedPosting }> = [];
  const byKey = new Map(input.companies.map((company) => [`${company.ats}:${company.slug}`, company]));
  const tracked = input.db && input.linkOwnerId ? await TrackedIndex.load(input.db, input.linkOwnerId) : null;
  const queue = interleaveByAts(input.boards, input.lastPolled);
  const deadline = input.budgetMs ? runStarted + input.budgetMs : Number.POSITIVE_INFINITY;

  async function pollOne(board: Board) {
    stats.boards += 1;
    const started = Date.now();
    let companyId: string | null = null;
    try {
      if (input.db) {
        const company = byKey.get(`${board.ats}:${board.slug}`) ?? {
          name: board.name,
          normalized: board.name.toLowerCase(),
          ats: board.ats,
          slug: board.slug,
          domain: board.domain ?? null,
          source: "known" as const,
          tier: board.tier,
        };
        companyId = await upsertCompany(input.db, company, input.now());
      }
      const timeoutMs = input.boardTimeoutMs ?? BOARD_TIMEOUT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fetched = await Promise.race([
        fetchBoard(board.ats, board.slug, http, { details: detailsFor(board) }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("board_timeout_408")), timeoutMs);
        }),
      ]).finally(() => clearTimeout(timer));
      const companyName = fetched.companyName || board.name;
      const normalized: NormalizedPosting[] = [];
      for (const job of fetched.jobs) {
        const posting = toNormalized(job, board.ats, board.slug, companyName);
        if (!posting) continue;
        tally(stats, posting, input.config);
        // Tier 1 boards (well-known employers, companies in the tracker) keep every role for tracker linking. The
        // thousands of discovered boards only keep new-grad roles, which keeps the postings table small.
        if (board.tier > 1 && !posting.isNewGrad) continue;
        normalized.push(posting);
        found.push(posting);
      }
      if (input.db && companyId) {
        const synced = await syncBoardPostings(input.db, companyId, { source: board.ats, boardSlug: board.slug }, normalized, input.now());
        for (const row of synced) {
          stats[row.change] += 1;
          if (row.change === "inserted") {
            inserted.push(row.posting);
            insertedRows.push({ id: row.id, posting: row.posting });
          }
          if (row.change === "unchanged" || !tracked) continue;
          if (await tracked.link(row.id, row.posting, input.now())) stats.linked += 1;
        }
        await markCompanyPolled(input.db, companyId, input.now(), null);
      }
      log.info("poll.board", { ats: board.ats, status: 200, jobs: fetched.jobs.length, ms: Date.now() - started });
    } catch (error) {
      stats.errors += 1;
      const code = error instanceof RobotsDenied ? "robots" : error instanceof Error && /_(\d+)$/.test(error.message) ? error.message.split("_").pop()! : "error";
      if (input.db && companyId) await markCompanyPolled(input.db, companyId, input.now(), code).catch(() => undefined);
      log.error("poll.board_failed", { ats: board.ats, status: code, ms: Date.now() - started });
    }
  }

  // One lane per ATS host with a couple of workers each, so a slow or rate-limiting host
  // (Workable, say) can only hold up its own boards, never the whole run.
  const lanes = new Map<string, Board[]>();
  for (const board of queue) {
    const lane = lanes.get(board.ats);
    if (lane) lane.push(board);
    else lanes.set(board.ats, [board]);
  }
  const workers = [...lanes.entries()].flatMap(([ats, lane]) =>
    Array.from({ length: Math.min(Math.max(1, input.perHost ?? POLL_WORKERS[ats as Board["ats"]] ?? POLL_PER_HOST), lane.length) }, async () => {
      for (let board = lane.shift(); board; board = lane.shift()) {
        if (Date.now() > deadline) {
          stats.skipped += 1 + lane.length;
          lane.length = 0;
          break;
        }
        await pollOne(board);
      }
    }),
  );
  await Promise.all(workers);
  stats.ms = Date.now() - runStarted;
  return { stats, postings: found, inserted, insertedRows };
}
