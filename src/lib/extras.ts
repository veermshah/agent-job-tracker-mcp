import { and, asc, desc, eq, inArray, or } from "drizzle-orm";
import { applicationContacts, applications, companies, contacts, emails, events, followUps, repairOps, type OfferTerms } from "@/db/schema";
import { analyzeJob, matchResume } from "./keywords";
import { checkPosting, parseJobUrl } from "./postings";
import { newId, stableId } from "./ids";
import { compareTitles, normalizeTitle } from "./normalize";
import { INBOUND_KINDS, isStage, nextStage, OUTBOUND_KINDS, type EventKind, type Stage } from "./stages";
import { getApplication, getSettings, insertEvent, isUnknownTitle, localDate, saveApplication, ToolError, type Application, type Ctx, type SaveApplicationInput } from "./tracker";

// ---------- Import / export ----------

export type ImportRow = {
  company: string;
  title: string;
  stage?: string;
  applied_on?: string;
  job_url?: string;
  req_id?: string;
  location?: string;
  source?: string;
  notes?: string;
  salary?: string;
  tags?: string[];
};

/**
 * Bulk import from a spreadsheet, another tracker's CSV, or a markdown list the agent parsed. Each row goes through
 * save_application, so re-importing the same file updates rows instead of duplicating them.
 */
export async function importApplications(ctx: Ctx, rows: ImportRow[]) {
  const out = {
    created: 0,
    updated: 0,
    errors: [] as Array<{ row: number; error: string }>,
    ids: [] as string[],
    possible_duplicates: [] as Array<{ row: number; title: string; candidates: Array<{ id: string; title: string; score: number }> }>,
    repair_id: null as string | null,
  };
  const createdIds: string[] = [];
  const updated: Array<{ id: string; before: ReturnType<typeof snapApp> }> = [];
  for (const [i, r] of rows.entries()) {
    try {
      const stageRaw = r.stage?.toLowerCase().trim().replace(/\s+/g, "_");
      const stage = stageRaw ? mapStage(stageRaw) : undefined;
      const applied = r.applied_on && !Number.isNaN(Date.parse(r.applied_on)) ? new Date(`${r.applied_on.slice(0, 10)}T12:00:00Z`) : undefined;
      const res = await saveApplication(ctx, {
        company: r.company,
        title: r.title,
        stage,
        appliedAt: applied,
        jobUrl: r.job_url,
        reqId: r.req_id,
        location: r.location,
        source: r.source ?? "import",
        notes: r.notes,
        salary: r.salary,
        tags: r.tags,
      } as SaveApplicationInput);
      if (res.possible_duplicate?.length) {
        out.possible_duplicates.push({ row: i, title: r.title, candidates: res.possible_duplicate });
        continue;
      }
      if (!res.application) continue;
      if (res.created) {
        out.created += 1;
        createdIds.push(res.application.id);
      } else {
        out.updated += 1;
        if (res.previous) updated.push({ id: res.application.id, before: snapApp(res.previous) });
      }
      out.ids.push(res.application.id);
    } catch (err) {
      out.errors.push({ row: i, error: err instanceof Error ? err.message : "failed" });
    }
  }
  if (createdIds.length || updated.length) {
    out.repair_id = await recordRepair(ctx, "import", `import created ${createdIds.length}`, { kind: "import", createdIds, updated });
  }
  return out;
}

/** Maps the stage names other trackers use (Huntr, Teal, spreadsheets) onto ours. */
export function mapStage(s: string): Stage | undefined {
  if (isStage(s)) return s;
  const table: Record<string, Stage> = {
    wishlist: "saved",
    bookmarked: "saved",
    interested: "saved",
    to_apply: "saved",
    applying: "saved",
    submitted: "applied",
    application_sent: "applied",
    phone_screen: "screening",
    recruiter_screen: "screening",
    screen: "screening",
    oa: "assessment",
    online_assessment: "assessment",
    take_home: "assessment",
    coding_challenge: "assessment",
    interview: "interviewing",
    interviews: "interviewing",
    onsite: "interviewing",
    final_round: "interviewing",
    offered: "offer",
    offer_received: "offer",
    hired: "accepted",
    accepted_offer: "accepted",
    declined: "withdrawn",
    ghosted: "applied",
    no_response: "applied",
    rejected_by_company: "rejected",
    archived: "withdrawn",
  };
  return table[s];
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? "" : Array.isArray(v) ? v.join("; ") : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportCsv(ctx: Ctx, includeArchived = false) {
  const { timezone } = await getSettings(ctx);
  const rows = await ctx.db
    .select({ a: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), includeArchived ? undefined : eq(applications.archived, false)))
    .orderBy(asc(applications.createdAt));
  const header = ["id", "company", "title", "stage", "applied_on", "last_activity", "source", "location", "job_url", "priority", "salary", "tags", "resume_version", "notes"];
  const lines = [header.join(",")];
  for (const { a, company } of rows) {
    lines.push(
      [a.id, company, a.title, a.stage, a.appliedAt ? localDate(a.appliedAt, timezone) : "", localDate(a.lastActivityAt, timezone), a.source, a.location, a.jobUrl, a.priority, a.salary, a.tags, a.resumeVersion, a.notes]
        .map(csvCell)
        .join(","),
    );
  }
  return { rows: rows.length, csv: lines.join("\n") };
}

