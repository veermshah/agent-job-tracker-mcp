import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { postings } from "@/db/schema";
import { createTestDb } from "../helpers/db";
import { seedUser } from "../helpers/fixtures";
import { boardFromUrl, discoverBoards, listPostings, listSlug } from "../../poller/src/list-source";
import type { Listing } from "../../poller/src/lists";
import { toNormalized } from "../../poller/src/normalize-posting";
import { interleaveByAts } from "../../poller/src/poll";
import type { RegistryCompany } from "../../poller/src/registry";
import { syncBoardPostings, upsertCompany, upsertListSource } from "../../poller/src/store";
import type { Board, FetchedJob } from "../../poller/src/types";

const t0 = new Date("2026-12-01T00:00:00.000Z");
const t1 = new Date("2026-12-01T00:15:00.000Z");

function job(i: number, over: Partial<FetchedJob> = {}): FetchedJob {
  return {
    company: "Stripe",
    title: `Software Engineer, New Grad ${i}`,
    url: `https://job-boards.greenhouse.io/stripe/jobs/${i}`,
    location: "NYC",
    remote: false,
    postedAt: "2026-11-30T00:00:00.000Z",
    externalId: String(i),
    descriptionText: "",
    payMin: null,
    payMax: null,
    currency: null,
    experience: null,
    ...over,
  };
}

const company: RegistryCompany = { name: "Stripe", normalized: "stripe", ats: "greenhouse", slug: "stripe", domain: "stripe.com", source: "known", tier: 1 };
const norm = (j: FetchedJob) => toNormalized(j, "greenhouse", "stripe", "Stripe")!;

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("syncBoardPostings", () => {
  it("inserts a board in one pass, skips unchanged rows, and keeps first_seen_at", async () => {
    const companyId = await upsertCompany(db, company, t0);
    const first = Array.from({ length: 250 }, (_, i) => norm(job(i)));
    const a = await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, first, t0);
    expect(a.filter((r) => r.change === "inserted")).toHaveLength(250);
    expect(await db.select().from(postings)).toHaveLength(250);

    const second = [...first.slice(0, 249), norm(job(249, { location: "SF" })), norm(job(300))];
    const b = await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, second, t1);
    expect(b.filter((r) => r.change === "unchanged")).toHaveLength(249);
    expect(b.filter((r) => r.change === "updated").map((r) => r.posting.externalId)).toEqual(["249"]);
    expect(b.filter((r) => r.change === "inserted").map((r) => r.posting.externalId)).toEqual(["300"]);
    const rows = await db.select().from(postings);
    expect(rows).toHaveLength(251);
    const moved = rows.find((r) => r.externalId === "249")!;
    expect(moved.location).toBe("SF");
    expect(moved.firstSeenAt.toISOString()).toBe(t0.toISOString());
    expect(rows.find((r) => r.externalId === "300")!.firstSeenAt.toISOString()).toBe(t1.toISOString());
  });

  it("treats a new id on an already stored URL as the same posting", async () => {
    const companyId = await upsertCompany(db, company, t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [norm(job(1))], t0);
    const reposted = norm(job(1, { externalId: "1b" }));
    const out = await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [reposted], t1);
    expect(out.map((r) => r.change)).toEqual(["updated"]);
    expect(await db.select().from(postings)).toHaveLength(1);
  });
});

describe("parallel polling order", () => {
  it("runs tier 1 first and alternates hosts within a tier", () => {
    const b = (ats: Board["ats"], slug: string, tier: number): Board => ({ name: slug, ats, slug, source: "known", tier });
    const order = interleaveByAts([b("ashby", "a1", 1), b("ashby", "a2", 1), b("greenhouse", "g1", 1), b("greenhouse", "g2", 2), b("lever", "l1", 1)]).map((x) => x.slug);
    expect(order).toEqual(["a1", "g1", "l1", "a2", "g2"]);
  });
});

const listing = (over: Partial<Listing>): Listing => ({ source: "SimplifyJobs/New-Grad-Positions", company: "Acme", title: "Software Engineer, New Grad", location: "NYC", url: "https://acme.wd1.myworkdayjobs.com/en-US/careers/job/123", postedAt: t0, ageDays: 0, ...over });

