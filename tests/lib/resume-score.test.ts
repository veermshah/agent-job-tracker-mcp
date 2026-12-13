import { describe, expect, it } from "vitest";
import { agentKey } from "@/lib/agents";
import { scoreParts, type ScoreInput } from "@/lib/resume-score";

const pdf = (over: Partial<ScoreInput> = {}): ScoreInput => ({
  source: "pdf",
  extraction: "clean",
  columns: 1,
  checks: { page_count: true, blank_pct: true, bottom_gap_in: true, margins: true, line_spacing: true },
  sections: { education: true, experience: true, projects: true, skills: true },
  keywords: 100,
  ...over,
});

describe("agent key", () => {
  it("collapses Claude aliases and blank names the way the leaderboard does", () => {
    expect(agentKey("claude")).toBe("claude");
    expect(agentKey(" Claude.AI ")).toBe("claude");
    expect(agentKey("claude.ai/manual")).toBe("claude");
    expect(agentKey("")).toBe("unassigned");
    expect(agentKey("   ")).toBe("unassigned");
    expect(agentKey(null)).toBe("unassigned");
    expect(agentKey("Grok Bot")).toBe("grok bot");
    expect(agentKey("muse")).toBe("muse");
  });
});

describe("resume score", () => {
  it("weights keywords, parseability, layout, and sections for a PDF", () => {
    const scored = scoreParts(pdf());
    expect(scored).toEqual({ total: 100, keywords: 100, parseability: 100, layout: 100, sections: 100 });
    const weak = scoreParts(pdf({ extraction: "weak", columns: 2, checks: { page_count: false, blank_pct: false, bottom_gap_in: true, margins: true, line_spacing: true }, keywords: 50, sections: { education: true, experience: true, projects: false, skills: false } }));
    expect(weak.parseability).toBe(40);
    expect(weak.layout).toBe(50);
    expect(weak.sections).toBe(50);
    expect(weak.keywords).toBe(50);
    expect(weak.total).toBe(Math.round(50 * 0.4 + 40 * 0.3 + 50 * 0.2 + 50 * 0.1));
  });

  it("scores pasted text from keywords and sections only", () => {
    const scored = scoreParts({ source: "text", keywords: 50, sections: { education: true, experience: true, projects: true, skills: true } });
    expect(scored).toEqual({ total: 65, keywords: 50, parseability: null, layout: null, sections: 100 });
  });

  it("is deterministic for the same signals", () => {
    expect(scoreParts(pdf({ extraction: "image", keywords: 0 }))).toEqual(scoreParts(pdf({ extraction: "image", keywords: 0 })));
  });
});