// ---------- Merge duplicates ----------

/** Folds a duplicate application into the one to keep: timeline, emails, contacts and follow-ups move over. */
export async function mergeApplications(ctx: Ctx, keepId: string, mergeId: string) {
  if (keepId === mergeId) throw new ToolError("same_application", "keep and merge must be different applications.");
  const keep = await getApplication(ctx, keepId);
  const dup = await getApplication(ctx, mergeId);
  const movedEvents = (await ctx.db.select({ id: events.id }).from(events).where(and(eq(events.userId, ctx.userId), eq(events.applicationId, dup.id)))).map((r) => r.id);
  const movedEmails = (await ctx.db.select({ id: emails.id }).from(emails).where(and(eq(emails.userId, ctx.userId), eq(emails.applicationId, dup.id)))).map((r) => r.id);
  const movedFollowUps = (await ctx.db.select({ id: followUps.id }).from(followUps).where(eq(followUps.applicationId, dup.id))).map((r) => r.id);
  const dupLinks = await ctx.db.select().from(applicationContacts).where(eq(applicationContacts.applicationId, dup.id));
  const keepLinks = new Set((await ctx.db.select().from(applicationContacts).where(eq(applicationContacts.applicationId, keep.id))).map((l) => l.contactId));
  const movedContactIds = dupLinks.filter((l) => !keepLinks.has(l.contactId)).map((l) => l.contactId);
  const sharedContactIds = dupLinks.filter((l) => keepLinks.has(l.contactId)).map((l) => l.contactId);
  const keepBefore = snapApp(keep);
  const dupBefore = { archived: dup.archived, notes: dup.notes };
  await ctx.db.update(events).set({ applicationId: keep.id }).where(eq(events.applicationId, dup.id));
  await ctx.db.update(emails).set({ applicationId: keep.id }).where(eq(emails.applicationId, dup.id));
  await ctx.db.update(followUps).set({ applicationId: keep.id }).where(eq(followUps.applicationId, dup.id));
  for (const l of dupLinks) await ctx.db.insert(applicationContacts).values({ applicationId: keep.id, contactId: l.contactId }).onConflictDoNothing();
  await ctx.db.delete(applicationContacts).where(eq(applicationContacts.applicationId, dup.id));
  const patch: Partial<typeof applications.$inferInsert> = { updatedAt: ctx.now() };
  for (const k of ["jobUrl", "reqId", "location", "salary", "description", "resumeVersion", "deadlineAt", "source"] as const) {
    if (!keep[k] && dup[k]) (patch as Record<string, unknown>)[k] = dup[k];
  }
  if (!keep.appliedAt || (dup.appliedAt && dup.appliedAt < keep.appliedAt)) patch.appliedAt = dup.appliedAt;
  patch.tags = [...new Set([...(keep.tags ?? []), ...(dup.tags ?? [])])];
  patch.keywords = [...new Set([...(keep.keywords ?? []), ...(dup.keywords ?? [])])];
  if (dup.notes) patch.notes = keep.notes ? `${keep.notes}\n${dup.notes}` : dup.notes;
  await ctx.db.update(applications).set(patch).where(eq(applications.id, keep.id));
  await ctx.db.update(applications).set({ archived: true, notes: `Merged into ${keep.id}`, updatedAt: ctx.now() }).where(eq(applications.id, dup.id));
  const stage = await recomputeStage(ctx, keep.id);
  const repair_id = await recordRepair(ctx, "merge", `merge ${dup.id} into ${keep.id}`, {
    kind: "merge",
    keepId: keep.id,
    mergeId: dup.id,
    movedEvents,
    movedEmails,
    movedFollowUps,
    movedContactIds,
    sharedContactIds,
    keepBefore,
    dupBefore,
  });
  return { kept: keep.id, archived: dup.id, stage, repair_id };
}

