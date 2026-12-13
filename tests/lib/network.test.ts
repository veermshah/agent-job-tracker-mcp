import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { contacts, outreach, resumes } from "@/db/schema";
import { getBriefing } from "@/lib/briefing";
import { findReferrers, linkedinKey, listOutreach, parseConnectionsCsv, personKind, saveDraft, savePeople, updateOutreach } from "@/lib/network";
import { saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const CSV = `Notes:
"When exporting your connection data, you may notice that some of the email addresses are missing."

First Name,Last Name,URL,Email Address,Company,Position,Connected On
Sam,Engineer,https://www.linkedin.com/in/sam-eng,,"Globex, Inc.",Software Engineer,05 Dec 2026
Rita,Recruiter,https://www.linkedin.com/in/rita-r,rita@globex.com,Globex,University Recruiter,01 Nov 2026
Pat,Other,https://www.linkedin.com/in/pat-o,,Brex,"Engineering Manager, Payments",12 Jan 2025
`;

async function strongApp(company: string) {
  const ctx = ctxFor(db);
  const { application } = await saveApplication(ctx, { company, title: "Software Engineer, New Grad", appliedAt: daysAgo(2), jobUrl: `https://jobs.ashbyhq.com/${company.toLowerCase()}/1` });
  await db.insert(resumes).values({ id: `rs_${company}`, userId: "u1", applicationId: application.id, agent: "claude", source: "pdf", contentHash: company, postingHash: company, dedupeKey: company, score: 88, breakdown: {} } as typeof resumes.$inferInsert);
  return application;
}

const note = "Hi Sam, I'm a senior at Example State and just applied to Globex's new grad SWE role. I built a job tracker MCP server on Postgres. Would you be open to referring me? Happy to send my resume. Thanks, Alex";

describe("LinkedIn connections", () => {
  it("parses the export, skipping the notes preamble and keeping quoted commas", () => {
    const rows = parseConnectionsCsv(CSV);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ name: "Sam Engineer", company: "Globex, Inc.", degree: 1, connected_on: "2026-12-05" });
    expect(rows[1]!.email).toBe("rita@globex.com");
    expect(rows[2]!.position).toBe("Engineering Manager, Payments");
    expect(linkedinKey("https://www.linkedin.com/in/Sam-Eng/?trk=x")).toBe("sam-eng");
    expect(personKind("Technical Recruiter")).toBe("recruiter");
    expect(personKind("Senior Software Engineer")).toBe("engineer");
  });

  it("imports idempotently and matches connections to jobs added later", async () => {
    const ctx = ctxFor(db);
    const first = await savePeople(ctx, parseConnectionsCsv(CSV), "linkedin_export");
    expect(first).toMatchObject({ added: 3, updated: 0 });
    const again = await savePeople(ctx, parseConnectionsCsv(CSV), "linkedin_export");
    expect(again).toMatchObject({ added: 0, unchanged: 3 });
    expect(await db.select().from(contacts)).toHaveLength(3);

    const app = await strongApp("Globex");
    const found = await findReferrers(ctx, { applicationId: app.id, school: "Example State" });
    expect(found.referrers.map((r) => r.name)).toEqual(["Sam Engineer"]);
    expect(found.referrers[0]!.why).toContain("1st-degree");
    expect(found.recruiters.map((r) => r.name)).toEqual(["Rita Recruiter"]);
    expect(found.linkedin_search.alumni).toContain("Example%20State");

    const brief = await getBriefing(ctx, { limit: 50 });
    const ask = brief.items.find((i) => i.type === "ask_for_referral");
    expect(ask?.title).toBe("Ask Sam Engineer for a referral at Globex");
    expect(ask?.why).toContain("1st-degree connection");
  });

  it("ranks alumni above plain 2nd-degree contacts, from people seen while browsing", async () => {
    const ctx = ctxFor(db);
    await savePeople(
      ctx,
      [
        { name: "Second Degree", linkedin_url: "https://linkedin.com/in/second", company: "Brex", position: "Software Engineer", degree: 2 },
        { name: "Fellow Alum", linkedin_url: "https://linkedin.com/in/alum", company: "Brex", position: "Software Engineer", degree: 2, school: "Example State" },
      ],
      "linkedin_browse",
    );
    const found = await findReferrers(ctx, { company: "Brex Inc" });
    expect(found.referrers.map((r) => r.name)).toEqual(["Fellow Alum", "Second Degree"]);
  });
});

