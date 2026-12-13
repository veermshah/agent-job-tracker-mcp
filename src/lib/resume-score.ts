export type ScoreInput = {
  source: "pdf" | "text";
  extraction?: "clean" | "weak" | "image";
  columns?: 1 | 2;
  checks?: { page_count: boolean; blank_pct: boolean; bottom_gap_in: boolean; margins: boolean; line_spacing: boolean };
  sections: { education: boolean; experience: boolean; projects: boolean; skills: boolean };
  keywords: number;
  /** Share of parser fields found (0-1). Scales parseability for PDFs. */
  parseFields?: number;
};

export type ScoreParts = {
  total: number;
  keywords: number;
  parseability: number | null;
  layout: number | null;
  sections: number;
};

/** Deterministic 0–100 score. PDF uses all four parts. Pasted text uses keywords and sections. */
export function scoreParts(input: ScoreInput): ScoreParts {
  const keywords = clamp(input.keywords);
  const sectionHits = [input.sections.education, input.sections.experience, input.sections.projects, input.sections.skills].filter(Boolean).length;
  const sections = Math.round((sectionHits / 4) * 100);
  if (input.source === "text") {
    return { total: Math.round(keywords * 0.7 + sections * 0.3), keywords, parseability: null, layout: null, sections };
  }
  const base = input.extraction === "clean" ? 100 : input.extraction === "weak" ? 40 : 0;
  const fields = input.parseFields == null ? 1 : Math.max(0, Math.min(1, input.parseFields));
  const parseability = Math.round(base * (0.6 + 0.4 * fields));
  const checks = input.checks ?? { page_count: false, blank_pct: false, bottom_gap_in: false, margins: false, line_spacing: false };
  const passed = Object.values(checks).filter(Boolean).length;
  const layout = Math.round(((passed + (input.columns === 1 ? 1 : 0)) / (Object.values(checks).length + 1)) * 100);
  const total = Math.round(keywords * 0.4 + parseability * 0.3 + layout * 0.2 + sections * 0.1);
  return { total, keywords, parseability, layout, sections };
}

function clamp(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}
