import { and, asc, desc, eq, gt, inArray, ne, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { applicationContacts, applications, companies, contacts, emails, events, followUps, jobClaims, resumes, settings, type OfferTerms, type Submission } from "@/db/schema";
import { agentFamily, familyLabel } from "./agents";
import { sourceKey } from "./sources";
import { analyzeJob } from "./keywords";
import { newId } from "./ids";
import { zonedToUtc } from "./when";
import { compareTitles, normalizeCompany, normalizeTitle, sameCompany, titleSimilarity } from "./normalize";
import { reqIdsConflict, normalizePostingId } from "./posting-key";
import { INBOUND_KINDS, OUTBOUND_KINDS, isStage, nextStage, type EventKind, type Stage } from "./stages";

export type Ctx = { db: Db; userId: string; now: () => Date; actor?: string | null };
export type Application = typeof applications.$inferSelect;
export type Company = typeof companies.$inferSelect;

export class ToolError extends Error {
  field?: string;
  hint?: string;
  constructor(code: string, message: string, opts?: { field?: string; hint?: string }) {
    super(message);
    this.name = "ToolError";
    this.code = code;
    this.field = opts?.field;
    this.hint = opts?.hint;
  }
  code: string;
}

function hintFor(code: string, field?: string): string {
  const named = field ? ` The bad field is ${field}.` : "";
  switch (code) {
    case "missing_fields":
    case "invalid_job":
    case "invalid_fact":
    case "invalid_section":
      return `Fix the named field and retry the same tool.${named} get_instructions lists the arguments.`;
    case "not_found":
      return "Call list_jobs (or check_job) to find the id, then retry.";
    case "not_holder":
      return "Call check_job to see who holds it, and do not apply.";
    case "private_contact":
      return "Remove the password, phone, or street address and retry.";
    case "gmail_off":
      return "Call ingest_mail with action ingest and the emails you already read.";
    case "possible_duplicate":
      return "Ask which job is which, then retry with the chosen id. Do not merge them yourself.";
    default:
      return `Retry after fixing the input.${named} get_instructions lists the tools.`;
  }
}

/** Compact error every tool returns: what went wrong, a stable code, and the next call. */
export function errorObject(err: unknown): { error: string; code: string; hint: string } {
  if (err instanceof ToolError) {
    const named = err.field && !err.message.includes(err.field) ? `${err.field}: ` : "";
    return { error: `${named}${err.message}`, code: err.code, hint: err.hint ?? hintFor(err.code, err.field) };
  }
  return { error: "Something went wrong. Writes are idempotent.", code: "internal_error", hint: "Retry the same call. get_instructions lists the tools." };
}

export async function getSettings(ctx: Ctx) {
  const [row] = await ctx.db.select().from(settings).where(eq(settings.userId, ctx.userId));
  return row ?? { userId: ctx.userId, timezone: "America/Chicago", followUpAfterDays: 7, ghostAfterDays: 30, signature: null, weeklyGoal: null, resumeText: null, pushAlertsEnabled: false, updatedAt: ctx.now() };
}

export async function updateSettings(
  ctx: Ctx,
  patch: { timezone?: string; followUpAfterDays?: number; ghostAfterDays?: number; signature?: string | null; weeklyGoal?: number | null; resumeText?: string | null; pushAlertsEnabled?: boolean },
) {
  if (patch.timezone) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: patch.timezone });
    } catch {
      throw new ToolError("invalid_timezone", `Unknown IANA time zone "${patch.timezone}". Use a name like America/Chicago.`);
    }
  }
  const current = await getSettings(ctx);
  const next = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)), userId: ctx.userId, updatedAt: ctx.now() };
  await ctx.db
    .insert(settings)
    .values(next)
    .onConflictDoUpdate({
      target: settings.userId,
      set: { timezone: next.timezone, followUpAfterDays: next.followUpAfterDays, ghostAfterDays: next.ghostAfterDays, signature: next.signature, weeklyGoal: next.weeklyGoal, resumeText: next.resumeText, pushAlertsEnabled: next.pushAlertsEnabled, updatedAt: next.updatedAt },
    });
  return next;
}

export async function ensureCompany(ctx: Ctx, name: string, domain?: string | null): Promise<Company> {
  const clean = name.trim();
  const normalized = normalizeCompany(clean) || clean.toLowerCase();
  const found = await ctx.db
    .select()
    .from(companies)
    .where(and(eq(companies.userId, ctx.userId), eq(companies.normalized, normalized)));
  if (found[0]) {
    if (domain && !found[0].domain) await ctx.db.update(companies).set({ domain }).where(eq(companies.id, found[0].id));
    return found[0];
  }
  await ctx.db
    .insert(companies)
    .values({ id: newId("co"), userId: ctx.userId, name: clean, normalized, domain: domain ?? null })
    .onConflictDoNothing();
  const [row] = await ctx.db
    .select()
    .from(companies)
    .where(and(eq(companies.userId, ctx.userId), eq(companies.normalized, normalized)));
  return row!;
}

