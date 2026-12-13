import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { resumes } from "@/db/schema";
import { getBriefing } from "@/lib/briefing";
import { draftFollowUp } from "@/lib/drafts";
import { linkContact, recordEvent, saveApplication, weekGoal } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

async function storeResume(applicationId: string, score: number, id: string) {
  await db.insert(resumes).values({
    id,
    userId: "u1",
    applicationId,
    agent: "claude",
    source: "text",
    contentHash: id,
    postingHash: id,
    dedupeKey: id,
    score,
    breakdown: {},
  } as typeof resumes.$inferInsert);
}

describe("referral suggestions", () => {
  it("suggests a referral for fresh strong matches only, naming a non-recruiter contact", async () => {
    const ctx = ctxFor(db);
    const strong = await saveApplication(ctx, { company: "Globex", title: "Software Engineer", appliedAt: daysAgo(3), jobUrl: "https://jobs.ashbyhq.com/globex/1" });
    const weak = await saveApplication(ctx, { company: "Brex", title: "Software Engineer", appliedAt: daysAgo(3) });
    const old = await saveApplication(ctx, { company: "Plaid", title: "Software Engineer", appliedAt: daysAgo(40) });
    const replied = await saveApplication(ctx, { company: "Mercury", title: "Software Engineer", appliedAt: daysAgo(5) });
    await storeResume(strong.application.id, 88, "rs_1");
    await storeResume(weak.application.id, 61, "rs_2");
    await storeResume(old.application.id, 95, "rs_3");
    await storeResume(replied.application.id, 90, "rs_4");
    await recordEvent(ctx, { applicationId: replied.application.id, kind: "reply_received", occurredAt: daysAgo(1), source: "agent", dedupeKey: "r1" });
    await linkContact(ctx, { companyId: strong.application.companyId, name: "Rita Recruiter", email: "rita@globex.com", role: "recruiter" });
    await linkContact(ctx, { companyId: strong.application.companyId, name: "Sam Engineer", email: "sam@globex.com", role: "other" });

    const asks = (await getBriefing(ctx, { limit: 50 })).items.filter((i) => i.type === "ask_for_referral");
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ application_id: strong.application.id, priority: 2, title: "Ask Sam Engineer for a referral at Globex", suggested_action: { tool: "network", arguments: { action: "find_referrers", application_id: strong.application.id } } });

    const draft = await draftFollowUp(ctx, strong.application.id, "referral");
    expect(draft).toMatchObject({ status: "draft_only", to: "sam@globex.com" });
    expect(draft.body).toMatch(/^Hi Sam,/);
    expect(draft.body).toContain("https://jobs.ashbyhq.com/globex/1");

    await linkContact(ctx, { applicationId: strong.application.id, companyId: strong.application.companyId, name: "Sam Engineer", email: "sam@globex.com", role: "referral" });
    expect((await getBriefing(ctx, { limit: 50 })).items.some((i) => i.type === "ask_for_referral")).toBe(false);
  });

  it("asks the agent to find someone when no contact is on file", async () => {
    const ctx = ctxFor(db);
    const app = await saveApplication(ctx, { company: "Globex", title: "Software Engineer", appliedAt: daysAgo(2) });
    await storeResume(app.application.id, 85, "rs_9");
    const ask = (await getBriefing(ctx)).items.find((i) => i.type === "ask_for_referral");
    expect(ask?.title).toBe("Find a referral at Globex");
    const draft = await draftFollowUp(ctx, app.application.id, "referral");
    expect(draft.to).toBeNull();
    expect(draft.body).toMatch(/^Hi \[name\],/);
  });
});

describe("weekly goal", () => {
  it("with no number set, aims to beat the best recent week", () => {
    expect(weekGoal(9, null, [24, 1, 2])).toEqual({ applied: 9, goal: "as many as possible", target: 25, best_recent_week: 24, remaining: 16 });
    expect(weekGoal(3, 10, [24])).toMatchObject({ goal: 10, target: 10, remaining: 7 });
  });

  it("the briefing reports this week's pace", async () => {
    const ctx = ctxFor(db);
    await saveApplication(ctx, { company: "A", title: "SWE", appliedAt: daysAgo(1) });
    await saveApplication(ctx, { company: "B", title: "SWE", appliedAt: daysAgo(8) });
    await saveApplication(ctx, { company: "C", title: "SWE", appliedAt: daysAgo(9) });
    expect((await getBriefing(ctx)).this_week).toEqual({ applied: 1, goal: "as many as possible", target: 3, best_recent_week: 2, remaining: 2 });
  });
});
