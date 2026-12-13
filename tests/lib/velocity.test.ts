import { describe, expect, it } from "vitest";
import { agentFrom, agentKey } from "@/lib/agents";
import { buildVelocity, isResponseEvent, rollingAverage, submissionOf, weekOverWeek } from "@/lib/velocity";

const noon = (day: string) => new Date(`${day}T12:00:00Z`);
const lateChicago = (day: string) => {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1, 5, 30));
};

describe("submission dedupe", () => {
  it("counts a same-day backfill once when applied_on and an applied event both exist", () => {
    const rows = Array.from({ length: 23 }, (_, i) => submissionOf({ id: `app_${i}`, appliedAt: noon("2026-12-02"), appliedEventAt: noon("2026-12-02") }));
    expect(rows).toHaveLength(23);
    expect(new Set(rows.map((s) => s?.day))).toEqual(new Set(["2026-12-02"]));
  });

  it("prefers applied_on when the event falls on another day", () => {
    expect(submissionOf({ id: "a", appliedAt: noon("2026-12-01"), appliedEventAt: noon("2026-12-02") })?.day).toBe("2026-12-01");
  });

  it("uses the applied event only when applied_on is missing, on the Chicago day", () => {
    expect(submissionOf({ id: "b", appliedAt: null, appliedEventAt: lateChicago("2026-12-02") })?.day).toBe("2026-12-02");
    expect(submissionOf({ id: "c", appliedAt: null, appliedEventAt: null })).toBeNull();
  });
});

describe("appliers", () => {
  it("uses the shared agent key", () => {
    expect(agentKey("claude.ai/manual")).toBe("claude");
    expect(agentFrom({ claimedBy: "grok-job-applier", source: "gmail" })).toBe("grok-job-applier");
    expect(agentFrom({ source: "gmail" })).toBe("gmail");
    expect(agentFrom({})).toBe("unassigned");
  });
});

describe("rolling average and weeks", () => {
  it("is the trailing 7-day mean", () => {
    expect(rollingAverage([1, 1, 1, 1, 1, 1, 1, 8])).toEqual([1, 1, 1, 1, 1, 1, 1, 2]);
  });

  it("does not double count the backfill when rolling days into weeks", () => {
    const submissions = [
      ...Array.from({ length: 23 }, (_, i) => ({ id: `bf_${i}`, appliedAt: noon("2026-12-02"), appliedEventAt: noon("2026-12-02"), applier: "manual/other" as const })),
      { id: "older", appliedAt: noon("2026-11-24"), appliedEventAt: noon("2026-11-25"), applier: "claude.ai/manual" as const },
    ];
    const series = buildVelocity({ today: "2026-12-03", submissions, responses: [{ day: "2026-12-02", count: 1 }], grain: "week" });
    expect(series.points.find((p) => p.key === "2026-11-30")?.applications).toBe(23);
    expect(series.points.reduce((n, p) => n + p.applications, 0)).toBe(24);
    const day = buildVelocity({ today: "2026-12-03", submissions, responses: [], grain: "day" });
    expect(day.points.find((p) => p.key === "2026-12-02")?.rollingAverage).toBeCloseTo(23 / 7, 5);
  });

  it("compares this Monday-through-today with the previous full week", () => {
    expect(
      weekOverWeek(
        [
          { day: "2026-11-24", applications: 1, responses: 0 },
          { day: "2026-12-02", applications: 23, responses: 1 },
        ],
        "2026-12-03",
      ).applications,
    ).toEqual({ thisWeek: 23, lastWeek: 1, delta: 22 });
  });

  it("counts a stage change into assessment, interviewing, or rejected once", () => {
    expect(isResponseEvent({ kind: "assessment_invite", stageAfter: "assessment" })).toBe(true);
    expect(isResponseEvent({ kind: "rejection", stageAfter: null })).toBe(true);
    expect(isResponseEvent({ kind: "assessment_invite", stageAfter: null })).toBe(false);
  });
});
