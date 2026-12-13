/**
 * Checks whether a job posting is still up using the public, unauthenticated job-board APIs of Greenhouse, Lever and
 * Ashby. Only these fixed hosts are ever contacted, built from parts parsed out of the job URL.
 */
export type PostingRef = { ats: "greenhouse" | "lever" | "ashby"; board: string; jobId: string };

const SAFE = /^[A-Za-z0-9_.-]{1,80}$/;

export function parseJobUrl(url: string | null | undefined): PostingRef | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  const host = u.hostname.toLowerCase();
  let ref: PostingRef | null = null;
  if (/(^|\.)greenhouse\.io$/.test(host)) {
    const gh = u.searchParams.get("gh_jid");
    const i = parts.indexOf("jobs");
    if (i > 0 && parts[i + 1]) ref = { ats: "greenhouse", board: parts[i - 1]!, jobId: parts[i + 1]! };
    else if (u.searchParams.get("for") && gh) ref = { ats: "greenhouse", board: u.searchParams.get("for")!, jobId: gh };
  } else if (host === "jobs.lever.co" && parts.length >= 2) {
    ref = { ats: "lever", board: parts[0]!, jobId: parts[1]! };
  } else if (host === "jobs.ashbyhq.com" && parts.length >= 2) {
    ref = { ats: "ashby", board: parts[0]!, jobId: parts[1]! };
  }
  if (!ref || !SAFE.test(ref.board) || !SAFE.test(ref.jobId)) return null;
  return ref;
}

export type PostingCheck = { status: "live" | "closed" | "unknown"; ats: string | null; title?: string; location?: string; updated_at?: string; reason?: string };

export async function checkPosting(url: string | null | undefined, fetchImpl: typeof fetch = fetch): Promise<PostingCheck> {
  const ref = parseJobUrl(url);
  if (!ref) return { status: "unknown", ats: null, reason: "Only Greenhouse, Lever and Ashby posting links can be checked." };
  const b = encodeURIComponent(ref.board);
  const j = encodeURIComponent(ref.jobId);
  const endpoint =
    ref.ats === "greenhouse"
      ? `https://boards-api.greenhouse.io/v1/boards/${b}/jobs/${j}`
      : ref.ats === "lever"
        ? `https://api.lever.co/v0/postings/${b}/${j}`
        : `https://api.ashbyhq.com/posting-api/job-board/${b}`;
  let res: Response;
  try {
    res = await fetchImpl(endpoint, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  } catch {
    return { status: "unknown", ats: ref.ats, reason: "The job board did not answer." };
  }
  if (res.status === 404) return { status: "closed", ats: ref.ats, reason: "The posting is no longer on the company's job board." };
  if (!res.ok) return { status: "unknown", ats: ref.ats, reason: `Job board returned ${res.status}.` };
  const body = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!body) return { status: "unknown", ats: ref.ats, reason: "Unreadable response." };
  if (ref.ats === "greenhouse") return { status: "live", ats: ref.ats, title: body.title, location: body.location?.name, updated_at: body.updated_at };
  if (ref.ats === "lever") return { status: "live", ats: ref.ats, title: body.text, location: body.categories?.location };
  const jobs = (body.jobs ?? []) as Array<Record<string, any>>;
  const hit = jobs.find((x) => x.id === ref.jobId || String(x.jobUrl ?? "").includes(ref.jobId));
  return hit ? { status: "live", ats: ref.ats, title: hit.title, location: hit.location, updated_at: hit.publishedAt } : { status: "closed", ats: ref.ats, reason: "The posting is no longer on the company's job board." };
}