// ---------- Undo ----------

type TimelineEvent = typeof events.$inferSelect;

/** Works out stage and activity dates from a timeline (sorted oldest first). Pure, so a dry run can use it too. */
export function replayTimeline(list: TimelineEvent[], createdAt: Date) {
  let stage: Stage = list.some((e) => e.kind === "saved") && !list.some((e) => e.kind !== "saved" && e.kind !== "note") ? "saved" : "applied";
  let changedAt = createdAt;
  for (const e of list) {
    if (e.kind === "note" && typeof e.data?.stage_after === "string" && isStage(e.data.stage_after)) {
      stage = e.data.stage_after;
      changedAt = e.occurredAt;
      continue;
    }
    const next = nextStage(stage, e.kind as EventKind);
    if (next !== stage) {
      stage = next;
      changedAt = e.occurredAt;
    }
  }
  const inbound = list.filter((e) => INBOUND_KINDS.has(e.kind as EventKind)).pop();
  const outbound = list.filter((e) => OUTBOUND_KINDS.has(e.kind as EventKind)).pop();
  // Audit notes record a repair, not something that happened in the job search.
  const activity = list.filter((e) => !e.data?.audit).pop();
  return { stage, stageChangedAt: changedAt, lastInboundAt: inbound?.occurredAt ?? null, lastOutboundAt: outbound?.occurredAt ?? null, lastActivityAt: activity?.occurredAt ?? createdAt };
}

/** Replays the timeline to work out the stage, ignoring nothing but deleted events. */
export async function recomputeStage(ctx: Ctx, applicationId: string): Promise<Stage> {
  const app = await getApplication(ctx, applicationId);
  const list = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.userId, ctx.userId), eq(events.applicationId, applicationId)))
    .orderBy(asc(events.occurredAt), asc(events.createdAt));
  const r = replayTimeline(list, app.createdAt);
  await ctx.db
    .update(applications)
    .set({ ...r, updatedAt: ctx.now() })
    .where(eq(applications.id, applicationId));
  return r.stage;
}

// ---------- Split ----------

type SplitItem = { at: Date; order: number; event: TimelineEvent | null; email: typeof emails.$inferSelect | null; role: string | null; thread: string | null };
type SplitPart = { title: string; seeded: boolean; cycle: number; items: SplitItem[] };

const STARTS = new Set(["application_received", "applied"]);

