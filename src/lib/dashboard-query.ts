import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { applications, atsChecks, events, jobClaims, jobOutcomes, resumes } from "@/db/schema";
import { BOARD_STAGES, CLOSED_STAGES, STAGE_LABELS, type Board, type BoardCard } from "./board-shared";
import { safeHttpUrl } from "./board";
import { loadCaps, meetsBar } from "./claims";
import {
  PAGE_SIZE,
  duplicateWarnings,
  funnel,
  idleClass,
  type CapItem,
  type DashDetail,
  type DashFilters,
  type DashRow,
  type DashboardData,
  type DupeRow,
  type FunnelReach,
  type StaleItem,
  type UpcomingItem,
} from "./dashboard";
import { isStage, type Stage } from "./stages";
import { todayInChicago } from "./time";
import { getSettings, type Ctx } from "./tracker";
import { agentFrom, agentIdentitySql, agentLeaderboard, type AgentRow } from "./agents";
import { chicagoDay, isResponseEvent, type VelocityReport } from "./velocity";
import { normalizeJobUrl } from "./posting-key";

const AGENT = agentIdentitySql("cl.claimed_by", "cl.found_by", "a.source");
const DAY_MS = 86_400_000;

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: Array<Record<string, unknown>> }).rows;
  }
  return [];
}

