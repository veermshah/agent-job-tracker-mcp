import { compareTitles, sameCompany } from "@/lib/normalize";
import { normalizeJobUrl, reqIdsConflict } from "@/lib/posting-key";

export function safeJobUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return normalizeJobUrl(url);
  } catch {
    return null;
  }
}

/**
 * Same role when the tracker's normalized URL matches, or compareTitles says
 * "same". Different posting ids stay distinct even when the titles are close.
 * A shared URL still wins, because it is the same posting.
 */
export function isSamePosting(
  a: { url?: string | null; company: string; title: string; externalId?: string | null },
  b: { url?: string | null; company: string; title: string; externalId?: string | null },
): boolean {
  const ua = safeJobUrl(a.url);
  const ub = safeJobUrl(b.url);
  if (ua && ub && ua === ub) return true;
  if (reqIdsConflict(a.externalId, b.externalId)) return false;
  if (!sameCompany(a.company, b.company)) return false;
  return compareTitles(a.title, b.title).verdict === "same";
}