describe("GitHub lists as a source", () => {
  it("reads board slugs from apply links", () => {
    expect(boardFromUrl("https://job-boards.greenhouse.io/figma/jobs/55?gh_src=x")).toEqual({ ats: "greenhouse", slug: "figma" });
    expect(boardFromUrl("https://boards.greenhouse.io/embed/job_app?for=duolingo&token=1")).toEqual({ ats: "greenhouse", slug: "duolingo" });
    expect(boardFromUrl("https://jobs.lever.co/palantir/abc")).toEqual({ ats: "lever", slug: "palantir" });
    expect(boardFromUrl("https://jobs.ashbyhq.com/Globex/123")).toEqual({ ats: "ashby", slug: "globex" });
    expect(boardFromUrl("https://apply.workable.com/hugging-face/j/1")).toEqual({ ats: "workable", slug: "hugging-face" });
    expect(boardFromUrl("https://acme.wd1.myworkdayjobs.com/en-US/External/job/Austin-TX/SWE_R1?utm_source=Simplify")).toEqual({ ats: "workday", slug: "acme:wd1:External" });
    expect(boardFromUrl("https://acme.wd1.myworkdayjobs.com/job/1")).toBeNull();
    expect(boardFromUrl("https://jobs.smartrecruiters.com/Visa/744000012345-software-engineer")).toEqual({ ats: "smartrecruiters", slug: "visa" });
    expect(boardFromUrl("https://acme.com/careers/1")).toBeNull();
  });

  it("discovers boards the poller does not know, once", () => {
    const rows = [listing({ company: "Figma", url: "https://job-boards.greenhouse.io/figma/jobs/1" }), listing({ company: "Figma", url: "https://job-boards.greenhouse.io/figma/jobs/2" }), listing({ company: "Stripe", url: "https://job-boards.greenhouse.io/stripe/jobs/3" })];
    const found = discoverBoards(rows, [{ ats: "greenhouse", slug: "stripe" }]);
    expect(found).toEqual([{ name: "Figma", ats: "greenhouse", slug: "figma", domain: null, source: "list", tier: 2 }]);
  });

  it("keeps Workday and custom-site rows as list postings, and leaves board rows to the poll", async () => {
    const rows = [listing({ url: "https://acme.com/jobs/new-grad" }), listing({ url: "https://job-boards.greenhouse.io/figma/jobs/1" }), listing({ title: "Software Engineering Intern", url: "https://acme.com/jobs/intern" }), listing({ url: "https://acme.com/jobs/old", ageDays: 90 })];
    expect(listPostings([listing({})]).map((p) => p.url)).toEqual(["https://acme.wd1.myworkdayjobs.com/en-US/careers/job/123"]);
    const out = listPostings(rows);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ source: "list", boardSlug: listSlug("SimplifyJobs/New-Grad-Positions"), isNewGrad: true, company: "Acme" });
    const companyId = await upsertListSource(db, out[0]!.boardSlug, "GitHub list", t0);
    const first = await syncBoardPostings(db, companyId, { source: "list", boardSlug: out[0]!.boardSlug }, out, t0);
    const again = await syncBoardPostings(db, companyId, { source: "list", boardSlug: out[0]!.boardSlug }, listPostings(rows), t1);
    expect(first.map((r) => r.change)).toEqual(["inserted"]);
    expect(again.map((r) => r.change)).toEqual(["unchanged"]);
  });
});

