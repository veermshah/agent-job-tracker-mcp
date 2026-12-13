import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { jobClaims, resumes } from "@/db/schema";
import { claimJob, updateClaim } from "@/lib/claims";
import { factCheck } from "@/lib/fact-check";
import { upsertFact } from "@/lib/profile";
import { saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

async function seedProfile() {
  const ctx = ctxFor(db);
  await upsertFact(ctx, { section: "skills", key: "languages", value: ["Python", "TypeScript", "SQL"], updatedBy: "owner" });
  await upsertFact(ctx, { section: "projects", key: "job_tracker", value: { stack: "Next.js, Postgres, Docker", summary: "MCP server" }, updatedBy: "owner" });
  await upsertFact(ctx, { section: "leadership", key: "hackexample", value: "HackExample Director", updatedBy: "owner" });
  await upsertFact(ctx, { section: "job_rules", key: "banned_claims", value: ["HackExample President", "Initrode", "10x winner"], updatedBy: "owner" });
}

describe("verified-fact check", () => {
  it("is skipped with no profile on file", async () => {
    expect((await factCheck(ctxFor(db), { text: "Kubernetes expert" })).status).toBe("no_profile");
  });

  it("passes a resume that only uses profile facts", async () => {
    await seedProfile();
    const out = await factCheck(ctxFor(db), { text: "Skills: Python, TypeScript, SQL, Postgres, Docker. HackExample Director. Git, unit testing.", company: "Globex" });
    expect(out).toMatchObject({ status: "pass", banned_claims: [], unverified_skills: [], other_company: [] });
  });

  it("catches banned titles, invented internships and counts, and skills not in the profile", async () => {
    await seedProfile();
    const out = await factCheck(ctxFor(db), { text: "HackExample President. Software intern at Initrode. 10x winner. Skills: Python, Kubernetes, Go", company: "Globex" });
    expect(out.status).toBe("fail");
    expect(out.banned_claims).toEqual(["HackExample President", "Initrode", "10x winner"]);
    expect(out.unverified_skills).toEqual(expect.arrayContaining(["kubernetes"]));
    expect(out.fixes.join(" ")).toContain("Remove claims");
  });

  it("catches a resume file named for another tracked company", async () => {
    await seedProfile();
    const ctx = ctxFor(db);
    await saveApplication(ctx, { company: "Stripe", title: "SWE" });
    await saveApplication(ctx, { company: "Globex", title: "SWE" });
    expect((await factCheck(ctx, { text: "Python", company: "Globex", fileName: "Alex_Example_Stripe.pdf" })).other_company).toEqual(["Stripe"]);
    expect((await factCheck(ctx, { text: "Python", company: "Globex", fileName: "Alex_Example_Globex.pdf" })).status).toBe("pass");
  });
});

describe("submit gate", () => {
  const opts = { staleAfterMs: 12 * 3_600_000, caps: {}, payBarUsd: 125_000 };
  async function claim() {
    const out = (await claimJob(ctxFor(db), { company: "Globex", role: "Software Engineer, New Grad", url: "https://jobs.ashbyhq.com/globex/9", claimedBy: "muse" }, opts)) as { job: { id: string } };
    return out.job.id;
  }
  async function store(claimId: string, id: string, ready: boolean, source = "pdf", factStatus = "pass") {
    await db.insert(resumes).values({ id, userId: "u1", claimId, agent: "muse", source, contentHash: id, postingHash: id, dedupeKey: id, score: ready ? 86 : 70, breakdown: { summary: { ready_to_submit: ready, fact_check: { status: factStatus, fixes: factStatus === "fail" ? ["Remove claims Alex's profile rules out: Initrode."] : [] } } } } as unknown as typeof resumes.$inferInsert);
  }

  it("refuses submitted until the exact PDF passed ats_check", async () => {
    const ctx = ctxFor(db);
    const id = await claim();
    await expect(updateClaim(ctx, { id, claimedBy: "muse", status: "submitted" }, 125_000)).rejects.toMatchObject({ code: "resume_not_stored" });
    await store(id, "rs_bad", false, "pdf", "fail");
    await expect(updateClaim(ctx, { id, claimedBy: "muse", status: "submitted", resumeId: "rs_bad" }, 125_000)).rejects.toThrow(/fact check failed: Remove claims/);
    await store(id, "rs_good", true);
    await expect(updateClaim(ctx, { id, claimedBy: "muse", status: "submitted", resumeId: "rs_bad" }, 125_000)).rejects.toMatchObject({ code: "resume_not_verified" });
    const ok = await updateClaim(ctx, { id, claimedBy: "muse", status: "submitted", resumeId: "rs_good" }, 125_000);
    expect((ok.job as { status: string }).status).toBe("submitted");
  });

  it("lets a site that takes no file through with a reason, kept on the claim", async () => {
    const ctx = ctxFor(db);
    const id = await claim();
    await updateClaim(ctx, { id, claimedBy: "muse", status: "submitted", noResumeReason: "YC Work at a Startup sends only a note" }, 125_000);
    const [row] = await db.select().from(jobClaims).where(eq(jobClaims.id, id));
    expect(row!.notes).toContain("No resume file sent: YC Work at a Startup");
  });
});
