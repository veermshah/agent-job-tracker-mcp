import { describe, expect, it } from "vitest";
import { fetchAshby } from "../../poller/src/adapters/ashby";
import { fetchGreenhouse } from "../../poller/src/adapters/greenhouse";
import { fetchLever } from "../../poller/src/adapters/lever";
import { fetchSmartRecruiters } from "../../poller/src/adapters/smartrecruiters";
import { fetchWorkable } from "../../poller/src/adapters/workable";
import { PoliteFetcher } from "../../poller/src/http";
import { toNormalized } from "../../poller/src/normalize-posting";

function http(routes: Record<string, unknown>) {
  const client = new PoliteFetcher(
    async (url: string, init?: RequestInit) => {
      const key = `${init?.method ?? "GET"} ${url}`;
      const hit = routes[key] ?? routes[url];
      if (!hit) return new Response("missing", { status: 404 });
      return Response.json(hit);
    },
    async () => undefined,
    () => 0,
    0,
  );
  for (const host of ["boards-api.greenhouse.io", "api.lever.co", "api.eu.lever.co", "api.ashbyhq.com", "apply.workable.com", "api.smartrecruiters.com"]) {
    client.seedRobots(host, { disallow: [], allow: [], crawlDelaySec: null });
  }
  return client;
}

describe("ATS adapters", () => {
  it("normalizes Greenhouse, including pay from the HTML content and first_published", async () => {
    const client = http({
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true": {
        jobs: [
          {
            id: 42,
            title: "Software Engineer, New Grad",
            absolute_url: "https://job-boards.greenhouse.io/acme/jobs/42",
            location: { name: "Remote - US" },
            first_published: "2026-12-01T00:00:00.000Z",
            updated_at: "2026-12-03T00:00:00.000Z",
            company_name: "Acme",
            content: "<p>Base salary $140,000 - $180,000 a year.</p>",
          },
        ],
      },
    });
    const { companyName, jobs } = await fetchGreenhouse("acme", client, { content: true });
    const posting = toNormalized(jobs[0]!, "greenhouse", "acme", companyName!);
    expect(posting).toMatchObject({
      company: "Acme",
      externalId: "42",
      source: "greenhouse",
      remote: true,
      payMin: 140000,
      payMax: 180000,
      currency: "USD",
      payUnknown: false,
      isNewGrad: true,
    });
    expect(posting?.postedAt?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
  });

  it("reads Lever createdAt as epoch milliseconds", async () => {
    const createdAt = 1764547200000;
    const client = http({
      "https://api.lever.co/v0/postings/palantir?mode=json&limit=100&skip=0": [
        {
          id: "abc",
          text: "Early Career Software Engineer",
          hostedUrl: "https://jobs.lever.co/palantir/abc",
          createdAt,
          descriptionPlain: "No salary listed.",
          workplaceType: "remote",
          categories: { location: "New York" },
        },
      ],
    });
    const { jobs } = await fetchLever("palantir", client);
    const posting = toNormalized(jobs[0]!, "lever", "palantir", "Palantir");
    expect(posting?.postedAt?.getTime()).toBe(createdAt);
    expect(posting).toMatchObject({ remote: true, payUnknown: true, isNewGrad: true });
  });

  it("skips unlisted Ashby jobs and uses compensation", async () => {
    const client = http({
      "https://api.ashbyhq.com/posting-api/job-board/openai?includeCompensation=true": {
        jobs: [
          { id: "hidden", title: "New Grad Software Engineer", isListed: false, jobUrl: "https://jobs.ashbyhq.com/openai/hidden" },
          {
            id: "shown",
            title: "Software Engineer, 2027",
            isListed: true,
            isRemote: false,
            publishedAt: "2026-11-05T02:20:02.702+00:00",
            jobUrl: "https://jobs.ashbyhq.com/openai/shown",
            location: "San Francisco",
            descriptionPlain: "Build things.",
            compensation: { summaryComponents: [{ compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 180000, maxValue: 210000 }] },
          },
        ],
      },
    });
    const { jobs } = await fetchAshby("openai", client);
    expect(jobs.map((job) => job.externalId)).toEqual(["shown"]);
    expect(toNormalized(jobs[0]!, "ashby", "openai", "OpenAI")).toMatchObject({ payMin: 180000, payMax: 210000, isNewGrad: true, remote: false });
  });

  it("reads Workable account name, published date, and detail text", async () => {
    const client = http({
      "https://apply.workable.com/api/v1/accounts/huggingface": { name: "Hugging Face" },
      "POST https://apply.workable.com/api/v3/accounts/huggingface/jobs": {
        results: [{ shortcode: "ABC", title: "University Grad Machine Learning Engineer", remote: true, published: "2026-11-20T00:00:00.000Z", state: "published", location: { city: "Paris", country: "France" } }],
      },
      "https://apply.workable.com/api/v2/accounts/huggingface/jobs/ABC": { description: "<p>Base salary $150,000 - $190,000.</p>" },
    });
    const { companyName, jobs } = await fetchWorkable("huggingface", client, { details: true });
    expect(companyName).toBe("Hugging Face");
    expect(toNormalized(jobs[0]!, "workable", "huggingface", companyName!)).toMatchObject({
      url: "https://apply.workable.com/huggingface/j/ABC",
      location: "Paris, France",
      payMin: 150000,
      isNewGrad: true,
      remote: true,
    });
  });

  it("reads SmartRecruiters company name, releasedDate, and entry level", async () => {
    const client = http({
      "https://api.smartrecruiters.com/v1/companies/smartrecruiters/postings?limit=100&offset=0": {
        totalFound: 1,
        content: [
          {
            id: "99",
            name: "Software Engineer",
            releasedDate: "2026-12-02T13:23:09.172Z",
            company: { name: "SmartRecruiters Inc" },
            location: { fullLocation: "Poland, Remote", remote: true },
            visibility: "PUBLIC",
            experienceLevel: { id: "entry_level" },
          },
        ],
      },
      "https://api.smartrecruiters.com/v1/companies/smartrecruiters/postings/99": {
        postingUrl: "https://jobs.smartrecruiters.com/SmartRecruiters/99",
        jobAd: { sections: [{ title: "About", text: "No pay listed." }] },
      },
    });
    const { companyName, jobs } = await fetchSmartRecruiters("smartrecruiters", client, { details: true });
    const posting = toNormalized(jobs[0]!, "smartrecruiters", "smartrecruiters", companyName!);
    expect(posting).toMatchObject({ company: "SmartRecruiters Inc", isNewGrad: true, remote: true, payUnknown: true, externalId: "99" });
    expect(posting?.postedAt?.toISOString()).toBe("2026-12-02T13:23:09.172Z");
  });
});
