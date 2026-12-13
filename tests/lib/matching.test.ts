import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { emails } from "@/db/schema";
import { splitApplication } from "@/lib/extras";
import { ingestEmail } from "@/lib/ingest";
import { getApplication, getApplicationDetail, getPipeline, saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, email, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const confirmation = (company: string, role: string, over: Parameters<typeof email>[0] = {}) =>
  email({ from: `${company} <no-reply@greenhouse.io>`, subject: `Thank you for applying to ${company}`, text: `Hi Alex, thank you for applying to the ${role} position at ${company}. We will review your application.`, ...over });
const rejection = (company: string, role: string | null, over: Parameters<typeof email>[0] = {}) =>
  email({
    from: `${company} <no-reply@greenhouse.io>`,
    subject: `Your application to ${company}`,
    text: role
      ? `Thank you for your application for the ${role} position at ${company}. Unfortunately, we have decided to move forward with other candidates.`
      : `Hi Alex, unfortunately we will not be moving forward with your application at ${company}.`,
    ...over,
  });

describe("matching emails to the right posting", () => {
  it("keeps every role at one company apart; a rejection closes only its own role", async () => {
    const ctx = ctxFor(db);
    const sde = await ingestEmail(ctx, confirmation("Amazon", "Software Development Engineer, Annapurna Labs", { date: daysAgo(40).toISOString() }));
    const de = await ingestEmail(ctx, confirmation("Amazon", "Data Engineer Intern", { date: daysAgo(35).toISOString() }));
    expect(sde.status).toBe("created_application");
    expect(de.status).toBe("created_application");
    expect(de.application_id).not.toBe(sde.application_id);

    const rej = await ingestEmail(ctx, rejection("Amazon", "Data Engineer Intern", { date: daysAgo(5).toISOString() }));
    expect(rej.status).toBe("matched");
    expect(rej.application_id).toBe(de.application_id);
    expect((await getApplication(ctx, de.application_id!)).stage).toBe("rejected");
    expect((await getApplication(ctx, sde.application_id!)).stage).toBe("applied");
  });

  it("never closes a differently titled application: one rejection at a company with several open roles goes to review", async () => {
    const ctx = ctxFor(db);
    const roles = ["Systems Software Engineer Intern", "Hardware Verification Intern", "GPU Architecture Intern"];
    const ids = [];
    for (const r of roles) ids.push((await ingestEmail(ctx, confirmation("NVIDIA", r, { date: daysAgo(30).toISOString() }))).application_id);
    expect(new Set(ids).size).toBe(3);

    const rej = await ingestEmail(ctx, rejection("NVIDIA", "Deep Learning Compiler Intern"));
    expect(rej.status).toBe("needs_review");
    expect(rej.review_reason).toMatch(/^ambiguous/);
    expect(rej.application_id).toBeNull();
    for (const id of ids) expect((await getApplication(ctx, id!)).stage).toBe("applied");

    // With one open role and a rejection for another title, still review, never close the open one.
    const one = await saveApplication(ctx, { company: "Stripe", title: "Backend Engineer" });
    const r2 = await ingestEmail(ctx, rejection("Stripe", "Data Engineer Intern"));
    expect(r2.status).toBe("needs_review");
    expect((await getApplication(ctx, one.application.id)).stage).toBe("applied");
  });

  it("a titled rejection at a company with nothing open creates its own closed application", async () => {
    const ctx = ctxFor(db);
    const old = await ingestEmail(ctx, confirmation("Amazon", "Software Development Engineer, Annapurna Labs", { threadId: "a1", date: daysAgo(60).toISOString() }));
    await ingestEmail(ctx, rejection("Amazon", null, { threadId: "a1", date: daysAgo(50).toISOString() }));
    const r = await ingestEmail(ctx, rejection("Amazon", "Data Engineer Intern", { date: daysAgo(2).toISOString() }));
    expect(r.status).toBe("created_application");
    expect(r.application_id).not.toBe(old.application_id);
    expect((await getApplication(ctx, r.application_id!)).title).toBe("Data Engineer Intern");
    expect(r.stage_after).toBe("rejected");
  });

  it("an untitled email still falls back to the only open application, and fills in a placeholder title", async () => {
    const ctx = ctxFor(db);
    const first = await ingestEmail(ctx, email({ from: "Figma <no-reply@greenhouse.io>", subject: "Thanks for applying to Figma", text: "Hi Alex, thanks for applying to Figma. We will review your application.", date: daysAgo(20).toISOString() }));
    expect(first.status).toBe("created_application");
    expect((await getApplication(ctx, first.application_id!)).title).toBe("Unknown role");
    const rej = await ingestEmail(ctx, rejection("Figma", "Product Engineer", { date: daysAgo(3).toISOString() }));
    expect(rej.application_id).toBe(first.application_id);
    const app = await getApplication(ctx, first.application_id!);
    expect(app.title).toBe("Product Engineer");
    expect(app.stage).toBe("rejected");
  });

  it("a confirmation for the same role months after a rejection starts a new application", async () => {
    const ctx = ctxFor(db);
    const first = await ingestEmail(ctx, confirmation("Globex", "Software Engineer", { threadId: "r1", date: daysAgo(200).toISOString() }));
    const rej = await ingestEmail(ctx, rejection("Globex", null, { threadId: "r1", date: daysAgo(180).toISOString() }));
    expect(rej.stage_after).toBe("rejected");

    const again = await ingestEmail(ctx, confirmation("Globex", "Software Engineer", { threadId: "r2", date: daysAgo(10).toISOString() }));
    expect(again.status).toBe("created_application");
    expect(again.application_id).not.toBe(first.application_id);
    expect((await getApplication(ctx, first.application_id!)).stage).toBe("rejected");
    const cycle2 = await getApplication(ctx, again.application_id!);
    expect(cycle2.stage).toBe("applied");
    expect(cycle2.appliedAt?.toISOString()).toBe(daysAgo(10).toISOString());

    // Later mail for that title goes to the live cycle, not the closed one.
    const invite = await ingestEmail(
      ctx,
      email({ from: "Jane <jane@globex.com>", subject: "Next steps with Globex", text: "We'd like to invite you to a technical interview for the Software Engineer role at Globex. Please share your availability.", date: daysAgo(2).toISOString() }),
    );
    expect(invite.application_id).toBe(again.application_id);
    expect(invite.stage_after).toBe("interviewing");
    expect((await getApplication(ctx, first.application_id!)).stage).toBe("rejected");

    // A stale copy of the old confirmation (dated before the rejection) does not start a third record.
    const stale = await ingestEmail(ctx, confirmation("Globex", "Software Engineer", { threadId: "r3", date: daysAgo(199).toISOString() }));
    expect(stale.status).toBe("matched");
    const p = await getPipeline(ctx, { includeClosed: true, query: "Globex" });
    expect(p.total_matching).toBe(2);
  });
});

describe("split_application", () => {
  /** One record that wrongly holds two postings and a re-application, as the old matcher produced. */
  async function mergedRecord() {
    const ctx = ctxFor(db);
    const app = await saveApplication(ctx, { company: "Globex", title: "Software Engineer", appliedAt: daysAgo(200) });
    const id = app.application.id;
    const hint = { applicationId: id };
    await ingestEmail(ctx, { ...confirmation("Globex", "Software Engineer", { messageId: "s1", threadId: "ts1", date: daysAgo(200).toISOString() }), hint });
    await ingestEmail(ctx, { ...confirmation("Globex", "Data Engineer Intern", { messageId: "d1", threadId: "td1", date: daysAgo(190).toISOString() }), hint });
    await ingestEmail(ctx, { ...rejection("Globex", null, { messageId: "d2", threadId: "td1", date: daysAgo(170).toISOString() }), hint });
    await ingestEmail(ctx, { ...rejection("Globex", null, { messageId: "s2", threadId: "ts1", date: daysAgo(150).toISOString() }), hint });
    await ingestEmail(ctx, { ...confirmation("Globex", "Software Engineer", { messageId: "s3", threadId: "ts2", date: daysAgo(20).toISOString() }), hint });
    return { ctx, id };
  }

  it("dry run shows the postings and cycles without changing anything", async () => {
    const { ctx, id } = await mergedRecord();
    const before = await getApplicationDetail(ctx, id);
    expect(before.timeline).toHaveLength(6);
    expect((await getApplication(ctx, id)).stage).toBe("rejected");

    const plan = await splitApplication(ctx, id);
    expect(plan.dry_run).toBe(true);
    expect(plan.split).toBe(false);
    expect(plan.groups.map((g) => [g.title, g.events, g.emails, g.stage, g.new])).toEqual([
      ["Software Engineer", 3, 2, "rejected", false],
      ["Data Engineer Intern", 2, 2, "rejected", true],
      ["Software Engineer", 1, 1, "applied", true],
    ]);
    const after = await getApplicationDetail(ctx, id);
    expect(after.timeline).toHaveLength(6);
    expect(after.emails).toHaveLength(5);
  });

  it("splits for real, recomputes each stage, records an audit note, and is idempotent and user-scoped", async () => {
    const { ctx, id } = await mergedRecord();
    const res = await splitApplication(ctx, id, false);
    expect(res.split).toBe(true);
    const [orig, de, swe2] = res.groups;
    expect(orig!.application_id).toBe(id);

    const o = await getApplicationDetail(ctx, id);
    expect(o.application.stage).toBe("rejected");
    expect(o.timeline.map((e) => e.kind)).toEqual(["applied", "application_received", "rejection", "note"]);
    expect(o.timeline.at(-1)!.data).toMatchObject({ audit: true, new_application_ids: [de!.application_id, swe2!.application_id] });
    expect(o.emails.map((e) => e.message_id).sort()).toEqual(["s1", "s2"]);
    expect(o.application.last_activity).toBe(daysAgo(150).toISOString().slice(0, 10));

    const d = await getApplicationDetail(ctx, de!.application_id);
    expect(d.application.title).toBe("Data Engineer Intern");
    expect(d.application.stage).toBe("rejected");
    expect(d.emails.map((e) => e.message_id).sort()).toEqual(["d1", "d2"]);

    const s = await getApplicationDetail(ctx, swe2!.application_id);
    expect(s.application.title).toBe("Software Engineer");
    expect(s.application.stage).toBe("applied");
    expect(s.application.applied_on).toBe(daysAgo(20).toISOString().slice(0, 10));
    expect(s.emails.map((e) => e.message_id)).toEqual(["s3"]);

    // Again: nothing to do, nothing written.
    const again = await splitApplication(ctx, id, false);
    expect(again.split).toBe(false);
    expect((await getApplicationDetail(ctx, id)).timeline).toHaveLength(4);
    const rows = await db.select().from(emails);
    expect(rows.filter((r) => r.applicationId === id)).toHaveLength(2);
    expect((await getPipeline(ctx, { includeClosed: true, query: "Globex" })).total_matching).toBe(3);

    // Another user cannot see or split it.
    await seedUser(db, "u2", "other@x.com", "Other");
    await expect(splitApplication(ctxFor(db, "u2"), id, false)).rejects.toMatchObject({ code: "not_found" });
  });
});
