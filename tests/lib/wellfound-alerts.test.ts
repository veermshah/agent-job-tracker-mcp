import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { postings } from "@/db/schema";
import { allowsUs } from "@/lib/us-location";
import { parseWellfoundAlert, saveWellfoundAlert, wellfoundExperience, wellfoundPay, wellfoundPostings } from "@/lib/wellfound-alerts";
import { createTestDb } from "../helpers/db";
import { NOW, seedUser } from "../helpers/fixtures";

const ALERT = readFileSync(resolve(__dirname, "../fixtures/wellfound-alert.txt"), "utf8");

describe("Wellfound alert parsing", () => {
  it("reads pay and experience", () => {
    expect(wellfoundPay("$98–139k")).toEqual({ min: 98_000, max: 139_000 });
    expect(wellfoundPay("$120k - $200k")).toEqual({ min: 120_000, max: 200_000 });
    expect(wellfoundPay("")).toEqual({ min: null, max: null });
    expect(wellfoundExperience("0 years of exp")).toBe("entry");
    expect(wellfoundExperience("1 years of exp")).toBeNull();
    expect(wellfoundExperience("5 years of exp")).toBe("senior");
    expect(wellfoundExperience("years of exp")).toBeNull();
  });

  it("parses every job with a job id, including wrapped lines, and skips promoted click links", () => {
    const jobs = parseWellfoundAlert(ALERT);
    expect(jobs.map((j) => j.company)).toEqual(["Quora", "Simpli", "Aeyesafe", "ligaDATA", "TasteID", "Eleven Labs"]);
    expect(jobs[0]).toMatchObject({
      title: "Full Stack Software Engineer, New Grad - Quora (Remote)",
      location: "Remote only, Canada, United States",
      payMin: 98_000,
      payMax: 139_000,
      fullTime: true,
      id: "4869794",
      url: "https://wellfound.com/jobs/4869794-full-stack-software-engineer-new-grad-quora-remote",
    });
    expect(jobs[2]!.title).toBe("Software Engineer (Full stack/Backend Engineer for Full-time/Intern/Potential Founder)");
    expect(jobs[4]).toMatchObject({ payMin: 120_000, payMax: 200_000, location: expect.stringContaining("Remote (San Francisco)") });
  });

  it("classifies new grad roles and keeps US locations", () => {
    const rows = wellfoundPostings(parseWellfoundAlert(ALERT));
    const quora = rows.find((r) => r.company === "Quora")!;
    expect(quora).toMatchObject({ source: "wellfound", isNewGrad: true, payUnknown: false, currency: "USD" });
    expect(allowsUs(quora.location)).toBe(true);
    expect(rows.find((r) => r.company === "Aeyesafe")!.newGradReason).toBe("intern");
    expect(rows.find((r) => r.company === "ligaDATA")!.isNewGrad).toBe(true);
  });
});

describe("saving alerts", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
    await seedUser(db);
  });

  it("stores postings once, however many times the alert is read", async () => {
    expect(await saveWellfoundAlert(db, ALERT, NOW)).toEqual({ jobs: 6, inserted: 6 });
    expect(await saveWellfoundAlert(db, ALERT, NOW)).toEqual({ jobs: 6, inserted: 0 });
    const rows = await db.select().from(postings);
    expect(rows).toHaveLength(6);
    expect(rows.every((r) => r.source === "wellfound" && r.boardSlug === "wellfound-alerts")).toBe(true);
  });

  it("ignores mail that is not an alert", async () => {
    expect(await saveWellfoundAlert(db, "Thanks for applying!", NOW)).toEqual({ jobs: 0, inserted: 0 });
  });
});
