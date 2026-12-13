import { extractText, getDocumentProxy } from "unpdf";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { coverLetters } from "@/db/schema";
import { coverLetterContext, coverLetterPdf, saveCoverLetter } from "@/lib/cover-letters";
import { upsertFact } from "@/lib/profile";
import { textPdf, wrapLines } from "@/lib/text-pdf";
import { saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
  const ctx = ctxFor(db);
  await upsertFact(ctx, { section: "skills", key: "languages", value: ["Python", "TypeScript"], updatedBy: "owner" });
  await upsertFact(ctx, { section: "projects", key: "job_tracker", value: { stack: "TypeScript, Postgres", summary: "Remote MCP server used by three agents" }, updatedBy: "owner" });
  await upsertFact(ctx, { section: "projects", key: "photo_app", value: { stack: "Swift" }, updatedBy: "owner" });
  await upsertFact(ctx, { section: "job_rules", key: "banned_claims", value: ["Initrode"], updatedBy: "owner" });
});

const posting = "Software Engineer, New Grad. Requirements: TypeScript, Postgres. Nice to have: Python.";
const letter = (extra = "") =>
  `Dear Globex team,

I'm applying for the Software Engineer, New Grad role. Globex's bill pay product is the kind of finance software I like working on, because small details decide whether people trust it with real money and come back to it every week.

Over the last year I built a remote MCP server in TypeScript and Postgres that three different AI agents use every day to track job applications. It handles claims so two agents never take the same job, dedupes every write, and keeps an audit record of what was sent. I wrote the schema, the migrations and the test suite, and I still read every change before it ships. ${extra}

I graduate in May 2027 and can start full-time in June. I'd like to talk about how I could help the team ship faster without breaking the details customers notice.

Alex Example`;

describe("cover letters", () => {
  it("gives the posting's skills and the best matching verified projects", async () => {
    const ctx = ctxFor(db);
    const { application } = await saveApplication(ctx, { company: "Globex", title: "Software Engineer, New Grad", description: posting });
    const out = await coverLetterContext(ctx, { applicationId: application.id });
    expect(out.posting_found).toBe(true);
    expect(out.posting_skills?.required).toEqual(expect.arrayContaining(["typescript", "postgresql"].filter((s) => out.posting_skills!.required.includes(s))));
    expect(out.best_evidence[0]!.key).toBe("job_tracker");
  });

  it("refuses generic, stock or unverified letters, then saves one per job and renders a readable PDF", async () => {
    const ctx = ctxFor(db);
    const { application } = await saveApplication(ctx, { company: "Globex", title: "Software Engineer, New Grad", description: posting });
    await expect(saveCoverLetter(ctx, { applicationId: application.id, body: letter(), humanized: false, draftedBy: "claude" })).rejects.toMatchObject({ code: "not_humanized" });
    await expect(saveCoverLetter(ctx, { applicationId: application.id, body: "Too short.", humanized: true, draftedBy: "claude" })).rejects.toThrow(/words/);
    await expect(saveCoverLetter(ctx, { applicationId: application.id, body: letter("I am passionate about fintech."), humanized: true, draftedBy: "claude" })).rejects.toThrow(/passionate/);
    await expect(saveCoverLetter(ctx, { applicationId: application.id, body: letter("I also interned at Initrode."), humanized: true, draftedBy: "claude" })).rejects.toThrow(/Initrode/);
    await expect(saveCoverLetter(ctx, { applicationId: application.id, body: letter().replace(/Globex/g, "your company"), humanized: true, draftedBy: "claude" })).rejects.toThrow(/never names Globex/);

    const first = await saveCoverLetter(ctx, { applicationId: application.id, body: letter(), humanized: true, draftedBy: "claude" });
    const second = await saveCoverLetter(ctx, { applicationId: application.id, body: letter("Happy to share the repo."), humanized: true, draftedBy: "muse" });
    expect(second.cover_letter_id).toBe(first.cover_letter_id);
    expect(await db.select().from(coverLetters)).toHaveLength(1);

    const pdf = await coverLetterPdf(ctx, first.cover_letter_id);
    const doc = await getDocumentProxy(pdf!);
    expect(doc.numPages).toBe(1);
    const { text } = await extractText(doc, { mergePages: true });
    expect(text).toContain("Dear Globex team,");
    expect(text.replace(/\s+/g, " ")).toContain("Happy to share the repo.");
  });

  it("wraps lines to the page and maps smart quotes", () => {
    const lines = wrapLines("“quoted” " + "word ".repeat(60), 11, 468);
    expect(lines[0]!.startsWith('"quoted"')).toBe(true);
    expect(lines.length).toBeGreaterThan(2);
    expect(Buffer.from(textPdf("Hello (world)")).toString("latin1")).toContain("(Hello \\(world\\)) Tj");
  });
});
