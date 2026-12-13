import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { applications, companies, events, jobClaims } from "@/db/schema";
import { parseFilters } from "@/lib/dashboard";
import { getDashboard } from "@/lib/dashboard-query";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
const NOW = new Date("2026-12-10T18:00:00Z");

beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
  await db.insert(companies).values({ id: "co", userId: "u1", name: "Applied Intuition", normalized: "applied intuition", createdAt: NOW });
  await db.insert(companies).values({ id: "ev", userId: "u1", name: "Everpure", normalized: "everpure", createdAt: NOW });
});

async function app(row: { id: string; companyId?: string; title: string; stage?: string; appliedAt?: Date | null; source?: string | null; url?: string | null; notes?: string | null }) {
  await db.insert(applications).values({
    id: row.id,
    userId: "u1",
    companyId: row.companyId ?? "co",
    title: row.title,
    titleNormalized: row.title.toLowerCase(),
    stage: row.stage ?? "applied",
    stageChangedAt: NOW,
    appliedAt: row.appliedAt === undefined ? new Date("2026-12-02T12:00:00Z") : row.appliedAt,
    lastActivityAt: row.appliedAt === undefined ? new Date("2026-12-02T12:00:00Z") : (row.appliedAt ?? NOW),
    source: row.source ?? null,
    notes: row.notes ?? null,
    jobUrl: row.url ?? null,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

describe("dashboard query", () => {
  it("dedupes the backfill, builds the funnel, lists the Everpure deadline, and skips distinct roles", async () => {
    for (let i = 0; i < 23; i++) {
      const id = `bf_${i}`;
      await app({ id, title: `Role ${i}`, source: i < 2 ? "grok-job-applier" : i === 4 ? "Muse" : "gmail", appliedAt: new Date("2026-12-02T12:00:00Z") });
      await db.insert(events).values({
        id: `ev_${id}`,
        userId: "u1",
        applicationId: id,
        kind: "applied",
        occurredAt: new Date("2026-12-02T12:00:00Z"),
        source: "agent",
        summary: "Applied",
        data: {},
        dedupeKey: `applied:${id}`,
        actor: "cursor.com",
        createdAt: NOW,
      });
    }
    await app({ id: "grad", title: "Software Engineer - New Grad", url: "https://jobs.example/grad", stage: "interviewing", appliedAt: new Date("2026-10-06T18:00:00Z") });
    await app({ id: "integration", title: "Software Integration Engineer", url: "https://jobs.example/integration", appliedAt: new Date("2026-10-06T18:00:00Z") });
    await app({ id: "same", title: "New Grad Software Engineer", url: "https://jobs.example/other", appliedAt: new Date("2026-10-06T18:00:00Z") });
    await app({
      id: "ever",
      companyId: "ev",
      title: "Unknown role",
      stage: "assessment",
      source: "purestorage.com",
      appliedAt: new Date("2026-10-06T18:46:06Z"),
    });
    await db.insert(events).values({
      id: "ev_assess",
      userId: "u1",
      applicationId: "ever",
      kind: "assessment_invite",
      occurredAt: new Date("2026-11-25T00:05:12Z"),
      source: "email",
      summary: "Assessment invite",
      data: { deadline_at: "2026-12-25T00:05:12.000Z", stage_after: "assessment", stage_before: "applied" },
      dedupeKey: "assess:ever",
      actor: "claude.ai",
      createdAt: NOW,
    });
    await db.insert(jobClaims).values({
      id: "jc_grad",
      userId: "u1",
      applicationId: "grad",
      company: "Applied Intuition",
      companyKey: "applied intuition",
      role: "Software Engineer - New Grad",
      titleKey: "software engineer new grad",
      postingKey: "url:grad",
      claimedBy: "muse",
      status: "in_progress",
      createdAt: new Date("2026-12-09T00:00:00Z"),
      updatedAt: new Date("2026-12-09T00:00:00Z"),
    });

    const data = await getDashboard(ctxFor(db, "u1", NOW), parseFilters({}), { payBarUsd: 125_000, envCaps: { "applied intuition": 2 } });
    const dec2 = data.velocity.applications.filter((r) => r.day === "2026-12-02").reduce((n, r) => n + r.count, 0);
    expect(dec2).toBe(23);
    expect(data.velocity.applications.find((r) => r.day === "2026-12-02" && r.applier === "grok-job-applier")?.count).toBe(2);
    expect(data.velocity.applications.find((r) => r.day === "2026-12-02" && r.applier === "muse")?.count).toBe(1);
    expect(data.velocity.responses.find((r) => r.day === "2026-11-24")?.count).toBe(1);
    expect(data.funnel.applied).toBe(27);
    expect(data.funnel.assessment).toBeGreaterThanOrEqual(1);
    expect(data.funnel.interview).toBeGreaterThanOrEqual(1);
    const ever = data.upcoming.find((item) => item.applicationId === "ever");
    expect(ever?.day).toBe("2026-12-24");
    expect(ever?.kind).toBe("assessment");
    expect(data.dupes.some((d) => [d.a.id, d.b.id].sort().join() === "grad,integration")).toBe(false);
    expect(data.dupes.some((d) => [d.a.id, d.b.id].sort().join() === "grad,same")).toBe(true);
    expect(data.caps).toEqual([{ companyKey: "applied intuition", used: 1, limit: 2 }]);
    expect(data.rows.find((r) => r.id === "grad")?.applier).toBe("muse");
    const grok = data.agents.find((agent) => agent.agent === "grok-job-applier");
    expect(grok?.allTime).toBe(2);
    expect(data.agents.find((agent) => agent.agent === "muse")).toMatchObject({ open: 1, stale: 1 });
    const quiet = data.stale.find((s) => s.id === "integration");
    expect(quiet?.kind).toBe("ghosted");
  });
});
