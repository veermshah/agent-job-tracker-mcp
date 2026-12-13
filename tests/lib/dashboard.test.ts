import { describe, expect, it } from "vitest";
import { duplicateWarnings, funnel, idleClass, parseFilters } from "@/lib/dashboard";

describe("funnel", () => {
  it("counts later steps in every earlier step and converts against the step before", () => {
    const result = funnel([
      {},
      {},
      { response: true },
      { response: true },
      { assessment: true },
      { interview: true },
      { offer: true },
      { offer: true },
    ]);
    expect(result).toMatchObject({ applied: 8, response: 6, assessment: 4, interview: 3, offer: 2 });
    expect(result.conversion.response).toBe(75);
    expect(result.conversion.assessment).toBeCloseTo(66.7, 5);
    expect(result.conversion.interview).toBe(75);
    expect(result.conversion.offer).toBeCloseTo(66.7, 5);
  });

  it("leaves a conversion blank when the previous step is empty", () => {
    expect(funnel([]).conversion.response).toBeNull();
    expect(funnel([{}]).conversion.assessment).toBeNull();
  });
});

describe("stale applications", () => {
  const base = { ghostAfterDays: 30, followUpAfterDays: 7, replied: false, hasContact: false, priority: 2, hasOpenFollowUp: false };

  it("marks a quiet application ghosted and a replied one ready for a check-in", () => {
    expect(idleClass({ ...base, stage: "applied", idleDays: 31 })).toBe("ghosted");
    expect(idleClass({ ...base, stage: "interviewing", idleDays: 31, replied: true })).toBe("check_in");
    expect(idleClass({ ...base, stage: "applied", idleDays: 12 })).toBeNull();
    expect(idleClass({ ...base, stage: "applied", idleDays: 12, hasContact: true })).toBe("check_in");
    expect(idleClass({ ...base, stage: "applied", idleDays: 40, hasOpenFollowUp: true })).toBeNull();
    expect(idleClass({ ...base, stage: "rejected", idleDays: 40 })).toBeNull();
    expect(idleClass({ ...base, stage: "saved", idleDays: 40 })).toBeNull();
  });
});

describe("duplicate warnings", () => {
  it("flags the same role or the same normalized URL, and leaves distinct roles alone", () => {
    const warnings = duplicateWarnings([
      { id: "a", company: "Applied Intuition", title: "Software Engineer - New Grad", urlKey: "https://jobs.example/a" },
      { id: "b", company: "Applied Intuition", title: "Software Integration Engineer", urlKey: "https://jobs.example/b" },
      { id: "c", company: "Applied Intuition", title: "New Grad Software Engineer", urlKey: "https://jobs.example/c" },
      { id: "d", company: "Other", title: "Software Engineer - New Grad", urlKey: "https://jobs.example/a" },
    ]);
    expect(warnings.map((w) => [w.a.id, w.b.id, w.reason]).sort()).toEqual([
      ["a", "c", "same_title"],
      ["a", "d", "same_url"],
    ]);
    expect(warnings.some((w) => w.a.id === "a" && w.b.id === "b")).toBe(false);
  });
});

describe("filter url", () => {
  it("reads the dashboard filters from the query string", () => {
    expect(parseFilters({ q: "acme", stage: "applied", view: "table", page: "2", from: "2026-12-01", sort: "company", dir: "asc" })).toMatchObject({
      q: "acme",
      stage: "applied",
      view: "table",
      page: 2,
      from: "2026-12-01",
      sort: "company",
      dir: "asc",
    });
    expect(parseFilters({ view: "nope", page: "0", from: "yesterday" })).toMatchObject({ view: "board", page: 1, from: "" });
  });
});
