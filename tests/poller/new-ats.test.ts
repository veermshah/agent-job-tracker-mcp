import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { fetchBoard } from "../../poller/src/adapters";
import { fetchIcims } from "../../poller/src/adapters/icims";
import { fetchJobvite } from "../../poller/src/adapters/jobvite";
import { fetchRecruitee } from "../../poller/src/adapters/recruitee";
import { PoliteFetcher } from "../../poller/src/http";
import { boardFromUrl } from "../../poller/src/list-source";
import { toNormalized } from "../../poller/src/normalize-posting";
import { readRegistry, type RegistryFile } from "../../poller/src/registry";
import { runPoll } from "../../poller/src/run";

const FIXTURES = resolve(process.cwd(), "tests/fixtures/poller");
const readFixture = (name: string) => readFileSync(resolve(FIXTURES, name), "utf8");

function http(routes: Record<string, { body: string; contentType: string } | unknown>) {
  const client = new PoliteFetcher(
    async (url: string) => {
      const hit = routes[url];
      if (!hit) return new Response("missing", { status: 404 });
      if (typeof hit === "object" && hit !== null && "body" in hit && "contentType" in hit) {
        const h = hit as { body: string; contentType: string };
        return new Response(h.body, { status: 200, headers: { "content-type": h.contentType } });
      }
      return Response.json(hit);
    },
    async () => undefined,
    () => 0,
    0,
  );
  for (const host of [
    "api.smartrecruiters.com",
    "careers-gdms.icims.com",
    "careers-missing.icims.com",
    "jobs.jobvite.com",
    "hardrockdigital.recruitee.com",
    "missing.recruitee.com",
  ]) {
    client.seedRobots(host, { disallow: [], allow: [], crawlDelaySec: null });
  }
  return client;
}

