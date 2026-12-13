import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { activityLog, jobClaims } from "@/db/schema";
import { addLeads, claimJob, listClaims } from "@/lib/claims";
import { markSeen } from "@/lib/claims";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const opts = { payBarUsd: 125_000, caps: {} as Record<string, number> };

describe("add_job", () => {
  it("dedupes the same normalized url under concurrency", async () => {
    const ctx = { ...ctxFor(db), actor: "grok" };
    const lead = { company: "Globex", title: "SWE", url: "https://www.linkedin.com/jobs/view/42?utm_source=x", foundBy: "grok", baseMax: 140_000, currency: "USD" };
    const [a, b] = await Promise.all([
      addLeads(ctx, [lead], opts),
      addLeads(ctx, [{ ...lead, url: "https://linkedin.com/jobs/view/42" }], opts),
    ]);
    const rows = [...a.results, ...b.results];
    expect(rows.filter((r) => r.result === "added")).toHaveLength(1);
    expect(rows.filter((r) => r.result === "existing")).toHaveLength(1);
    expect(rows[0]!.id).toBe(rows[1]!.id);
    expect(rows[0]!.status).toBe("found");
    expect(rows[0]!.holder).toBeNull();
    expect(await db.select().from(jobClaims)).toHaveLength(1);
  });

  it("dedupes normalized company and title even when the urls differ", async () => {
    const ctx = ctxFor(db);
    const first = await addLeads(ctx, [{ company: "Globex Inc.", title: "SWE", url: "https://jobs.example.com/a", foundBy: "claude" }], opts);
    const second = await addLeads(ctx, [{ company: "Globex", title: "Software Engineer", url: "https://jobs.example.com/b", foundBy: "muse" }], opts);
    expect(second.results[0]).toMatchObject({ result: "existing", id: first.results[0]!.id, status: "found" });
    expect(await db.select().from(jobClaims)).toHaveLength(1);
  });

  it("flags pay, cap, and seen postings", async () => {
    const ctx = ctxFor(db);
    await markSeen(ctx, { url: "https://example.com/seen", reason: "rejected", seenBy: "muse" });
    await claimJob(ctx, { company: "Hooli", role: "SWE", url: "https://example.com/taken", claimedBy: "claude" }, { staleAfterMs: 0, caps: { hooli: 1 }, payBarUsd: 125_000 });
    const logged = await addLeads(
      ctx,
      [
        { company: "Notion", title: "SWE", url: "https://example.com/low", foundBy: "grok", baseMax: 120_000, currency: "USD" },
        { company: "Linear", title: "SWE", url: "https://example.com/unknown", foundBy: "grok" },
        { company: "Hooli", title: "MLE", url: "https://example.com/capped", foundBy: "grok", baseMax: 180_000, currency: "USD" },
        { company: "Seen Co", title: "SWE", url: "https://example.com/seen?utm_medium=email", foundBy: "grok", baseMax: 180_000, currency: "USD" },
      ],
      { payBarUsd: 125_000, caps: { hooli: 1 } },
    );
    expect(logged.results.map((r) => r.flags)).toEqual([["below_bar"], ["unknown_pay"], ["over_cap"], ["seen"]]);
    const listed = await listClaims(ctx, { status: "found" }, 125_000, { hooli: 1 });
    expect(listed.jobs).toHaveLength(4);
    expect(listed.jobs.every((j) => j.status === "found" && Array.isArray(j.flags))).toBe(true);
  });

  it("promotes a found lead on claim without a second row", async () => {
    const ctx = { ...ctxFor(db), actor: "grok" };
    const logged = await addLeads(ctx, [{ company: "Stripe", title: "SWE", url: "https://stripe.com/jobs/9", foundBy: "grok", baseMax: 160_000, currency: "USD" }], opts);
    const id = logged.results[0]!.id;
    const [a, b] = await Promise.all([
      claimJob(ctx, { company: "Stripe", role: "SWE", url: "https://stripe.com/jobs/9", claimedBy: "claude" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 }),
      claimJob(ctx, { company: "Stripe", role: "Software Engineer", url: "https://other.example/jobs/9", claimedBy: "muse" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 }),
    ]);
    const wins = [a, b].filter((r) => r.acquired);
    expect(wins).toHaveLength(1);
    expect(wins[0]!.status).toBe("claimed");
    const loser = [a, b].find((r) => !r.acquired)!;
    expect(loser.held_by).toBe(wins[0]!.held_by);
    const rows = await db.select().from(jobClaims);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(id);
    expect(rows[0]!.status).toBe("claimed");
    const activity = await db.select().from(activityLog).where(eq(activityLog.tool, "add_job"));
    expect(activity[0]?.action).toBe("added");
  });
});
