import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { atsCompanies, postings } from "@/db/schema";
import { fetchWorkday, parseWorkdaySlug, workdayBoardFromUrl, workdayPostedAt, WORKDAY_MAX_PAGES } from "../../poller/src/adapters/workday";
import { PoliteFetcher } from "../../poller/src/http";
import { listPostings } from "../../poller/src/list-source";
import { toNormalized } from "../../poller/src/normalize-posting";
import { pollBoards } from "../../poller/src/poll";
import { resolveFilterConfig } from "../../poller/src/config";
import { boardsFromSimplify, discoveryDue, DISCOVERY_EVERY_MS, markDiscoveryRun, saveDiscoveredBoards } from "../../poller/src/simplify-source";
import { storedBoards, syncBoardPostings, upsertCompany, upsertListSource } from "../../poller/src/store";
import { createTestDb } from "../helpers/db";

const NOW = new Date("2026-12-11T12:00:00.000Z");
const HOST = "acme.wd5.myworkdayjobs.com";
const API = `https://${HOST}/wday/cxs/acme/External/jobs`;

type Call = { url: string; body: { offset: number; limit: number } };

function workdayHttp(pages: Array<Array<Record<string, unknown>>>, opts: { status?: number; total?: number } = {}) {
  const calls: Call[] = [];
  const client = new PoliteFetcher(
    async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Call["body"];
      calls.push({ url, body });
      if (opts.status) return new Response("nope", { status: opts.status });
      const page = pages[body.offset / body.limit] ?? [];
      return Response.json({ total: body.offset === 0 ? (opts.total ?? pages.flat().length) : 0, jobPostings: page });
    },
    async () => undefined,
    () => 0,
    0,
  );
  client.seedRobots(HOST, { disallow: [], allow: [], crawlDelaySec: null });
  return { client, calls };
}

const wd = (i: number, postedOn = "Posted Today", title = `Software Engineer I ${i}`) => ({
  title,
  externalPath: `/job/Austin-TX/Software-Engineer-I_R${1000 + i}`,
  locationsText: "Austin, TX",
  postedOn,
  bulletFields: [`R${1000 + i}`],
});

