import { describe, expect, it } from "vitest";
import { allowsUs } from "@/lib/us-location";
import { fetchYc, parseYcPage, ycCompanySlugs, ycExperience, ycPostedAt } from "../../poller/src/adapters/yc";
import { PoliteFetcher } from "../../poller/src/http";
import { toNormalized } from "../../poller/src/normalize-posting";
import { decidePay } from "../../poller/src/pay";
import { resolveFilterConfig } from "../../poller/src/config";
import { fetchYcListingSlugs, planYcBoards, ycHiringCompanies } from "../../poller/src/yc-source";
import type { Board } from "../../poller/src/types";

/** A page the way ycombinator.com renders it: the Inertia object HTML-escaped in data-page. */
function page(component: string, props: unknown): string {
  const json = JSON.stringify({ component, props }).replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return `<!doctype html><html><body><div id="app" data-page="${json}"></div></body></html>`;
}

const NOW = new Date("2026-12-10T12:00:00.000Z");

const BLAND = page("WaasShowJobsPage", {
  company: { name: "Bland AI", slug: "bland-ai" },
  jobPostings: [
    {
      id: 101,
      title: "Software Engineer",
      url: "/companies/bland-ai/jobs/abc-software-engineer",
      location: "San Francisco, CA, US",
      type: "Full-time",
      salaryRange: "$150K - $200K",
      minExperience: "Any (new grads ok)",
      companyUrl: "/companies/bland-ai",
      createdAt: "3 days",
    },
    {
      id: 102,
      title: "Product Manager (Sr./Staff)",
      url: "/companies/bland-ai/jobs/def-pm",
      location: "San Francisco, CA, US",
      type: "Full-time",
      salaryRange: "$130K - $200K",
      minExperience: "6+ years",
      createdAt: "4 months",
    },
    { id: 103, title: "Growth Intern", url: "/companies/bland-ai/jobs/ghi", location: "Remote (US)", type: "Internship", minExperience: "Any (new grads ok)" },
    {
      id: 104,
      title: "Founding Engineer",
      url: "/companies/bland-ai/jobs/jkl",
      location: "Bengaluru, KA, IN",
      type: "Full-time",
      salaryRange: "₹2.5M - ₹5M INR",
      minExperience: "Any (new grads ok)",
      createdAt: "about 1 month",
    },
  ],
});

function http(routes: Record<string, { status?: number; body: string }>) {
  const client = new PoliteFetcher(
    async (url: string) => {
      const hit = routes[url];
      if (!hit) return new Response("missing", { status: 404 });
      return new Response(hit.body, { status: hit.status ?? 200 });
    },
    async () => undefined,
    () => 0,
    0,
  );
  for (const host of ["www.ycombinator.com", "yc-oss.github.io"]) client.seedRobots(host, { disallow: [], allow: [], crawlDelaySec: null });
  return client;
}