describe("ATS adapters with recorded fixtures", () => {
  it("reads iCIMS careers-*.icims.com pages and paginates from recorded fixtures", async () => {
    const page0 = readFixture("icims-page0.html");
    const page1 = readFixture("icims-page1.html");
    const client = http({
      "https://careers-gdms.icims.com/jobs/search?pr=0&ss=1&in_iframe=1": { body: page0, contentType: "text/html" },
      "https://careers-gdms.icims.com/jobs/search?pr=1&ss=1&in_iframe=1": { body: page1, contentType: "text/html" },
    });

    const { companyName, jobs } = await fetchBoard("icims", "careers-gdms", client, { details: false });
    expect(companyName).toBeTruthy();
    expect(jobs).toHaveLength(3);
    expect(jobs[0]!.url).toMatch(/^https:\/\/careers-gdms\.icims\.com\/jobs\/\d+\//);
    expect(jobs[0]!.url).not.toContain("in_iframe=1");
    expect(jobs[0]!.location).toBe("US-MA-Pittsfield");
    expect(jobs[0]!.postedAt).toBeTruthy();
    expect(jobs[0]!.descriptionText.length).toBeGreaterThan(30);

    const normalized = toNormalized(jobs[0]!, "icims", "careers-gdms", companyName!);
    expect(normalized).toMatchObject({ source: "icims", boardSlug: "careers-gdms" });

    const missing = await fetchIcims("careers-missing", client);
    expect(missing).toEqual({ companyName: null, jobs: [] });
  });

  it("reads Jobvite listings and detail descriptions from recorded fixtures", async () => {
    const listHtml = readFixture("jobvite-list.html");
    const detailHtml = readFixture("jobvite-detail.html");
    const client = http({
      "https://jobs.jobvite.com/pinnaclelive/jobs": { body: listHtml, contentType: "text/html" },
      "https://jobs.jobvite.com/pinnaclelive/job/olrBAfwH": { body: detailHtml, contentType: "text/html" },
      "https://jobs.jobvite.com/invalidboard/jobs": {
        body: "<html><head><title>Job Seeker FAQs and Support | Jobvite</title></head><body>Support</body></html>",
        contentType: "text/html",
      },
    });

    const { companyName, jobs } = await fetchBoard("jobvite", "pinnaclelive", client, { details: true });
    expect(companyName).toBe("Pinnacle Live");
    expect(jobs).toHaveLength(3);
    expect(jobs[0]!.title).toBe("HR Director, Venue Operations");
    expect(jobs[0]!.url).toBe("https://jobs.jobvite.com/pinnaclelive/job/olrBAfwH");
    expect(jobs[0]!.externalId).toBe("olrBAfwH");
    expect(jobs[0]!.location).toContain("Denver");
    expect(jobs[0]!.remote).toBe(true);
    expect(jobs[0]!.descriptionText).toContain("$150,000 - $175,000");

    const normalized = toNormalized(jobs[0]!, "jobvite", "pinnaclelive", companyName!);
    expect(normalized).toMatchObject({ company: "Pinnacle Live", source: "jobvite", boardSlug: "pinnaclelive", externalId: "olrBAfwH" });

    const invalid = await fetchJobvite("invalidboard", client, { details: false });
    expect(invalid).toEqual({ companyName: null, jobs: [] });
  });

  it("reads Recruitee offers and structured fields from recorded fixtures", async () => {
    const offers = JSON.parse(readFixture("recruitee-offers.json")) as unknown;
    const client = http({
      "https://hardrockdigital.recruitee.com/api/offers": offers,
    });

    const { companyName, jobs } = await fetchBoard("recruitee", "hardrockdigital", client, { details: false });
    expect(companyName).toBe("Hard Rock Digital");
    expect(jobs).toHaveLength(3);
    expect(jobs[0]!.title).toBe("Analyst - Fraud");
    expect(jobs[0]!.remote).toBe(false);
    expect(jobs[1]!.remote).toBe(true);
    expect(jobs[0]!.descriptionText.length).toBeGreaterThan(50);

    const normalized = toNormalized(jobs[0]!, "recruitee", "hardrockdigital", companyName!);
    expect(normalized).toMatchObject({ company: "Hard Rock Digital", source: "recruitee", externalId: "2866619" });

    const missing = await fetchRecruitee("missing", client);
    expect(missing).toEqual({ companyName: null, jobs: [] });
  });
});

describe("URL discovery, env off switches, and seed registry", () => {
  it("recognizes SmartRecruiters, iCIMS, Jobvite, and Recruitee URLs in boardFromUrl", () => {
    expect(boardFromUrl("https://jobs.smartrecruiters.com/WesternDigital/744000166746394-eng")).toEqual({
      ats: "smartrecruiters",
      slug: "westerndigital",
    });
    expect(boardFromUrl("https://careers-gdms.icims.com/jobs/90052/solutions-architect/job")).toEqual({
      ats: "icims",
      slug: "careers-gdms",
    });
    expect(boardFromUrl("https://jobs.jobvite.com/nutanix/job/o1234abc")).toEqual({
      ats: "jobvite",
      slug: "nutanix",
    });
    expect(boardFromUrl("https://hardrockdigital.recruitee.com/o/software-engineer")).toEqual({
      ats: "recruitee",
      slug: "hardrockdigital",
    });
  });

  it("honors POLLER_SMARTRECRUITERS, POLLER_ICIMS, POLLER_JOBVITE, and POLLER_RECRUITEE off switches", async () => {
    const seed: RegistryFile = {
      generatedAt: "2026-12-11T00:00:00Z",
      companies: [
        { name: "Western Digital", normalized: "western digital", ats: "smartrecruiters", slug: "WesternDigital", domain: "westerndigital.com", source: "known", tier: 2 },
        { name: "GDMS", normalized: "gdms", ats: "icims", slug: "careers-gdms", domain: "gdmissionsystems.com", source: "known", tier: 2 },
        { name: "Pinnacle Live", normalized: "pinnacle live", ats: "jobvite", slug: "pinnaclelive", domain: "pinnaclelive.com", source: "known", tier: 2 },
        { name: "Hard Rock Digital", normalized: "hard rock digital", ats: "recruitee", slug: "hardrockdigital", domain: "hardrockdigital.com", source: "known", tier: 2 },
      ],
    };
    const requested: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requested.push(url);
      return new Response("not found", { status: 404 });
    };

    const res = await runPoll({
      seed,
      env: {
        POLLER_SMARTRECRUITERS: "off",
        POLLER_ICIMS: "off",
        POLLER_JOBVITE: "off",
        POLLER_RECRUITEE: "off",
        // The big-company careers sites are always added; switch them off so only the seed is under test.
        POLLER_AMAZON: "off",
        POLLER_APPLE: "off",
        POLLER_TIKTOK: "off",
        POLLER_EIGHTFOLD: "off",
        POLLER_ORACLE: "off",
      },
      fetchImpl,
      includeLists: false,
      includeYc: false,
      budgetMs: 10_000,
    });
    expect(res.stats.boards).toBe(0);
    expect(requested).toEqual([]);
  });

  it("seeds known boards for iCIMS, Jobvite, and Recruitee", async () => {
    const reg = await readRegistry(resolve(process.cwd(), "poller/seed/registry.json"));
    const counts = new Map<string, number>();
    for (const c of reg.companies) counts.set(c.ats, (counts.get(c.ats) ?? 0) + 1);
    expect(counts.get("icims") ?? 0).toBeGreaterThanOrEqual(4);
    expect(counts.get("jobvite") ?? 0).toBeGreaterThanOrEqual(4);
    expect(counts.get("recruitee") ?? 0).toBeGreaterThanOrEqual(4);
  });
});
