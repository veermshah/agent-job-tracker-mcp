import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { companyCaps } from "@/db/schema";
import { getProfile, importProfile, upsertFact } from "@/lib/profile";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("profile", () => {
  it("returns one section and strips phones and street addresses", async () => {
    const ctx = ctxFor(db);
    await expect(upsertFact(ctx, { section: "contact_links", key: "phone", value: "555-123-4567", updatedBy: "claude" })).rejects.toThrow(/not stored/);
    const saved = await upsertFact(ctx, {
      section: "contact_links",
      key: "links",
      value: { email: "alex@example.com", phone: "555-123-4567", linkedin: "https://linkedin.com/in/example" },
      updatedBy: "claude",
      confirmed: true,
    });
    expect(saved.stripped).toBe(true);
    const section = await getProfile(ctx, "contact_links");
    expect(section.facts).toEqual([
      expect.objectContaining({ key: "links", value: { email: "alex@example.com", linkedin: "https://linkedin.com/in/example" }, confirmed: true }),
    ]);
    const summary = await getProfile(ctx);
    expect(summary).toMatchObject({ counts: { contact_links: 1 } });
  });

  it("imports idempotently and stores company caps", async () => {
    const ctx = ctxFor(db);
    const facts = [
      { section: "job_rules", key: "company_caps", value: { Hooli: 2 }, confirmed: true },
      { section: "standard_answers", key: "work_setup", value: "Remote or NYC", source: "seed" },
    ];
    expect(await importProfile(ctx, facts, "seed")).toMatchObject({ written: 2 });
    expect(await importProfile(ctx, facts, "seed")).toMatchObject({ written: 2 });
    const caps = await db.select().from(companyCaps);
    expect(caps).toEqual([expect.objectContaining({ companyKey: "hooli", maxCount: 2 })]);
    const answers = await getProfile(ctx, "standard_answers");
    expect(answers).toMatchObject({ facts: [expect.objectContaining({ key: "work_setup", value: "Remote or NYC" })] });
  });
});