/** Splits one application's timeline into postings (by the emails' role guesses) and then into application cycles. */
function planSplit(app: Application, timeline: TimelineEvent[], mail: Array<typeof emails.$inferSelect>): SplitPart[] {
  const byId = new Map(mail.map((m) => [m.id, m]));
  const used = new Set<string>();
  const items: SplitItem[] = [];
  for (const e of timeline) {
    const m = typeof e.data?.email_id === "string" ? byId.get(e.data.email_id) ?? null : null;
    if (m) used.add(m.id);
    items.push({ at: e.occurredAt, order: items.length, event: e, email: m, role: m?.roleGuess ?? null, thread: m?.threadId ?? null });
  }
  for (const m of mail) if (!used.has(m.id) && m.applicationId === app.id) items.push({ at: m.receivedAt, order: items.length, event: null, email: m, role: m.roleGuess, thread: m.threadId });
  items.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);

  // 1. Postings: each role guess joins the closest group at or above the ingest threshold, else starts its own.
  const groups: Array<{ title: string; seeded: boolean; items: SplitItem[] }> = [];
  if (!isUnknownTitle(app.title)) groups.push({ title: app.title, seeded: true, items: [] });
  const byThread = new Map<string, (typeof groups)[number]>();
  const loose: SplitItem[] = [];
  for (const it of items) {
    if (isUnknownTitle(it.role)) {
      loose.push(it);
      continue;
    }
    const g = groups.find((group) => compareTitles(group.title, it.role!).verdict === "same") ?? groups[groups.push({ title: it.role!, seeded: false, items: [] }) - 1]!;
    g.items.push(it);
    if (it.thread && !byThread.has(it.thread)) byThread.set(it.thread, g);
  }
  // Events with no role guess (agent events, notes, unclear mail) follow their thread, else stay with the original.
  const home = groups.find((g) => g.seeded) ?? groups[0] ?? groups[groups.push({ title: app.title, seeded: true, items: [] }) - 1]!;
  for (const it of loose) (it.thread && byThread.get(it.thread) ? byThread.get(it.thread)! : home).items.push(it);

  // 2. Cycles: applying again while the replayed stage is rejected or withdrawn starts a new application.
  const parts: SplitPart[] = [];
  for (const g of groups) {
    if (!g.items.length) continue;
    g.items.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
    let cur: SplitPart = { title: g.title, seeded: g.seeded, cycle: 0, items: [] };
    let stage: Stage = "applied";
    for (const it of g.items) {
      const ev = it.event;
      if (ev && STARTS.has(ev.kind) && (stage === "rejected" || stage === "withdrawn") && cur.items.length) {
        parts.push(cur);
        cur = { title: g.title, seeded: g.seeded, cycle: cur.cycle + 1, items: [] };
        stage = "applied";
      }
      cur.items.push(it);
      if (ev) stage = ev.kind === "note" && typeof ev.data?.stage_after === "string" && isStage(ev.data.stage_after) ? ev.data.stage_after : nextStage(stage, ev.kind as EventKind);
    }
    parts.push(cur);
  }
  // The original record keeps the first cycle of its own posting, since its job URL, description and notes belong to
  // that posting; the other parts follow oldest first. An "Unknown role" record keeps the earliest part.
  const first = (p: SplitPart) => p.items[0]!.at.getTime();
  const own = (p: SplitPart) => Number(p.seeded && p.cycle === 0);
  return parts.sort((a, b) => own(b) - own(a) || first(a) - first(b));
}

/**
 * Repairs an application that wrongly holds several postings or several application cycles: each other posting
 * (and each re-application after a rejection) gets its own application with its own events and emails, and every
 * stage is replayed from its own timeline. Dry run by default. Running it again on a clean record changes nothing.
 */
type SplitGroup = { application_id: string; new: boolean; title: string; events: number; emails: number; first_activity: string; stage: string };
type SplitDone = { application_id: string; dry_run: boolean; split: boolean; groups: Array<SplitGroup & { stage: string }>; note?: string; repair_id?: string };
type PeelDone = { application_id: string; dry_run: boolean; split: boolean; note: string; title?: string; peeled_id?: string; repair_id?: string };