export async function getApplication(ctx: Ctx, id: string): Promise<Application> {
  const [row] = await ctx.db
    .select()
    .from(applications)
    .where(and(eq(applications.id, id), eq(applications.userId, ctx.userId)));
  if (!row) throw new ToolError("not_found", `No application with id ${id}. Use list_jobs with a query to find the right id.`);
  return row;
}

type MatchInput = { companyId: string; title?: string | null; reqId?: string | null; jobUrl?: string | null };
export type MatchResult = { application: Application; by: "req_id" | "job_url" | "title" | "only_open"; score: number };

/** Placeholder title for an application created from an email that named no role. */
export const UNKNOWN_ROLE = "Unknown role";
export const isUnknownTitle = (t: string | null | undefined) => !t || !t.trim() || normalizeTitle(t) === normalizeTitle(UNKNOWN_ROLE);
export const CLOSED_STAGES = ["rejected", "withdrawn", "accepted"];
/** How close an email's role guess must be to an application's title to count as the same posting. */
export const EMAIL_TITLE_SCORE = 0.5;
const isOpen = (a: Application) => !CLOSED_STAGES.includes(a.stage);

/**
 * Finds the existing application this posting refers to, so the same job is never tracked twice.
 * A known title that matches no titled application is a different posting: it never falls back to "the only open
 * application". allowOnlyOpen only applies when the incoming title is unknown, or to applications still titled
 * "Unknown role".
 */
export type PossibleDuplicate = { id: string; title: string; score: number };