function asDay(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function asIso(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function num(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

function bool(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === 1;
}

function urlKey(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return normalizeJobUrl(raw);
  } catch {
    return null;
  }
}

function like(q: string): string {
  return `%${q.replace(/[%_\\]/g, "\\$&")}%`;
}

function whereSql(ctx: Ctx, filters: DashFilters, opts: { stage: boolean; dates: boolean }) {
  const conds = [sql`a.user_id = ${ctx.userId}`, sql`a.archived = false`];
  if (filters.q) {
    const pattern = like(filters.q);
    conds.push(sql`(co.name ilike ${pattern} or a.title ilike ${pattern})`);
  }
  if (opts.stage && filters.stage && isStage(filters.stage)) conds.push(sql`a.stage = ${filters.stage}`);
  if (filters.applier) conds.push(sql`${sql.raw(AGENT)} = ${filters.applier}`);
  if (filters.source) conds.push(sql`a.source = ${filters.source}`);
  if (opts.dates && filters.from) conds.push(sql`(a.applied_at at time zone 'America/Chicago')::date >= ${filters.from}::date`);
  if (opts.dates && filters.to) conds.push(sql`(a.applied_at at time zone 'America/Chicago')::date <= ${filters.to}::date`);
  return sql.join(conds, sql` and `);
}

const FROM = sql`
  from applications a
  inner join companies co on co.id = a.company_id
  left join lateral (
    select e.actor, e.occurred_at
    from events e
    where e.user_id = a.user_id and e.application_id = a.id and e.kind = 'applied'
    order by e.occurred_at asc, e.created_at asc
    limit 1
  ) ev on true
  left join lateral (
    select c.id, c.claimed_by, c.found_by, c.resume_url, c.answers_url, c.closes_at, c.base_min, c.base_max, c.currency
    from job_claims c
    where c.user_id = a.user_id and c.application_id = a.id
    order by c.updated_at desc nulls last
    limit 1
  ) cl on true
`;

function orderSql(filters: DashFilters) {
  const col =
    filters.sort === "company"
      ? sql`lower(co.name)`
      : filters.sort === "title"
        ? sql`lower(a.title)`
        : filters.sort === "stage"
          ? sql`a.stage`
          : filters.sort === "idle"
            ? sql`a.last_activity_at`
            : filters.sort === "applier"
              ? sql.raw(AGENT)
              : sql`a.applied_at`;
  const dir = filters.dir === "asc" ? sql`asc` : sql`desc`;
  return sql`${col} ${dir} nulls last, a.id asc`;
}

function mapRow(row: Record<string, unknown>, now: Date): DashRow {
  const last = asIso(row.last_activity_at);
  const idleDays = last ? Math.max(0, Math.floor((now.getTime() - new Date(last).getTime()) / DAY_MS)) : 0;
  const applier = String(row.applier ?? "unassigned");
  return {
    id: String(row.id),
    company: String(row.company ?? ""),
    title: String(row.title ?? ""),
    stage: String(row.stage ?? ""),
    appliedOn: asDay(row.applied_on),
    applier,
    source: row.source == null ? null : String(row.source),
    url: safeHttpUrl(row.job_url == null ? null : String(row.job_url)),
    location: row.location == null ? null : String(row.location),
    priority: num(row.priority) || 2,
    idleDays,
    closesAt: asIso(row.closes_at),
    resumeUrl: safeHttpUrl(row.resume_url == null ? null : String(row.resume_url)),
    answersUrl: safeHttpUrl(row.answers_url == null ? null : String(row.answers_url)),
    meetsBar: meetsBar(row.base_min == null ? null : num(row.base_min), row.base_max == null ? null : num(row.base_max), row.currency == null ? null : String(row.currency), num(row.pay_bar)),
  };
}

const SELECT = sql`
  select a.id, co.name as company, a.title, a.stage, a.source, a.job_url, a.location, a.priority, a.last_activity_at,
    to_char((coalesce(a.applied_at, ev.occurred_at) at time zone 'America/Chicago')::date, 'YYYY-MM-DD') as applied_on,
    ${sql.raw(AGENT)} as applier,
    cl.closes_at, cl.resume_url, cl.answers_url, cl.base_min, cl.base_max, cl.currency
`;

async function listRows(ctx: Ctx, filters: DashFilters, limit: number, offset: number, payBarUsd: number): Promise<DashRow[]> {
  const result = await ctx.db.execute(sql`
    ${SELECT}, ${payBarUsd}::int as pay_bar
    ${FROM}
    where ${whereSql(ctx, filters, { stage: true, dates: true })}
    order by ${orderSql(filters)}
    limit ${limit} offset ${offset}
  `);
  return rowsOf(result).map((row) => mapRow(row, ctx.now()));
}

export async function getVelocity(ctx: Ctx): Promise<VelocityReport> {
  const applier = sql.raw(AGENT);
  const [applicationsResult, responsesResult] = await Promise.all([
    ctx.db.execute(sql`
      select to_char(day, 'YYYY-MM-DD') as day, applier, count(*)::int as count
      from (
        select (coalesce(a.applied_at, ev.occurred_at) at time zone 'America/Chicago')::date as day, ${applier} as applier
        ${FROM}
        where a.user_id = ${ctx.userId} and a.archived = false
          and (a.applied_at is not null or ev.occurred_at is not null)
      ) submissions
      group by day, applier
      order by day
    `),
    ctx.db.execute(sql`
      select to_char((e.occurred_at at time zone 'America/Chicago')::date, 'YYYY-MM-DD') as day,
        e.kind, e.data->>'stage_after' as stage_after
      from events e
      inner join applications a on a.id = e.application_id and a.user_id = e.user_id
      where e.user_id = ${ctx.userId} and a.archived = false
        and (
          e.data->>'stage_after' in ('assessment', 'interviewing', 'rejected')
          or e.kind = 'rejection'
        )
    `),
  ]);
  const responses = new Map<string, number>();
  for (const row of rowsOf(responsesResult)) {
    if (!isResponseEvent({ kind: String(row.kind ?? ""), stageAfter: row.stage_after == null ? null : String(row.stage_after) })) continue;
    const day = asDay(row.day);
    if (day) responses.set(day, (responses.get(day) ?? 0) + 1);
  }
  return {
    today: todayInChicago(ctx.now()),
    applications: rowsOf(applicationsResult).map((row) => ({
      day: asDay(row.day) ?? "",
      applier: String(row.applier ?? "unassigned"),
      count: num(row.count),
    })),
    responses: [...responses.entries()].map(([day, count]) => ({ day, count })),
  };
}

async function getFunnel(ctx: Ctx, filters: DashFilters): Promise<DashboardData["funnel"]> {
  const result = await ctx.db.execute(sql`
    select a.stage,
      exists (
        select 1 from events e
        where e.application_id = a.id and e.user_id = a.user_id and e.kind in
          ('recruiter_reachout','screen_scheduled','assessment_invite','interview_invite','interview_scheduled','offer','rejection','reply_received')
      ) as responded,
      exists (
        select 1 from events e
        where e.application_id = a.id and e.user_id = a.user_id and (
          e.kind in ('assessment_invite','assessment_completed') or e.data->>'stage_after' = 'assessment'
        )
      ) as assessed,
      exists (
        select 1 from events e
        where e.application_id = a.id and e.user_id = a.user_id and (
          e.kind in ('interview_invite','interview_scheduled','interview_completed') or e.data->>'stage_after' = 'interviewing'
        )
      ) as interviewed,
      exists (
        select 1 from events e
        where e.application_id = a.id and e.user_id = a.user_id and (
          e.kind in ('offer','offer_accepted') or e.data->>'stage_after' = 'offer'
        )
      ) as offered
    ${FROM}
    where ${whereSql(ctx, { ...filters, stage: "" }, { stage: false, dates: true })}
      and a.stage <> 'saved'
      and (a.applied_at is not null or ev.occurred_at is not null)
  `);
  const reaches: FunnelReach[] = rowsOf(result).map((row) => {
    const stage = String(row.stage ?? "");
    return {
      response: bool(row.responded) || ["screening", "assessment", "interviewing", "offer", "accepted", "rejected"].includes(stage),
      assessment: bool(row.assessed) || ["assessment", "interviewing", "offer", "accepted"].includes(stage),
      interview: bool(row.interviewed) || ["interviewing", "offer", "accepted"].includes(stage),
      offer: bool(row.offered) || ["offer", "accepted"].includes(stage),
    };
  });
  return funnel(reaches);
}

async function getUpcoming(ctx: Ctx): Promise<UpcomingItem[]> {
  const now = ctx.now();
  const horizon = new Date(now.getTime() + 120 * DAY_MS);
  const result = await ctx.db.execute(sql`
    select * from (
      select a.id as application_id, co.name as company, a.title, 'closes' as kind, cl.closes_at as at, 'Application closes' as label
      from job_claims cl
      inner join applications a on a.id = cl.application_id and a.user_id = cl.user_id
      inner join companies co on co.id = a.company_id
      where cl.user_id = ${ctx.userId} and a.archived = false and cl.closes_at is not null
        and cl.closes_at <= ${horizon}
      union all
      select a.id, co.name, a.title,
        case
          when e.kind = 'assessment_invite' then 'assessment'
          when e.kind = 'screen_scheduled' then 'screen'
          else 'interview'
        end,
        coalesce(nullif(e.data->>'deadline_at', '')::timestamptz, nullif(e.data->>'scheduled_at', '')::timestamptz),
        case
          when e.kind = 'assessment_invite' then 'Assessment due'
          when e.kind = 'screen_scheduled' then 'Screen'
          else 'Interview'
        end
      from events e
      inner join applications a on a.id = e.application_id and a.user_id = e.user_id
      inner join companies co on co.id = a.company_id
      where e.user_id = ${ctx.userId} and a.archived = false
        and coalesce(e.data->>'canceled', '') not in ('true', 't')
        and e.kind in ('assessment_invite', 'interview_scheduled', 'screen_scheduled')
        and coalesce(nullif(e.data->>'deadline_at', ''), nullif(e.data->>'scheduled_at', '')) is not null
    ) upcoming
    where at is not null and at <= ${horizon} and at >= ${new Date(now.getTime() - 2 * DAY_MS)}
    order by at asc
    limit 12
  `);
  return rowsOf(result).flatMap((row) => {
    const at = asIso(row.at);
    if (!at) return [];
    const when = new Date(at);
    const kind = String(row.kind ?? "interview");
    const item: UpcomingItem = {
      applicationId: String(row.application_id),
      company: String(row.company ?? ""),
      title: String(row.title ?? ""),
      kind: kind === "closes" || kind === "assessment" || kind === "screen" ? kind : "interview",
      at,
      day: chicagoDay(when),
      label: String(row.label ?? "Upcoming"),
      overdue: when.getTime() < now.getTime(),
    };
    return [item];
  });
}

async function getStale(ctx: Ctx, filters: DashFilters): Promise<StaleItem[]> {
  const settings = await getSettings(ctx);
  const result = await ctx.db.execute(sql`
    select a.id, co.name as company, a.title, a.stage, a.priority,
      coalesce((select max(v) from (values (a.last_inbound_at), (a.last_outbound_at), (a.applied_at)) as touches(v)), a.created_at) as last_touch,
      exists (
        select 1 from events e where e.application_id = a.id and e.user_id = a.user_id
          and e.kind in ('recruiter_reachout','screen_scheduled','interview_invite','interview_scheduled','assessment_invite','reply_received')
      ) as replied,
      exists (
        select 1 from application_contacts ac
        inner join contacts c on c.id = ac.contact_id
        where ac.application_id = a.id and c.email is not null
      ) as has_contact,
      exists (
        select 1 from follow_ups f where f.application_id = a.id and f.user_id = a.user_id and f.status = 'open'
      ) as has_follow_up
    ${FROM}
    where ${whereSql(ctx, filters, { stage: true, dates: true })}
      and a.stage in ('applied','screening','assessment','interviewing','offer')
  `);
  const now = ctx.now();
  const items: StaleItem[] = [];
  for (const row of rowsOf(result)) {
    const touch = asIso(row.last_touch);
    const idleDays = touch ? Math.max(0, Math.floor((now.getTime() - new Date(touch).getTime()) / DAY_MS)) : 0;
    const kind = idleClass({
      stage: String(row.stage ?? ""),
      idleDays,
      ghostAfterDays: settings.ghostAfterDays,
      followUpAfterDays: settings.followUpAfterDays,
      replied: bool(row.replied),
      hasContact: bool(row.has_contact),
      priority: num(row.priority) || 2,
      hasOpenFollowUp: bool(row.has_follow_up),
    });
    if (!kind) continue;
    items.push({ id: String(row.id), company: String(row.company ?? ""), title: String(row.title ?? ""), stage: String(row.stage ?? ""), idleDays, kind });
  }
  return items.sort((a, b) => b.idleDays - a.idleDays).slice(0, 20);
}

async function getCaps(ctx: Ctx, envCaps: Record<string, number>): Promise<CapItem[]> {
  const [caps, counts] = await Promise.all([
    loadCaps(ctx, envCaps),
    ctx.db.execute(sql`
      select company_key, count(*)::int as used
      from job_claims
      where user_id = ${ctx.userId} and status in ('claimed','in_progress','submitted')
      group by company_key
    `),
  ]);
  const used = new Map(rowsOf(counts).map((row) => [String(row.company_key), num(row.used)]));
  return Object.entries(caps)
    .map(([companyKey, limit]) => ({ companyKey, used: used.get(companyKey) ?? 0, limit }))
    .sort((a, b) => b.used / b.limit - a.used / a.limit || a.companyKey.localeCompare(b.companyKey));
}

async function getDupes(ctx: Ctx) {
  const result = await ctx.db.execute(sql`
    select a.id, co.name as company, a.title, a.job_url
    from applications a
    inner join companies co on co.id = a.company_id
    where a.user_id = ${ctx.userId} and a.archived = false
  `);
  const rows: DupeRow[] = rowsOf(result).map((row) => ({
    id: String(row.id),
    company: String(row.company ?? ""),
    title: String(row.title ?? ""),
    urlKey: urlKey(row.job_url == null ? null : String(row.job_url)),
  }));
  return duplicateWarnings(rows).slice(0, 20);
}

async function getDetail(ctx: Ctx, id: string): Promise<DashDetail | null> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const result = await ctx.db.execute(sql`
    ${SELECT}, 0::int as pay_bar
    ${FROM}
    where a.user_id = ${ctx.userId} and a.id = ${id}
    limit 1
  `);
  const row = rowsOf(result)[0];
  if (!row) return null;
  const [timeline, claim, ats] = await Promise.all([
    ctx.db.select().from(events).where(and(eq(events.userId, ctx.userId), eq(events.applicationId, id))).orderBy(asc(events.occurredAt), asc(events.createdAt)),
    ctx.db.select().from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.applicationId, id))).orderBy(desc(jobClaims.updatedAt)).limit(1),
    ctx.db.select().from(atsChecks).where(and(eq(atsChecks.userId, ctx.userId), eq(atsChecks.applicationId, id))).orderBy(desc(atsChecks.createdAt)).limit(1),
  ]);
  const outcomes = claim[0] ? await ctx.db.select().from(jobOutcomes).where(and(eq(jobOutcomes.userId, ctx.userId), eq(jobOutcomes.claimId, claim[0].id))).orderBy(desc(jobOutcomes.createdAt)) : [];
  const notes = await ctx.db.select({ notes: applications.notes, appliedAt: applications.appliedAt }).from(applications).where(and(eq(applications.userId, ctx.userId), eq(applications.id, id)));
  const summary = ats[0]?.summary as { pages?: number; score?: number; keywords?: { score?: number }; layout?: { pass?: boolean }; fixes?: string[] } | null;
  const preview = ats[0]?.preview?.length ? `/api/ats-preview/${ats[0].previewToken}` : null;
  return {
    id,
    company: String(row.company ?? ""),
    title: String(row.title ?? ""),
    stage: String(row.stage ?? ""),
    notes: notes[0]?.notes ?? null,
    appliedOn: asDay(row.applied_on) ?? (notes[0]?.appliedAt ? chicagoDay(notes[0].appliedAt) : null),
    source: row.source == null ? null : String(row.source),
    applier: String(row.applier ?? "manual/other"),
    url: safeHttpUrl(row.job_url == null ? null : String(row.job_url)),
    resumeUrl: safeHttpUrl(claim[0]?.resumeUrl ?? (row.resume_url == null ? null : String(row.resume_url))),
    answersUrl: safeHttpUrl(claim[0]?.answersUrl ?? (row.answers_url == null ? null : String(row.answers_url))),
    timeline: timeline.map((e) => ({ id: e.id, kind: e.kind, at: e.occurredAt.toISOString(), summary: e.summary, by: e.actor })),
    outcomes: outcomes.map((o) => ({ kind: o.kind, on: o.occurredOn, notes: o.notes })),
    ats: ats[0]
      ? {
          pages: typeof summary?.pages === "number" ? summary.pages : null,
          score: typeof summary?.score === "number" ? summary.score : null,
          keywordScore: typeof summary?.keywords?.score === "number" ? summary.keywords.score : null,
          layoutPass: typeof summary?.layout?.pass === "boolean" ? summary.layout.pass : null,
          fixes: Array.isArray(summary?.fixes) ? summary.fixes.slice(0, 6) : [],
          previewUrl: preview,
        }
      : null,
  };
}

