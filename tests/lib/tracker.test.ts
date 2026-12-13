import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { getBriefing } from "@/lib/briefing";
import { draftFollowUp } from "@/lib/drafts";
import { ingestEmail, resolveEmail } from "@/lib/ingest";
import { nextStage } from "@/lib/stages";
import { getApplicationDetail, getChanges, getPipeline, getStats, linkContact, recordEvent, saveApplication, scheduleFollowUp } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, email, NOW, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("stage machine", () => {
  it("only moves forward, but terminal outcomes always apply", () => {
    expect(nextStage("interviewing", "application_received")).toBe("interviewing");
    expect(nextStage("applied", "interview_invite")).toBe("interviewing");
    expect(nextStage("interviewing", "rejection")).toBe("rejected");
    expect(nextStage("rejected", "application_received")).toBe("rejected");
    expect(nextStage("rejected", "interview_invite")).toBe("interviewing");
    expect(nextStage("offer", "offer_accepted")).toBe("accepted");
  });
});

describe("saveApplication", () => {
  it("dedups the same posting by title, req id and URL", async () => {
    const ctx = ctxFor(db);
    const a = await saveApplication(ctx, { company: "Stripe, Inc.", title: "Software Engineer, New Grad", jobUrl: "https://stripe.com/jobs/123?src=li" });
    expect(a.created).toBe(true);
    const b = await saveApplication(ctx, { company: "stripe", title: "New Grad Software Engineer" });
    expect(b.created).toBe(false);
    expect(b.matchedBy).toBe("title");
    expect(b.application.id).toBe(a.application.id);
    const c = await saveApplication(ctx, { company: "Stripe", title: "SWE Intern", jobUrl: "https://stripe.com/jobs/123" });
    expect(c.matchedBy).toBe("job_url");
    const d = await saveApplication(ctx, { company: "Stripe", title: "Product Designer" });
    expect(d.created).toBe(true);
  });

  it("keeps users apart", async () => {
    await seedUser(db, "u2", "other@x.com", "Other");
    await saveApplication(ctxFor(db), { company: "Stripe", title: "SWE" });
    const p = await getPipeline(ctxFor(db, "u2"), {});
    expect(p.total_matching).toBe(0);
  });
});

describe("ingestEmail", () => {
  it("creates an application from a confirmation, then moves it on a later rejection in the same thread", async () => {
    const ctx = ctxFor(db);
    const first = await ingestEmail(ctx, email({ messageId: "g1", threadId: "th1", date: daysAgo(10).toISOString() }));
    expect(first.status).toBe("created_application");
    expect(first.company).toBe("Acme");
    const again = await ingestEmail(ctx, email({ messageId: "g1", threadId: "th1" }));
    expect(again.status).toBe("duplicate");
    const rej = await ingestEmail(
      ctx,
      email({ messageId: "g2", threadId: "th1", subject: "Your application", text: "Unfortunately, we have decided to move forward with other candidates.", date: daysAgo(2).toISOString() }),
    );
    expect(rej.status).toBe("matched");
    expect(rej.application_id).toBe(first.application_id);
    expect(rej.stage_after).toBe("rejected");
    const detail = await getApplicationDetail(ctx, first.application_id!);
    expect(detail.timeline.map((e) => e.kind)).toEqual(["applied", "application_received", "rejection"]);
    expect(detail.emails).toHaveLength(2);
  });

  it("matches an email to the existing application at that company", async () => {
    const ctx = ctxFor(db);
    const app = await saveApplication(ctx, { company: "Notion", title: "Software Engineer" });
    const r = await ingestEmail(ctx, email({ from: "Jane <jane@notion.so>", subject: "Next steps with Notion", text: "We'd like to invite you to a technical interview. Please share your availability." }));
    expect(r.status).toBe("matched");
    expect(r.application_id).toBe(app.application.id);
    expect(r.stage_after).toBe("interviewing");
    const detail = await getApplicationDetail(ctx, app.application.id);
    expect(detail.contacts[0]?.email).toBe("jane@notion.so");
  });

  it("sends ambiguous and unknown-company emails to review instead of guessing", async () => {
    const ctx = ctxFor(db);
    await saveApplication(ctx, { company: "Notion", title: "Software Engineer" });
    await saveApplication(ctx, { company: "Notion", title: "Data Scientist" });
    const amb = await ingestEmail(ctx, email({ from: "Jane <jane@notion.so>", subject: "Next steps with Notion", text: "We'd like to invite you to an interview. Please share your availability." }));
    expect(amb.status).toBe("needs_review");
    expect(amb.review_reason).toMatch(/^ambiguous/);
    const unknown = await ingestEmail(ctx, email({ from: "no-reply@greenhouse.io", subject: "Update", text: "Unfortunately we regret to inform you that we will not be moving forward." }));
    expect(unknown.status).toBe("needs_review");
    const fixed = await resolveEmail(ctx, { emailId: unknown.email_id!, action: "create", company: "Mystery Co", title: "SWE" });
    expect(fixed.stage_after).toBe("rejected");
  });

  it("an agent hint overrides the rules", async () => {
    const ctx = ctxFor(db);
    const r = await ingestEmail(ctx, { ...email({ from: "Bob <bob@example.org>", subject: "hey", text: "lets talk friday about the role" }), hint: { kind: "interview_invite", company: "Tiny Startup", role: "Founding Engineer" } });
    expect(r.status).toBe("created_application");
    expect(r.stage_after).toBe("interviewing");
  });

  it("skips job alerts and personal mail without storing them", async () => {
    const r = await ingestEmail(ctxFor(db), email({ from: "LinkedIn <jobalerts-noreply@linkedin.com>", subject: "New jobs for you", text: "Recommended jobs" }));
    expect(r.status).toBe("skipped");
  });
});