export async function matchApplication(
  ctx: Ctx,
  m: MatchInput,
  opts: { allowOnlyOpen?: boolean; minTitleScore?: number } = {},
): Promise<MatchResult | { ambiguous: Application[] } | { possible_duplicate: PossibleDuplicate[] } | null> {
  const rows = await ctx.db
    .select()
    .from(applications)
    .where(and(eq(applications.userId, ctx.userId), eq(applications.companyId, m.companyId), eq(applications.archived, false)));
  if (!rows.length) return null;
  if (m.reqId) {
    const want = normalizePostingId(m.reqId);
    const hit = rows.find((r) => r.reqId && normalizePostingId(r.reqId) === want);
    if (hit) return { application: hit, by: "req_id", score: 1 };
  }
  // A different req id is a different job, even when the title or URL is close.
  const eligible = rows.filter((r) => !reqIdsConflict(m.reqId, r.reqId));
  if (m.jobUrl) {
    const strip = (u: string) => u.replace(/[?#].*$/, "").replace(/\/$/, "").toLowerCase();
    const hit = eligible.find((r) => r.jobUrl && strip(r.jobUrl) === strip(m.jobUrl!));
    if (hit) return { application: hit, by: "job_url", score: 1 };
  }
  const knownTitle = !isUnknownTitle(m.title);
  let pool = eligible;
  if (knownTitle) {
    const titled = eligible.filter((r) => !isUnknownTitle(r.title));
    const scored = titled
      .map((r) => ({ r, ...compareTitles(r.title, m.title!) }))
      .sort((a, b) => Number(isOpen(b.r)) - Number(isOpen(a.r)) || b.r.createdAt.getTime() - a.r.createdAt.getTime());
    const same = scored.filter((x) => x.verdict === "same");
    if (same.length === 1) return { application: same[0]!.r, by: "title", score: 1 };
    if (same.length > 1) {
      const open = same.filter((x) => isOpen(x.r));
      if (open.length <= 1) return { application: (open[0] ?? same[0])!.r, by: "title", score: 1 };
      return { ambiguous: open.map((x) => x.r) };
    }
    const possible = scored.filter((x) => x.verdict === "possible");
    if (possible.length) return { possible_duplicate: possible.map((x) => ({ id: x.r.id, title: x.r.title, score: x.score })) };
    pool = eligible.filter((r) => isUnknownTitle(r.title));
    if (!pool.length) return null;
  }
  if (opts.allowOnlyOpen) {
    const open = pool.filter(isOpen);
    const candidates = open.length ? open : pool;
    if (candidates.length === 1) return { application: candidates[0]!, by: "only_open", score: 0.5 };
    return { ambiguous: candidates };
  }
  return null;
}

export type SaveApplicationInput = {
  id?: string;
  company?: string;
  companyDomain?: string | null;
  title?: string;
  location?: string | null;
  jobUrl?: string | null;
  reqId?: string | null;
  source?: string | null;
  stage?: Stage;
  appliedAt?: Date | null;
  priority?: number;
  salary?: string | null;
  notes?: string | null;
  archived?: boolean;
  deadlineAt?: Date | null;
  description?: string | null;
  tags?: string[];
  resumeVersion?: string | null;
  offer?: OfferTerms | null;
  submission?: Submission | null;
  fields?: Record<string, string>;
  closeReason?: string | null;
};

/**
 * Create-or-update. Re-saving the same posting (same company + req id, URL or similar title) updates it instead.
 * forceNew skips matching: a re-application after a rejection is a new cycle with its own record.
 */
export type SaveResult = {
  application: Application;
  created: boolean;
  matchedBy: string | null;
  stageChanged: boolean;
  possible_duplicate?: PossibleDuplicate[];
  previous?: Application | null;
};

export async function saveApplication(ctx: Ctx, input: SaveApplicationInput, opts: { forceNew?: boolean } = {}): Promise<SaveResult> {
  const now = ctx.now();
  let existing: Application | null = null;
  let matchedBy: string | null = null;
  let companyId: string | null = null;
  if (input.id) {
    existing = await getApplication(ctx, input.id);
    matchedBy = "id";
  }
  if (input.company) companyId = (await ensureCompany(ctx, input.company, input.companyDomain)).id;
  if (!existing) {
    if (!companyId || !input.title) throw new ToolError("missing_fields", "To create an application give company and title (or pass id to update one).");
    const m = opts.forceNew ? null : await matchApplication(ctx, { companyId, title: input.title, reqId: input.reqId, jobUrl: input.jobUrl });
    if (m && "possible_duplicate" in m) {
      return { application: null as unknown as Application, created: false, matchedBy: "possible_duplicate", stageChanged: false, possible_duplicate: m.possible_duplicate };
    }
    if (m && "application" in m) {
      existing = m.application;
      matchedBy = m.by;
    }
  }
  if (existing) {
    const patch: Partial<Application> = { updatedAt: now };
    if (companyId && companyId !== existing.companyId && input.id) patch.companyId = companyId;
    if (input.title && input.id) {
      patch.title = input.title;
      patch.titleNormalized = normalizeTitle(input.title);
    }
    for (const k of ["location", "jobUrl", "reqId", "source", "priority", "salary", "notes", "archived", "deadlineAt", "appliedAt", "resumeVersion", "closeReason"] as const) {
      if (input[k] !== undefined) (patch as Record<string, unknown>)[k] = input[k];
    }
    if (input.description !== undefined) {
      patch.description = input.description?.slice(0, 20_000) ?? null;
      patch.keywords = input.description ? analyzeJob(input.description).skills : [];
    }
    if (input.tags) patch.tags = [...new Set([...(existing.tags ?? []), ...input.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)])];
    if (input.submission !== undefined) patch.submission = input.submission ? { ...(existing.submission ?? {}), ...input.submission } : null;
    if (input.submission?.resume_version && input.resumeVersion === undefined) patch.resumeVersion = input.submission.resume_version;
    if (input.fields) patch.fields = { ...(existing.fields ?? {}), ...input.fields };
    if (input.offer !== undefined) patch.offer = input.offer ? { ...(existing.offer ?? {}), ...input.offer } : null;
    let stageChanged = false;
    if (input.stage && input.stage !== existing.stage) {
      patch.stage = input.stage;
      patch.stageChangedAt = now;
      patch.lastActivityAt = now;
      stageChanged = true;
      if (input.stage === "applied" && !existing.appliedAt && input.appliedAt === undefined) patch.appliedAt = now;
    }
    await ctx.db.update(applications).set(patch).where(eq(applications.id, existing.id));
    if (stageChanged) {
      await insertEvent(ctx, {
        applicationId: existing.id,
        kind: "note",
        occurredAt: now,
        source: "agent",
        summary: `Stage set to ${input.stage} (was ${existing.stage})`,
        data: { stage_before: existing.stage, stage_after: input.stage },
        dedupeKey: `stage:${existing.id}:${input.stage}:${now.getTime()}`,
      });
    }
    return { application: await getApplication(ctx, existing.id), created: false, matchedBy, stageChanged, previous: existing };
  }
  const stage = input.stage ?? "applied";
  const id = newId("app");
  const appliedAt = input.appliedAt !== undefined ? input.appliedAt : stage === "saved" ? null : now;
  await ctx.db.insert(applications).values({
    id,
    userId: ctx.userId,
    companyId: companyId!,
    title: input.title!,
    titleNormalized: normalizeTitle(input.title!),
    location: input.location ?? null,
    jobUrl: input.jobUrl ?? null,
    reqId: input.reqId ?? null,
    source: input.source ?? null,
    stage,
    stageChangedAt: now,
    appliedAt,
    lastActivityAt: appliedAt ?? now,
    lastOutboundAt: stage === "saved" ? null : appliedAt,
    priority: input.priority ?? 2,
    salary: input.salary ?? null,
    notes: input.notes ?? null,
    deadlineAt: input.deadlineAt ?? null,
    archived: input.archived ?? false,
    description: input.description?.slice(0, 20_000) ?? null,
    keywords: input.description ? analyzeJob(input.description).skills : [],
    tags: [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))],
    resumeVersion: input.resumeVersion ?? input.submission?.resume_version ?? null,
    offer: input.offer ?? null,
    submission: input.submission ?? null,
    fields: input.fields ?? {},
    createdAt: now,
    updatedAt: now,
  });
  await insertEvent(ctx, {
    applicationId: id,
    kind: stage === "saved" ? "saved" : "applied",
    occurredAt: appliedAt ?? now,
    source: "agent",
    summary: stage === "saved" ? "Saved to apply later" : "Applied",
    data: {},
    dedupeKey: `created:${id}`,
  });
  return { application: await getApplication(ctx, id), created: true, matchedBy: null, stageChanged: true };
}

