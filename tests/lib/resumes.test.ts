import { beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Db } from "@/db/client";
import { resumes } from "@/db/schema";
import { getBoard } from "@/lib/board";
import { claimJob } from "@/lib/claims";
import { PLAYBOOK, playbookWords } from "@/lib/playbook";
import { getResume, listResumes, resumeLeaderboard, resumeMedian } from "@/lib/resumes";
import { saveApplication, type Ctx } from "@/lib/tracker";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { ctxFor, NOW, seedUser } from "../helpers/fixtures";

function pdf(text: string): Buffer {
  const content = `BT /F1 11 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
    "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
    `4 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj`,
    "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj + "\n";
  }
  const xref = body.length;
  let xrefBody = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xrefBody += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `${xrefBody}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

const posting = "Requirements\nTypeScript\nReact\n";
const resumeText = "Education\nBS Computer Science\nExperience\nSoftware Engineer using TypeScript\nProjects\nJob tracker\nSkills\nTypeScript React\nalex@example.com https://github.com/example";

let db: Db;
let ctx: Ctx;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
  ctx = ctxFor(db);
});

async function call(name: string, args: Record<string, unknown>) {
  const server = createMcpServer({ db, userId: "u1", now: () => NOW, mail: null, publicBaseUrl: "https://jobs.example.com" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
}

describe("resume library", () => {
  it("stores a PDF resume with a deterministic score and a normalized bot name", async () => {
    const { application } = await saveApplication(ctx, { company: "Globex", title: "SWE" });
    const body = await call("ats_check", {
      resume_base64: pdf("Alex Example alex@example.com Education Experience Projects Skills TypeScript React").toString("base64"),
      posting_text: posting,
      application_id: application.id,
      claimed_by: "claude.ai/manual",
    });
    expect(body.resume_id).toMatch(/^rs_/);
    expect(body.stored).toBe("pdf");
    expect(body.score).toBe(Math.round(body.score_parts.keywords * 0.4 + body.score_parts.parseability * 0.3 + body.score_parts.layout * 0.2 + body.score_parts.sections * 0.1));
    expect(body.score_parts).toEqual({ keywords: expect.any(Number), parseability: expect.any(Number), layout: expect.any(Number), sections: expect.any(Number) });
    expect(JSON.stringify(body)).not.toMatch(/555|iVBOR/);
    const row = await getResume(ctx, body.resume_id);
    expect(row).toMatchObject({ agent: "claude", application_id: application.id, company: "Globex", score: body.score });
    expect(row?.text ?? "").not.toMatch(/\b\d{3}[-.\s]\d{3}/);
    const again = await call("ats_check", {
      resume_base64: pdf("Alex Example alex@example.com Education Experience Projects Skills TypeScript React").toString("base64"),
      posting_text: posting,
      application_id: application.id,
      claimed_by: "Claude.AI",
    });
    expect(again.resume_id).toBe(body.resume_id);
    expect(await db.select().from(resumes)).toHaveLength(1);
  });

  it("strips phone numbers from stored text and scores pasted text", async () => {
    const body = await call("ats_check", {
      resume_text: `${resumeText}\nCall 555-123-4567`,
      posting_text: posting,
      claimed_by: " ",
    });
    expect(body.stored).toBe("text");
    expect(body.score_parts.parseability).toBeNull();
    expect(body.score_parts.layout).toBeNull();
    expect(body.score).toBe(Math.round(body.score_parts.keywords * 0.7 + body.score_parts.sections * 0.3));
    const row = await getResume(ctx, body.resume_id);
    expect(row?.agent).toBe("unassigned");
    expect(row?.text).toContain("alex@example.com");
    expect(row?.text).toContain("TypeScript");
    expect(row?.text).not.toContain("555");
    expect(row?.has_pdf).toBe(false);
  });

  it("filters the library and ranks bots by average and median", async () => {
    const { application: globex } = await saveApplication(ctx, { company: "Globex", title: "SWE" });
    const { application: stripe } = await saveApplication(ctx, { company: "Stripe", title: "SWE" });
    await call("ats_check", { resume_text: resumeText, posting_text: posting, application_id: globex.id, claimed_by: "claude" });
    await call("ats_check", { resume_text: "Education\nBS\nSkills\nCooking", posting_text: posting, application_id: globex.id, claimed_by: "claude" });
    await call("ats_check", { resume_text: resumeText, posting_text: posting, application_id: stripe.id, claimed_by: "grok" });
    const rampOnly = await listResumes(ctx, { company: "Globex" });
    expect(rampOnly.resumes.every((r) => r.company === "Globex")).toBe(true);
    expect(rampOnly.total).toBe(2);
    const board = await resumeLeaderboard(ctx, {});
    const claude = board.find((r) => r.agent === "claude");
    const grok = board.find((r) => r.agent === "grok");
    expect(claude?.count).toBe(2);
    expect(grok?.count).toBe(1);
    const claudeScores = (await listResumes(ctx, { claimedBy: "claude" })).resumes.map((r) => r.score);
    expect(claude?.average).toBe(Math.round((claudeScores.reduce((sum, n) => sum + n, 0) / claudeScores.length) * 10) / 10);
    expect(claude?.median).toBe(resumeMedian(claudeScores));
    const high = await listResumes(ctx, { minScore: 80, claimedBy: "claude" });
    expect(high.resumes.every((r) => r.agent === "claude" && r.score >= 80)).toBe(true);
    const card = (await getBoard(ctx)).columns.flatMap((c) => c.cards).find((c) => c.id === globex.id);
    expect(card?.resume?.score).toEqual(expect.any(Number));
    expect(card?.resume?.id).toMatch(/^rs_/);
  });

  it("lists resumes from list_jobs without a new tool", async () => {
    await call("ats_check", { resume_text: resumeText, posting_text: posting, claimed_by: "muse" });
    const page = await call("list_jobs", { view: "resumes", claimed_by: "muse" });
    expect(page.resumes).toHaveLength(1);
    expect(page.resumes[0]).toMatchObject({ agent: "muse", score: expect.any(Number) });
    expect(JSON.stringify(page.resumes[0])).not.toMatch(/Education|alex@/);
    const server = createMcpServer({ db, userId: "u1", now: () => NOW, mail: null });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const client = new Client({ name: "t", version: "1" });
    await client.connect(b);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(17);
    expect(names).not.toContain("save_resume");
  });

  it("keeps another user's resumes out", async () => {
    const saved = await call("ats_check", { resume_text: resumeText, posting_text: posting, claimed_by: "muse" });
    await seedUser(db, "u2", "other@x.com", "Other");
    expect(await getResume(ctxFor(db, "u2"), saved.resume_id)).toBeNull();
    expect((await listResumes(ctxFor(db, "u2"), {})).total).toBe(0);
  });

  it("tells bots to check and save form answers, and to store resumes with ats_check", () => {
    expect(playbookWords(PLAYBOOK)).toBeLessThanOrEqual(300);
    expect(PLAYBOOK).toMatch(/form_answers with action match/);
    expect(PLAYBOOK).toMatch(/save it with form_answers/);
    expect(PLAYBOOK).toMatch(/ats_check stores/);
    expect(PLAYBOOK).not.toMatch(/send mail|password is/);
  });
});

describe("a claim-only resume", () => {
  it("keeps the company from the claim", async () => {
    const claim = await claimJob(ctx, { company: "Notion", role: "SWE", url: "https://example.com/jobs/notion", claimedBy: "grok" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 });
    const claimId = (claim.job as { id: string }).id;
    const body = await call("ats_check", { resume_text: resumeText, posting_text: posting, claim_id: claimId, claimed_by: "grok" });
    const row = await getResume(ctx, body.resume_id);
    expect(row).toMatchObject({ company: "Notion", claim_id: claimId, agent: "grok" });
  });
});

describe("re-scoring a stored PDF", () => {
  it("scores the same file against a new posting by resume_id or sha256, as a PDF check", async () => {
    const file = pdf("Alex Example alex@example.com Education Experience Projects Skills TypeScript React");
    const { application: first } = await saveApplication(ctx, { company: "Globex", title: "SWE" });
    const original = await call("ats_check", { resume_base64: file.toString("base64"), posting_text: posting, application_id: first.id, claimed_by: "claude" });
    const { application: second } = await saveApplication(ctx, { company: "Voltus", title: "Software Engineer I" });
    const byId = await call("ats_check", { resume_id: original.resume_id, posting_text: posting, application_id: second.id, claimed_by: "claude" });
    expect(byId.stored).toBe("pdf");
    expect(byId.resume_id).not.toBe(original.resume_id);
    expect(byId.score).toBe(original.score);
    const { createHash } = await import("node:crypto");
    const sha = createHash("sha256").update(file).digest("hex");
    const { application: third } = await saveApplication(ctx, { company: "Svix", title: "Rust Backend Engineer" });
    const bySha = await call("ats_check", { resume_sha256: sha.slice(0, 16), posting_text: posting, application_id: third.id, claimed_by: "claude" });
    expect(bySha.stored).toBe("pdf");
    const missing = await call("ats_check", { resume_id: "rs_nope", posting_text: posting, claimed_by: "claude" });
    expect(missing.code ?? missing.error).toBeTruthy();
  });
});