export async function splitApplication(ctx: Ctx, applicationId: string, dryRun?: boolean): Promise<SplitDone>;
export async function splitApplication(ctx: Ctx, applicationId: string, dryRun: boolean, title: string): Promise<PeelDone>;
export async function splitApplication(ctx: Ctx, applicationId: string, dryRun = true, title?: string): Promise<SplitDone | PeelDone> {
  const app = await getApplication(ctx, applicationId);
  if (title?.trim()) return peelTitle(ctx, app, title.trim(), dryRun);
  const timeline = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.userId, ctx.userId), eq(events.applicationId, app.id)))
    .orderBy(asc(events.occurredAt), asc(events.createdAt));
  // Also the emails behind its events, so a retried split still reads their role guesses after a partial move.
  const referenced = timeline.flatMap((e) => (typeof e.data?.email_id === "string" ? [e.data.email_id] : []));
  const mail = await ctx.db
    .select()
    .from(emails)
    .where(and(eq(emails.userId, ctx.userId), referenced.length ? or(eq(emails.applicationId, app.id), inArray(emails.id, referenced)) : eq(emails.applicationId, app.id)));
  const parts = planSplit(app, timeline, mail);
  const plan = parts.map((p, i) => {
    const evs = p.items.flatMap((it) => (it.event ? [it.event] : []));
    const r = replayTimeline(evs, p.items[0]!.at);
    // Seeded by the part's earliest event (else email), which stays put until the last step of the move.
    const seed = evs[0]?.id ?? p.items[0]!.email!.id;
    return {
      application_id: i === 0 ? app.id : stableId("app", `${ctx.userId}:${app.id}:${seed}`),
      new: i > 0,
      title: i === 0 && p.seeded ? app.title : p.title,
      events: evs.length,
      emails: p.items.filter((it) => it.email).length,
      first_activity: p.items[0]!.at.toISOString(),
      stage: r.stage,
      part: p,
    };
  });
  const view = plan.map(({ part: _part, ...rest }) => rest);
  if (plan.length < 2) return { application_id: app.id, dry_run: dryRun, split: false, groups: view, note: "Nothing to split: every email and event belongs to one posting and one application cycle." };
  if (dryRun) return { application_id: app.id, dry_run: true, split: false, groups: view, note: "Dry run, nothing changed. Call again with dry_run false to apply." };

  const now = ctx.now();
  const links = await ctx.db.select().from(applicationContacts).where(eq(applicationContacts.applicationId, app.id));
  const linkedContacts = links.length ? await ctx.db.select().from(contacts).where(and(eq(contacts.userId, ctx.userId), inArray(contacts.id, links.map((l) => l.contactId)))) : [];
  const senders = (p: SplitPart) => new Set(p.items.map((it) => it.email?.fromAddress).filter((a): a is string => !!a));
  const keepSenders = senders(plan[0]!.part);
  for (const p of plan.slice(1)) {
    const firstAt = p.part.items[0]!.at;
    await ctx.db
      .insert(applications)
      .values({
        id: p.application_id,
        userId: ctx.userId,
        companyId: app.companyId,
        title: p.title,
        titleNormalized: normalizeTitle(p.title),
        source: app.source,
        priority: app.priority,
        stage: p.stage,
        stageChangedAt: firstAt,
        appliedAt: firstAt,
        lastActivityAt: firstAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing();
    const eventIds = p.part.items.flatMap((it) => (it.event ? [it.event.id] : []));
    const emailIds = p.part.items.flatMap((it) => (it.email && (it.email.applicationId === app.id || it.email.applicationId === p.application_id) ? [it.email.id] : []));
    // Emails first, events last: a retry after a partial move plans the same part under the same id.
    if (emailIds.length) await ctx.db.update(emails).set({ applicationId: p.application_id }).where(and(eq(emails.userId, ctx.userId), inArray(emails.id, emailIds)));
    if (eventIds.length) await ctx.db.update(events).set({ applicationId: p.application_id }).where(and(eq(events.userId, ctx.userId), inArray(events.id, eventIds)));
    // A recruiter who wrote about this posting comes along; one who also wrote about the original stays on both.
    const from = senders(p.part);
    for (const c of linkedContacts.filter((x) => x.email && from.has(x.email))) {
      await ctx.db.insert(applicationContacts).values({ applicationId: p.application_id, contactId: c.id }).onConflictDoNothing();
      if (!keepSenders.has(c.email!)) await ctx.db.delete(applicationContacts).where(and(eq(applicationContacts.applicationId, app.id), eq(applicationContacts.contactId, c.id)));
    }
    await insertEvent(ctx, {
      applicationId: p.application_id,
      kind: "note",
      occurredAt: now,
      source: "agent",
      summary: `Split from ${app.id}`,
      data: { audit: true, action: "split_application", from_application_id: app.id },
      dedupeKey: `split:${p.application_id}`,
    });
    await recomputeStage(ctx, p.application_id);
  }
  if (plan[0]!.title !== app.title) await ctx.db.update(applications).set({ title: plan[0]!.title, titleNormalized: normalizeTitle(plan[0]!.title) }).where(eq(applications.id, app.id));
  const newIds = plan.slice(1).map((p) => p.application_id);
  await insertEvent(ctx, {
    applicationId: app.id,
    kind: "note",
    occurredAt: now,
    source: "agent",
    summary: `Split into ${plan.length} applications (${newIds.join(", ")} created)`,
    data: { audit: true, action: "split_application", new_application_ids: newIds },
    dedupeKey: `split:${app.id}:${newIds.join(",")}`,
  });
  await recomputeStage(ctx, app.id);
  const movedEvents = plan.slice(1).flatMap((p) => p.part.items.flatMap((it) => (it.event ? [it.event.id] : [])));
  const movedEmails = plan.slice(1).flatMap((p) => p.part.items.flatMap((it) => (it.email ? [it.email.id] : [])));
  const repair_id = await recordRepair(ctx, "split", `split ${app.id}`, { kind: "split", fromId: app.id, createdIds: newIds, movedEvents, movedEmails, titleBefore: app.title, titleNormalizedBefore: app.titleNormalized });
  const after = await ctx.db
    .select({ id: applications.id, stage: applications.stage })
    .from(applications)
    .where(and(eq(applications.userId, ctx.userId), inArray(applications.id, plan.map((p) => p.application_id))));
  const stageOf = new Map(after.map((a) => [a.id, a.stage]));
  return { application_id: app.id, dry_run: false, split: true, repair_id, groups: view.map((v) => ({ ...v, stage: stageOf.get(v.application_id) ?? v.stage })) };
}

/**
 * Removes a wrong event (for example an email the classifier misread) and recomputes the stage from what is left.
 * An email behind the event goes back to the review queue so it can be re-sorted.
 */
export async function undoEvent(ctx: Ctx, eventId: string) {
  const [ev] = await ctx.db
    .select()
    .from(events)
    .where(and(eq(events.id, eventId), eq(events.userId, ctx.userId)));
  if (!ev) throw new ToolError("not_found", `No event with id ${eventId}. check_job with fields detail shows event ids.`);
  const before = (await getApplication(ctx, ev.applicationId)).stage;
  await ctx.db.delete(events).where(eq(events.id, ev.id));
  const emailId = typeof ev.data?.email_id === "string" ? ev.data.email_id : null;
  if (emailId) await ctx.db.update(emails).set({ status: "needs_review", reviewReason: "undone: the earlier reading was wrong" }).where(and(eq(emails.id, emailId), eq(emails.userId, ctx.userId)));
  const after = await recomputeStage(ctx, ev.applicationId);
  return { removed: ev.id, kind: ev.kind, application_id: ev.applicationId, stage_before: before, stage_after: after, email_back_in_review: emailId };
}

// ---------- Offers ----------

export async function compareOffers(ctx: Ctx, ids?: string[]) {
  const rows = await ctx.db
    .select({ a: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), ids?.length ? inArray(applications.id, ids) : inArray(applications.stage, ["offer", "accepted"])));
  const offers = rows.map(({ a, company }) => {
    const o: OfferTerms = a.offer ?? {};
    const firstYear = (o.base ?? 0) + (o.bonus ?? 0) + (o.equity_per_year ?? 0) + (o.sign_on ?? 0) + (o.relocation ?? 0);
    const recurring = (o.base ?? 0) + (o.bonus ?? 0) + (o.equity_per_year ?? 0);
    return {
      application_id: a.id,
      company,
      title: a.title,
      stage: a.stage,
      deadline: a.deadlineAt?.toISOString() ?? null,
      ...o,
      first_year_total: o.base ? firstYear : null,
      recurring_annual: o.base ? recurring : null,
      missing: (["base", "bonus", "equity_per_year", "sign_on"] as const).filter((k) => o[k] === undefined),
    };
  });
  offers.sort((x, y) => (y.recurring_annual ?? 0) - (x.recurring_annual ?? 0));
  return {
    offers,
    note: offers.some((o) => o.missing.length) ? "Some terms are missing. Totals are pre-tax and ignore cost of living." : "Totals are pre-tax and ignore cost of living.",
  };
}