type EventInsert = {
  applicationId: string;
  kind: EventKind;
  occurredAt: Date;
  source: "email" | "agent" | "system";
  summary?: string | null;
  data?: Record<string, unknown>;
  dedupeKey: string;
};

export async function insertEvent(ctx: Ctx, e: EventInsert): Promise<{ id: string; created: boolean }> {
  const id = newId("ev");
  const inserted = await ctx.db
    .insert(events)
    .values({ id, userId: ctx.userId, applicationId: e.applicationId, kind: e.kind, occurredAt: e.occurredAt, source: e.source, summary: e.summary ?? null, data: e.data ?? {}, dedupeKey: e.dedupeKey, actor: ctx.actor ?? null, createdAt: ctx.now() })
    .onConflictDoNothing()
    .returning({ id: events.id });
  if (inserted.length) return { id, created: true };
  const [row] = await ctx.db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.userId, ctx.userId), eq(events.dedupeKey, e.dedupeKey)));
  return { id: row!.id, created: false };
}

/**
 * Records something that happened and moves the stage forward if the event implies it.
 * Idempotent: the same dedupe key never applies twice.
 */
export async function recordEvent(ctx: Ctx, e: EventInsert): Promise<{ eventId: string; created: boolean; stageBefore: Stage; stageAfter: Stage }> {
  const app = await getApplication(ctx, e.applicationId);
  const before = (isStage(app.stage) ? app.stage : "applied") as Stage;
  const preview = nextStage(before, e.kind);
  const ev = await insertEvent(ctx, preview !== before ? { ...e, data: { ...(e.data ?? {}), stage_before: before, stage_after: preview } } : e);
  if (!ev.created) return { eventId: ev.id, created: false, stageBefore: before, stageAfter: before };
  const after = nextStage(before, e.kind);
  const patch: Partial<Application> = { updatedAt: ctx.now() };
  if (e.occurredAt > app.lastActivityAt) patch.lastActivityAt = e.occurredAt;
  if (INBOUND_KINDS.has(e.kind) && (!app.lastInboundAt || e.occurredAt > app.lastInboundAt)) patch.lastInboundAt = e.occurredAt;
  if (OUTBOUND_KINDS.has(e.kind) && (!app.lastOutboundAt || e.occurredAt > app.lastOutboundAt)) patch.lastOutboundAt = e.occurredAt;
  if (e.kind === "applied" && !app.appliedAt) patch.appliedAt = e.occurredAt;
  const deadline = e.data?.deadline_at ? new Date(String(e.data.deadline_at)) : null;
  if (deadline && !Number.isNaN(deadline.getTime())) patch.deadlineAt = deadline;
  if (after !== before) {
    patch.stage = after;
    patch.stageChangedAt = e.occurredAt;
    if (after === "rejected" && !app.closeReason) patch.closeReason = "not_selected";
    if (after === "withdrawn" && !app.closeReason) patch.closeReason = e.kind === "offer_declined" ? "declined_offer" : "withdrew";
  }
  await ctx.db.update(applications).set(patch).where(eq(applications.id, app.id));
  // Finishing the step a follow-up was waiting on closes it.
  if (["follow_up_sent", "reply_received", "rejection", "withdrawn", "offer_accepted", "offer_declined"].includes(e.kind)) {
    const kinds = e.kind === "follow_up_sent" ? ["check_in", "thank_you"] : ["check_in", "thank_you", "send_materials", "other"];
    await ctx.db
      .update(followUps)
      .set({ status: "done", closedAt: ctx.now() })
      .where(and(eq(followUps.applicationId, app.id), eq(followUps.status, "open"), inArray(followUps.kind, kinds)));
  }
  return { eventId: ev.id, created: true, stageBefore: before, stageAfter: after };
}

export async function linkContact(
  ctx: Ctx,
  c: { applicationId?: string | null; companyId?: string | null; name?: string | null; email?: string | null; role?: string; linkedinUrl?: string | null; notes?: string | null },
) {
  const emailNorm = c.email?.trim().toLowerCase() || null;
  let row = emailNorm
    ? (await ctx.db
        .select()
        .from(contacts)
        .where(and(eq(contacts.userId, ctx.userId), eq(contacts.email, emailNorm))))[0]
    : undefined;
  if (row) {
    const patch: Partial<typeof contacts.$inferInsert> = {};
    if (c.name && !row.name) patch.name = c.name;
    if (c.role && c.role !== row.role) patch.role = c.role;
    if (c.linkedinUrl) patch.linkedinUrl = c.linkedinUrl;
    if (c.notes) patch.notes = c.notes;
    if (c.companyId && !row.companyId) patch.companyId = c.companyId;
    if (Object.keys(patch).length) await ctx.db.update(contacts).set(patch).where(eq(contacts.id, row.id));
  } else {
    const id = newId("ct");
    await ctx.db
      .insert(contacts)
      .values({ id, userId: ctx.userId, companyId: c.companyId ?? null, name: c.name ?? null, email: emailNorm, role: c.role ?? "recruiter", linkedinUrl: c.linkedinUrl ?? null, notes: c.notes ?? null })
      .onConflictDoNothing();
    row = (await ctx.db.select().from(contacts).where(emailNorm ? and(eq(contacts.userId, ctx.userId), eq(contacts.email, emailNorm)) : eq(contacts.id, id)))[0];
  }
  if (c.applicationId && row) await ctx.db.insert(applicationContacts).values({ applicationId: c.applicationId, contactId: row.id }).onConflictDoNothing();
  return row!;
}