describe("fresh postings feed", () => {
  it("sorts roles by category", async () => {
    const { roleCategory } = await import("@/lib/fresh-postings");
    expect(roleCategory("Software Engineer, New Grad")).toBe("swe");
    expect(roleCategory("Machine Learning Engineer, Early Career")).toBe("ml");
    expect(roleCategory("AI Engineer - Agents")).toBe("ai");
    expect(roleCategory("Data Engineer I")).toBe("data");
    expect(roleCategory("Account Executive")).toBe("other");
  });

  it("lists new roles newest first, once, with claims marked", async () => {
    const { listFreshPostings } = await import("@/lib/fresh-postings");
    const { claimJob } = await import("@/lib/claims");
    const companyId = await upsertCompany(db, company, t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [norm(job(1, { postedAt: "2026-11-30T12:00:00.000Z" })), norm(job(2, { title: "Machine Learning Engineer, New Grad", postedAt: null })), norm(job(3, { title: "Senior Staff Engineer" }))], t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [norm(job(4, { title: "Software Engineer, New Grad (AI Platform)", postedAt: null }))], t1);
    const ctx = { db, userId: "u1", now: () => new Date(t1.getTime() + 60_000) };
    await claimJob(ctx, { company: "Stripe", role: "Software Engineer, New Grad 1", url: "https://job-boards.greenhouse.io/stripe/jobs/1", claimedBy: "muse" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 });
    const page = await listFreshPostings(ctx, { hours: 24 }, { payBarUsd: 125_000 });
    expect(page.postings.map((p) => p.title)).toEqual(["Software Engineer, New Grad (AI Platform)", "Machine Learning Engineer, New Grad", "Software Engineer, New Grad 1"]);
    expect(page.postings[0]!.category).toBe("ai");
    expect(page.postings.find((p) => p.title.endsWith("1"))?.claim).toMatchObject({ by: "muse" });
    const open = await listFreshPostings(ctx, { hours: 24, hideClaimed: true }, { payBarUsd: 125_000 });
    expect(open.postings).toHaveLength(2);
  });

  it("logs fresh US roles as unclaimed leads once, tells the appliers, and tops the briefing", async () => {
    const { promoteFreshLeads } = await import("@/lib/auto-leads");
    const { inbox } = await import("@/lib/messages");
    const { getBriefing } = await import("@/lib/briefing");
    const { claimJob, listClaims } = await import("@/lib/claims");
    const companyId = await upsertCompany(db, company, t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [
      norm(job(1, { location: "San Francisco, CA", postedAt: null, payMin: 150_000, payMax: 180_000, currency: "USD" })),
      norm(job(2, { location: "London, United Kingdom", postedAt: null })),
      norm(job(3, { title: "Data Analyst, New Grad", postedAt: null })),
      norm(job(4, { title: "Machine Learning Engineer, New Grad", postedAt: null, payMin: 90_000, payMax: 100_000, currency: "USD" })),
      norm(job(5, { title: "AI Engineer, New Grad", postedAt: null })),
    ], t0);
    const ctx = { db, userId: "u1", now: () => new Date(t0.getTime() + 60_000) };
    const opts = { payBarUsd: 125_000, caps: {} };
    await claimJob(ctx, { company: "Stripe", role: "AI Engineer, New Grad", url: "https://job-boards.greenhouse.io/stripe/jobs/5", claimedBy: "muse" }, { staleAfterMs: 0, ...opts });

    const first = await promoteFreshLeads(ctx, opts);
    expect(first.added).toBe(1);
    const found = await listClaims(ctx, { status: "found" }, 125_000, {});
    expect(found.jobs.map((j) => (j as { role: string }).role)).toEqual(["Software Engineer, New Grad 1"]);
    expect((await inbox(ctx, { me: "claude" })).messages[0]).toMatchObject({ from: "poller" });
    expect((await getBriefing(ctx)).items[0]).toMatchObject({ type: "claim_new_leads", priority: 1, suggested_action: { tool: "list_jobs", arguments: { status: "found" } } });

    const again = await promoteFreshLeads(ctx, opts);
    expect(again.added).toBe(0);
  });

  it("keeps US roles and unknown locations, and hides roles outside the US", async () => {
    const { listFreshPostings } = await import("@/lib/fresh-postings");
    const companyId = await upsertCompany(db, company, t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [
      norm(job(1, { location: "San Francisco, CA", postedAt: null })),
      norm(job(2, { location: "London, United Kingdom", postedAt: null })),
      norm(job(3, { location: "Bengaluru, India", postedAt: null })),
      norm(job(4, { location: null, postedAt: null })),
      norm(job(5, { location: "Toronto, ON or New York, NY", postedAt: null })),
    ], t0);
    const ctx = { db, userId: "u1", now: () => new Date(t0.getTime() + 60_000) };
    const page = await listFreshPostings(ctx, { hours: 24 }, { payBarUsd: 125_000 });
    expect(page.postings.map((p) => p.title.slice(-1)).sort()).toEqual(["1", "4", "5"]);
    expect(page.nonUsHidden).toBe(2);
    expect(page.postings.find((p) => p.title.endsWith("4"))?.country).toBe("unknown");
    const everywhere = await listFreshPostings(ctx, { hours: 24, usOnly: false }, { payBarUsd: 125_000 });
    expect(everywhere.postings).toHaveLength(5);
  });
});

