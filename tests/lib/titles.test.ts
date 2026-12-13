import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { addLeads, listActivity, listClaims } from "@/lib/claims";
import { importApplications, listRepairHistory, mergeApplications, splitApplication, undoRepair } from "@/lib/extras";
import { ingestEmail } from "@/lib/ingest";
import { compareTitles } from "@/lib/normalize";
import { getChanges, getPipeline, getStats, saveApplication } from "@/lib/tracker";
import { claimFunnel } from "@/lib/forms";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, email, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const opts = { payBarUsd: 125_000, caps: {} };

describe("title matching", () => {
  it("does not treat Software Engineer - New Grad and Software Integration Engineer as the same role", () => {
    const pair = compareTitles("Software Engineer - New Grad", "Software Integration Engineer");
    expect(pair.verdict).toBe("different");
    expect(pair.score).toBeLessThan(0.75);
    expect(compareTitles("Software Engineer, New Grad", "New Grad Software Engineer").verdict).toBe("same");
    expect(compareTitles("Software Engineer", "Software Engineer II").verdict).toBe("possible");
    expect(compareTitles("Software Engineer I", "Software Engineer II").verdict).toBe("different");
    expect(compareTitles("Software Engineer 2026", "Software Engineer 2027").verdict).toBe("different");
  });

  it("keeps the Applied Intuition pair apart in save, import, add_job, and mail", async () => {
    const ctx = ctxFor(db);
    const first = await saveApplication(ctx, { company: "Applied Intuition", title: "Software Integration Engineer" });
    const second = await saveApplication(ctx, { company: "Applied Intuition", title: "Software Engineer - New Grad" });
    expect(second.created).toBe(true);
    expect(second.application?.id).not.toBe(first.application?.id);

    const imported = await importApplications(ctx, [{ company: "Applied Intuition", title: "Software Engineer - New Grad" }]);
    expect(imported.possible_duplicates).toEqual([]);
    expect(imported.updated).toBe(1);
    expect(imported.ids).toEqual([second.application?.id]);

    const leads = await addLeads(
      ctx,
      [
        { company: "Applied Intuition", title: "Software Integration Engineer", url: "https://jobs.example.com/ai-integration", foundBy: "muse" },
        { company: "Applied Intuition", title: "Software Engineer - New Grad", url: "https://jobs.example.com/ai-newgrad", foundBy: "grok" },
      ],
      opts,
    );
    expect(leads.results.map((r) => r.result)).toEqual(["added", "added"]);
    expect(leads.results[0]?.id).not.toBe(leads.results[1]?.id);

    const mail = await ingestEmail(ctx, email({ from: "Applied Intuition <no-reply@greenhouse.io>", subject: "Thank you for applying to Applied Intuition", text: "Hi Alex, thank you for applying to the Software Engineer, New Grad position at Applied Intuition. We will review your application.", date: daysAgo(1).toISOString() }));
    expect(mail.application_id).toBe(second.application?.id);
    expect(mail.application_id).not.toBe(first.application?.id);
  });

  it("asks before merging a title that only adds a level marker, and keeps different req ids apart", async () => {
    const ctx = ctxFor(db);
    const base = await saveApplication(ctx, { company: "Notion", title: "Software Engineer" });
    const close = await saveApplication(ctx, { company: "Notion", title: "Software Engineer - New Grad" });
    expect(close.created).toBe(false);
    expect(close.possible_duplicate?.map((c) => c.id)).toEqual([base.application?.id]);
    const reqA = await saveApplication(ctx, { company: "Notion", title: "Backend Engineer", reqId: "R1" });
    const reqB = await saveApplication(ctx, { company: "Notion", title: "Backend Engineer", reqId: "R9" });
    expect(reqB.created).toBe(true);
    expect(reqB.application?.id).not.toBe(reqA.application?.id);

    const lead = await addLeads(
      ctx,
      [
        { company: "Globex", title: "Software Engineer", url: "https://jobs.example.com/globex-swe", foundBy: "muse" },
        { company: "Globex", title: "Software Engineer - New Grad", url: "https://jobs.example.com/globex-ng", foundBy: "muse" },
      ],
      opts,
    );
    expect(lead.results[1]).toMatchObject({ result: "possible_duplicate" });
    expect(lead.results[1]?.candidates?.[0]?.id).toBe(lead.results[0]?.id);
  });
});