// ---------- Reads ----------

export type AppSummary = {
  id: string;
  company: string;
  title: string;
  stage: string;
  priority: number;
  applied_on: string | null;
  last_activity: string;
  days_since_reply: number | null;
  deadline: string | null;
  location: string | null;
  source: string | null;
  job_url: string | null;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const day = (d: Date | null | undefined, tz: string) => (d ? new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d) : null);
export const localDate = (d: Date, tz: string) => day(d, tz)!;
const daysBetween = (a: Date, b: Date) => Math.floor((b.getTime() - a.getTime()) / 86_400_000);

function summarize(row: { app: Application; company: string }, now: Date, tz: string): AppSummary {
  const a = row.app;
  return {
    id: a.id,
    company: row.company,
    title: a.title,
    stage: a.stage,
    priority: a.priority,
    applied_on: day(a.appliedAt, tz),
    last_activity: day(a.lastActivityAt, tz)!,
    days_since_reply: a.lastInboundAt ? daysBetween(a.lastInboundAt, now) : null,
    deadline: iso(a.deadlineAt),
    location: a.location,
    source: a.source,
    job_url: a.jobUrl,
  };
}

async function loadApps(ctx: Ctx, where?: ReturnType<typeof and>) {
  const rows = await ctx.db
    .select({ app: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), where));
  return rows;
}

export async function getPipeline(
  ctx: Ctx,
  q: { stages?: Stage[]; tag?: string; query?: string; company?: string; includeClosed?: boolean; includeArchived?: boolean; appliedAfter?: string; sort?: "recent" | "priority" | "company"; limit?: number; offset?: number; format?: "concise" | "detailed" },
) {
  const { timezone: tz } = await getSettings(ctx);
  const now = ctx.now();
  const conds = [] as Array<ReturnType<typeof eq>>;
  if (!q.includeArchived) conds.push(eq(applications.archived, false));
  if (q.stages?.length) conds.push(inArray(applications.stage, q.stages));
  else if (!q.includeClosed) conds.push(sql`${applications.stage} not in ('rejected','withdrawn','accepted')`);
  if (q.appliedAfter) conds.push(sql`${applications.appliedAt} >= ${q.appliedAfter}::date`);
  let rows = await loadApps(ctx, and(...conds));
  if (q.tag) rows = rows.filter((r) => (r.app.tags ?? []).includes(q.tag!.toLowerCase()));
  if (q.company) rows = rows.filter((r) => sameCompany(r.company, q.company!));
  if (q.query) {
    const needle = q.query.toLowerCase();
    rows = rows.filter((r) => r.company.toLowerCase().includes(needle) || r.app.title.toLowerCase().includes(needle) || normalizeCompany(r.company).includes(normalizeCompany(q.query!)) || titleSimilarity(r.app.title, q.query!) >= 0.5);
  }
  const sort = q.sort ?? "recent";
  rows.sort((a, b) =>
    sort === "company"
      ? a.company.localeCompare(b.company)
      : sort === "priority"
        ? a.app.priority - b.app.priority || b.app.lastActivityAt.getTime() - a.app.lastActivityAt.getTime()
        : b.app.lastActivityAt.getTime() - a.app.lastActivityAt.getTime(),
  );
  const counts: Record<string, number> = {};
  const all = await loadApps(ctx, eq(applications.archived, false));
  for (const r of all) counts[r.app.stage] = (counts[r.app.stage] ?? 0) + 1;
  const limit = Math.min(q.limit ?? 25, 100);
  const offset = q.offset ?? 0;
  const page = rows.slice(offset, offset + limit);
  const items =
    q.format === "detailed"
      ? page.map((r) => ({ ...summarize(r, now, tz), notes: r.app.notes, salary: r.app.salary, req_id: r.app.reqId, tags: r.app.tags, resume_version: r.app.resumeVersion, keywords: r.app.keywords }))
      : page.map((r) => {
          const s = summarize(r, now, tz);
          return { id: s.id, company: s.company, title: s.title, stage: s.stage, last_activity: s.last_activity, deadline: s.deadline };
        });
  return {
    counts_by_stage: counts,
    total_matching: rows.length,
    items,
    next_offset: offset + limit < rows.length ? offset + limit : null,
  };
}

