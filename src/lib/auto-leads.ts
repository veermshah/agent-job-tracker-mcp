import { and, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { jobClaims, postingTrackerLinks } from "@/db/schema";
import { addLeads } from "./claims";
import { listFreshPostings } from "./fresh-postings";
import { postMessage } from "./messages";
import type { Ctx } from "./tracker";

/** The poller's name on leads it logs and messages it posts. */
export const POLLER_AGENT = "poller";

/**
 * Turns roles the poller just found into unclaimed leads (status found), so the appliers can claim and apply
 * within minutes of a posting going live instead of waiting for a bot to scan the feed.
 *
 * Only US new-grad SWE, ML and AI roles that fit the job rules (no senior or intern titles), not below the pay bar, not already claimed, seen, or matched to
 * an application. add_job's own dedupe makes this safe to run on every poll. When anything new is logged, one
 * message to "any" tells the appliers how many are waiting.
 */
export async function promoteFreshLeads(ctx: Ctx, opts: { payBarUsd: number; caps: Record<string, number>; hours?: number; max?: number; ownerId?: string }) {
  const page = await listFreshPostings(ctx, { hours: opts.hours ?? 6, categories: ["ai", "ml", "swe"], hideClaimed: true, hideBelowBar: true, fitOnly: true, limit: 300 }, { payBarUsd: opts.payBarUsd });
  let candidates = page.postings;
  if (candidates.length) {
    const linked = await ctx.db
      .select({ postingId: postingTrackerLinks.postingId })
      .from(postingTrackerLinks)
      .where(and(eq(postingTrackerLinks.ownerId, opts.ownerId ?? ctx.userId), inArray(postingTrackerLinks.postingId, candidates.map((p) => p.id)), isNotNull(postingTrackerLinks.applicationId)));
    const applied = new Set(linked.map((l) => l.postingId));
    candidates = candidates.filter((p) => !applied.has(p.id));
  }
  candidates = candidates.slice(0, opts.max ?? 50);

  const added: Array<{ company: string; title: string }> = [];
  let existing = 0;
  let unsure = 0;
  for (let i = 0; i < candidates.length; i += 25) {
    const chunk = candidates.slice(i, i + 25);
    const results = await addLeads(
      ctx,
      chunk.map((p) => ({
        company: p.company,
        title: p.title,
        url: p.url,
        location: p.location,
        baseMin: p.payMin,
        baseMax: p.payMax,
        currency: p.currency,
        source: POLLER_AGENT,
        foundBy: POLLER_AGENT,
        postedOn: p.postedAt?.slice(0, 10) ?? null,
      })),
      opts,
    );
    results.results.forEach((r, j) => {
      if (r.result === "added") added.push({ company: chunk[j]!.company, title: chunk[j]!.title });
      else if (r.result === "existing") existing += 1;
      else unsure += 1;
    });
  }
  if (added.length) {
    const sample = added.slice(0, 5).map((a) => `${a.company} (${a.title})`).join("; ");
    await postMessage(ctx, {
      to: "any",
      from: POLLER_AGENT,
      text: `${added.length} new US role${added.length === 1 ? "" : "s"} ready to claim: ${sample}${added.length > 5 ? "; and more" : ""}. Call list_jobs with status found, then claim_job and apply. Fresh roles fill fast.`,
    });
  }
  return { considered: candidates.length, added: added.length, existing, possible_duplicates: unsure, non_us_hidden: page.nonUsHidden };
}

/** Unclaimed leads logged in the last day, newest first. The briefing puts these at the top. */
export async function waitingLeads(ctx: Ctx, hours = 24) {
  const since = new Date(ctx.now().getTime() - hours * 3_600_000);
  return ctx.db
    .select({ id: jobClaims.id, company: jobClaims.company, role: jobClaims.role, createdAt: jobClaims.createdAt })
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.status, "found"), isNull(jobClaims.claimedBy), gte(jobClaims.createdAt, since)));
}
