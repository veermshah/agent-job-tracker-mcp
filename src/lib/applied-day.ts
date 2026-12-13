import { sql } from "drizzle-orm";
import { safeHttpUrl } from "./board";
import { agentIdentitySql } from "./agents";
import { addDays, chicagoDay } from "./velocity";
import type { Ctx } from "./tracker";

/**
 * Applications submitted on one America/Chicago day, with the agent that applied and the resume it stored through
 * ats_check. A submission is the same thing the dashboard and velocity chart count: applied_at, else the first applied
 * event. Bot claims marked submitted that no application matched yet count too, dated by their submitted update. The
 * resume is the newest one stored for the application or its claim, a PDF first.
 */
export type AppliedRow = {
  /** An application id, or a claim id for a bot submission not yet matched to an application. */
  id: string;
  kind: "application" | "claim";
  company: string;
  title: string;
  stage: string;
  appliedAt: string | null;
  agent: string;
  jobUrl: string | null;
  location: string | null;
  resume: { id: string; score: number; hasPdf: boolean; agent: string } | null;
  /**
   * What was sent when no resume was stored: "link" when the agent logged a resume_url (sent, never scored), "profile"
   * for Wellfound and Work at a Startup, which send the profile resume, else null.
   */
  unscored: { kind: "link"; url: string } | { kind: "profile" } | null;
};

const PROFILE_SITES = /wellfound|angel\.co|workatastartup|ycombinator/i;

export function unscoredResume(resumeUrl: string | null, via: string | null, url: string | null): AppliedRow["unscored"] {
  const link = safeHttpUrl(resumeUrl);
  if (link) return { kind: "link", url: link };
  if (PROFILE_SITES.test(`${via ?? ""} ${url ?? ""}`)) return { kind: "profile" };
  return null;
}

export type AppliedDay = {
  day: string;
  today: string;
  rows: AppliedRow[];
  byAgent: Array<{ agent: string; count: number }>;
  scored: number;
  averageScore: number | null;
  /** Submissions per day for the 14 days ending on `day`, oldest first, for the day strip. */
  recent: Array<{ day: string; count: number }>;
};

const AGENT = agentIdentitySql("cl.claimed_by", "cl.found_by", "a.source");
const CLAIM_AGENT = agentIdentitySql("c.claimed_by", "c.found_by", "c.source");

export function isDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: Array<Record<string, unknown>> }).rows;
  }
  return [];
}

function iso(value: unknown): string | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const str = (value: unknown) => (value == null ? null : String(value));
const truthy = (value: unknown) => value === true || value === "t" || value === "true" || value === 1;

export async function loadAppliedDay(ctx: Ctx, requested?: string | null): Promise<AppliedDay> {
  const today = chicagoDay(ctx.now());
  const day = requested && isDay(requested) && requested <= today ? requested : today;
  const from = addDays(day, -13);
  const subs = sql`
    with subs as (
      select 'application' as kind, a.id, co.name as company, a.title, a.stage, a.job_url as url, a.location,
        coalesce(a.applied_at, ev.occurred_at) as at, ${sql.raw(AGENT)} as agent, cl.id as claim_id, a.id as app_id,
        cl.resume_url, coalesce(cl.source, a.source) as via, coalesce(cl.url, a.job_url) as claim_url
      from applications a
      inner join companies co on co.id = a.company_id and co.user_id = a.user_id
      left join lateral (
        select e.occurred_at from events e
        where e.user_id = a.user_id and e.application_id = a.id and e.kind = 'applied'
        order by e.occurred_at asc, e.created_at asc
        limit 1
      ) ev on true
      left join lateral (
        select c.id, c.claimed_by, c.found_by, c.resume_url, c.source, c.url from job_claims c
        where c.user_id = a.user_id and c.application_id = a.id
        order by c.updated_at desc nulls last
        limit 1
      ) cl on true
      where a.user_id = ${ctx.userId} and a.archived = false and (a.applied_at is not null or ev.occurred_at is not null)
      union all
      select 'claim' as kind, c.id, c.company, c.role as title, 'applied' as stage, c.url, c.location,
        coalesce(log.at, c.updated_at) as at, ${sql.raw(CLAIM_AGENT)} as agent, c.id as claim_id, null as app_id,
        c.resume_url, c.source as via, c.url as claim_url
      from job_claims c
      left join lateral (
        select min(l.created_at) as at from activity_log l
        where l.user_id = c.user_id and l.tool = 'update_job' and l.action = 'submitted' and l.target_id = c.id
      ) log on true
      where c.user_id = ${ctx.userId} and c.status = 'submitted' and c.application_id is null
    )
  `;
  const local = sql`(s.at at time zone 'America/Chicago')::date`;
  const [listResult, countResult] = await Promise.all([
    ctx.db.execute(sql`
      ${subs}
      select s.kind, s.id, s.company, s.title, s.stage, s.url, s.location, s.at, s.agent, s.resume_url, s.via, s.claim_url,
        r.id as resume_id, r.score as resume_score, r.has_pdf as resume_pdf, r.agent as resume_agent
      from subs s
      left join lateral (
        select x.id, x.score, x.agent, (x.pdf is not null or x.blob_url is not null) as has_pdf from resumes x
        where x.user_id = ${ctx.userId}
          and ((s.app_id is not null and x.application_id = s.app_id) or (s.claim_id is not null and x.claim_id = s.claim_id))
        order by (x.pdf is not null or x.blob_url is not null) desc, x.created_at desc
        limit 1
      ) r on true
      where ${local} = ${day}::date
      order by s.at desc, s.id
      limit 500
    `),
    ctx.db.execute(sql`
      ${subs}
      select to_char(${local}, 'YYYY-MM-DD') as day, count(*)::int as count
      from subs s
      where ${local} between ${from}::date and ${day}::date
      group by 1
    `),
  ]);
  const rows: AppliedRow[] = rowsOf(listResult).map((r) => ({
    id: String(r.id),
    kind: r.kind === "claim" ? "claim" : "application",
    company: String(r.company ?? ""),
    title: String(r.title ?? ""),
    stage: String(r.stage ?? ""),
    appliedAt: iso(r.at),
    agent: String(r.agent ?? "unassigned"),
    jobUrl: safeHttpUrl(str(r.url)),
    location: str(r.location),
    unscored: r.resume_id == null ? unscoredResume(str(r.resume_url), str(r.via), str(r.claim_url)) : null,
    resume: r.resume_id == null ? null : { id: String(r.resume_id), score: Number(r.resume_score ?? 0), hasPdf: truthy(r.resume_pdf), agent: String(r.resume_agent ?? "") },
  }));
  const tally = new Map<string, number>();
  for (const row of rows) tally.set(row.agent, (tally.get(row.agent) ?? 0) + 1);
  const scores = rows.flatMap((r) => (r.resume ? [r.resume.score] : []));
  const counts = new Map(rowsOf(countResult).map((r) => [String(r.day), Number(r.count ?? 0)]));
  const recent = Array.from({ length: 14 }, (_, i) => addDays(from, i)).map((d) => ({ day: d, count: counts.get(d) ?? 0 }));
  return {
    day,
    today,
    rows,
    byAgent: [...tally.entries()].map(([agent, count]) => ({ agent, count })).sort((a, b) => b.count - a.count || a.agent.localeCompare(b.agent)),
    scored: scores.length,
    averageScore: scores.length ? Math.round(scores.reduce((n, s) => n + s, 0) / scores.length) : null,
    recent,
  };
}