export async function getApplicationDetail(ctx: Ctx, id: string) {
  const { timezone: tz } = await getSettings(ctx);
  const [row] = await loadApps(ctx, eq(applications.id, id));
  if (!row) throw new ToolError("not_found", `No application with id ${id}. Use list_jobs with a query to find the right id.`);
  const timeline = await ctx.db.select().from(events).where(eq(events.applicationId, id)).orderBy(asc(events.occurredAt), asc(events.createdAt));
  const people = await ctx.db
    .select({ id: contacts.id, name: contacts.name, email: contacts.email, role: contacts.role, linkedin_url: contacts.linkedinUrl })
    .from(applicationContacts)
    .innerJoin(contacts, eq(contacts.id, applicationContacts.contactId))
    .where(eq(applicationContacts.applicationId, id));
  const mail = await ctx.db
    .select({ id: emails.id, provider: emails.provider, message_id: emails.messageId, thread_id: emails.threadId, from: emails.fromAddress, subject: emails.subject, received_at: emails.receivedAt, classification: emails.classification, confidence: emails.confidence })
    .from(emails)
    .where(eq(emails.applicationId, id))
    .orderBy(desc(emails.receivedAt));
  const fus = await ctx.db
    .select({ id: followUps.id, due_on: followUps.dueOn, kind: followUps.kind, reason: followUps.reason })
    .from(followUps)
    .where(and(eq(followUps.applicationId, id), eq(followUps.status, "open")));
  return {
    application: {
      ...summarize(row, ctx.now(), tz),
      notes: row.app.notes,
      salary: row.app.salary,
      req_id: row.app.reqId,
      archived: row.app.archived,
      tags: row.app.tags,
      resume_version: row.app.resumeVersion,
      keywords: row.app.keywords,
      offer: row.app.offer,
      submission: row.app.submission,
      fields: row.app.fields,
      posting: row.app.postingStatus ? { status: row.app.postingStatus, checked_at: iso(row.app.postingCheckedAt) } : null,
      close_reason: row.app.closeReason,
      job_facts: row.app.description ? analyzeJob(row.app.description) : null,
    },
    timeline: timeline.map((e) => ({ id: e.id, kind: e.kind, at: e.occurredAt.toISOString(), source: e.source, by: e.actor, summary: e.summary, data: e.data })),
    contacts: people,
    emails: mail.map((m) => ({ ...m, received_at: m.received_at.toISOString() })),
    open_follow_ups: fus,
  };
}

/** Every event created after a cursor, so an agent can ask "what changed since I last looked?". */
export async function getChanges(ctx: Ctx, since: string | undefined, limit = 50, company?: string) {
  const sinceDate = since ? new Date(since) : new Date(ctx.now().getTime() - 7 * 86_400_000);
  if (Number.isNaN(sinceDate.getTime())) throw new ToolError("invalid_cursor", "since must be an ISO timestamp, such as the next_cursor from an earlier call.");
  const rows = await ctx.db
    .select({ e: events, title: applications.title, stage: applications.stage, company: companies.name })
    .from(events)
    .innerJoin(applications, eq(applications.id, events.applicationId))
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(events.userId, ctx.userId), gt(events.createdAt, sinceDate), company ? eq(companies.normalized, normalizeCompany(company) || company.toLowerCase()) : undefined))
    .orderBy(asc(events.createdAt))
    .limit(Math.min(limit, 200));
  const last = rows[rows.length - 1];
  return {
    since: sinceDate.toISOString(),
    changes: rows.map((r) => ({ at: r.e.occurredAt.toISOString(), kind: r.e.kind, source: r.e.source, by: r.e.actor, summary: r.e.summary, application_id: r.e.applicationId, company: r.company, title: r.title, current_stage: r.stage })),
    next_cursor: last ? last.e.createdAt.toISOString() : sinceDate.toISOString(),
    more: rows.length >= Math.min(limit, 200),
  };
}

/**
 * Which bot family wrote the resume stored for each application, through ats_check. A resume is usually
 * checked before the claim is linked to its application, so this joins through the claim as well.
 * The newest stored resume wins.
 */
async function resumeBotsFor(ctx: Ctx, appIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!appIds.length) return out;
  const newest = new Map<string, { at: number; agent: string }>();
  const note = (appId: string | null, agent: string, at: Date) => {
    if (!appId) return;
    const prev = newest.get(appId);
    if (!prev || at.getTime() > prev.at) newest.set(appId, { at: at.getTime(), agent });
  };
  for (let i = 0; i < appIds.length; i += 500) {
    const chunk = appIds.slice(i, i + 500);
    const [direct, claims] = await Promise.all([
      ctx.db.select({ applicationId: resumes.applicationId, agent: resumes.agent, createdAt: resumes.createdAt }).from(resumes).where(and(eq(resumes.userId, ctx.userId), inArray(resumes.applicationId, chunk))),
      ctx.db.select({ id: jobClaims.id, applicationId: jobClaims.applicationId }).from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), inArray(jobClaims.applicationId, chunk))),
    ]);
    for (const r of direct) note(r.applicationId, r.agent, r.createdAt);
    const claimApp = new Map(claims.map((c) => [c.id, c.applicationId]));
    if (claimApp.size) {
      const viaClaim = await ctx.db
        .select({ claimId: resumes.claimId, agent: resumes.agent, createdAt: resumes.createdAt })
        .from(resumes)
        .where(and(eq(resumes.userId, ctx.userId), inArray(resumes.claimId, [...claimApp.keys()])));
      for (const r of viaClaim) note(r.claimId ? (claimApp.get(r.claimId) ?? null) : null, r.agent, r.createdAt);
    }
  }
  for (const [appId, v] of newest) out.set(appId, familyLabel(agentFamily(v.agent)));
  return out;
}

