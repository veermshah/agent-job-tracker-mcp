import { describe, expect, it } from "vitest";
import { agentFrom, agentKey, agentLeaderboard, agentRates, chicagoWeek } from "@/lib/agents";

describe("agent identity", () => {
  it("collapses Claude's aliases and keeps the grok appliers and muse distinct", () => {
    expect(agentKey(" Claude ")).toBe("claude");
    expect(agentKey("claude.ai")).toBe("claude");
    expect(agentKey("claude.ai/manual")).toBe("claude");
    expect(agentKey("grok-job-applier")).toBe("grok-job-applier");
    expect(agentKey("grok-job-applier-2")).toBe("grok-job-applier-2");
    expect(agentKey("Grok-Job-Applier-3")).toBe("grok-job-applier-3");
    expect(agentKey("Muse")).toBe("muse");
    expect(agentKey("Job Applier")).toBe("job applier");
    expect(agentKey(null)).toBe("unassigned");
    expect(agentKey("  ")).toBe("unassigned");
  });

  it("prefers claimed_by, then found_by, then source", () => {
    expect(agentFrom({ claimedBy: "claude.ai", foundBy: "muse", source: "grok-job-applier" })).toBe("claude");
    expect(agentFrom({ claimedBy: null, foundBy: "muse", source: "gmail" })).toBe("muse");
    expect(agentFrom({ source: "greenhouse" })).toBe("greenhouse");
    expect(agentFrom({})).toBe("unassigned");
  });
});

describe("rates and Chicago weeks", () => {
  it("divides responses and interviews by submitted applications", () => {
    expect(agentRates(0, 0, 0)).toEqual({ responseRate: null, interviewRate: null });
    expect(agentRates(4, 2, 1)).toEqual({ responseRate: 50, interviewRate: 25 });
    expect(agentRates(3, 1, 1).responseRate).toBeCloseTo(33.3, 5);
  });

  it("uses Monday through Sunday in America/Chicago", () => {
    expect(chicagoWeek("2026-12-03")).toEqual({ start: "2026-11-30", end: "2026-12-06" });
    expect(chicagoWeek("2026-12-07")).toEqual({ start: "2026-12-07", end: "2026-12-13" });
    const rows = agentLeaderboard({
      today: "2026-12-03",
      submissions: [
        { agent: "claude", day: "2026-11-29", responded: true, interviewed: false },
        { agent: "claude", day: "2026-12-02", responded: false, interviewed: false },
        { agent: "muse", day: "2026-12-03", responded: true, interviewed: true },
        { agent: "grok-job-applier", day: "2026-12-07", responded: false, interviewed: false },
      ],
      claims: [
        { agent: "muse", open: true, stale: false },
        { agent: "muse", open: true, stale: true },
        { agent: "claude", open: false, stale: true },
      ],
    });
    const claude = rows.find((r) => r.agent === "claude")!;
    expect(claude.today).toBe(0);
    expect(claude.week).toBe(1);
    expect(claude.allTime).toBe(2);
    expect(claude.responseRate).toBe(50);
    expect(claude.interviewRate).toBe(0);
    expect(claude.open).toBe(0);
    const muse = rows.find((r) => r.agent === "muse")!;
    expect(muse.today).toBe(1);
    expect(muse.week).toBe(1);
    expect(muse.responseRate).toBe(100);
    expect(muse.interviewRate).toBe(100);
    expect(muse.open).toBe(2);
    expect(muse.stale).toBe(1);
    expect(rows.find((r) => r.agent === "grok-job-applier")!.week).toBe(0);
  });

  it("limits submitted counts to since and until without dropping open claims", () => {
    const rows = agentLeaderboard({
      today: "2026-12-03",
      since: "2026-12-01",
      until: "2026-12-03",
      submissions: [
        { agent: "claude", day: "2026-11-29", responded: true, interviewed: true },
        { agent: "claude", day: "2026-12-02", responded: false, interviewed: false },
      ],
      claims: [{ agent: "claude", open: true, stale: false }],
    });
    expect(rows[0]).toMatchObject({ agent: "claude", allTime: 1, week: 1, responseRate: 0, open: 1 });
  });
});
