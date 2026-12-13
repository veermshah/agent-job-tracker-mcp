import { ToolError } from "./tracker";

const TRACKING = new Set([
  "gclid",
  "fbclid",
  "gbraid",
  "wbraid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "yclid",
  "msclkid",
  "twclid",
  "ttclid",
  "_ga",
  "_gl",
  "gh_src",
  "lever-source",
  "li_fat_id",
  "trk",
  "tracking",
  "trackingid",
  "ref",
  "ref_src",
  "si",
]);

/** Canonical https URL: no hash, no www, no tracking params, stable query order. */
export function normalizeJobUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new ToolError("invalid_job", "That posting URL is not a valid URL.");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolError("invalid_job", "Posting URLs must be http or https.");
  u.protocol = "https:";
  u.hash = "";
  u.username = "";
  u.password = "";
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  u.hostname = host;
  const keep = [...u.searchParams.entries()].filter(([k]) => {
    const key = k.toLowerCase();
    return !key.startsWith("utm_") && !TRACKING.has(key);
  });
  keep.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  u.search = "";
  for (const [k, v] of keep) u.searchParams.append(k, v);
  if (u.pathname.length > 1) u.pathname = u.pathname.replace(/\/+$/, "");
  return u.toString();
}

/** Both ids are present and they are not the same posting. A missing id is not a conflict. */
export function reqIdsConflict(a?: string | null, b?: string | null): boolean {
  const left = normalizePostingId(a);
  const right = normalizePostingId(b);
  return !!left && !!right && left !== right;
}

export function normalizePostingId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  return s || null;
}

/** Prefer a posting id. Otherwise the normalized URL. At least one is required. */
export function postingKeyOf(url?: string | null, postingId?: string | null): { postingKey: string; urlKey: string | null; postingIdKey: string | null } {
  const postingIdKey = normalizePostingId(postingId ?? undefined);
  const urlKey = url?.trim() ? normalizeJobUrl(url) : null;
  if (!postingIdKey && !urlKey) throw new ToolError("invalid_job", "Pass a posting URL or a posting id.");
  return { postingKey: postingIdKey ? `id:${postingIdKey}` : `url:${urlKey}`, urlKey, postingIdKey };
}