describe("briefing, drafts, changes and stats", () => {
  it("ranks what needs action and suggests the next call", async () => {
    const ctx = ctxFor(db);
    const oa = await ingestEmail(ctx, email({ from: "CodeSignal <noreply@codesignal.com>", subject: "Globex invited you to an assessment", text: "Globex has invited you to complete a coding assessment for the role of Software Engineer. Complete it within 2 days.", date: daysAgo(1).toISOString() }));
    expect(oa.status).toBe("created_application");
    const quiet = await saveApplication(ctx, { company: "Figma", title: "SWE", appliedAt: daysAgo(40) });
    const stale = await saveApplication(ctx, { company: "Linear", title: "SWE", stage: "screening", appliedAt: daysAgo(20) });
    const { applications } = await import("@/db/schema");
    const { eq } = await import("drizzle-orm");
    await db.update(applications).set({ lastInboundAt: daysAgo(12) }).where(eq(applications.id, stale.application.id));
    await scheduleFollowUp(ctx, { applicationId: stale.application.id, dueOn: "2026-11-24", kind: "check_in", reason: "Promised to check in after Thanksgiving" });

    const b = await getBriefing(ctx);
    const types = b.items.map((i) => i.type);
    expect(types[0]).toBe("assessment_due");
    expect(b.items[0]?.priority).toBe(1);
    expect(types).toContain("follow_up_due");
    expect(types).toContain("likely_ghosted");
    const ghost = b.items.find((i) => i.type === "likely_ghosted");
    expect(ghost?.application_id).toBe(quiet.application.id);
    expect(ghost?.suggested_action?.tool).toBe("update_job");
  });

  it("drafts a check-in to the recruiter without sending anything", async () => {
    const ctx = ctxFor(db);
    const app = await saveApplication(ctx, { company: "Linear", title: "Software Engineer", appliedAt: daysAgo(14) });
    await linkContact(ctx, { applicationId: app.application.id, name: "Kim Park", email: "kim@linear.app", role: "recruiter" });
    const d = await draftFollowUp(ctx, app.application.id, "check_in");
    expect(d.status).toBe("draft_only");
    expect(d.to).toBe("kim@linear.app");
    expect(d.body).toMatch(/^Hi Kim,/);
    expect(d.body).toContain("Alex");
    expect(d.body).not.toMatch(/—/);
  });

  it("reports changes since a cursor and funnel stats", async () => {
    const ctx = ctxFor(db);
    const a = await saveApplication(ctx, { company: "Globex", title: "SWE", source: "linkedin", appliedAt: daysAgo(10) });
    const first = await getChanges(ctx, undefined);
    expect(first.changes.length).toBe(1);
    const later = ctxFor(db, "u1", new Date(NOW.getTime() + 60_000));
    await recordEvent(later, { applicationId: a.application.id, kind: "interview_invite", occurredAt: later.now(), source: "agent", dedupeKey: "x1" });
    const next = await getChanges(later, first.next_cursor);
    expect(next.changes.map((c) => c.kind)).toEqual(["interview_invite"]);
    const stats = await getStats(later);
    expect(stats.applications).toBe(1);
    expect(stats.interview_rate_pct).toBe(100);
    expect(stats.median_days_to_first_reply).toBe(10);
  });
});
