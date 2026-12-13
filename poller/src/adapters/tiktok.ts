import type { PoliteFetcher } from "../http";
import type { FetchedJob } from "../types";

/**
 * TikTok's careers site (lifeattiktok.com) searches through POST api.lifeattiktok.com/api/v1/public/supplier/search/
 * job/posts with one header, `website-path: tiktok`, and no auth. A non-zero `code` is a refusal even on HTTP 200.
 * Postings link to lifeattiktok.com/search/{id}, the same form the GitHub lists use.
 */
export const TIKTOK_API = "https://api.lifeattiktok.com/api/v1/public/supplier/search/job/posts";
export const TIKTOK_PAGE = 500;
export const TIKTOK_PAGES = 4;

type City = { name?: string; en_name?: string; parent?: City | null };
type Post = {
  id?: string | number;
  title?: string;
  city_info?: City | null;
  city_list?: City[];
  publish_time?: number | string;
  create_time?: number | string;
  update_time?: number | string;
  description?: string;
  requirement?: string;
  job_post_info?: { min_salary?: number | string | null; max_salary?: number | string | null; currency?: unknown } | null;
  recruit_type?: { name?: string; en_name?: string; parent?: { name?: string; en_name?: string } | null } | null;
};

/** TikTok's time fields have come back as epoch seconds, epoch milliseconds or numeric strings. */
export function tiktokTime(p: Post): number | null {
  for (const v of [p.publish_time, p.create_time, p.update_time]) {
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  }
  return null;
}

/**
 * job_post_info carries min_salary, max_salary and currency. Only US-dollar figures that look annual are kept: other
 * markets post monthly pay, and the tracker's pay bar is a US annual base.
 */
export function tiktokPay(p: Post): { min: number | null; max: number | null; currency: string | null } {
  const info = p.job_post_info;
  const cur = typeof info?.currency === "string" ? info.currency.toUpperCase() : null;
  const num = (v: unknown) => {
    const n = typeof v === "string" ? Number(v.replace(/[,$\s]/g, "")) : v;
    return typeof n === "number" && Number.isFinite(n) && n >= 20_000 && n <= 2_000_000 ? n : null;
  };
  const min = num(info?.min_salary);
  const max = num(info?.max_salary);
  if (cur !== "USD" || (min == null && max == null)) return { min: null, max: null, currency: null };
  return { min, max, currency: "USD" };
}

function place(c: City | null | undefined): string | null {
  if (!c) return null;
  const names: string[] = [];
  for (let at: City | null | undefined = c, depth = 0; at && depth < 4; at = at.parent, depth += 1) {
    const n = at.en_name || at.name;
    if (n) names.push(n);
  }
  return names.length ? names.join(", ") : null;
}

export async function fetchTiktok(_slug: string, http: PoliteFetcher): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  const jobs: FetchedJob[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < TIKTOK_PAGES; page += 1) {
    const res = await http.request(TIKTOK_API, {
      method: "POST",
      headers: { "content-type": "application/json", "website-path": "tiktok" },
      body: JSON.stringify({ keyword: "", limit: TIKTOK_PAGE, offset: page * TIKTOK_PAGE, job_category_id_list: [], location_code_list: [], subject_id_list: [], recruitment_id_list: [], tag_id_list: [] }),
    });
    if (!res.ok) throw new Error(`tiktok_${res.status}`);
    const body = (await res.json()) as { code?: number; data?: { job_post_list?: Post[]; count?: number } };
    if (body.code) throw new Error("tiktok_403");
    const rows = body.data?.job_post_list;
    if (!Array.isArray(rows)) throw new Error("tiktok_502");
    for (const p of rows) {
      const id = p.id != null ? String(p.id) : null;
      if (!id || !p.title || seen.has(id)) continue;
      seen.add(id);
      const location = p.city_list?.length ? p.city_list.map(place).filter(Boolean).join("; ") : place(p.city_info);
      const kind = `${p.recruit_type?.en_name ?? p.recruit_type?.name ?? ""} ${p.recruit_type?.parent?.en_name ?? p.recruit_type?.parent?.name ?? ""}`;
      const pay = tiktokPay(p);
      jobs.push({
        company: "TikTok",
        title: p.title,
        url: `https://lifeattiktok.com/search/${id}`,
        location: location || null,
        remote: null,
        postedAt: tiktokTime(p),
        externalId: id,
        descriptionText: `${p.description ?? ""}\n${p.requirement ?? ""}`,
        payMin: pay.min,
        payMax: pay.max,
        currency: pay.currency,
        experience: /intern/i.test(kind) ? "intern" : /campus|graduate/i.test(kind) ? "entry" : null,
      });
    }
    if (rows.length < TIKTOK_PAGE || (body.data?.count != null && (page + 1) * TIKTOK_PAGE >= body.data.count)) break;
  }
  return { companyName: "TikTok", jobs };
}
