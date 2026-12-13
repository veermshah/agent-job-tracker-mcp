import { and, desc, eq, inArray } from "drizzle-orm";
import { applications, companies, events, followUps, resumes } from "@/db/schema";
import { BOARD_STAGES, CLOSED_STAGES, STAGE_LABELS, type Board, type BoardCard, type BoardColumn, type BoardDue } from "./board-shared";
import { isStage, type Stage } from "./stages";
import { getSettings, saveApplication, ToolError, type Ctx } from "./tracker";

/** Who board moves are recorded as in the event audit trail. */
export const BOARD_ACTOR = "board";

export * from "./board-shared";

const DAY = 86_400_000;
const TIMELINE_LIMIT = 6;

/** Only http(s) links are rendered, so a stored job URL can never become a javascript: link. */
export function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function formatWhen(d: Date, tz: string, withTime: boolean): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
  }).format(d);
}

/**
 * Everything the board shows for one user: non-archived applications grouped by stage, each with days since
 * the last activity, the next due item (interview, deadline or follow-up) and the most recent timeline events.
 */
export async function getBoard(ctx: Ctx): Promise<Board> {
  const { timezone: tz } = await getSettings(ctx);
  const now = ctx.now();
  const rows = await ctx.db
    .select({ app: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), eq(applications.archived, false)))
    .orderBy(desc(applications.lastActivityAt));
  const ids = rows.map((r) => r.app.id);
  const evs = ids.length
    ? await ctx.db
        .select()
        .from(events)
        .where(and(eq(events.userId, ctx.userId), inArray(events.applicationId, ids)))
        .orderBy(desc(events.occurredAt), desc(events.createdAt))
    : [];
  const fus = ids.length
    ? await ctx.db
        .select()
        .from(followUps)
        .where(and(eq(followUps.userId, ctx.userId), eq(followUps.status, "open"), inArray(followUps.applicationId, ids)))
    : [];
  const resumeRows = ids.length
    ? await ctx.db
        .select({ id: resumes.id, applicationId: resumes.applicationId, score: resumes.score, createdAt: resumes.createdAt })
        .from(resumes)
        .where(and(eq(resumes.userId, ctx.userId), inArray(resumes.applicationId, ids)))
        .orderBy(desc(resumes.createdAt), desc(resumes.id))
    : [];
  const resumeByApp = new Map<string, { id: string; score: number }>();
  for (const row of resumeRows) {
    if (row.applicationId && !resumeByApp.has(row.applicationId)) resumeByApp.set(row.applicationId, { id: row.id, score: row.score });
  }
  const evsByApp = new Map<string, typeof evs>();
  for (const e of evs) evsByApp.set(e.applicationId, [...(evsByApp.get(e.applicationId) ?? []), e]);

  const cards = new Map<Stage, BoardCard[]>();
  for (const { app, company } of rows) {
    if (!isStage(app.stage)) continue;
    const list = evsByApp.get(app.id) ?? [];
    const due: BoardDue[] = [];
    const canceled = new Set(list.filter((e) => e.data?.canceled && e.data?.scheduled_at).map((e) => String(e.data.scheduled_at)));
    for (const e of list) {
      if (e.kind !== "interview_scheduled" && e.kind !== "screen_scheduled") continue;
      const raw = e.data?.scheduled_at;
      if (!raw || canceled.has(String(raw))) continue;
      const at = new Date(String(raw));
      if (Number.isNaN(at.getTime()) || at < now) continue;
      const screen = e.kind === "screen_scheduled";
      due.push({ kind: screen ? "screen" : "interview", label: screen ? "Screen" : "Interview", at: at.toISOString(), when: formatWhen(at, tz, true), overdue: false });
    }
    if (app.deadlineAt && app.deadlineAt.getTime() > now.getTime() - DAY) {
      const label = app.stage === "offer" ? "Offer deadline" : app.stage === "assessment" ? "Assessment due" : "Deadline";
      due.push({ kind: "deadline", label, at: app.deadlineAt.toISOString(), when: formatWhen(app.deadlineAt, tz, true), overdue: app.deadlineAt < now });
    }
    for (const f of fus) {
      if (f.applicationId !== app.id) continue;
      const at = new Date(`${f.dueOn}T15:00:00Z`);
      due.push({ kind: "follow_up", label: `Follow up (${f.kind.replace(/_/g, " ")})`, at: at.toISOString(), when: formatWhen(at, "UTC", false), overdue: at.getTime() + DAY < now.getTime() });
    }
    due.sort((a, b) => a.at.localeCompare(b.at));
    const card: BoardCard = {
      id: app.id,
      company,
      title: app.title,
      stage: app.stage,
      priority: app.priority,
      daysSinceActivity: Math.max(0, Math.floor((now.getTime() - app.lastActivityAt.getTime()) / DAY)),
      jobUrl: safeHttpUrl(app.jobUrl),
      location: app.location,
      next: due[0] ?? null,
      resume: resumeByApp.get(app.id) ?? null,
      timeline: list.slice(0, TIMELINE_LIMIT).map((e) => ({
        id: e.id,
        kind: e.kind,
        at: e.occurredAt.toISOString(),
        when: formatWhen(e.occurredAt, tz, false),
        summary: e.summary ? e.summary.slice(0, 200) : null,
        by: e.actor,
      })),
    };
    cards.set(app.stage, [...(cards.get(app.stage) ?? []), card]);
  }

  const column = (stage: Stage, closed: boolean): BoardColumn => {
    const list = cards.get(stage) ?? [];
    return { stage, label: STAGE_LABELS[stage], closed, count: list.length, cards: list };
  };
  const columns = [...BOARD_STAGES.map((s) => column(s, false)), ...CLOSED_STAGES.map((s) => column(s, true))];
  const openCount = columns.filter((c) => !c.closed && c.stage !== "accepted").reduce((n, c) => n + c.count, 0);
  const closedCount = columns.filter((c) => c.closed).reduce((n, c) => n + c.count, 0);
  return { columns, openCount, closedCount, timezone: tz };
}

/**
 * Moves an application to another stage from the board. Goes through saveApplication, the same function the
 * same saveApplication path the tracker uses, so the stage-change event is recorded with the board as the actor.
 */
export async function moveCard(ctx: Ctx, applicationId: unknown, stage: unknown) {
  if (typeof applicationId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(applicationId)) throw new ToolError("invalid_id", "Unknown application.");
  if (typeof stage !== "string" || !isStage(stage)) throw new ToolError("invalid_stage", "Unknown stage.");
  const r = await saveApplication({ ...ctx, actor: BOARD_ACTOR }, { id: applicationId, stage });
  if (!r.application) throw new ToolError("not_found", "That application was not updated.", { field: "id" });
  return { id: r.application.id, stage: r.application.stage as Stage, changed: r.stageChanged };
}