describe("Workday boards", () => {
  it("parses board slugs and career-site URLs, keeping the site's case", () => {
    expect(parseWorkdaySlug("acme:wd5:External")).toEqual({ tenant: "acme", wd: "wd5", site: "External" });
    expect(parseWorkdaySlug("acme:External")).toBeNull();
    expect(parseWorkdaySlug("acme:wd5:Ext/../x")).toBeNull();
    expect(workdayBoardFromUrl("https://pae.wd1.myworkdayjobs.com/en-US/amentum_careers/job/US-VA/Entry-Level_R1?utm_source=Simplify")).toEqual({ tenant: "pae", wd: "wd1", site: "amentum_careers" });
    expect(workdayBoardFromUrl("https://Nvidia.WD5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/x")).toEqual({ tenant: "nvidia", wd: "wd5", site: "NVIDIAExternalCareerSite" });
    expect(workdayBoardFromUrl("https://wd5.myworkdaysite.com/recruiting/acme/External")).toBeNull();
    expect(workdayBoardFromUrl("https://evil.example.com/en-US/acme/job/1")).toBeNull();
  });

  it("turns relative posted dates into dates and ages", () => {
    expect(workdayPostedAt("Posted Today", NOW)).toEqual({ postedAt: NOW, ageDays: 0 });
    expect(workdayPostedAt("Posted Yesterday", NOW).ageDays).toBe(1);
    expect(workdayPostedAt("Posted 3 Days Ago", NOW).postedAt?.toISOString()).toBe("2026-12-08T12:00:00.000Z");
    expect(workdayPostedAt("Posted 30+ Days Ago", NOW)).toEqual({ postedAt: null, ageDays: 31 });
    expect(workdayPostedAt(undefined, NOW)).toEqual({ postedAt: null, ageDays: null });
  });

  it("pages the career site's JSON newest first and stops at a page with nothing from the last 30 days", async () => {
    const page1 = Array.from({ length: 20 }, (_, i) => wd(i, i < 2 ? "Posted Today" : "Posted 5 Days Ago"));
    const page2 = Array.from({ length: 20 }, (_, i) => wd(20 + i, "Posted 30+ Days Ago"));
    const page3 = Array.from({ length: 20 }, (_, i) => wd(40 + i, "Posted 30+ Days Ago"));
    const { client, calls } = workdayHttp([page1, page2, page3], { total: 900 });
    const { companyName, jobs } = await fetchWorkday("acme:wd5:External", client, () => NOW);
    expect(companyName).toBeNull();
    expect(calls.map((c) => c.body.offset)).toEqual([0, 20]);
    expect(calls[0]!.url).toBe(API);
    expect(jobs).toHaveLength(40);
    expect(jobs[0]).toMatchObject({
      title: "Software Engineer I 0",
      url: `https://${HOST}/en-US/External/job/Austin-TX/Software-Engineer-I_R1000`,
      externalId: "R1000",
      location: "Austin, TX",
      remote: false,
      postedAt: NOW.toISOString(),
    });
    const posting = toNormalized(jobs[0]!, "workday", "acme:wd5:External", "Acme Corp")!;
    expect(posting).toMatchObject({ company: "Acme Corp", source: "workday", boardSlug: "acme:wd5:External", isNewGrad: true, payUnknown: true });
    // The URL matches the en-US link the GitHub lists carry, so both land on one row.
    const listed = listPostings([{ source: "SimplifyJobs/New-Grad-Positions", company: "Acme", title: "Software Engineer I", location: "Austin, TX", url: `${jobs[0]!.url}?utm_source=Simplify&ref=Simplify`, postedAt: NOW, ageDays: 0 }]);
    expect(listed[0]!.urlKey).toBe(posting.urlKey);
  });

  it("stops at the page cap and at the total, and skips repeated req ids", async () => {
    const fresh = (offset: number) => Array.from({ length: 20 }, (_, i) => wd(offset + i));
    const many = Array.from({ length: WORKDAY_MAX_PAGES + 3 }, (_, p) => fresh(p * 20));
    const capped = workdayHttp(many, { total: 5000 });
    expect((await fetchWorkday("acme:wd5:External", capped.client, () => NOW)).jobs).toHaveLength(WORKDAY_MAX_PAGES * 20);
    expect(capped.calls).toHaveLength(WORKDAY_MAX_PAGES);

    const short = workdayHttp([fresh(0), [...fresh(0).slice(0, 5), ...fresh(20).slice(0, 15)]], { total: 40 });
    const { jobs } = await fetchWorkday("acme:wd5:External", short.client, () => NOW);
    expect(short.calls).toHaveLength(2);
    expect(jobs).toHaveLength(35);
  });

  it("reports a missing site as 404 so the board is marked dead, and other errors by status", async () => {
    await expect(fetchWorkday("acme:wd5:External", workdayHttp([], { status: 404 }).client, () => NOW)).rejects.toThrow("workday_404");
    await expect(fetchWorkday("acme:wd5:External", workdayHttp([], { status: 422 }).client, () => NOW)).rejects.toThrow("workday_404");
    await expect(fetchWorkday("acme:wd5:External", workdayHttp([], { status: 503 }).client, () => NOW)).rejects.toThrow("workday_503");
    await expect(fetchWorkday("bad-slug", workdayHttp([]).client, () => NOW)).rejects.toThrow("workday_400");
  });
});