function formatWhen(d: Date, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" }).format(d);
}

async function buildBoard(ctx: Ctx, rows: DashRow[], tz: string): Promise<Board> {
  const ids = rows.map((r) => r.id);
  const evs = ids.length
    ? await ctx.db
        .select()
        .from(events)
        .where(and(eq(events.userId, ctx.userId), inArray(events.applicationId, ids)))
        .orderBy(desc(events.occurredAt), desc(events.createdAt))
    : [];
  const byApp = new Map<string, typeof evs>();
  for (const e of evs) {
    const list = byApp.get(e.applicationId) ?? [];
    if (list.length < 4) list.push(e);
    byApp.set(e.applicationId, list);
  }
  const resumeRows = ids.length
    ? await ctx.db
        .select({ id: resumes.id, applicationId: resumes.applicationId, score: resumes.score, createdAt: resumes.createdAt })
        .from(resumes)
        .where(and(eq(resumes.userId, ctx.userId), inArray(resumes.applicationId, ids)))
        .orderBy(desc(resumes.createdAt), desc(resumes.id))
    : [];
  const resumeByApp = new Map<string, { id: string; score: number }>();
  for (const resume of resumeRows) {
    if (resume.applicationId && !resumeByApp.has(resume.applicationId)) resumeByApp.set(resume.applicationId, { id: resume.id, score: resume.score });
  }
  const cards = new Map<Stage, BoardCard[]>();
  for (const row of rows) {
    if (!isStage(row.stage)) continue;
    const card: BoardCard = {
      id: row.id,
      company: row.company,
      title: row.title,
      stage: row.stage,
      priority: row.priority,
      daysSinceActivity: row.idleDays,
      jobUrl: row.url,
      location: row.location,
      next: row.closesAt ? { kind: "deadline", label: "Closes", at: row.closesAt, when: formatWhen(new Date(row.closesAt), tz), overdue: new Date(row.closesAt).getTime() < ctx.now().getTime() } : null,
      resume: resumeByApp.get(row.id) ?? null,
      timeline: (byApp.get(row.id) ?? []).map((e) => ({ id: e.id, kind: e.kind, at: e.occurredAt.toISOString(), when: formatWhen(e.occurredAt, tz), summary: e.summary ? e.summary.slice(0, 160) : null, by: e.actor })),
    };
    cards.set(row.stage, [...(cards.get(row.stage) ?? []), card]);
  }
  const column = (stage: Stage, closed: boolean) => {
    const list = cards.get(stage) ?? [];
    return { stage, label: STAGE_LABELS[stage], closed, count: list.length, cards: list };
  };
  const columns = [...BOARD_STAGES.map((s) => column(s, false)), ...CLOSED_STAGES.map((s) => column(s, true))];
  return {
    columns,
    openCount: columns.filter((c) => !c.closed && c.stage !== "accepted").reduce((n, c) => n + c.count, 0),
    closedCount: columns.filter((c) => c.closed).reduce((n, c) => n + c.count, 0),
    timezone: tz,
  };
}

