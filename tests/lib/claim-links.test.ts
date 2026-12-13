import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { applications, jobClaims } from "@/db/schema";
import { linkClaimsToApplications } from "@/lib/claim-links";
import { claimJob, updateClaim } from "@/lib/claims";
import { saveApplication, type Ctx } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, NOW, seedUser } from "../helpers/fixtures";

const opts = { staleAfterMs: 12 * 3_600_000, caps: {} as Record<string, number>, payBarUsd: 125_000 };

let db: Db;
let ctx: Ctx;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
  ctx = ctxFor(db);
});

async function claim(company: string, role: string, url: string, by = "muse") {
  const res = (await claimJob(ctx, { company, role, url, claimedBy: by }, opts)) as { job: { id: string } };
  return res.job.id;
}

describe("submitted claims always reach the pipeline", () => {
  it("creates an applied application for a submitted claim with no match, once", async () => {
    const id = await claim("Globex", "Software Engineer, New Grad", "https://jobs.ashbyhq.com/globex/1");
    await updateClaim(ctx, { id, status: "submitted", claimedBy: "muse", noResumeReason: "test" }, opts.payBarUsd);
    const [row] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    expect(row!.applicationId).toBeTruthy();
    const apps = await db.select().from(applications);
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ id: row!.applicationId, title: "Software Engineer, New Grad", stage: "applied", jobUrl: "https://jobs.ashbyhq.com/globex/1" });
    expect(apps[0]!.appliedAt?.getTime()).toBe(NOW.getTime());
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 0, created: 0 });
    expect(await db.select().from(applications)).toHaveLength(1);
  });

  it("links to an existing application without moving its stage back", async () => {
    const { application } = await saveApplication(ctx, { company: "Notion", title: "Software Engineer", jobUrl: "https://jobs.ashbyhq.com/notion/9", stage: "interviewing", appliedAt: new Date("2026-11-20T15:00:00Z") });
    const id = await claim("Notion", "Software Engineer", "https://jobs.ashbyhq.com/notion/9");
    await db.update(jobClaims).set({ status: "submitted" }).where(eq(jobClaims.id, id));
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 1, created: 0 });
    const [app] = await db.select().from(applications).where(eq(applications.id, application.id));
    expect(app).toMatchObject({ stage: "interviewing" });
    expect(app!.appliedAt?.toISOString()).toBe("2026-11-20T15:00:00.000Z");
  });

  it("never creates one for an in-progress claim", async () => {
    const id = await claim("Linear", "Software Engineer", "https://jobs.ashbyhq.com/linear/3");
    await db.update(jobClaims).set({ status: "in_progress" }).where(eq(jobClaims.id, id));
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 0, created: 0 });
    expect(await db.select().from(applications)).toHaveLength(0);
  });

  it("backfills an old submission dated by its submitted update", async () => {
    const id = await claim("Scale AI", "ML Engineer", "https://jobs.lever.co/scale/1");
    await db.update(jobClaims).set({ status: "submitted", updatedAt: new Date("2026-11-22T18:00:00Z") }).where(eq(jobClaims.id, id));
    expect(await linkClaimsToApplications(ctx)).toEqual({ linked: 1, created: 1 });
    const [app] = await db.select().from(applications);
    expect(app!.appliedAt?.toISOString()).toBe("2026-11-22T18:00:00.000Z");
  });
});