describe("YC adapter", () => {
  it("reads the data-page JSON, including escaped characters", () => {
    const parsed = parseYcPage(page("X", { company: { name: "Tom & Jerry's" } }));
    expect(parsed?.props?.company?.name).toBe("Tom & Jerry's");
    expect(parseYcPage("<html></html>")).toBeNull();
  });

  it("maps minimum experience and relative dates", () => {
    expect(ycExperience("Any (new grads ok)")).toBe("entry");
    expect(ycExperience("1+ years")).toBeNull();
    expect(ycExperience("3+ years")).toBe("senior");
    expect(ycExperience(null)).toBeNull();
    expect(ycPostedAt("3 days", NOW)).toBe("2026-12-07");
    expect(ycPostedAt("5 hours", NOW)).toBe("2026-12-10");
    expect(ycPostedAt("4 months", NOW)).toBeNull();
  });

  it("fetches a company page and normalizes its full-time roles", async () => {
    const client = http({ "https://www.ycombinator.com/companies/bland-ai/jobs": { body: BLAND } });
    const { companyName, jobs } = await fetchYc("bland-ai", client, () => NOW);
    expect(companyName).toBe("Bland AI");
    expect(jobs.map((j) => j.externalId)).toEqual(["101", "102", "104"]);

    const swe = toNormalized(jobs[0]!, "yc", "bland-ai", companyName!)!;
    expect(swe).toMatchObject({
      company: "Bland AI",
      source: "yc",
      boardSlug: "bland-ai",
      url: "https://www.ycombinator.com/companies/bland-ai/jobs/abc-software-engineer",
      payMin: 150_000,
      payMax: 200_000,
      currency: "USD",
      isNewGrad: true,
      newGradReason: "experience_entry",
    });
    expect(swe.postedAt?.toISOString().slice(0, 10)).toBe("2026-12-07");
    expect(decidePay(swe, resolveFilterConfig({})).status).toBe("pass");
    expect(allowsUs(swe.location)).toBe(true);

    const pm = toNormalized(jobs[1]!, "yc", "bland-ai", companyName!)!;
    expect(pm.isNewGrad).toBe(false);

    const india = toNormalized(jobs[2]!, "yc", "bland-ai", companyName!)!;
    expect(allowsUs(india.location)).toBe(false);
    expect(india.payMin == null || india.currency !== "USD").toBe(true);
  });

  it("throws a status code a dead company page can be marked with", async () => {
    await expect(fetchYc("gone", http({}), () => NOW)).rejects.toThrow("yc_404");
  });
});

describe("YC discovery", () => {
  it("collects company slugs from listing pages", async () => {
    const listing = page("WaasJobListingsPage", {
      jobPostings: [
        { id: 1, title: "SWE", url: "/companies/margin/jobs/1", companyUrl: "/companies/margin" },
        { id: 2, title: "SWE", url: "/companies/Julius/jobs/2" },
        { id: 3, title: "ML", url: "/companies/margin/jobs/3", companyUrl: "/companies/margin" },
      ],
    });
    expect(ycCompanySlugs(listing).sort()).toEqual(["julius", "margin"]);
    const client = http({ "https://www.ycombinator.com/jobs": { body: listing }, "https://www.ycombinator.com/jobs/role/science": { status: 500, body: "" } });
    expect((await fetchYcListingSlugs(client, ["/jobs", "/jobs/role/science"])).sort()).toEqual(["julius", "margin"]);
  });

  it("keeps hiring companies that can have US roles", () => {
    const kept = ycHiringCompanies([
      { name: "Margin", slug: "margin", status: "Active", regions: ["United States of America", "America / Canada"] },
      { name: "Elsewhere", slug: "elsewhere", status: "Active", regions: ["India"] },
      { name: "Dead", slug: "dead", status: "Inactive" },
      { name: "Unknown", slug: "Unknown" },
    ]);
    expect(kept.map((c) => c.slug)).toEqual(["margin", "unknown"]);
  });

  it("polls listing companies every run and the rest in oldest-first batches", () => {
    const greenhouse: Board = { name: "Acme", ats: "greenhouse", slug: "acme", source: "known", tier: 1 };
    const storedYc: Board = { name: "Old", ats: "yc", slug: "old", source: "yc-oss", tier: 3 };
    const plan = planYcBoards({
      boards: [greenhouse, storedYc],
      listingSlugs: ["margin", "old"],
      hiring: [
        { name: "Margin", slug: "margin" },
        { name: "A", slug: "a" },
        { name: "B", slug: "b" },
        { name: "C", slug: "c" },
        { name: "Gone", slug: "gone" },
      ],
      deadKeys: new Set(["yc:gone"]),
      lastPolled: new Map([
        ["yc:a", 3_000],
        ["yc:b", 1_000],
      ]),
      batch: 2,
    });
    expect(plan.map((b) => `${b.ats}:${b.slug}:${b.tier}`)).toEqual(["greenhouse:acme:1", "yc:old:2", "yc:margin:2", "yc:c:3", "yc:b:3"]);
    expect(plan.find((b) => b.slug === "margin")?.name).toBe("Margin");
  });
});
