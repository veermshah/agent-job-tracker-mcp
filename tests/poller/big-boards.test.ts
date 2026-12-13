import { describe, expect, it } from "vitest";
import { fetchAmazon } from "../../poller/src/adapters/amazon";
import { fetchApple } from "../../poller/src/adapters/apple";
import { eightfoldSlugFromUrl, fetchEightfold, parseEightfoldSlug } from "../../poller/src/adapters/eightfold";
import { fetchOracle, oracleSlugFromUrl, parseOracleSlug } from "../../poller/src/adapters/oracle";
import { fetchTiktok, TIKTOK_API } from "../../poller/src/adapters/tiktok";
import { PoliteFetcher } from "../../poller/src/http";
import { boardFromUrl, discoverBoards, listPostings } from "../../poller/src/list-source";
import { toNormalized } from "../../poller/src/normalize-posting";
import { boardsFromSimplify } from "../../poller/src/simplify-source";

type Call = { method: string; url: string; headers: Headers; body: unknown };

function fake(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const client = new PoliteFetcher(
    async (url: string, init?: RequestInit) => {
      const call = { method: init?.method ?? "GET", url, headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null };
      calls.push(call);
      return handler(call);
    },
    async () => undefined,
    () => 0,
    0,
  );
  for (const host of ["www.amazon.jobs", "jobs.apple.com", "api.lifeattiktok.com", "apply.careers.microsoft.com", "acme.eightfold.ai", "jpmc.fa.oraclecloud.com"]) {
    client.seedRobots(host, { disallow: [], allow: [], crawlDelaySec: null });
  }
  return { client, calls };
}

describe("Amazon", () => {
  it("reads search.json newest first, 100 a page, with the pay line from the qualifications", async () => {
    const row = (i: number) => ({
      id_icims: 3000000 + i,
      title: i === 0 ? "Software Development Engineer I, 2027" : `Warehouse Associate ${i}`,
      job_path: `/en/jobs/${3000000 + i}/x`,
      normalized_location: "Seattle, Washington, USA",
      posted_date: "December 10, 2026",
      description: "<p>Build things.</p>",
      preferred_qualifications: "The base pay for this position ranges from $129,300/year in our lowest geographic market up to $223,600/year.",
    });
    const { client, calls } = fake((c) => {
      const offset = Number(new URL(c.url).searchParams.get("offset"));
      return Response.json({ hits: 150, jobs: offset === 0 ? Array.from({ length: 100 }, (_, i) => row(i)) : Array.from({ length: 50 }, (_, i) => row(100 + i)) });
    });
    const { jobs, companyName } = await fetchAmazon("amazon", client);
    expect(companyName).toBe("Amazon");
    expect(calls).toHaveLength(2);
    expect(new URL(calls[0]!.url).searchParams.get("sort")).toBe("recent");
    expect(jobs).toHaveLength(150);
    const p = toNormalized(jobs[0]!, "amazon", "amazon", "Amazon")!;
    expect(p).toMatchObject({ url: "https://www.amazon.jobs/en/jobs/3000000/x", externalId: "3000000", isNewGrad: true, payMin: 129300, payMax: 223600, location: "Seattle, Washington, USA" });
    expect(p.postedAt?.getUTCFullYear()).toBe(2026);
  });
});

describe("Apple", () => {
  it("posts the search with filters and format, sends the CSRF token, and treats an empty first page as an error", async () => {
    const { client, calls } = fake((c) => {
      if (c.url.endsWith("/CSRFToken")) return new Response("", { headers: { "x-apple-csrf-token": "tok" } });
      return Response.json({ res: { totalRecords: 1, searchResults: [{ id: "PIPE-200657915", positionId: "200657915", postingTitle: "Software Engineer, New Grad", transformedPostingTitle: "software-engineer", postDateInGMT: "2026-12-10T00:00:00Z", locations: [{ name: "Cupertino", countryName: "United States" }] }] } });
    });
    const { jobs } = await fetchApple("apple", client);
    const search = calls.find((c) => c.url.endsWith("/api/v1/search"))!;
    expect(search.method).toBe("POST");
    expect(search.headers.get("x-apple-csrf-token")).toBe("tok");
    expect(search.body).toMatchObject({ sort: "newest", page: 1, filters: {} });
    expect((search.body as { format: unknown }).format).toBeTruthy();
    expect(jobs[0]).toMatchObject({ externalId: "200657915", url: "https://jobs.apple.com/en-us/details/200657915/software-engineer", location: "Cupertino, United States" });

    const empty = fake(() => Response.json({ res: { searchResults: [], totalRecords: 0 } }));
    await expect(fetchApple("apple", empty.client)).rejects.toThrow("apple_502");
  });
});

