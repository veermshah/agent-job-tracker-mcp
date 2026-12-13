import type { ExperienceHint } from "./types";

export type NewGradVerdict = { match: boolean; reason: string };

const INTERN = /\b(intern(ship)?s?|co-?ops?)\b/i;
const SENIOR = /\b(senior|sr\.?|staff|principal|distinguished|director|managers?|management|lead|head)\b/i;
const LEVEL_HIGH = /\b(ii|iii|iv|v|vi)\b|\b(engineer|developer|scientist)\s+[2-9]\b|\b(level|lvl|l)\s*[2-9]\b/i;
const LEVEL_1 = /\b(engineer|developer|scientist)\s+(i|1)\b|\b(level|lvl)\s*1\b|\bl1\b(?!\d)/i;
const ASSOCIATE = /\bassociate\s+(software\s+|machine\s+learning\s+|ml\s+)?(engineer|developer|scientist)\b/i;
const GRAD_YEAR = /\b(2026|2027)\b/;

const EXPLICIT: Array<[RegExp, string]> = [
  [/\bnew\s+college\s+grads?\b/i, "new_college_grad"],
  [/\buniversity\s+grads?\b/i, "university_grad"],
  [/\bnew\s+grads?\b/i, "new_grad"],
  [/\bearly[\s-]career\b/i, "early_career"],
  [/\bentry[\s-]level\b/i, "entry_level"],
  [/\bjunior\b/i, "junior"],
];

const YEARS = /(\d{1,2})\s*(?:\+|plus)?(?:\s*[-–—to]{1,3}\s*(\d{1,2}))?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:professional\s+|relevant\s+|industry\s+)?experience/gi;

function explicit(title: string): string | null {
  for (const [re, reason] of EXPLICIT) if (re.test(title)) return reason;
  return null;
}

/** Years-of-experience bounds stated in a description. `high` is set for ranges like 0-2. */
export function experienceBounds(description: string): Array<{ low: number; high: number | null }> {
  const years: Array<{ low: number; high: number | null }> = [];
  for (const match of description.matchAll(YEARS)) {
    const low = Number(match[1]);
    const high = match[2] ? Number(match[2]) : null;
    if (Number.isFinite(low)) years.push({ low, high: high != null && Number.isFinite(high) ? high : null });
  }
  return years;
}

/**
 * Rules-first new-grad / early-career check. Internships never match.
 * An explicit new-grad or early-career phrase wins over a seniority word
 * ("New Grad to Principal"). A bare grad year does not.
 */
export function classifyNewGrad(title: string, description = "", experience: ExperienceHint = null): NewGradVerdict {
  const t = title.trim();
  if (INTERN.test(t) || experience === "intern") return { match: false, reason: "intern" };

  const phrase = explicit(t);
  if (phrase) return { match: true, reason: phrase };

  const seniorTitle = SENIOR.test(t) || LEVEL_HIGH.test(t) || experience === "senior";
  if (!seniorTitle && (LEVEL_1.test(t) || ASSOCIATE.test(t) || experience === "entry")) {
    return { match: true, reason: experience === "entry" ? "experience_entry" : LEVEL_1.test(t) ? "level_1" : "associate" };
  }
  if (!seniorTitle && GRAD_YEAR.test(t)) return { match: true, reason: "grad_year" };
  if (seniorTitle) return { match: false, reason: "senior_or_level" };

  const years = experienceBounds(description);
  if (years.length) {
    const early = years.some((bound) => (bound.high != null && bound.low <= 2 && bound.high <= 2) || bound.low === 0);
    const seniorYears = years.some((bound) => bound.low >= 3);
    if (early && !seniorYears) return { match: true, reason: "years_0_to_2" };
    if (seniorYears) return { match: false, reason: "years_required" };
  }
  if (explicit(description) || /\b(?:class of|graduating(?: class)?)\s*(2026|2027)\b/i.test(description)) {
    return { match: true, reason: "description" };
  }
  return { match: false, reason: "no_signal" };
}