describe("fresh page filters", () => {
  it("says why a role does not fit the job rules", async () => {
    const { misfits } = await import("@/lib/fresh-postings");
    const base = { category: "swe" as const, country: "us" as const, belowBar: false };
    expect(misfits({ ...base, title: "Software Engineer, New Grad 2027" })).toEqual([]);
    expect(misfits({ ...base, title: "Software Engineer I" })).toEqual([]);
    expect(misfits({ ...base, title: "Software Engineer II" })).toEqual(["above entry level"]);
    expect(misfits({ ...base, title: "Senior Backend Engineer" })).toEqual(["above entry level"]);
    expect(misfits({ ...base, title: "Software Engineer 2" })).toEqual(["above entry level"]);
    expect(misfits({ ...base, title: "Software Engineering Intern" })).toEqual(["internship"]);
    expect(misfits({ ...base, category: "other", title: "Account Executive" })).toEqual(["not engineering"]);
    expect(misfits({ ...base, category: "data", title: "Data Analyst" })).toEqual(["data role"]);
    expect(misfits({ ...base, title: "Software Engineer", country: "non_us", belowBar: true })).toEqual(["outside the US", "pay below the bar"]);
  });

  it("filters by fit, source, pay, remote and text, and counts sources and fits", async () => {
    const { listFreshPostings } = await import("@/lib/fresh-postings");
    const companyId = await upsertCompany(db, company, t0);
    await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [
      norm(job(1, { location: "San Francisco, CA", postedAt: null, payMin: 150_000, payMax: 180_000, currency: "USD" })),
      norm(job(2, { title: "Software Engineer II, New Grad", location: "Remote, US", remote: true, postedAt: null })),
      norm(job(3, { title: "Data Engineer, New Grad", postedAt: null, payMin: 130_000, payMax: 140_000, currency: "USD" })),
      norm(job(4, { title: "AI Engineer, New Grad", location: "Remote", remote: true, postedAt: null })),
    ], t0);
    const ctx = { db, userId: "u1", now: () => new Date(t0.getTime() + 60_000) };
    const bar = { payBarUsd: 125_000 };
    const titles = async (q: Parameters<typeof listFreshPostings>[1]) => (await listFreshPostings(ctx, { hours: 24, ...q }, bar)).postings.map((p) => p.title).sort();
    const all = await listFreshPostings(ctx, { hours: 24 }, bar);
    expect(all.total).toBe(4);
    expect(all.fitCount).toBe(2);
    expect(all.sourceCounts).toEqual({ greenhouse: 4 });
    expect(all.postings.find((p) => p.title.startsWith("Software Engineer II"))?.misfits).toEqual(["above entry level"]);
    expect(await titles({ fitOnly: true })).toEqual(["AI Engineer, New Grad", "Software Engineer, New Grad 1"]);
    expect(await titles({ minPayUsd: 150_000 })).toEqual(["Software Engineer, New Grad 1"]);
    expect(await titles({ listedPayOnly: true })).toEqual(["Data Engineer, New Grad", "Software Engineer, New Grad 1"]);
    expect(await titles({ remoteOnly: true })).toEqual(["AI Engineer, New Grad", "Software Engineer II, New Grad"]);
    expect(await titles({ search: "san fran" })).toEqual(["Software Engineer, New Grad 1"]);
    expect(await titles({ sources: ["workday"] })).toEqual([]);
    expect(await titles({ sources: ["greenhouse"], fitOnly: true, remoteOnly: true })).toEqual(["AI Engineer, New Grad"]);
  });
});