describe("company filter", () => {
  it("matches the normalized company on every list view", async () => {
    const ctx = ctxFor(db);
    await saveApplication(ctx, { company: "OpenAI, Inc.", title: "Software Engineer" });
    await saveApplication(ctx, { company: "Globex", title: "Software Engineer" });
    await addLeads(
      ctx,
      [
        { company: "OpenAI", title: "Research Engineer", url: "https://jobs.example.com/oai", foundBy: "muse" },
        { company: "Globex", title: "Backend Engineer", url: "https://jobs.example.com/globex", foundBy: "muse" },
      ],
      opts,
    );

    const pipeline = await getPipeline(ctx, { company: "openai" });
    expect(pipeline.items.map((j) => j.company)).toEqual(["OpenAI, Inc."]);
    const openOnly = await getPipeline(ctx, { company: "Open" });
    expect(openOnly.total_matching).toBe(0);

    const claims = await listClaims(ctx, { company: "OpenAI Inc." }, 125_000);
    expect(claims.jobs).toHaveLength(1);
    expect(claims.jobs[0]).toMatchObject({ company: "OpenAI" });

    const stats = await getStats(ctx, undefined, "OpenAI");
    expect(stats.applications).toBe(1);
    const funnel = await claimFunnel(ctx, "openai");
    expect(funnel.total).toBe(1);
    const changes = await getChanges(ctx, undefined, 20, "OpenAI");
    expect(changes.changes.every((c) => c.company === "OpenAI, Inc.")).toBe(true);
    expect(changes.changes.length).toBeGreaterThan(0);
    const activity = await listActivity(ctx, { company: "OpenAI" });
    expect(activity.events.length).toBeGreaterThan(0);
    expect(activity.events.every((e) => e.tool === "add_job" || e.tool === "update_job")).toBe(true);
  });
});

describe("repair history", () => {
  it("records a merge and undo puts the two applications back", async () => {
    const ctx = ctxFor(db);
    const keep = await saveApplication(ctx, { company: "Globex", title: "Software Engineer" });
    const dup = await saveApplication(ctx, { company: "Globex", title: "Platform Engineer" });
    const merged = await mergeApplications(ctx, keep.application!.id, dup.application!.id);
    const history = await listRepairHistory(ctx);
    expect(history.ops[0]).toMatchObject({ id: merged.repair_id, action: "merge", undone: false });
    const undone = await undoRepair(ctx, merged.repair_id);
    expect(undone).toMatchObject({ undone: true });
    expect((await saveApplication(ctx, { id: dup.application!.id })).application?.archived).toBe(false);
    const again = await listRepairHistory(ctx);
    expect(again.ops[0]?.undone).toBe(true);
  });

  it("peels Software Engineer - New Grad off a merged Applied Intuition row, and undo removes it", async () => {
    const ctx = ctxFor(db);
    const app = await saveApplication(ctx, { company: "Applied Intuition", title: "Software Integration Engineer" });
    const dry = await splitApplication(ctx, app.application.id, true, "Software Engineer - New Grad");
    expect(dry).toMatchObject({ dry_run: true, split: false });
    const peeled = await splitApplication(ctx, app.application.id, false, "Software Engineer - New Grad");
    expect(peeled.split).toBe(true);
    expect(peeled.peeled_id).toBeTruthy();
    await undoRepair(ctx, peeled.repair_id!);
    const page = await getPipeline(ctx, { company: "Applied Intuition" });
    expect(page.items.map((j) => j.title)).toEqual(["Software Integration Engineer"]);
  });
});