describe("TikTok", () => {
  it("sends the website-path header, reads rows and campus types, and treats a non-zero code as a refusal", async () => {
    const { client, calls } = fake(() =>
      Response.json({ code: 0, data: { count: 1, job_post_list: [{ id: "7629188203299735813", title: "Software Engineer Graduate (TikTok Live) - 2027 Start (BS/MS)", city_info: { en_name: "San Jose", parent: { en_name: "California", parent: { en_name: "United States" } } }, publish_time: 1797000000000, recruit_type: { en_name: "Regular", parent: { en_name: "Campus" } } }] } }),
    );
    const { jobs } = await fetchTiktok("tiktok", client);
    expect(calls[0]).toMatchObject({ method: "POST", url: TIKTOK_API });
    expect(calls[0]!.headers.get("website-path")).toBe("tiktok");
    expect(jobs[0]).toMatchObject({ url: "https://lifeattiktok.com/search/7629188203299735813", location: "San Jose, California, United States", experience: "entry" });
    expect(toNormalized(jobs[0]!, "tiktok", "tiktok", "TikTok")!.isNewGrad).toBe(true);
    await expect(fetchTiktok("tiktok", fake(() => Response.json({ code: 1, message: "no" })).client)).rejects.toThrow("tiktok_403");
  });
});

describe("Eightfold (Microsoft and others)", () => {
  it("parses slugs from careers links, defaulting the domain to the tenant's .com", () => {
    expect(eightfoldSlugFromUrl("https://ralliant.eightfold.ai/careers/job/1133912499916?domain=ralliant.com")).toBe("ralliant.eightfold.ai|ralliant.com");
    expect(eightfoldSlugFromUrl("https://eaton.eightfold.ai/careers/job/687237030365")).toBe("eaton.eightfold.ai|eaton.com");
    expect(eightfoldSlugFromUrl("https://apply.careers.microsoft.com/careers/job/1970393556858394")).toBe("apply.careers.microsoft.com|microsoft.com");
    expect(eightfoldSlugFromUrl("https://app.eightfold.ai/careers/job/1")).toBeNull();
    expect(parseEightfoldSlug("evil.example.com|x.com")).toBeNull();
  });

  it("pages the PCSX search ten at a time and falls back to the v2 list on a 403", async () => {
    const pos = (i: number) => ({ id: 1000 + i, name: i === 0 ? "Software Engineer: New Grad" : `Role ${i}`, locations: ["Redmond, WA, United States"], postedTs: 1797000000, positionUrl: `/careers/job/${1000 + i}` });
    const pcsx = fake((c) => {
      const start = Number(new URL(c.url).searchParams.get("start"));
      return Response.json({ data: { count: 15, positions: start === 0 ? Array.from({ length: 10 }, (_, i) => pos(i)) : Array.from({ length: 5 }, (_, i) => pos(10 + i)) } });
    });
    const { jobs } = await fetchEightfold("apply.careers.microsoft.com|microsoft.com", pcsx.client);
    expect(pcsx.calls.map((c) => new URL(c.url).searchParams.get("domain"))).toEqual(["microsoft.com", "microsoft.com"]);
    expect(jobs).toHaveLength(15);
    expect(jobs[0]).toMatchObject({ url: "https://apply.careers.microsoft.com/careers/job/1000", externalId: "1000", location: "Redmond, WA, United States", postedAt: 1797000000 });

    const v2 = fake((c) => (c.url.includes("/pcsx/") ? new Response("PCSX is not enabled", { status: 403 }) : Response.json({ positions: [{ id: 7, name: "Associate Software Engineer", location: "Austin, TX", t_create: 1797000000, canonicalPositionUrl: "https://acme.eightfold.ai/careers/job/7" }] })));
    const old = await fetchEightfold("acme.eightfold.ai|acme.com", v2.client);
    expect(old.jobs[0]).toMatchObject({ url: "https://acme.eightfold.ai/careers/job/7", title: "Associate Software Engineer" });
  });
});