export async function listAgentThroughput(ctx: Ctx, opts: { since?: string | null; until?: string | null; staleMs?: number }): Promise<AgentRow[]> {
  const dayOf = (raw?: string | null) => {
    if (!raw) return null;
    const day = raw.slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  };
  const staleMs = opts.staleMs ?? 12 * 3_600_000;
  const [subs, claims] = await Promise.all([
    ctx.db.execute(sql`
      select to_char((coalesce(a.applied_at, ev.occurred_at) at time zone 'America/Chicago')::date, 'YYYY-MM-DD') as day,
        ${sql.raw(AGENT)} as agent,
        (
          a.stage in ('assessment','interviewing','offer','accepted','rejected')
          or exists (
            select 1 from events e
            where e.application_id = a.id and e.user_id = a.user_id and (
              e.kind in ('assessment_invite','assessment_completed','interview_invite','interview_scheduled','interview_completed','offer','offer_accepted','rejection')
              or e.data->>'stage_after' in ('assessment','interviewing','offer','rejected')
            )
          )
        ) as responded,
        (
          a.stage in ('interviewing','offer','accepted')
          or exists (
            select 1 from events e
            where e.application_id = a.id and e.user_id = a.user_id and (
              e.kind in ('interview_invite','interview_scheduled','interview_completed','offer','offer_accepted')
              or e.data->>'stage_after' in ('interviewing','offer')
            )
          )
        ) as interviewed
      ${FROM}
      where a.user_id = ${ctx.userId} and a.archived = false and a.stage <> 'saved'
        and (a.applied_at is not null or ev.occurred_at is not null)
    `),
    ctx.db.execute(sql`
      select claimed_by, found_by, source, updated_at
      from job_claims
      where user_id = ${ctx.userId} and status in ('claimed','in_progress')
    `),
  ]);
  const now = ctx.now().getTime();
  return agentLeaderboard({
    today: todayInChicago(ctx.now()),
    since: dayOf(opts.since),
    until: dayOf(opts.until),
    submissions: rowsOf(subs).flatMap((row) => {
      const day = asDay(row.day);
      if (!day) return [];
      return [{ agent: String(row.agent ?? "unassigned"), day, responded: bool(row.responded), interviewed: bool(row.interviewed) }];
    }),
    claims: rowsOf(claims).map((row) => {
      const updated = asIso(row.updated_at);
      const age = updated ? now - new Date(updated).getTime() : 0;
      return { agent: agentFrom({ claimedBy: row.claimed_by == null ? null : String(row.claimed_by), foundBy: row.found_by == null ? null : String(row.found_by), source: row.source == null ? null : String(row.source) }), open: true, stale: staleMs > 0 && age >= staleMs };
    }),
  });
}