// ---------- Job fit ----------

export async function matchJob(ctx: Ctx, applicationId: string, resumeText?: string) {
  const app = await getApplication(ctx, applicationId);
  if (!app.description) throw new ToolError("no_description", "This application has no job description. Save it with update_job (job_description) first.");
  const resume = resumeText ?? (await getSettings(ctx)).resumeText;
  const facts = analyzeJob(app.description);
  if (!resume) return { application_id: app.id, resume: "none on file", job: facts, hint: "Pass resume_text, or store it once with update_settings (resume_text), to score the fit." };
  return { application_id: app.id, ...matchResume(app.description, resume) };
}

export function jobKeywords(description: string): string[] {
  return analyzeJob(description).skills;
}

// ---------- Posting liveness ----------

/** Checks one application's posting, or every open one with a Greenhouse, Lever or Ashby link (up to 25). */
export async function checkPostings(ctx: Ctx, applicationId: string | undefined, fetchImpl: typeof fetch = fetch) {
  const targets = applicationId
    ? [await getApplication(ctx, applicationId)]
    : (
        await ctx.db
          .select()
          .from(applications)
          .where(and(eq(applications.userId, ctx.userId), eq(applications.archived, false), inArray(applications.stage, ["saved", "applied", "screening", "assessment", "interviewing"])))
      )
        .filter((a) => parseJobUrl(a.jobUrl))
        .slice(0, 25);
  const results = [];
  for (const a of targets) {
    const r = await checkPosting(a.jobUrl, fetchImpl);
    if (r.status !== "unknown") await ctx.db.update(applications).set({ postingStatus: r.status, postingCheckedAt: ctx.now() }).where(eq(applications.id, a.id));
    results.push({ application_id: a.id, title: a.title, stage: a.stage, ...r });
  }
  return {
    checked: results.length,
    closed: results.filter((r) => r.status === "closed").length,
    results,
    note: "A closed posting while you wait usually means the role was filled or paused. A posting that is still up weeks after a rejection may be reposted.",
  };
}