describe("Oracle Recruiting Cloud", () => {
  it("parses sites from careers links and reads the requisition list newest first", async () => {
    expect(oracleSlugFromUrl("https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210643172")).toBe("jpmc.fa.oraclecloud.com|CX_1001");
    expect(oracleSlugFromUrl("https://example.com/hcmUI/CandidateExperience/en/sites/CX/job/1")).toBeNull();
    expect(parseOracleSlug("jpmc.fa.oraclecloud.com|CX_1001")).toEqual({ host: "jpmc.fa.oraclecloud.com", site: "CX_1001" });
    const { client, calls } = fake(() =>
      Response.json({ items: [{ TotalJobsCount: 1, requisitionList: [{ Id: "210643172", Title: "Software Engineer I", PostedDate: "2026-12-10", PrimaryLocation: "Plano, TX, United States", WorkplaceTypeCode: "ORA_HYBRID", secondaryLocations: [{ Name: "Columbus, OH, United States" }] }] }] }),
    );
    const { jobs } = await fetchOracle("jpmc.fa.oraclecloud.com|CX_1001", client);
    const u = new URL(calls[0]!.url);
    expect(u.pathname).toBe("/hcmRestApi/resources/latest/recruitingCEJobRequisitions");
    expect(u.searchParams.get("expand")).toBe("requisitionList.secondaryLocations");
    expect(u.searchParams.get("finder")).toBe("findReqs;siteNumber=CX_1001,limit=200,offset=0,sortBy=POSTING_DATES_DESC");
    expect(jobs[0]).toMatchObject({ url: "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/210643172", location: "Plano, TX, United States; Columbus, OH, United States", remote: false });
    await expect(fetchOracle("jpmc.fa.oraclecloud.com|CX_1001", fake(() => Response.json({ items: [{ TotalJobsCount: 5 }] })).client)).rejects.toThrow("oracle_502");
  });
});

describe("discovery of big-company boards", () => {
  it("maps careers links to boards, one Oracle board per host, and keeps their list rows as a backup", () => {
    expect(boardFromUrl("https://amazon.jobs/en/jobs/3194783/x")).toEqual({ ats: "amazon", slug: "amazon" });
    expect(boardFromUrl("https://jobs.apple.com/en-us/details/200657915")).toEqual({ ats: "apple", slug: "apple" });
    expect(boardFromUrl("https://lifeattiktok.com/search/7236829563632257337")).toEqual({ ats: "tiktok", slug: "tiktok" });
    const now = new Date("2026-12-11T00:00:00Z");
    const at = now.getTime() / 1000 - 86_400;
    const boards = boardsFromSimplify(
      [
        {
          newGrad: true,
          rows: [
            { company_name: "JPMorgan Chase", url: "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1001/job/1", date_posted: at },
            { company_name: "JPMorgan Chase", url: "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_1002/job/2", date_posted: at },
            { company_name: "Qualcomm", url: "https://qualcomm.eightfold.ai/careers/job/446?domain=qualcomm.com", date_posted: at },
          ],
        },
      ],
      now,
    );
    expect(boards.map((b) => `${b.ats}:${b.slug}`).sort()).toEqual(["eightfold:qualcomm.eightfold.ai|qualcomm.com", "oracle:jpmc.fa.oraclecloud.com|CX_1001"]);
    expect(discoverBoards([{ source: "x", company: "JPMorgan Chase", title: "SWE", location: null, url: "https://jpmc.fa.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_9/job/3", postedAt: null, ageDays: 0 }], [{ ats: "oracle", slug: "jpmc.fa.oraclecloud.com|CX_1001" }])).toEqual([]);
    const rows = listPostings([{ source: "SimplifyJobs/New-Grad-Positions", company: "Amazon", title: "SDE I", location: "Seattle, WA", url: "https://amazon.jobs/en/jobs/1/sde", postedAt: now, ageDays: 0 }]);
    expect(rows).toHaveLength(1);
  });
});

describe("live-check fixes", () => {
  it("reads TikTok times in seconds, milliseconds or strings", async () => {
    const { tiktokTime } = await import("../../poller/src/adapters/tiktok");
    expect(tiktokTime({ publish_time: 1765497600 })).toBe(1765497600000);
    expect(tiktokTime({ create_time: "1765497600000" })).toBe(1765497600000);
    expect(tiktokTime({})).toBeNull();
  });

  it("keeps TikTok pay only when it is an annual US-dollar range", async () => {
    const { tiktokPay } = await import("../../poller/src/adapters/tiktok");
    expect(tiktokPay({ job_post_info: { min_salary: "145000", max_salary: 255000, currency: "USD" } })).toEqual({ min: 145000, max: 255000, currency: "USD" });
    expect(tiktokPay({ job_post_info: { min_salary: 9000, max_salary: 15000, currency: "SGD" } }).min).toBeNull();
    expect(tiktokPay({ job_post_info: { min_salary: 8000, max_salary: 9000, currency: "USD" } }).min).toBeNull();
  });
});