describe("outreach drafts need the owner's approval", () => {
  it("refuses unhumanized or over-long notes and stock phrases", async () => {
    const ctx = ctxFor(db);
    await savePeople(ctx, parseConnectionsCsv(CSV), "linkedin_export");
    const [sam] = await db.select().from(contacts);
    const base = { contactId: sam!.id, channel: "connection_request" as const, purpose: "referral" as const, draftedBy: "claude" };
    await expect(saveDraft(ctx, { ...base, body: note, humanized: false })).rejects.toMatchObject({ code: "not_humanized" });
    await expect(saveDraft(ctx, { ...base, body: "x".repeat(301), humanized: true })).rejects.toMatchObject({ code: "draft_rejected" });
    await expect(saveDraft(ctx, { ...base, body: "I'm passionate about Globex. Would you refer me?", humanized: true })).rejects.toMatchObject({ code: "draft_rejected" });
    await expect(saveDraft(ctx, { ...base, body: "Hi [name], would you refer me?", humanized: true })).rejects.toMatchObject({ code: "draft_rejected" });
  });

  it("an agent can't approve or send; the board approves, then the agent may mark it sent", async () => {
    const ctx = { ...ctxFor(db), actor: "claude" };
    await savePeople(ctx, parseConnectionsCsv(CSV), "linkedin_export");
    const app = await strongApp("Globex");
    const sam = (await findReferrers(ctx, { applicationId: app.id })).referrers[0]!;
    const saved = await saveDraft(ctx, { contactId: sam.contact_id, applicationId: app.id, channel: "connection_request", purpose: "referral", body: note, humanized: true, draftedBy: "claude" });
    expect(saved.status).toBe("drafted");

    const brief = await getBriefing(ctx, { limit: 50 });
    expect(brief.items.find((i) => i.type === "review_outreach")?.title).toBe("Owner: 1 networking note to review");
    expect(brief.items.some((i) => i.type === "ask_for_referral")).toBe(false);

    await expect(updateOutreach(ctx, { id: saved.outreach_id, status: "sent" })).rejects.toMatchObject({ code: "not_approved" });
    await expect(updateOutreach(ctx, { id: saved.outreach_id, status: "approved" })).rejects.toMatchObject({ code: "owner_only" });
    // Even an agent whose key is named "board" can't approve: only the board's server action passes fromBoard.
    await expect(updateOutreach({ ...ctx, actor: "board" }, { id: saved.outreach_id, status: "approved" })).rejects.toMatchObject({ code: "owner_only" });

    const edited = note.replace("Thanks, Alex", "Thanks either way, Alex");
    await updateOutreach({ ...ctx, actor: "board" }, { id: saved.outreach_id, status: "approved", body: edited }, { fromBoard: true });
    const [row] = await db.select().from(outreach);
    expect(row).toMatchObject({ status: "approved", body: edited });
    expect((await getBriefing(ctx, { limit: 50 })).items.find((i) => i.type === "send_outreach")?.suggested_action).toMatchObject({ tool: "network", arguments: { status: "sent" } });

    await expect(saveDraft(ctx, { contactId: sam.contact_id, applicationId: app.id, channel: "connection_request", purpose: "referral", body: note, humanized: true, draftedBy: "claude" })).rejects.toMatchObject({ code: "already_approved" });
    const sent = await updateOutreach(ctx, { id: saved.outreach_id, status: "sent" });
    expect(sent.follow_up_on).toBe("2026-12-02");

    await updateOutreach(ctx, { id: saved.outreach_id, status: "referred" });
    const [person] = await db.select().from(contacts).where((await import("drizzle-orm")).eq(contacts.id, sam.contact_id));
    expect(person!.role).toBe("referral");
    expect((await listOutreach(ctx, { statuses: ["referred"] }))[0]!.person.name).toBe("Sam Engineer");
  });

  it("suggests one nudge a week after sending", async () => {
    const ctx = ctxFor(db);
    await savePeople(ctx, parseConnectionsCsv(CSV), "linkedin_export");
    const [sam] = await db.select().from(contacts);
    const saved = await saveDraft(ctx, { contactId: sam!.id, channel: "linkedin_message", purpose: "intro", body: note, humanized: true, draftedBy: "claude" });
    await updateOutreach(ctx, { id: saved.outreach_id, status: "sent" }, { fromBoard: true });
    const later = ctxFor(db, "u1", new Date("2026-12-03T15:00:00Z"));
    expect((await getBriefing(later, { limit: 50 })).items.some((i) => i.type === "outreach_follow_up")).toBe(true);
    await saveDraft(later, { contactId: sam!.id, channel: "linkedin_message", purpose: "follow_up", body: "Hi Sam, following up on my note last week. No worries if now isn't a good time. Thanks, Alex", humanized: true, draftedBy: "claude" });
    expect((await getBriefing(later, { limit: 50 })).items.some((i) => i.type === "outreach_follow_up")).toBe(false);
  });
});
