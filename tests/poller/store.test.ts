import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { atsCompanies, jobClaims, postingTrackerLinks, postings } from "@/db/schema";
import { newId } from "@/lib/ids";
import { saveApplication } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";
import { toNormalized } from "../../poller/src/normalize-posting";
import type { RegistryCompany } from "../../poller/src/registry";
import { linkTracked, upsertCompany, upsertPosting } from "../../poller/src/store";
import type { FetchedJob } from "../../poller/src/types";

const t0 = new Date("2026-12-01T00:00:00.000Z");
const t1 = new Date("2026-12-03T00:00:00.000Z");

function job(over: Partial<FetchedJob>): FetchedJob {
  return {
    company: "Stripe",
    title: "Software Engineer, New Grad",
    url: "https://job-boards.greenhouse.io/stripe/jobs/1",
    location: "NYC",
    remote: false,
    postedAt: "2026-11-20T00:00:00.000Z",
    externalId: "1",
    descriptionText: "",
    payMin: null,
    payMax: null,
    currency: null,
    experience: null,
    ...over,
  };
}

const company: RegistryCompany = { name: "Stripe", normalized: "stripe", ats: "greenhouse", slug: "stripe", domain: "stripe.com", source: "known", tier: 1 };

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("posting store", () => {
  it("keeps first_seen_at and stores a second role separately", async () => {
    const companyId = await upsertCompany(db, company, t0);
    const first = toNormalized(job({}), "greenhouse", "stripe", "Stripe")!;
    const inserted = await upsertPosting(db, companyId, first, t0);
    const again = await upsertPosting(db, companyId, { ...first, title: "Software Engineer, New Grad 2027" }, t1);
    const [row] = await db.select().from(postings).where(eq(postings.id, inserted.id));
    expect(again.outcome).toBe("updated");
    expect(row?.firstSeenAt.toISOString()).toBe(t0.toISOString());
    expect(row?.title).toBe("Software Engineer, New Grad 2027");
    const other = toNormalized(job({ title: "Product Designer", url: "https://job-boards.greenhouse.io/stripe/jobs/2", externalId: "2" }), "greenhouse", "stripe", "Stripe")!;
    await upsertPosting(db, companyId, other, t1);
    expect(await db.select().from(postings)).toHaveLength(2);
  });

  it("links the tracker's application and leaves a different role unlinked", async () => {
    const ctx = ctxFor(db);
    const saved = await saveApplication(ctx, { company: "Stripe, Inc.", title: "Software Engineer, New Grad", jobUrl: "https://job-boards.greenhouse.io/stripe/jobs/1" });
    const companyId = await upsertCompany(db, company, t0);
    const same = toNormalized(job({ title: "New Grad Software Engineer", url: "https://job-boards.greenhouse.io/stripe/jobs/9", externalId: "9" }), "greenhouse", "stripe", "Stripe")!;
    const sameRow = await upsertPosting(db, companyId, same, t0);
    expect(await linkTracked(db, ctx.userId, sameRow.id, same, t0)).toBe(true);
    const [link] = await db.select().from(postingTrackerLinks);
    expect(link?.applicationId).toBe(saved.application.id);
    expect(link?.ownerId).toBe(ctx.userId);

    const other = toNormalized(job({ title: "Product Designer", url: "https://job-boards.greenhouse.io/stripe/jobs/2", externalId: "2" }), "greenhouse", "stripe", "Stripe")!;
    const otherRow = await upsertPosting(db, companyId, other, t0);
    expect(await linkTracked(db, ctx.userId, otherRow.id, other, t0)).toBe(false);
  });

  it("links a job claim with the same title and ignores a conflicting posting id", async () => {
    const ctx = ctxFor(db);
    const claimId = newId("jc");
    await db.insert(jobClaims).values({
      id: claimId,
      userId: ctx.userId,
      company: "Stripe",
      companyKey: "stripe",
      role: "Software Engineer, New Grad",
      titleKey: "software engineer new grad",
      postingKey: "id:9",
      url: "https://job-boards.greenhouse.io/stripe/jobs/9",
      urlKey: "https://job-boards.greenhouse.io/stripe/jobs/9",
      status: "found",
      createdAt: t0,
      updatedAt: t0,
    });
    const companyId = await upsertCompany(db, company, t0);
    const same = toNormalized(job({ url: "https://job-boards.greenhouse.io/stripe/jobs/9", externalId: "9" }), "greenhouse", "stripe", "Stripe")!;
    const row = await upsertPosting(db, companyId, same, t0);
    expect(await linkTracked(db, ctx.userId, row.id, same, t0)).toBe(true);
    const [link] = await db.select().from(postingTrackerLinks);
    expect(link?.claimId).toBe(claimId);
  });

  it("does not downgrade a tracker company when the public seed is upserted", async () => {
    await upsertCompany(db, { ...company, source: "tracker", tier: 1 }, t0);
    await upsertCompany(db, { ...company, source: "yc-oss", tier: 2 }, t1);
    const [row] = await db.select().from(atsCompanies);
    expect(row?.source).toBe("tracker");
    expect(row?.tier).toBe(1);
  });
});