export async function getStats(ctx: Ctx, since?: string, company?: string) {
  const conds = [eq(applications.archived, false), ne(applications.stage, "saved")];
  if (since) conds.push(sql`${applications.appliedAt} >= ${since}::date` as never);
  let rows = await loadApps(ctx, and(...conds));
  if (company) rows = rows.filter((r) => sameCompany(r.company, company));
  const ids = rows.map((r) => r.app.id);
  const evs = ids.length
    ? await ctx.db.select({ applicationId: events.applicationId, kind: events.kind, occurredAt: events.occurredAt, data: events.data }).from(events).where(inArray(events.applicationId, ids))
    : [];
  const byApp = new Map<string, typeof evs>();
  for (const e of evs) byApp.set(e.applicationId, [...(byApp.get(e.applicationId) ?? []), e]);
  const resumeBot = await resumeBotsFor(ctx, ids);
  const realReply = new Set(["recruiter_reachout", "screen_scheduled", "assessment_invite", "interview_invite", "interview_scheduled", "offer", "rejection", "reply_received"]);
  const progressed = new Set(["screening", "assessment", "interviewing", "offer", "accepted"]);
  let responded = 0;
  let interviews = 0;
  let offers = 0;
  let rejections = 0;
  const firstReplyDays: number[] = [];
  const bySource: Record<string, { applied: number; responded: number; interviews: number }> = {};
  const byResume: Record<string, { applied: number; responded: number; interviews: number }> = {};
  const byResumeBot: Record<string, { applied: number; responded: number; interviews: number }> = {};
  for (const r of rows) {
    const list = byApp.get(r.app.id) ?? [];
    const replies = list.filter((e) => realReply.has(e.kind)).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
    const gotReply = replies.length > 0 || progressed.has(r.app.stage);
    const interviewed = list.some((e) => ["interview_invite", "interview_scheduled", "interview_completed"].includes(e.kind)) || ["interviewing", "offer", "accepted"].includes(r.app.stage);
    if (gotReply) responded += 1;
    if (interviewed) interviews += 1;
    if (["offer", "accepted"].includes(r.app.stage) || list.some((e) => e.kind === "offer")) offers += 1;
    if (r.app.stage === "rejected") rejections += 1;
    if (replies[0] && r.app.appliedAt) firstReplyDays.push(daysBetween(r.app.appliedAt, replies[0].occurredAt));
    const src = sourceKey(r.app.source);
    bySource[src] ??= { applied: 0, responded: 0, interviews: 0 };
    bySource[src].applied += 1;
    if (gotReply) bySource[src].responded += 1;
    if (interviewed) bySource[src].interviews += 1;
    const rv = r.app.resumeVersion ?? "unspecified";
    byResume[rv] ??= { applied: 0, responded: 0, interviews: 0 };
    byResume[rv].applied += 1;
    if (gotReply) byResume[rv].responded += 1;
    if (interviewed) byResume[rv].interviews += 1;
    const bot = resumeBot.get(r.app.id) ?? "no resume stored";
    byResumeBot[bot] ??= { applied: 0, responded: 0, interviews: 0 };
    byResumeBot[bot].applied += 1;
    if (gotReply) byResumeBot[bot].responded += 1;
    if (interviewed) byResumeBot[bot].interviews += 1;
  }
  const rejectedAt: Record<string, number> = {};
  for (const e of evs) {
    if (e.kind !== "rejection") continue;
    const stageBefore = (e as { data?: Record<string, unknown> }).data?.stage_before;
    const k = typeof stageBefore === "string" ? stageBefore : "unknown";
    rejectedAt[k] = (rejectedAt[k] ?? 0) + 1;
  }
  firstReplyDays.sort((a, b) => a - b);
  const n = rows.length;
  const pct = (x: number) => (n ? Math.round((x / n) * 1000) / 10 : 0);
  const s = await getSettings(ctx);
  const nowD = ctx.now();
  const weekStart = startOfWeek(nowD, s.timezone);
  const all = await loadApps(ctx, sql`${applications.appliedAt} is not null` as never);
  const thisWeek = all.filter((r) => r.app.appliedAt && r.app.appliedAt >= weekStart).length;
  const weeks: Record<string, number> = {};
  for (const r of all) {
    const w = localDate(startOfWeek(r.app.appliedAt!, s.timezone), s.timezone);
    weeks[w] = (weeks[w] ?? 0) + 1;
  }
  const recentWeeks = Object.entries(weeks).sort(([a], [b]) => b.localeCompare(a)).slice(0, 8).map(([week_of, applied]) => ({ week_of, applied }));
  return {
    this_week: weekGoal(thisWeek, s.weeklyGoal, recentWeeks.filter((w) => w.week_of !== localDate(weekStart, s.timezone)).map((w) => w.applied)),
    recent_weeks: recentWeeks,
    applications: n,
    response_rate_pct: pct(responded),
    interview_rate_pct: pct(interviews),
    offer_rate_pct: pct(offers),
    rejection_rate_pct: pct(rejections),
    median_days_to_first_reply: firstReplyDays.length ? firstReplyDays[Math.floor(firstReplyDays.length / 2)]! : null,
    by_source: bySource,
    by_resume_version: byResume,
    by_resume_bot: byResumeBot,
    rejections_by_stage_reached: rejectedAt,
    note: "A reply means a human step (screen, assessment, interview, offer or rejection), not an automatic 'application received' email.",
  };
}

