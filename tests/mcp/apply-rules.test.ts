import { beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { applications, jobClaims } from "@/db/schema";
import { APPLY_RULES } from "@/lib/apply-rules";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { NOW, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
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

describe("shared applying rules", () => {
  it("serves the full rules and the live job rules to any agent", async () => {
    await call("update_profile_fact", { claimed_by: "owner", section: "job_rules", key: "pay_bar_usd", value: 125000 });
    const out = await call("get_instructions", {});
    expect(out.rules).toBe(APPLY_RULES);
    expect(out.rules_version).toMatch(/^\d{4}-\d{2}-\d{2}(-\d+)?$/);
    expect(JSON.stringify(out.job_rules)).toContain("125000");
    expect(out.instructions).toContain("get_instructions");
  });

  it("keeps secrets out of the rules", () => {
    expect(APPLY_RULES).not.toMatch(/\d{3}[-.\s]\d{3}[-.\s]\d{4}|@gmail|password:/i);
    for (const rule of ["80", "resume_sha256", "form_answers", "submission", "blocked", "non_us"]) expect(APPLY_RULES).toContain(rule);
  });
});

describe("submission audit record", () => {
  it("saves what was sent on the application the claim became, without phone numbers", async () => {
    const claim = await call("claim_job", { company: "Globex", role: "Software Engineer, New Grad", url: "https://jobs.ashbyhq.com/globex/7", claimed_by: "muse" });
    const id = claim.job.id as string;
    const out = await call("update_job", {
      id,
      claimed_by: "muse",
      status: "submitted",
      no_resume_reason: "test: no file",
      submission: {
        answers: [
          { question: "Why Globex?", answer: "I built a spend tracker and want to work on finance tooling." },
          { question: "Phone", answer: "202-555-0100" },
        ],
        note: "Call me at 202-555-0100",
        confirmation: "Thanks for applying!",
        posting_text: "Base pay 130000 - 150000",
        fields: { LinkedIn: "https://linkedin.com/in/example" },
      },
    });
    expect(out.submission).toMatchObject({ saved: true, stripped_private: true });
    const [c] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    const [app] = await db.select().from(applications).where(eq(applications.id, c!.applicationId!));
    const sub = app!.submission!;
    expect(sub.answers?.[0]?.answer).toContain("spend tracker");
    expect(JSON.stringify(sub)).not.toContain("555-0100");
    expect(sub.posting_text).toBe("Base pay 130000 - 150000");
    expect(sub).toMatchObject({ confirmation: "Thanks for applying!", submitted_by: "muse", submitted_at: NOW.toISOString() });
  });
});

describe("skip and block reasons", () => {
  it("refuses a skip or block with no reason and stores the reason it gets", async () => {
    const claim = await call("claim_job", { company: "Wayne Tech", role: "Software Engineer I", url: "https://jobs.lever.co/waynetech/1", claimed_by: "claude" });
    const id = claim.job.id as string;
    const bare = await call("update_job", { id, claimed_by: "claude", status: "skipped" });
    expect(bare.code).toBe("reason_required");
    const ok = await call("update_job", { id, claimed_by: "claude", status: "skipped", reason: "base $110-130k under bar" });
    expect(ok.job).toMatchObject({ status: "skipped", status_reason: "base $110-130k under bar", waiting_on: null });
    const seen = await call("check_job", { url: "https://jobs.lever.co/x/2", action: "seen", claimed_by: "claude" });
    expect(seen.code).toBe("reason_required");
  });

  it("uses notes as the reason so older agents keep working", async () => {
    const claim = await call("claim_job", { company: "Acme", role: "SWE New Grad", url: "https://jobs.lever.co/acme/1", claimed_by: "grok" });
    const out = await call("update_job", { id: claim.job.id, claimed_by: "grok", status: "blocked", notes: "Workday sign-in needed" });
    expect(out.job).toMatchObject({ status: "blocked", status_reason: "Workday sign-in needed", waiting_on: "other" });
  });

  it("gathers what waits on the owner into one briefing item and brings capped jobs back after retry_after", async () => {
    const a = await call("claim_job", { company: "Umbrella Corp", role: "SWE New College Grad", url: "https://umbrella.wd1.myworkdayjobs.com/x/1", claimed_by: "claude" });
    const b = await call("claim_job", { company: "Soylent", role: "Quant Developer", url: "https://jobs.lever.co/soylent/1", claimed_by: "claude" });
    const c = await call("claim_job", { company: "Vandelay", role: "Founding Engineer", url: "https://www.workatastartup.com/jobs/1", claimed_by: "claude" });
    await call("update_job", {
      updates: [
        { id: a.job.id, claimed_by: "claude", status: "blocked", waiting_on: "owner_sign_in", reason: "Sign in on Browser 1, tab 'Software Engineer New College Grad'" },
        { id: b.job.id, claimed_by: "claude", status: "blocked", waiting_on: "owner_captcha", reason: "hCaptcha on Browser 1, Soylent tab" },
        { id: c.job.id, claimed_by: "claude", status: "blocked", waiting_on: "weekly_cap", retry_after: "2026-11-25T12:00:00Z", reason: "WaaS 10/week cap" },
      ],
    });
    const brief = await call("get_briefing", { claimed_by: "claude", limit: 20 });
    const waiting = brief.items.filter((i: any) => i.type === "waiting_on_owner");
    expect(waiting).toHaveLength(1);
    expect(waiting[0].title).toContain("2 applications");
    expect(waiting[0].why).toContain("Soylent");
    const retry = brief.items.filter((i: any) => i.type === "retry_blocked");
    expect(retry.map((i: any) => i.company)).toEqual(["Vandelay"]);

    const moved = await call("update_job", { id: c.job.id, claimed_by: "claude", status: "in_progress" });
    expect(moved.job).toMatchObject({ waiting_on: null, retry_after: null, status_reason: null });
    const wrong = await call("update_job", { id: a.job.id, claimed_by: "claude", status: "in_progress", waiting_on: "owner_sign_in" });
    expect(wrong.code).toBe("invalid_job");
  });
});

describe("company history on claim", () => {
  it("warns when another role at the same company was already submitted", async () => {
    const first = await call("claim_job", { company: "Stark Industries", role: "Software Engineer (Platform)", url: "https://boards.greenhouse.io/stark/jobs/1001?gh_jid=1001", claimed_by: "claude" });
    await call("update_job", { id: first.job.id, claimed_by: "claude", status: "submitted", no_resume_reason: "test" });
    const again = await call("claim_job", { company: "Stark Industries", role: "AI Data Engineer", url: "https://job-boards.greenhouse.io/stark/jobs/9999", claimed_by: "claude" });
    expect(again.acquired).toBe(true);
    expect(again.company_history[0]).toMatchObject({ status: "submitted", role: "Software Engineer (Platform)" });
    expect(again.company_warning).toContain("already submitted");
    const fresh = await call("claim_job", { company: "Tyrell", role: "SWE New Grad", url: "https://jobs.ashbyhq.com/tyrell/1", claimed_by: "claude" });
    expect(fresh.company_history).toBeUndefined();
  });
});