describe("Simplify history as a board registry", () => {
  const day = 86_400;
  const at = (days: number) => NOW.getTime() / 1000 - days * day;

  it("finds boards on every supported ATS, tiers them by recent new-grad postings, and skips stale ones", () => {
    const boards = boardsFromSimplify(
      [
        {
          newGrad: true,
          rows: [
            { company_name: "Acme", url: "https://acme.wd5.myworkdayjobs.com/en-US/External/job/1", date_posted: at(10) },
            { company_name: "Acme", url: "https://acme.wd5.myworkdayjobs.com/External/job/2", date_posted: at(20) },
            { company_name: "Figma", url: "https://job-boards.greenhouse.io/figma/jobs/9", date_posted: at(300) },
            { company_name: "Visa", url: "https://jobs.smartrecruiters.com/Visa/7440001-swe", date_posted: at(5) },
            { company_name: "Gone", url: "https://jobs.lever.co/gone/1", date_posted: at(400) },
            { company_name: "Hidden", url: "https://jobs.lever.co/hidden/1", date_posted: at(1), is_visible: false },
            { company_name: "Custom", url: "https://careers.example.com/1", date_posted: at(1) },
          ],
        },
        { newGrad: false, rows: [{ company_name: "Globex", url: "https://jobs.ashbyhq.com/globex/1", date_posted: at(3) }, { company_name: "Figma", url: "https://boards.greenhouse.io/figma/jobs/3", date_posted: at(2) }] },
      ],
      NOW,
    );
    const byKey = Object.fromEntries(boards.map((b) => [`${b.ats}:${b.slug}`, b.tier]));
    expect(byKey).toEqual({ "workday:acme:wd5:External": 2, "greenhouse:figma": 3, "smartrecruiters:visa": 2, "ashby:globex": 3 });
    expect(boards.every((b) => b.source === "list")).toBe(true);
  });

  it("saves new boards once, leaves existing and dead boards alone, and records when it ran", async () => {
    const db: Db = await createTestDb();
    await upsertCompany(db, { name: "Figma", normalized: "figma", ats: "greenhouse", slug: "figma", domain: null, source: "known", tier: 1 }, NOW);
    await db.update(atsCompanies).set({ status: "dead" });
    const found = boardsFromSimplify([{ newGrad: true, rows: [{ company_name: "Acme", url: "https://acme.wd5.myworkdayjobs.com/External/job/1", date_posted: at(1) }, { company_name: "Figma", url: "https://boards.greenhouse.io/figma/jobs/1", date_posted: at(1) }] }], NOW);
    expect(await saveDiscoveredBoards(db, found, NOW)).toBe(1);
    expect(await saveDiscoveredBoards(db, found, NOW)).toBe(0);
    await markDiscoveryRun(db, NOW);
    const rows = await storedBoards(db);
    expect(rows.find((r) => r.ats === "greenhouse")).toMatchObject({ status: "dead", tier: 1 });
    expect(rows.find((r) => r.ats === "workday")).toMatchObject({ slug: "acme:wd5:External", name: "Acme", tier: 2, status: "active" });
    const marker = rows.find((r) => r.ats === "list")!;
    expect(discoveryDue(marker.lastPolledAt, new Date(NOW.getTime() + 60_000))).toBe(false);
    expect(discoveryDue(marker.lastPolledAt, new Date(NOW.getTime() + DISCOVERY_EVERY_MS))).toBe(true);
    expect(discoveryDue(null, NOW)).toBe(true);
  });
});

