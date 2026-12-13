import { describe, expect, it } from "vitest";
import { compareLists } from "../../poller/src/compare";
import { parseListDate, parseListings } from "../../poller/src/lists";
import { toNormalized } from "../../poller/src/normalize-posting";
import type { FetchedJob } from "../../poller/src/types";

const now = new Date("2026-12-03T00:00:00.000Z");

function posting(over: Partial<FetchedJob> & { title: string; company?: string }) {
  const job: FetchedJob = {
    company: over.company ?? "Acme",
    title: over.title,
    url: over.url ?? "https://jobs.example.com/1",
    location: "NYC",
    remote: false,
    postedAt: "2026-11-28T00:00:00.000Z",
    externalId: over.externalId ?? over.title,
    descriptionText: over.descriptionText ?? "",
    payMin: null,
    payMax: null,
    currency: null,
    experience: null,
  };
  return toNormalized(job, "greenhouse", "acme", job.company)!;
}

describe("list parsing and comparison", () => {
  it("parses markdown and HTML rows, including relative ages and month-day dates", () => {
    expect(parseListDate("2d", now).ageDays).toBe(2);
    expect(parseListDate("Dec 02", now).postedAt?.toISOString().slice(0, 10)).toBe("2026-12-02");
    const markdown = parseListings(
      "| Company | Role | Location | Application | Age |\n| --- | --- | --- | --- | --- |\n| **Acme** | Early Career Software Engineer | NYC | <a href=\"https://jobs.ashbyhq.com/acme/1\">Apply</a> | 2d |\n",
      "vansh",
      now,
    );
    expect(markdown[0]).toMatchObject({ company: "Acme", title: "Early Career Software Engineer", url: "https://jobs.ashbyhq.com/acme/1" });
    const html = parseListings(
      "<table><tr><th>Company</th><th>Role</th><th>Location</th><th>Application</th><th>Age</th></tr><tr><td>Beta</td><td>Software Engineer, 2027</td><td>SF</td><td><a href=\"https://nvidia.wd5.myworkdayjobs.com/job/1\">Apply</a></td><td>4d</td></tr></table>",
      "simplify",
      now,
    );
    expect(html[0]).toMatchObject({ company: "Beta", title: "Software Engineer, 2027", url: "https://nvidia.wd5.myworkdayjobs.com/job/1" });
  });

  it("counts overlap, missing companies, and unsupported ATS (Workday counts as supported now)", () => {
    const ours = [
      posting({ title: "Early Career Software Engineer", url: "https://jobs.ashbyhq.com/acme/1", externalId: "1" }),
      posting({ title: "New College Grad Data Scientist", company: "Only Us", url: "https://boards.greenhouse.io/only/jobs/2", externalId: "2" }),
    ];
    const listings = parseListings(
      [
        "| Company | Role | Location | Application | Age |",
        "| --- | --- | --- | --- | --- |",
        '| Acme | Early Career Software Engineer | NYC | <a href="https://jobs.ashbyhq.com/acme/1">Apply</a> | 2d |',
        '| Beta | Software Engineer, 2027 | SF | <a href="https://nvidia.wd5.myworkdayjobs.com/job/9">Apply</a> | 4d |',
        '| Delta | Early Career Backend Engineer | NYC | <a href="https://boards.greenhouse.io/delta/jobs/4">Apply</a> | 1d |',
        '| NVIDIA | Software Engineer, 2027 | Santa Clara | <a href="https://nvidia.wd5.myworkdayjobs.com/job/8">Apply</a> | 3d |',
        '| Gamma | Software Engineer Intern | SF | <a href="https://jobs.lever.co/gamma/3">Apply</a> | 1d |',
      ].join("\n"),
      "fixture",
      now,
    );
    const report = compareLists(ours, listings, ["Acme", "Only Us", "Beta"]);
    expect(report.overlap).toBe(1);
    expect(report.onlyOurs).toBe(1);
    // Delta and NVIDIA (on Workday) are companies the poller could read but does not know; Beta is known.
    expect(report.missReasons.missing_company).toBe(2);
    expect(report.missReasons.not_on_board).toBe(1);
    expect(report.missReasons.unsupported_ats).toBe(0);
    expect(report.missReasons.intern_out_of_scope).toBe(1);
    expect(report.medianLeadHours).toBeGreaterThan(0);
  });
});

describe("list text cleanup", () => {
  it("removes flag and badge emoji without leaving broken characters", async () => {
    const { parseListings } = await import("../../poller/src/lists");
    const md = "| Company | Role | Location | Application | Age |\n| --- | --- | --- | --- | --- |\n| Acme 🔥 | 🌎 Software Engineer 🇺🇸 🛂 | NYC | <a href=\"https://acme.com/jobs/1\">Apply</a> | 0d |\n";
    const [row] = parseListings(md, "test", new Date("2026-12-01T00:00:00Z"));
    const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    expect(row!.company).toBe("Acme");
    expect(row!.title).toBe("🌎 Software Engineer");
    expect(lone.test(row!.title + row!.company)).toBe(false);
  });
});