describe("in-memory tracker linking", () => {
  it("links the same role like linkTracked, and leaves a different role alone", async () => {
    const { TrackedIndex } = await import("../../poller/src/store");
    const { saveApplication } = await import("@/lib/tracker");
    const { postingTrackerLinks } = await import("@/db/schema");
    const ctx = { db, userId: "u1", now: () => t0 };
    const saved = await saveApplication(ctx, { company: "Stripe, Inc.", title: "Software Engineer, New Grad", jobUrl: "https://job-boards.greenhouse.io/stripe/jobs/1" });
    const companyId = await upsertCompany(db, company, t0);
    const index = await TrackedIndex.load(db, "u1");
    const same = norm(job(9, { title: "New Grad Software Engineer" }));
    const other = norm(job(2, { title: "Product Designer" }));
    const rows = await syncBoardPostings(db, companyId, { source: "greenhouse", boardSlug: "stripe" }, [same, other], t0);
    expect(await index.link(rows.find((r) => r.posting.externalId === "9")!.id, same, t0)).toBe(true);
    expect(await index.link(rows.find((r) => r.posting.externalId === "2")!.id, other, t0)).toBe(false);
    const links = await db.select().from(postingTrackerLinks);
    expect(links).toHaveLength(1);
    expect(links[0]!.applicationId).toBe(saved.application!.id);
    expect(index.has("acme")).toBe(false);
  });

  it("orders boards by how overdue they are for their tier, never polled counting as three intervals", () => {
    const b = (slug: string, tier = 1): Board => ({ name: slug, ats: "ashby", slug, source: "known", tier });
    const now = 10 * 3_600_000;
    const ago = (min: number) => now - min * 60_000;
    const polled = new Map([
      ["ashby:fresh", ago(5)],
      ["ashby:stale", ago(15)],
      ["ashby:late", ago(60)],
      ["ashby:cold", ago(120)],
      ["ashby:colder", ago(400)],
    ]);
    const order = interleaveByAts([b("fresh"), b("stale"), b("never"), b("late"), b("cold", 3), b("colder", 3)], polled, now).map((x) => x.slug);
    // late: 4 tier-1 intervals overdue; never: 3; colder: 400/180; stale: 1; cold: 120/180; fresh: 5/15.
    expect(order).toEqual(["late", "never", "colder", "stale", "cold", "fresh"]);
  });
});

describe("host lanes", () => {
  it("cuts off a hung board without holding up other hosts", async () => {
    const { pollBoards } = await import("../../poller/src/poll");
    const { resolveFilterConfig } = await import("../../poller/src/config");
    const fetchImpl = async (url: string) => {
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (url.includes("workable.com")) return new Promise<Response>(() => undefined);
      return new Response(JSON.stringify({ jobs: [{ id: 1, title: "Software Engineer, New Grad", absolute_url: "https://job-boards.greenhouse.io/stripe/jobs/1", location: { name: "NYC" }, updated_at: "2026-11-30T00:00:00Z", content: "" }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const boards: Board[] = [
      { name: "Slow", ats: "workable", slug: "slow", source: "list", tier: 2 },
      { name: "Stripe", ats: "greenhouse", slug: "stripe", source: "known", tier: 1 },
    ];
    const out = await pollBoards({ boards, companies: [], fetchImpl, now: () => t0, config: resolveFilterConfig({}), minIntervalMs: 0, boardTimeoutMs: 150 });
    expect(out.stats.errors).toBe(1);
    expect(out.postings.map((p) => p.boardSlug)).toEqual(["stripe"]);
  });
});

describe("poller owner", () => {
  it("uses the only tracker user instead of the old placeholder", async () => {
    const { resolveOwnerId } = await import("../../poller/src/store");
    expect(await resolveOwnerId(db, "owner")).toBe("u1");
    expect(await resolveOwnerId(db, "owner", "owner@example.com")).toBe("u1");
    expect(await resolveOwnerId(db, "someone-else")).toBe("someone-else");
  });
});
