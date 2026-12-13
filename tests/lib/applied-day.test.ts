import { beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Db } from "@/db/client";
import { isDay, loadAppliedDay } from "@/lib/applied-day";
import { saveApplication, type Ctx } from "@/lib/tracker";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { ctxFor, NOW, seedUser } from "../helpers/fixtures";

let db: Db;
let ctx: Ctx;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
  await seedUser(db, "u2", "other@example.com");
  ctx = ctxFor(db);
});

async function call(name: string, args: Record<string, unknown>, userId = "u1") {
  const server = createMcpServer({ db, userId, now: () => NOW, mail: null, publicBaseUrl: "https://jobs.example.com" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const res = await client.callTool({ name, arguments: args });
  return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Record<string, any>;
}

const resumeText = "Education\nBS Computer Science\nExperience\nSoftware Engineer using TypeScript\nProjects\nJob tracker\nSkills\nTypeScript React";

describe("applied today", () => {
  it("lists the day's submissions with the agent, ATS score and stored resume", async () => {
    const claim = await call("claim_job", { company: "Globex", role: "Software Engineer, New Grad", url: "https://jobs.ashbyhq.com/globex/1", claimed_by: "muse" });
    const claimId = claim.job.id as string;
    expect(claimId).toBeTruthy();
    const check = await call("ats_check", { resume_text: resumeText, posting_text: "Requirements\nTypeScript\nReact", claim_id: claimId, claimed_by: "muse" });
    const upd = await call("update_job", { id: claimId, status: "submitted", claimed_by: "muse", no_resume_reason: "test: form took no file" });
    expect(upd.error).toBeUndefined();
    await saveApplication(ctx, { company: "Notion", title: "SWE", stage: "applied", appliedAt: new Date("2026-11-24T20:00:00Z") });
    await saveApplication(ctxFor(db, "u2"), { company: "Other", title: "SWE", stage: "applied", appliedAt: NOW });

    const today = await loadAppliedDay(ctx);
    expect(today.day).toBe("2026-11-25");
    expect(today.rows).toHaveLength(1);
    expect(today.rows[0]).toMatchObject({ kind: "application", company: "Globex", agent: "muse", resume: { id: check.resume_id, score: check.score, hasPdf: false } });
    expect(today.byAgent).toEqual([{ agent: "muse", count: 1 }]);
    expect(today.averageScore).toBe(check.score);
    expect(today.recent).toHaveLength(14);
    expect(today.recent.at(-1)).toEqual({ day: "2026-11-25", count: 1 });
    expect(today.recent.at(-2)).toEqual({ day: "2026-11-24", count: 1 });

    const yesterday = await loadAppliedDay(ctx, "2026-11-24");
    expect(yesterday.rows.map((r) => r.company)).toEqual(["Notion"]);
    expect(yesterday.rows[0]!.resume).toBeNull();
    expect(yesterday.rows[0]!.unscored).toBeNull();
  });

  it("labels a resume that was sent but never stored", async () => {
    const { unscoredResume } = await import("@/lib/applied-day");
    expect(unscoredResume("https://drive.google.com/file/d/x/view", null, null)).toEqual({ kind: "link", url: "https://drive.google.com/file/d/x/view" });
    expect(unscoredResume(null, "Wellfound", "https://wellfound.com/jobs/1")).toEqual({ kind: "profile" });
    expect(unscoredResume(null, null, "https://jobs.ashbyhq.com/x/1")).toBeNull();
  });

  it("falls back to today for a bad or future day", async () => {
    expect(isDay("2026-02-30")).toBe(false);
    expect(isDay("2026-11-24")).toBe(true);
    expect((await loadAppliedDay(ctx, "2027-01-01")).day).toBe("2026-11-25");
    expect((await loadAppliedDay(ctx, "nope")).day).toBe("2026-11-25");
  });
});
