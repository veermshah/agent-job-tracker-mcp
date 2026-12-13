import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { jobClaims, jobOutcomes } from "@/db/schema";
import { claimJob, listActivity, listClaims, lookupJob, markSeen, updateClaim } from "@/lib/claims";
import { normalizeJobUrl } from "@/lib/posting-key";
import { saveApplication } from "@/lib/tracker";
import { eq } from "drizzle-orm";
import { createTestDb } from "../helpers/db";
import { NOW, ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const URL = "https://www.linkedin.com/jobs/view/999/?utm_source=share&trk=public";
const SAME = "https://linkedin.com/jobs/view/999";

describe("posting keys", () => {
  it("strips tracking params and www", () => {
    expect(normalizeJobUrl(URL)).toBe(normalizeJobUrl(SAME));
    expect(normalizeJobUrl("https://boards.greenhouse.io/acme/jobs/123?gh_jid=123&utm_medium=email")).toBe("https://boards.greenhouse.io/acme/jobs/123?gh_jid=123");
  });
});

describe("claim_job", () => {
  const opts = { staleAfterMs: 12 * 3_600_000, caps: {} as Record<string, number>, payBarUsd: 125_000 };

  it("lets one assistant win a concurrent claim and tells the other who holds it", async () => {
    const ctx = ctxFor(db);
    const [a, b] = await Promise.all([
      claimJob(ctx, { company: "Globex", role: "SWE", url: URL, claimedBy: "claude" }, opts),
      claimJob(ctx, { company: "Globex", role: "SWE", url: SAME, postingId: "REQ-15", claimedBy: "grok" }, opts),
    ]);
    const wins = [a, b].filter((r) => r.acquired);
    expect(wins).toHaveLength(1);
    const loser = [a, b].find((r) => !r.acquired)!;
    expect(loser.held_by).toBe(wins[0]!.held_by);
    expect(loser.status).toBe("claimed");
    const rows = await db.select().from(jobClaims);
    expect(rows).toHaveLength(1);
  });

  it("is idempotent for the holder and blocks a second assistant", async () => {
    const ctx = ctxFor(db);
    const first = await claimJob(ctx, { company: "Notion", role: "SWE", postingId: "REQ 99", claimedBy: "muse" }, opts);
    const again = await claimJob(ctx, { company: "Notion", role: "SWE", postingId: "req-99", claimedBy: "muse" }, opts);
    const other = await claimJob(ctx, { company: "Notion", role: "SWE", postingId: "REQ-99", claimedBy: "claude" }, opts);
    expect(first.acquired).toBe(true);
    expect(again.acquired).toBe(true);
    expect(other.acquired).toBe(false);
    expect(other.held_by).toBe("muse");
    expect(await db.select().from(jobClaims)).toHaveLength(1);
  });

  it("reclaims only a stale in-progress claim", async () => {
    const ctx = ctxFor(db, "u1", NOW);
    await claimJob(ctx, { company: "Linear", role: "SWE", url: SAME, claimedBy: "claude" }, { ...opts, staleAfterMs: 3_600_000 });
    const later = ctxFor(db, "u1", new Date(NOW.getTime() + 30 * 60_000));
    const tooSoon = await claimJob(later, { company: "Linear", role: "SWE", url: SAME, claimedBy: "grok" }, { ...opts, staleAfterMs: 3_600_000 });
    expect(tooSoon.acquired).toBe(false);
    const after = ctxFor(db, "u1", new Date(NOW.getTime() + 4 * 3_600_000));
    const reclaimed = await claimJob(after, { company: "Linear", role: "SWE", url: SAME, claimedBy: "grok" }, { ...opts, staleAfterMs: 3_600_000 });
    expect(reclaimed.acquired).toBe(true);
    expect(reclaimed.reclaimed).toBe(true);
    await updateClaim(after, { url: SAME, claimedBy: "grok", status: "submitted", noResumeReason: "test" }, 125_000);
    const stuck = await claimJob(ctxFor(db, "u1", new Date(NOW.getTime() + 48 * 3_600_000)), { company: "Linear", role: "SWE", url: SAME, claimedBy: "muse" }, { ...opts, staleAfterMs: 3_600_000 });
    expect(stuck.acquired).toBe(false);
    expect(stuck.status).toBe("submitted");
  });

  it("enforces a company cap under concurrency", async () => {
    const ctx = ctxFor(db);
    const caps = { globex: 1 };
    const [a, b] = await Promise.all([
      claimJob(ctx, { company: "Globex", role: "SWE", url: "https://jobs.example.com/a", claimedBy: "claude" }, { ...opts, caps }),
      claimJob(ctx, { company: "Globex Inc.", role: "Designer", url: "https://jobs.example.com/b", claimedBy: "grok" }, { ...opts, caps }),
    ]);
    const wins = [a, b].filter((r) => r.acquired);
    const capped = [a, b].find((r) => r.cap_reached);
    expect(wins).toHaveLength(1);
    expect(capped?.cap_reached).toBe(true);
    expect(capped?.max).toBe(1);
    expect(await db.select().from(jobClaims)).toHaveLength(1);
  });

  it("keeps outcome history and filters list_jobs", async () => {
    const ctx = ctxFor(db);
    const claimed = await claimJob(ctx, { company: "Stripe", role: "SWE", url: "https://stripe.com/jobs/1", claimedBy: "grok" }, opts);
    const id = (claimed.job as { id: string }).id;
    await updateClaim(ctx, { id, claimedBy: "grok", status: "submitted", noResumeReason: "test", baseMin: 140_000, baseMax: 180_000, currency: "USD", outcomeKind: "confirmation", outcomeOn: "2026-12-01" }, 125_000);
    await updateClaim(ctx, { id, claimedBy: "grok", outcomeKind: "oa", outcomeOn: "2026-12-05" }, 125_000);
    await updateClaim(ctx, { id, claimedBy: "grok", outcomeKind: "oa", outcomeOn: "2026-12-05" }, 125_000);
    const history = await db.select().from(jobOutcomes).where(eq(jobOutcomes.claimId, id));
    expect(history.map((h) => h.kind).sort()).toEqual(["confirmation", "oa"]);
    const looked = await lookupJob(ctx, { url: "https://stripe.com/jobs/1?utm_source=x" }, { caps: {}, payBarUsd: 125_000 });
    expect(looked.claim).toMatchObject({ meets_bar: true, status: "submitted" });
    expect(looked.outcomes).toHaveLength(2);
    await markSeen(ctx, { url: "https://stripe.com/jobs/2", reason: "below bar", seenBy: "muse" });
    const seen = await lookupJob(ctx, { url: "https://stripe.com/jobs/2" }, { caps: {}, payBarUsd: 125_000 });
    expect(seen.seen).toMatchObject({ seen_by: "muse", reason: "below bar" });
    expect(seen.claim).toBeNull();
    const listed = await listClaims(ctx, { meetsBar: true, limit: 10 }, 125_000);
    expect(listed.jobs).toHaveLength(1);
    const low = await listClaims(ctx, { meetsBar: false, limit: 10 }, 125_000);
    expect(low.jobs).toHaveLength(0);
  });

  it("stores salary, links, a deadline, and who did it", async () => {
    const ctx = { ...ctxFor(db), actor: "grok" };
    const claimed = await claimJob(ctx, { company: "Stripe", role: "SWE", url: "https://stripe.com/jobs/9", claimedBy: "grok" }, opts);
    const id = (claimed.job as { id: string }).id;
    const closes = new Date(NOW.getTime() + 3 * 86_400_000);
    await updateClaim(
      ctx,
      { id, claimedBy: "grok", baseMin: 100_000, baseMax: 120_000, currency: "USD", resumeUrl: "https://example.com/resume.pdf", answersUrl: "https://example.com/answers", closesAt: closes },
      125_000,
    );
    const soon = await listClaims(ctx, { dueWithinDays: 5, fields: "detail" }, 125_000);
    expect(soon.jobs[0]).toMatchObject({ meets_bar: false, resume_url: "https://example.com/resume.pdf", answers_url: "https://example.com/answers" });
    expect(await listClaims(ctx, { dueWithinDays: 1 }, 125_000)).toMatchObject({ jobs: [] });
    const activity = await listActivity(ctx, { actor: "grok", tool: "claim_job" });
    expect(activity.events[0]).toMatchObject({ actor: "grok", tool: "claim_job", action: "acquired", target_id: id });
    expect(activity.events.some((e) => e.action === "cap_reached")).toBe(false);
  });

  it("updates posting id and url and keeps the dedupe keys in sync", async () => {
    const ctx = ctxFor(db);
    const original = "https://example.com/jobs/old";
    const claimed = await claimJob(ctx, { company: "NVIDIA", role: "SWE", url: original, claimedBy: "grok" }, opts);
    const id = (claimed.job as { id: string }).id;
    expect((claimed.job as { posting_id: string | null }).posting_id).toBeNull();
    const posted = await updateClaim(ctx, { id, claimedBy: "grok", postingId: "4735080006" }, 125_000);
    expect(posted.job).toMatchObject({ posting_id: "4735080006", url: original });
    const [afterId] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    expect(afterId).toMatchObject({ postingId: "4735080006", postingKey: "id:4735080006", urlKey: original });
    const byPosting = await lookupJob(ctx, { postingId: "4735080006" }, { caps: {}, payBarUsd: 125_000 });
    expect(byPosting.claim?.id).toBe(id);
    const nextUrl = "https://www.example.com/jobs/new?utm_source=share";
    const moved = await updateClaim(ctx, { id, claimedBy: "grok", url: nextUrl }, 125_000);
    expect(moved.job).toMatchObject({ posting_id: "4735080006", url: nextUrl });
    const [afterUrl] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    expect(afterUrl).toMatchObject({ postingKey: "id:4735080006", urlKey: "https://example.com/jobs/new" });
    expect((await lookupJob(ctx, { url: nextUrl }, { caps: {}, payBarUsd: 125_000 })).claim?.id).toBe(id);
    expect((await lookupJob(ctx, { url: original }, { caps: {}, payBarUsd: 125_000 })).claim).toBeNull();
    const again = await claimJob(ctx, { company: "NVIDIA", role: "SWE", postingId: "4735080006", claimedBy: "grok" }, opts);
    expect(again.job).toMatchObject({ id });
    expect(await db.select().from(jobClaims)).toHaveLength(1);
  });

  it("refuses a posting id or URL that another claim already uses", async () => {
    const ctx = ctxFor(db);
    await claimJob(ctx, { company: "NVIDIA", role: "SWE", postingId: "4735080006", url: "https://example.com/jobs/a", claimedBy: "grok" }, opts);
    const other = await claimJob(ctx, { company: "AMD", role: "SWE", postingId: "999", url: "https://example.com/jobs/other", claimedBy: "grok" }, opts);
    await expect(updateClaim(ctx, { id: (other.job as { id: string }).id, claimedBy: "grok", postingId: "4735080006" }, 125_000)).rejects.toThrow(/posting id or URL/);
  });

  it("links a claim to a pipeline application", async () => {
    const ctx = ctxFor(db);
    const saved = await saveApplication(ctx, { company: "Globex", title: "SWE" });
    const claimed = await claimJob(ctx, { company: "Globex", role: "SWE", url: "https://example.com/jobs/globex", claimedBy: "grok" }, opts);
    const id = (claimed.job as { id: string }).id;
    const linked = await updateClaim(ctx, { id, claimedBy: "grok", applicationId: saved.application.id }, 125_000);
    expect(linked.job).toMatchObject({ application_id: saved.application.id });
    const [row] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    expect(row?.applicationId).toBe(saved.application.id);
    await expect(updateClaim(ctx, { id, claimedBy: "grok", applicationId: "app_missing" }, 125_000)).rejects.toThrow(/application/);
  });

  it("does not show another user's claims", async () => {
    await seedUser(db, "u2", "other@example.com", "Other");
    await claimJob(ctxFor(db), { company: "Globex", role: "SWE", url: SAME, claimedBy: "claude" }, opts);
    const other = await lookupJob(ctxFor(db, "u2"), { url: SAME }, { caps: {}, payBarUsd: 125_000 });
    expect(other.claim).toBeNull();
  });
});
