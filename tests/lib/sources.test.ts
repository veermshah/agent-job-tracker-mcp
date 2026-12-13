import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { jobClaims } from "@/db/schema";
import { runAtsCheck } from "@/lib/ats";
import { claimJob, addLeads } from "@/lib/claims";
import { claimFunnel } from "@/lib/forms";
import { sourceKey } from "@/lib/sources";
import { getStats, recordEvent, saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("sourceKey", () => {
  it.each([
    ["Greenhouse", "greenhouse"],
    ["job-boards.greenhouse.io", "greenhouse"],
    ["acme.wd5.myworkdayjobs.com", "workday"],
    ["hourly sweep 2026-12-08 0544", "sweep"],
    ["new-grad sweep", "sweep"],
    ["hourly new-grad sweep", "sweep"],
    ["applied.md / Gmail", "gmail"],
    ["gmail", "gmail"],
    ["SimplifyJobs New-Grad-Positions", "simplifyjobs"],
    ["Job Applier 2", "job applier"],
    ["web (scale.com careers)", "web"],
    ["mail.amazon.jobs", "amazon.jobs"],
    ["email.apple.com", "apple.com"],
    ["noreply.mechanize.work", "mechanize.work"],
    ["capco.com", "capco.com"],
    ["", "unknown"],
    [null, "unknown"],
  ] as const)("%s -> %s", (raw, want) => {
    expect(sourceKey(raw)).toBe(want);
  });
});

describe("stats and funnel grouping", () => {
  it("merges claimed_by case and spelling, and groups bots into families", async () => {
    const ctx = ctxFor(db);
    const opts = { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 };
    await claimJob(ctx, { company: "Acme", role: "SWE", url: "https://example.com/jobs/1", claimedBy: "Claude" }, opts);
    await claimJob(ctx, { company: "Beta", role: "SWE", url: "https://example.com/jobs/2", claimedBy: "claude" }, opts);
    await claimJob(ctx, { company: "Gamma", role: "SWE", url: "https://example.com/jobs/3", claimedBy: "grok-job-applier-2" }, opts);
    await addLeads(ctx, [{ company: "Delta", title: "SWE", url: "https://example.com/jobs/4", source: "hourly sweep 2026-12-09 0244", foundBy: "muse" }], { payBarUsd: 125_000, caps: {} });
    const funnel = await claimFunnel(ctx);
    expect(funnel.by_claimed_by).toEqual({ claude: 2, "grok-job-applier-2": 1, unclaimed: 1 });
    expect(funnel.by_bot).toEqual({ "Claude Duet": 2, "Grok Bot": 1, Unclaimed: 1 });
    expect(funnel.by_source).toMatchObject({ sweep: 1 });
  });

  it("credits each application to the bot whose resume was checked for its claim", async () => {
    const ctx = ctxFor(db);
    const claimed = await claimJob(ctx, { company: "Globex", role: "Software Engineer", url: "https://example.com/jobs/9", claimedBy: "grok-job-applier-3" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 });
    const claimId = (claimed.job as { id: string }).id;
    await runAtsCheck(ctx, { resumeText: "Alex Example\nEducation\nExperience\nSkills: TypeScript, Python, React\nProjects", posting: "Software Engineer. TypeScript and Python.", claimId, publicBaseUrl: "https://example.com" });
    const app = await saveApplication(ctx, { company: "Globex", title: "Software Engineer", jobUrl: "https://example.com/jobs/9", stage: "applied", source: "Ashby" });
    await db.update(jobClaims).set({ applicationId: app.application!.id }).where(eq(jobClaims.id, claimId));
    await recordEvent(ctx, { applicationId: app.application!.id, kind: "interview_invite", summary: "Phone screen", occurredAt: new Date("2026-11-26T15:00:00Z"), source: "agent", dedupeKey: "t1" });
    await saveApplication(ctx, { company: "Other", title: "Engineer", stage: "applied", source: "gmail" });
    const stats = await getStats(ctx);
    expect(stats.by_resume_bot).toEqual({
      "Grok Bot": { applied: 1, responded: 1, interviews: 1 },
      "no resume stored": { applied: 1, responded: 0, interviews: 0 },
    });
    expect(stats.by_source).toMatchObject({ ashby: { applied: 1 }, gmail: { applied: 1 } });
  });
});