// ---------- Follow-ups ----------

/** Monday 00:00 of the week containing `d`, in the user's zone. */
/**
 * This week's count against the goal. With no number set, the goal is as many as possible: the target is to beat
 * the best of the last eight weeks, so there is always a next number to chase.
 */
export function weekGoal(applied: number, goal: number | null, pastWeeks: number[]) {
  const best = pastWeeks.length ? Math.max(...pastWeeks) : 0;
  const target = goal ?? best + 1;
  return { applied, goal: goal ?? "as many as possible", target, best_recent_week: best, remaining: Math.max(0, target - applied) };
}

/** Applications sent this week and in each of the eight weeks before it, for the goal and the briefing. */
export async function weekCounts(ctx: Ctx): Promise<{ thisWeek: number; pastWeeks: number[]; goal: number | null }> {
  const s = await getSettings(ctx);
  const weekStart = startOfWeek(ctx.now(), s.timezone);
  const since = new Date(weekStart.getTime() - 8 * 7 * 86_400_000);
  const rows = await ctx.db.select({ appliedAt: applications.appliedAt }).from(applications).where(and(eq(applications.userId, ctx.userId), gt(applications.appliedAt, since)));
  const thisKey = localDate(weekStart, s.timezone);
  const weeks: Record<string, number> = {};
  let thisWeek = 0;
  for (const r of rows) {
    if (!r.appliedAt) continue;
    if (r.appliedAt >= weekStart) thisWeek += 1;
    const w = localDate(startOfWeek(r.appliedAt, s.timezone), s.timezone);
    if (w !== thisKey) weeks[w] = (weeks[w] ?? 0) + 1;
  }
  return { thisWeek, pastWeeks: Object.values(weeks), goal: s.weeklyGoal };
}

function startOfWeek(d: Date, tz: string): Date {
  const local = localDate(d, tz);
  const [y, m, day] = local.split("-").map(Number) as [number, number, number];
  const dow = (new Date(Date.UTC(y, m - 1, day)).getUTCDay() + 6) % 7;
  const monday = new Date(Date.UTC(y, m - 1, day - dow));
  return zonedToUtc(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate(), 0, 0, tz);
}

export async function scheduleFollowUp(ctx: Ctx, f: { applicationId: string; dueOn: string; kind: string; reason?: string | null }) {
  await getApplication(ctx, f.applicationId);
  const open = await ctx.db
    .select()
    .from(followUps)
    .where(and(eq(followUps.applicationId, f.applicationId), eq(followUps.kind, f.kind), eq(followUps.status, "open")));
  if (open[0]) {
    await ctx.db.update(followUps).set({ dueOn: f.dueOn, reason: f.reason ?? open[0].reason }).where(eq(followUps.id, open[0].id));
    return { id: open[0].id, updated: true };
  }
  const id = newId("fu");
  await ctx.db.insert(followUps).values({ id, userId: ctx.userId, applicationId: f.applicationId, dueOn: f.dueOn, kind: f.kind, reason: f.reason ?? null, createdAt: ctx.now() });
  return { id, updated: false };
}

export async function closeFollowUp(ctx: Ctx, id: string, outcome: "done" | "dismissed", snoozeUntil?: string) {
  const [row] = await ctx.db
    .select()
    .from(followUps)
    .where(and(eq(followUps.id, id), eq(followUps.userId, ctx.userId)));
  if (!row) throw new ToolError("not_found", `No follow-up with id ${id}. get_briefing lists open ones.`);
  if (snoozeUntil) {
    await ctx.db.update(followUps).set({ dueOn: snoozeUntil }).where(eq(followUps.id, id));
    return { id, status: "open", due_on: snoozeUntil };
  }
  await ctx.db.update(followUps).set({ status: outcome, closedAt: ctx.now() }).where(eq(followUps.id, id));
  return { id, status: outcome };
}