export async function getDashboard(ctx: Ctx, filters: DashFilters, opts: { payBarUsd: number; envCaps: Record<string, number>; staleMs?: number }): Promise<DashboardData> {
  const settings = await getSettings(ctx);
  const offset = (filters.page - 1) * PAGE_SIZE;
  const [countResult, rows, velocity, funnelResult, upcoming, stale, caps, dupes, detail, sourcesResult, boardRows, agents] = await Promise.all([
    ctx.db.execute(sql`select count(*)::int as n ${FROM} where ${whereSql(ctx, filters, { stage: true, dates: true })}`),
    listRows(ctx, filters, PAGE_SIZE, offset, opts.payBarUsd),
    getVelocity(ctx),
    getFunnel(ctx, filters),
    getUpcoming(ctx),
    getStale(ctx, filters),
    getCaps(ctx, opts.envCaps),
    getDupes(ctx),
    filters.id ? getDetail(ctx, filters.id) : Promise.resolve(null),
    ctx.db.execute(sql`select distinct source from applications where user_id = ${ctx.userId} and source is not null and archived = false order by source limit 40`),
    filters.view === "board" ? listRows(ctx, filters, 300, 0, opts.payBarUsd) : Promise.resolve([] as DashRow[]),
    listAgentThroughput(ctx, { staleMs: opts.staleMs }),
  ]);
  const total = num(rowsOf(countResult)[0]?.n);
  return {
    filters,
    total,
    rows,
    board: filters.view === "board" ? await buildBoard(ctx, boardRows, settings.timezone) : null,
    velocity,
    funnel: funnelResult,
    upcoming,
    stale,
    caps,
    dupes,
    detail,
    payBarUsd: opts.payBarUsd,
    sources: rowsOf(sourcesResult).map((row) => String(row.source ?? "")).filter(Boolean),
    agents,
  };
}

export async function dashboardCsv(ctx: Ctx, filters: DashFilters): Promise<string> {
  const rows = await listRows(ctx, { ...filters, page: 1 }, 2000, 0, 0);
  const header = ["id", "company", "title", "stage", "applied_on", "applier", "source", "url", "location", "idle_days"];
  const cell = (value: string | number | null) => {
    const s = value == null ? "" : String(value);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.join(",")];
  for (const row of rows) lines.push([row.id, row.company, row.title, row.stage, row.appliedOn, row.applier, row.source, row.url, row.location, row.idleDays].map(cell).join(","));
  return lines.join("\n");
}
