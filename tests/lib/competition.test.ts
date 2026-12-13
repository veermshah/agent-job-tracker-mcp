import { beforeEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import type { Db } from "@/db/client";
import { jobClaims, resumes } from "@/db/schema";
import { agentFamily, agentKey, agentLabel } from "@/lib/agents";
import { linkClaimsToApplications } from "@/lib/claim-links";
import { claimJob, updateClaim } from "@/lib/claims";
import { headToHead, loadCompetition, outcomeOf, scoreCompetition, type CompetitionEntry } from "@/lib/competition";
import { saveApplication, type Ctx } from "@/lib/tracker";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { ctxFor, NOW, seedUser } from "../helpers/fixtures";

const none = { submitted: false, responded: false, interviewed: false };
const sent = { submitted: true, responded: false, interviewed: false };
const replied = { submitted: true, responded: true, interviewed: false };
const interview = { submitted: true, responded: true, interviewed: true };

let n = 0;
function entry(agent: string, score: number, outcome = none, matchKey?: string): CompetitionEntry {
  n += 1;
  return { id: `rs_${n}`, agent, score, matchKey: matchKey ?? `rs:${n}`, company: "Acme", title: "SWE", at: new Date(NOW.getTime() + n * 1000).toISOString(), outcome };
}

describe("bot families", () => {
  it("groups Grok instances and Claude aliases", () => {
    expect(agentFamily("grok-job-applier-3")).toBe("grok");
    expect(agentFamily("Grok-Job-Applier")).toBe("grok");
    expect(agentKey("Claude Duet")).toBe("claude");
    expect(agentFamily("muse")).toBe("muse");
    expect(agentFamily("openclaw")).toBe("openclaw");
    expect(agentLabel("grok-job-applier-2")).toBe("Grok 2");
    expect(agentLabel("claude")).toBe("Claude Duet");
  });
});

describe("scoreCompetition", () => {
  it("ranks by ATS alone when nothing was submitted", () => {
    const c = scoreCompetition([entry("claude", 90), entry("claude", 80), entry("muse", 70), entry("grok-job-applier", 95), entry("grok-job-applier-2", 60)]);
    expect(c.standings.map((s) => s.family)).toEqual(["claude", "grok", "muse"]);
    expect(c.standings.every((s) => s.outcomeIndex === 50)).toBe(true);
    expect(c.standings[0]).toMatchObject({ avgAts: 85, resumes: 2, rating: Math.round(85 * 0.5 + 25) });
    expect(c.standings.find((s) => s.family === "grok")?.agents).toEqual(["grok-job-applier", "grok-job-applier-2"]);
    expect(c.earlyOutcomes).toBe(true);
  });

  it("lets outcomes beat a small ATS edge, and smooths tiny samples", () => {
    const rows: CompetitionEntry[] = [];
    for (let i = 0; i < 25; i++) rows.push(entry("muse", 70, i < 8 ? interview : sent));
    for (let i = 0; i < 25; i++) rows.push(entry("claude", 80, i < 1 ? replied : sent));
    rows.push(entry("grok-job-applier", 75, interview));
    const c = scoreCompetition(rows);
    const muse = c.standings.find((s) => s.family === "muse")!;
    const claude = c.standings.find((s) => s.family === "claude")!;
    const grok = c.standings.find((s) => s.family === "grok")!;
    expect(muse.rating).toBeGreaterThan(claude.rating);
    expect(c.standings[0]!.family).toBe("muse");
    expect(muse.interviewRate).toBe(32);
    // One lucky interview should not make Grok look three times better than the field.
    expect(grok.outcomeIndex).toBeLessThan(80);
    expect(grok.outcomeIndex).toBeGreaterThan(50);
    expect(c.earlyOutcomes).toBe(false);
  });

  it("scores head-to-head on the same job by each family's best resume", () => {
    const rows = [entry("claude", 88, none, "app:1"), entry("muse", 80, none, "app:1"), entry("muse", 91, none, "app:2"), entry("grok-job-applier", 90, none, "app:2"), entry("claude", 70, none, "app:3")];
    const games = headToHead(rows);
    expect(games).toHaveLength(2);
    expect(games.find((g) => g.matchKey === "app:1")?.winner).toBe("claude");
    expect(games.find((g) => g.matchKey === "app:2")?.winner).toBeNull();
    const c = scoreCompetition(rows);
    expect(c.standings.find((s) => s.family === "claude")).toMatchObject({ wins: 1, losses: 0 });
    expect(c.standings.find((s) => s.family === "muse")).toMatchObject({ wins: 0, losses: 1, ties: 1 });
  });

  it("reads outcomes from application stages and claim outcomes", () => {
    expect(outcomeOf({ claimStatus: "submitted", stage: null, outcomeKinds: [] })).toEqual(sent);
    expect(outcomeOf({ claimStatus: "claimed", stage: "rejected", outcomeKinds: [] })).toEqual(replied);
    expect(outcomeOf({ claimStatus: null, stage: null, outcomeKinds: ["confirmation", "interview"] })).toEqual(interview);
    expect(outcomeOf({ claimStatus: "claimed", stage: null, outcomeKinds: [] })).toEqual(none);
  });
});

let db: Db;
let ctx: Ctx;
const opts = { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 };
const posting = "Requirements\nTypeScript\nReact\n";
const resumeText = "Education\nBS Computer Science\nExperience\nSoftware Engineer using TypeScript\nProjects\nJob tracker\nSkills\nTypeScript React\nalex@example.com";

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

describe("claims and applications", () => {
  it("credits the claim holder when ats_check omits claimed_by", async () => {
    const claim = (await claimJob(ctx, { company: "Globex", role: "Software Engineer, New Grad", url: "https://jobs.ashbyhq.com/globex/1", claimedBy: "grok-job-applier-2" }, opts)) as { job: { id: string } };
    const body = await call("ats_check", { resume_text: resumeText, posting_text: posting, claim_id: claim.job.id });
    const [row] = await db.select().from(resumes);
    expect(body.resume_id).toBe(row!.id);
    expect(row!.agent).toBe("grok-job-applier-2");
  });

  it("warns a bot that submits without a stored resume", async () => {
    const claim = (await claimJob(ctx, { company: "Globex", role: "SWE", url: "https://jobs.ashbyhq.com/globex/2", claimedBy: "muse" }, opts)) as { job: { id: string } };
    await expect(updateClaim(ctx, { id: claim.job.id, claimedBy: "muse", status: "submitted" }, 125_000)).rejects.toMatchObject({ code: "resume_not_stored" });
    const [still] = await db.select().from(jobClaims);
    expect(still!.status).not.toBe("submitted");
  });

  it("links a submitted claim to the application from email, and the resume follows", async () => {
    const claim = (await claimJob(ctx, { company: "Globex", role: "Software Engineer, New Grad", url: "https://jobs.ashbyhq.com/globex/3", claimedBy: "muse" }, opts)) as { job: { id: string } };
    await call("ats_check", { resume_text: resumeText, posting_text: posting, claim_id: claim.job.id, claimed_by: "muse" });
    await expect(updateClaim(ctx, { id: claim.job.id, claimedBy: "muse", status: "submitted" }, 125_000)).rejects.toMatchObject({ code: "resume_not_verified" });
    await updateClaim(ctx, { id: claim.job.id, claimedBy: "muse", status: "submitted", noResumeReason: "test" }, 125_000);
    const [atSubmit] = await db.select().from(jobClaims);
    expect(atSubmit!.applicationId).toBeTruthy();
    const { application } = await saveApplication(ctx, { company: "Globex", title: "Software Engineer - New Grad", stage: "rejected" });
    expect(application!.id).toBe(atSubmit!.applicationId);
    const [row] = await db.select().from(resumes);
    expect(row!.applicationId).toBe(application!.id);
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 0, created: 0 });
    const c = await loadCompetition(ctx);
    expect(c.standings[0]).toMatchObject({ family: "muse", submitted: 1, responded: 1, responseRate: 100 });
  });

  it("does not link a different role at the same company", async () => {
    const claim = (await claimJob(ctx, { company: "Globex", role: "Machine Learning Engineer", url: "https://jobs.ashbyhq.com/globex/4", claimedBy: "muse" }, opts)) as { job: { id: string } };
    await updateClaim(ctx, { id: claim.job.id, claimedBy: "muse", status: "submitted", noResumeReason: "test" }, 125_000);
    const { application: sdr } = await saveApplication(ctx, { company: "Globex", title: "Sales Development Representative" });
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 0, created: 0 });
    const [linked] = await db.select().from(jobClaims);
    expect(linked!.applicationId).toBeTruthy();
    expect(linked!.applicationId).not.toBe(sdr!.id);
  });

  it("repair link runs the same linker over MCP", async () => {
    const out = await call("repair", { action: "link" });
    expect(out).toEqual({ linked: 0, created: 0 });
  });
});