type AppSnap = ReturnType<typeof snapApp>;

function snapApp(app: Application): {
  title: string;
  titleNormalized: string;
  stage: string;
  stageChangedAt: string;
  notes: string | null;
  jobUrl: string | null;
  reqId: string | null;
  location: string | null;
  source: string | null;
  salary: string | null;
  appliedAt: string | null;
  archived: boolean;
  tags: string[];
  keywords: string[];
  description: string | null;
  resumeVersion: string | null;
  deadlineAt: string | null;
  closeReason: string | null;
} {
  return {
    title: app.title,
    titleNormalized: app.titleNormalized,
    stage: app.stage,
    stageChangedAt: app.stageChangedAt.toISOString(),
    notes: app.notes,
    jobUrl: app.jobUrl,
    reqId: app.reqId,
    location: app.location,
    source: app.source,
    salary: app.salary,
    appliedAt: app.appliedAt?.toISOString() ?? null,
    archived: app.archived,
    tags: app.tags ?? [],
    keywords: app.keywords ?? [],
    description: app.description,
    resumeVersion: app.resumeVersion,
    deadlineAt: app.deadlineAt?.toISOString() ?? null,
    closeReason: app.closeReason,
  };
}

function restoreApp(snap: AppSnap, now: Date) {
  return {
    ...snap,
    stageChangedAt: new Date(snap.stageChangedAt),
    appliedAt: snap.appliedAt ? new Date(snap.appliedAt) : null,
    deadlineAt: snap.deadlineAt ? new Date(snap.deadlineAt) : null,
    updatedAt: now,
  };
}

async function recordRepair(ctx: Ctx, action: string, summary: string, payload: object) {
  const id = newId("rp");
  await ctx.db.insert(repairOps).values({ id, userId: ctx.userId, action, summary, payload: payload as Record<string, unknown>, createdAt: ctx.now() });
  return id;
}

async function peelTitle(ctx: Ctx, app: Application, title: string, dryRun: boolean) {
  if (compareTitles(app.title, title).verdict === "same") {
    return { application_id: app.id, dry_run: dryRun, split: false, note: "That title is the same role. Nothing to peel." };
  }
  if (dryRun) return { application_id: app.id, dry_run: true, split: false, title, note: "Dry run, nothing changed. Call again with dry_run false to create a separate application for this title." };
  const [co] = await ctx.db.select().from(companies).where(eq(companies.id, app.companyId));
  const saved = await saveApplication(ctx, { company: co?.name ?? "Unknown", title, stage: "applied", source: app.source, notes: `Split from ${app.id}` }, { forceNew: true });
  if (!saved.application) throw new ToolError("conflict", "Could not peel that title.");
  const repair_id = await recordRepair(ctx, "split", `peel ${saved.application.id} from ${app.id}`, {
    kind: "peel",
    fromId: app.id,
    createdIds: [saved.application.id],
    movedEvents: [],
    movedEmails: [],
    titleBefore: app.title,
    titleNormalizedBefore: app.titleNormalized,
  });
  return { application_id: app.id, dry_run: false, split: true, peeled_id: saved.application.id, title, repair_id, note: "Created a separate application. Events stayed on the original." };
}

export async function listRepairHistory(ctx: Ctx, limit = 10) {
  const rows = await ctx.db.select().from(repairOps).where(eq(repairOps.userId, ctx.userId)).orderBy(desc(repairOps.createdAt)).limit(Math.min(limit, 25));
  return { ops: rows.map((r) => ({ id: r.id, action: r.action, at: r.createdAt.toISOString(), undone: !!r.undoneAt, summary: r.summary })) };
}

