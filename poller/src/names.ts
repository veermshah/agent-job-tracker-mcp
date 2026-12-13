import { normalizeCompany } from "@/lib/normalize";

const GENERIC = new Set(["lab", "labs", "hq", "app", "health", "robotics", "security", "financial", "finance", "software", "systems", "global", "digital", "data", "ai", "io"]);

/**
 * True when the ATS's own company name is the company we asked about.
 * A shared first token is not enough: "apollo" does not verify "apollo graphql".
 */
export function namesMatch(expected: string, actual: string): boolean {
  const a = normalizeCompany(expected).split(" ").filter(Boolean);
  const b = normalizeCompany(actual).split(" ").filter(Boolean);
  if (!a.length || !b.length) return false;
  if (a.join(" ") === b.join(" ")) return true;
  if (a[0] !== b[0]) return false;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  if (!long.join(" ").startsWith(short.join(" "))) return false;
  const extra = long.slice(short.length);
  if (!extra.length) return true;
  if (short.length === 1 && extra.some((token) => !GENERIC.has(token) && token.length > 2)) return false;
  return extra.every((token) => GENERIC.has(token) || token.length <= 2);
}

export function domainOfWebsite(website: string | null | undefined): string | null {
  if (!website) return null;
  try {
    const withProto = /^https?:\/\//i.test(website) ? website : `https://${website}`;
    return new URL(withProto).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return null;
  }
}