describe("list rows and board rows for the same posting", () => {
  let db: Db;
  beforeEach(async () => {
    db = await createTestDb();
  });

  it("lets the board adopt a list row, and never lets a list row overwrite a board row", async () => {
    const url = `https://${HOST}/en-US/External/job/Austin-TX/Software-Engineer-I_R1000`;
    const listed = listPostings([{ source: "SimplifyJobs/New-Grad-Positions", company: "Acme", title: "Software Engineer I", location: "Austin, TX", url, postedAt: NOW, ageDays: 0 }]);
    const listId = await upsertListSource(db, listed[0]!.boardSlug, "GitHub list", NOW);
    await syncBoardPostings(db, listId, { source: "list", boardSlug: listed[0]!.boardSlug }, listed, NOW);

    const boardId = await upsertCompany(db, { name: "Acme", normalized: "acme", ats: "workday", slug: "acme:wd5:External", domain: null, source: "list", tier: 2 }, NOW);
    const fromBoard = [toNormalized({ ...wd(0), company: "acme", url, location: "Austin, TX", remote: false, postedAt: NOW.toISOString(), externalId: "R1000", descriptionText: "", payMin: null, payMax: null, currency: null, experience: null }, "workday", "acme:wd5:External", "Acme")!];
    const first = await syncBoardPostings(db, boardId, { source: "workday", boardSlug: "acme:wd5:External" }, fromBoard, NOW);
    expect(first.map((r) => r.change)).toEqual(["updated"]);
    const [row] = await db.select().from(postings);
    expect(row).toMatchObject({ source: "workday", boardSlug: "acme:wd5:External", externalId: "R1000", companyId: boardId });

    const again = await syncBoardPostings(db, boardId, { source: "workday", boardSlug: "acme:wd5:External" }, fromBoard, NOW);
    expect(again.map((r) => r.change)).toEqual(["unchanged"]);
    const listAgain = await syncBoardPostings(db, listId, { source: "list", boardSlug: listed[0]!.boardSlug }, listed, NOW);
    expect(listAgain.map((r) => r.change)).toEqual(["unchanged"]);
    expect(await db.select().from(postings)).toHaveLength(1);
    expect((await db.select().from(postings))[0]!.source).toBe("workday");
  });

  it("polls Workday tenants in their own lane alongside other hosts", async () => {
    const seen: string[] = [];
    const fetchImpl = async (url: string) => {
      seen.push(new URL(url).host);
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (url.includes("/wday/cxs/")) return Response.json({ total: 1, jobPostings: [wd(1)] });
      return Response.json({ jobs: [] });
    };
    const out = await pollBoards({
      boards: [
        { name: "Acme", ats: "workday", slug: "acme:wd5:External", source: "list", tier: 2 },
        { name: "Beta", ats: "workday", slug: "beta:wd1:Careers", source: "list", tier: 2 },
        { name: "Stripe", ats: "greenhouse", slug: "stripe", source: "known", tier: 1 },
      ],
      companies: [],
      fetchImpl,
      now: () => NOW,
      config: resolveFilterConfig({}),
      minIntervalMs: 0,
    });
    expect(out.stats).toMatchObject({ boards: 3, errors: 0, newGrad: 2 });
    expect(out.postings.map((p) => p.company).sort()).toEqual(["Acme", "Beta"]);
    expect(new Set(seen)).toEqual(new Set(["acme.wd5.myworkdayjobs.com", "beta.wd1.myworkdayjobs.com", "boards-api.greenhouse.io"]));
  });
});

describe("polite pacing", () => {
  it("uses a shorter gap on CDN job-board APIs and the default everywhere else", async () => {
    let clock = 0;
    const waits: Array<{ host: string; ms: number }> = [];
    let current = "";
    const http = new PoliteFetcher(
      async () => Response.json({}),
      async (ms) => {
        waits.push({ host: current, ms });
        clock += ms;
      },
      () => clock,
      1000,
    );
    for (const host of ["boards-api.greenhouse.io", HOST]) http.seedRobots(host, { disallow: [], allow: [], crawlDelaySec: null });
    current = "greenhouse";
    await http.get("https://boards-api.greenhouse.io/v1/boards/a/jobs");
    await http.get("https://boards-api.greenhouse.io/v1/boards/b/jobs");
    current = "workday";
    await http.get(`https://${HOST}/a`);
    await http.get(`https://${HOST}/b`);
    expect(waits).toEqual([
      { host: "greenhouse", ms: 250 },
      { host: "workday", ms: 1000 },
    ]);
  });
});
