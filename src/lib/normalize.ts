const LEGAL_SUFFIXES =
  /\b(incorporated|inc|llc|l\.l\.c|ltd|limited|corp|corporation|co|company|plc|gmbh|ag|sa|s\.a|bv|pte|pty|technologies|technology|labs|holdings|group)\b\.?/g;

/** Company dedup key: "Initech Financial, Inc." and "initech" both become "initech financial" / "initech". */
export function normalizeCompany(name: string): string {
  return name
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}\s.]/gu, " ")
    .replace(LEGAL_SUFFIXES, " ")
    .replace(/\./g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const TITLE_NOISE = /\b(the|a|an|role|position|opening|job|opportunity|req|requisition)\b/g;
const ABBREVIATIONS: Array<[RegExp, string]> = [
  [/\bswe\b/g, "software engineer"],
  [/\bsde\b/g, "software engineer"],
  [/\bsr\b\.?/g, "senior"],
  [/\bjr\b\.?/g, "junior"],
  [/\bml\b/g, "machine learning"],
  [/\bai\b/g, "artificial intelligence"],
  [/\bnew grad(uate)?\b/g, "new grad"],
];

const ROMAN: Record<string, string> = { i: "1", ii: "2", iii: "3", iv: "4" };

/** Title key for fuzzy matching: lowercase, expanded abbreviations, no filler words or punctuation. */
export function normalizeTitle(title: string): string {
  let t = title.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ");
  for (const [re, rep] of ABBREVIATIONS) t = t.replace(re, rep);
  t = t.replace(/\b(iv|iii|ii|i)\b/g, (m) => ROMAN[m] ?? m);
  return t.replace(TITLE_NOISE, " ").replace(/\s+/g, " ").trim();
}

/** Token-set similarity in [0, 1] (Jaccard over word tokens). */
export function titleSimilarity(a: string, b: string): number {
  const ta = new Set(normalizeTitle(a).split(" ").filter(Boolean));
  const tb = new Set(normalizeTitle(b).split(" ").filter(Boolean));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter += 1;
  return inter / (ta.size + tb.size - inter);
}

const LEVEL_WORDS = new Set(["new", "grad", "graduate", "intern", "internship"]);

function titleParts(title: string): { role: string[]; level: string[] } {
  const role: string[] = [];
  const level: string[] = [];
  for (const token of normalizeTitle(title).split(" ").filter(Boolean)) {
    if (LEVEL_WORDS.has(token) || /^20\d{2}$/.test(token) || /^[1-4]$/.test(token)) level.push(token);
    else role.push(token);
  }
  return { role: [...new Set(role)].sort(), level: [...new Set(level)].sort() };
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/**
 * same: role words and level/season markers (New Grad, Intern, 2026, I/II) agree.
 * possible: the role words agree, but only one side names a level or season.
 * different: a role word is missing on one side, or both sides name different markers.
 */
export function compareTitles(a: string, b: string): { verdict: "same" | "possible" | "different"; score: number } {
  const score = titleSimilarity(a, b);
  const left = titleParts(a);
  const right = titleParts(b);
  if (!left.role.length || !right.role.length) return { verdict: "different", score };
  if (!sameList(left.role, right.role)) return { verdict: "different", score };
  if (sameList(left.level, right.level)) return { verdict: "same", score: 1 };
  if (left.level.length > 0 && right.level.length > 0) return { verdict: "different", score };
  return { verdict: "possible", score };
}

/** True when both names share a normalized company key (case and legal suffix ignored). */
export function sameCompany(a: string, b: string): boolean {
  const left = normalizeCompany(a);
  const right = normalizeCompany(b);
  return left.length > 0 && left === right;
}

/** "Acme Corp <jobs@acme.com>" -> { name: "Acme Corp", address: "jobs@acme.com" } */
export function parseAddress(raw: string | null | undefined): { name: string | null; address: string | null } {
  if (!raw) return { name: null, address: null };
  const m = raw.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1]?.trim() || null, address: m[2]!.trim().toLowerCase() };
  const addr = raw.trim().toLowerCase();
  return { name: null, address: addr.includes("@") ? addr : null };
}

export function domainOf(address: string | null | undefined): string | null {
  const at = address?.lastIndexOf("@") ?? -1;
  return at >= 0 ? address!.slice(at + 1).toLowerCase() : null;
}

/** Title-cases a slug-ish company name, e.g. "capitalone" stays, "acme-robotics" -> "Acme Robotics". */
export function prettyCompany(raw: string): string {
  return raw
    .replace(/[-_]+/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w[0]!.toUpperCase() + w.slice(1)))
    .join(" ");
}