export async function undoRepair(ctx: Ctx, id: string) {
  const [op] = await ctx.db.select().from(repairOps).where(and(eq(repairOps.id, id), eq(repairOps.userId, ctx.userId)));
  if (!op) throw new ToolError("not_found", `No repair with id ${id}.`, { field: "repair_id", hint: "Call repair with action history, then undo with that repair_id." });
  if (op.undoneAt) return { repair_id: id, action: op.action, already_undone: true };
  const payload = op.payload as { kind?: string; keepId?: string; mergeId?: string; movedEvents?: string[]; movedEmails?: string[]; movedFollowUps?: string[]; movedContactIds?: string[]; sharedContactIds?: string[]; keepBefore?: AppSnap; dupBefore?: { archived: boolean; notes: string | null }; createdIds?: string[]; updated?: Array<{ id: string; before: AppSnap }>; fromId?: string; titleBefore?: string; titleNormalizedBefore?: string };
  const now = ctx.now();
  if (payload.kind === "merge" && payload.keepId && payload.mergeId && payload.keepBefore && payload.dupBefore) {
    if (payload.movedEvents?.length) await ctx.db.update(events).set({ applicationId: payload.mergeId }).where(and(eq(events.userId, ctx.userId), inArray(events.id, payload.movedEvents)));
    if (payload.movedEmails?.length) await ctx.db.update(emails).set({ applicationId: payload.mergeId }).where(and(eq(emails.userId, ctx.userId), inArray(emails.id, payload.movedEmails)));
    if (payload.movedFollowUps?.length) await ctx.db.update(followUps).set({ applicationId: payload.mergeId }).where(inArray(followUps.id, payload.movedFollowUps));
    for (const contactId of [...(payload.movedContactIds ?? []), ...(payload.sharedContactIds ?? [])]) {
      await ctx.db.insert(applicationContacts).values({ applicationId: payload.mergeId, contactId }).onConflictDoNothing();
    }
    if (payload.movedContactIds?.length) await ctx.db.delete(applicationContacts).where(and(eq(applicationContacts.applicationId, payload.keepId), inArray(applicationContacts.contactId, payload.movedContactIds)));
    await ctx.db.update(applications).set(restoreApp(payload.keepBefore, now)).where(and(eq(applications.id, payload.keepId), eq(applications.userId, ctx.userId)));
    await ctx.db.update(applications).set({ archived: payload.dupBefore.archived, notes: payload.dupBefore.notes, updatedAt: now }).where(and(eq(applications.id, payload.mergeId), eq(applications.userId, ctx.userId)));
    await recomputeStage(ctx, payload.keepId);
    await recomputeStage(ctx, payload.mergeId);
  } else if (payload.kind === "import") {
    if (payload.createdIds?.length) await ctx.db.delete(applications).where(and(eq(applications.userId, ctx.userId), inArray(applications.id, payload.createdIds)));
    for (const row of payload.updated ?? []) {
      await ctx.db.update(applications).set(restoreApp(row.before, now)).where(and(eq(applications.id, row.id), eq(applications.userId, ctx.userId)));
    }
  } else if ((payload.kind === "split" || payload.kind === "peel") && payload.fromId) {
    if (payload.movedEvents?.length) await ctx.db.update(events).set({ applicationId: payload.fromId }).where(and(eq(events.userId, ctx.userId), inArray(events.id, payload.movedEvents)));
    if (payload.movedEmails?.length) await ctx.db.update(emails).set({ applicationId: payload.fromId }).where(and(eq(emails.userId, ctx.userId), inArray(emails.id, payload.movedEmails)));
    if (payload.createdIds?.length) await ctx.db.delete(applications).where(and(eq(applications.userId, ctx.userId), inArray(applications.id, payload.createdIds)));
    if (payload.titleBefore && payload.titleNormalizedBefore) {
      await ctx.db.update(applications).set({ title: payload.titleBefore, titleNormalized: payload.titleNormalizedBefore, updatedAt: now }).where(and(eq(applications.id, payload.fromId), eq(applications.userId, ctx.userId)));
    }
    await recomputeStage(ctx, payload.fromId);
  } else {
    throw new ToolError("invalid_job", "That repair cannot be reversed.", { field: "repair_id", hint: "Call repair with action history and pick a merge, split, or import." });
  }
  await ctx.db.update(repairOps).set({ undoneAt: now }).where(eq(repairOps.id, op.id));
  return { repair_id: id, action: op.action, undone: true };
}
