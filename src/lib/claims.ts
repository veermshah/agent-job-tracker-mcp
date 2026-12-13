import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { allowsUs } from "./us-location";
import { activityLog, applications, companies, companyCaps, jobClaims, jobOutcomes, resumes, seenPostings } from "@/db/schema";
import { linkClaimsToApplications } from "./claim-links";
import { newId } from "./ids";
import { compareTitles, normalizeCompany, normalizeTitle } from "./normalize";
import { normalizePostingId, postingKeyOf, reqIdsConflict } from "./posting-key";
import { ToolError, type Ctx } from "./tracker";

export const CLAIM_STATUSES = ["found", "claimed", "in_progress", "submitted", "blocked", "skipped"] as const;
export type ClaimStatus = (typeof CLAIM_STATUSES)[number];
export const OUTCOME_KINDS = ["confirmation", "oa", "interview", "offer", "rejected"] as const;
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];
/** What a blocked claim waits on. owner_* items are collected into one briefing ask so the owner gets a single list. */
export const WAITING_ON = ["owner_sign_in", "owner_captcha", "owner_decision", "owner_other", "weekly_cap", "site_down", "posting_unclear", "other"] as const;
export type WaitingOn = (typeof WAITING_ON)[number];
const OPEN_FOR_CAP: ClaimStatus[] = ["claimed", "in_progress", "submitted"];
const RECLAIMABLE: ClaimStatus[] = ["claimed", "in_progress"];

export type ClaimRow = typeof jobClaims.$inferSelect;
export type JobFlag = "below_bar" | "unknown_pay" | "over_cap" | "seen" | "non_us";

export function titleKeyOf(title: string): string {
  return normalizeTitle(title) || title.trim().toLowerCase();
}

/** USD base at or under the pay bar, or no pay at all. Non-USD amounts are left unflagged. */
export function payFlags(baseMin: number | null, baseMax: number | null, currency: string | null, bar: number): JobFlag[] {
  const base = baseMax ?? baseMin;
  if (base == null) return ["unknown_pay"];
  if ((currency ?? "USD").toUpperCase() !== "USD") return [];
  return base <= bar ? ["below_bar"] : [];
}

export function meetsBar(baseMin: number | null, baseMax: number | null, currency: string | null, bar: number): boolean | null {
  if ((currency ?? "USD").toUpperCase() !== "USD") return null;
  const base = baseMax ?? baseMin;
  if (base == null) return null;
  return base > bar;
}

export function normalizeCaps(raw: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = normalizeCompany(k) || k.trim().toLowerCase();
    if (key && Number.isInteger(v) && v > 0) out[key] = v;
  }
  return out;
}

export async function loadCaps(ctx: Ctx, envCaps: Record<string, number>): Promise<Record<string, number>> {
  const rows = await ctx.db.select().from(companyCaps).where(eq(companyCaps.userId, ctx.userId));
  const out = normalizeCaps(envCaps);
  for (const r of rows) out[r.companyKey] = r.maxCount;
  return out;
}

export async function logActivity(ctx: Ctx, tool: string, action: string, targetId?: string | null): Promise<void> {
  await ctx.db.insert(activityLog).values({
    id: newId("al"),
    userId: ctx.userId,
    actor: (ctx.actor ?? "unknown").slice(0, 80),
    tool,
    action: action.slice(0, 80),
    targetId: targetId ?? null,
    createdAt: ctx.now(),
  });
}

function view(row: ClaimRow, bar: number) {
  return {
    id: row.id,
    company: row.company,
    role: row.role,
    posting_id: row.postingId,
    url: row.url,
    source: row.source,
    claimed_by: row.claimedBy,
    status: row.status,
    notes: row.notes,
    base_min: row.baseMin,
    base_max: row.baseMax,
    currency: row.currency,
    meets_bar: meetsBar(row.baseMin, row.baseMax, row.currency, bar),
    closes_at: row.closesAt?.toISOString() ?? null,
    resume_url: row.resumeUrl,
    answers_url: row.answersUrl,
    status_reason: row.statusReason,
    waiting_on: row.waitingOn,
    retry_after: row.retryAfter?.toISOString() ?? null,
    application_id: row.applicationId,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
  };
}

function summary(row: ClaimRow, bar: number) {
  const full = view(row, bar);
  return {
    id: full.id,
    company: full.company,
    role: full.role,
    claimed_by: full.claimed_by,
    status: full.status,
    meets_bar: full.meets_bar,
    closes_at: full.closes_at,
    url: full.url,
    posting_id: full.posting_id,
    application_id: full.application_id,
    ...(full.status_reason ? { status_reason: full.status_reason } : {}),
    ...(full.waiting_on ? { waiting_on: full.waiting_on, retry_after: full.retry_after } : {}),
  };
}

async function findByKeys(ctx: Ctx, postingKey: string, urlKey: string | null, companyKey?: string, titleKey?: string): Promise<ClaimRow[]> {
  const urlMatch = urlKey
    ? or(eq(jobClaims.postingKey, postingKey), eq(jobClaims.postingKey, `url:${urlKey}`), eq(jobClaims.urlKey, urlKey))
    : eq(jobClaims.postingKey, postingKey);
  const match = companyKey && titleKey ? or(urlMatch, and(eq(jobClaims.companyKey, companyKey), eq(jobClaims.titleKey, titleKey))) : urlMatch;
  const rows = await ctx.db
    .select()
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), match));
  const seen = new Map<string, ClaimRow>();
  for (const r of rows) seen.set(r.id, r);
  return [...seen.values()];
}

function pickExisting(rows: ClaimRow[], postingKey: string, urlKey: string | null): ClaimRow | undefined {
  return rows.find((r) => r.postingKey === postingKey || (urlKey != null && (r.urlKey === urlKey || r.postingKey === `url:${urlKey}`))) ?? rows[0];
}

async function countOpen(ctx: Ctx, companyKey: string): Promise<number> {
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.companyKey, companyKey), inArray(jobClaims.status, OPEN_FOR_CAP)));
  return Number(row?.n ?? 0);
}

function isUnique(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if ("code" in cur && (cur as { code?: string }).code === "23505") return true;
    cur = "cause" in cur ? (cur as { cause?: unknown }).cause : undefined;
  }
  return err instanceof Error && /duplicate key|unique constraint/i.test(err.message);
}

/**
 * Atomic claim. A successful claim also returns the other roles logged at the same company, so an agent sees
 * "already submitted there" before it spends time on a resume (re-added postings with new URLs slip past dedupe).
 */
export async function claimJob(
  ctx: Ctx,
  input: { company: string; role: string; url?: string | null; postingId?: string | null; source?: string | null; claimedBy: string; notes?: string | null },
  opts: { staleAfterMs: number; caps: Record<string, number>; payBarUsd: number },
): Promise<Record<string, unknown>> {
  const out = await claimJobOnce(ctx, input, opts);
  const job = out.job as { id?: string } | null;
  if (!out.acquired || !job?.id) return out;
  const history = await companyHistory(ctx, input.company, job.id);
  if (!history.length) return out;
  const submitted = history.filter((h) => h.status === "submitted").length;
  return {
    ...out,
    company_history: history,
    ...(submitted ? { company_warning: `${submitted} other role${submitted === 1 ? "" : "s"} at this company already submitted. Check it is not the same job before building a resume.` } : {}),
  };
}

async function companyHistory(ctx: Ctx, company: string, exceptId: string) {
  const companyKey = normalizeCompany(company) || company.trim().toLowerCase();
  const rows = await ctx.db
    .select()
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.companyKey, companyKey), sql`${jobClaims.id} <> ${exceptId}`))
    .orderBy(desc(jobClaims.updatedAt))
    .limit(10);
  return rows.map((r) => ({ id: r.id, role: r.role, status: r.status, claimed_by: r.claimedBy, posting_id: r.postingId, url: r.url, updated_at: r.updatedAt.toISOString() }));
}

async function claimJobOnce(
  ctx: Ctx,
  input: { company: string; role: string; url?: string | null; postingId?: string | null; source?: string | null; claimedBy: string; notes?: string | null },
  opts: { staleAfterMs: number; caps: Record<string, number>; payBarUsd: number },
): Promise<Record<string, unknown>> {
  const company = input.company.trim();
  const role = input.role.trim();
  const claimedBy = input.claimedBy.trim();
  if (!company || !role) throw new ToolError("invalid_job", "company and role are required.");
  if (!claimedBy) throw new ToolError("invalid_job", "claimed_by is required.");
  const keys = postingKeyOf(input.url, input.postingId);
  const companyKey = normalizeCompany(company) || company.toLowerCase();
  const titleKey = await titleKeyForInsert(ctx, companyKey, role, keys.postingIdKey);
  const cap = opts.caps[companyKey];
  const now = ctx.now();
  const id = newId("jc");
  let insertedId: string | null = null;
  try {
    const capSql = cap == null ? sql`true` : sql`(select count(*)::int from job_claims where user_id = ${ctx.userId} and company_key = ${companyKey} and status in ('claimed','in_progress','submitted')) < ${cap}`;
    const result = await ctx.db.execute(sql`
      insert into job_claims (
        id, user_id, company, company_key, role, title_key, posting_id, url, source, posting_key, url_key,
        claimed_by, status, notes, created_at, updated_at
      )
      select ${id}, ${ctx.userId}, ${company}, ${companyKey}, ${role}, ${titleKey}, ${keys.postingIdKey}, ${input.url ?? null}, ${input.source ?? null},
        ${keys.postingKey}, ${keys.urlKey}, ${claimedBy}, 'claimed', ${input.notes ?? null}, ${now}, ${now}
      where ${capSql}
      on conflict do nothing
      returning id
    `);
    const rows = (result as { rows?: Array<{ id: string }> }).rows ?? (Array.isArray(result) ? (result as Array<{ id: string }>) : []);
    insertedId = rows[0]?.id ?? null;
  } catch (err) {
    if (!isUnique(err)) throw err;
  }
  if (insertedId) {
    const [row] = await ctx.db.select().from(jobClaims).where(eq(jobClaims.id, insertedId));
    await logActivity(ctx, "claim_job", "acquired", insertedId);
    return { acquired: true, reclaimed: false, cap_reached: false, held_by: claimedBy, status: "claimed", job: view(row!, opts.payBarUsd) };
  }
  const existing = await findByKeys(ctx, keys.postingKey, keys.urlKey, companyKey, titleKey);
  const row = pickExisting(existing, keys.postingKey, keys.urlKey);
  if (row?.status === "found") {
    const capSql = cap == null ? sql`true` : sql`(select count(*)::int from job_claims where user_id = ${ctx.userId} and company_key = ${companyKey} and status in ('claimed','in_progress','submitted')) < ${cap}`;
    const promoted = await ctx.db.execute(sql`
      update job_claims
      set status = 'claimed', claimed_by = ${claimedBy}, updated_at = ${now}
      where id = ${row.id} and user_id = ${ctx.userId} and status = 'found' and ${capSql}
      returning id
    `);
    const promotedRows = (promoted as { rows?: Array<{ id: string }> }).rows ?? (Array.isArray(promoted) ? (promoted as Array<{ id: string }>) : []);
    if (promotedRows[0]) {
      const [fresh] = await ctx.db.select().from(jobClaims).where(eq(jobClaims.id, row.id));
      await logActivity(ctx, "claim_job", "acquired", row.id);
      return { acquired: true, reclaimed: false, cap_reached: false, held_by: claimedBy, status: "claimed", job: view(fresh!, opts.payBarUsd) };
    }
    const [again] = await findByKeys(ctx, keys.postingKey, keys.urlKey, companyKey, titleKey);
    const current = again ? pickExisting([again], keys.postingKey, keys.urlKey) : undefined;
    if (current && current.status !== "found") {
      return { acquired: current.claimedBy === claimedBy, reclaimed: false, cap_reached: false, held_by: current.claimedBy, status: current.status, job: view(current, opts.payBarUsd) };
    }
    const used = await countOpen(ctx, companyKey);
    await logActivity(ctx, "claim_job", "cap_reached", row.id);
    return { acquired: false, reclaimed: false, cap_reached: true, company, max: cap ?? null, used, held_by: null, status: "found", job: view(row, opts.payBarUsd) };
  }
  if (!row) {
    const used = await countOpen(ctx, companyKey);
    await logActivity(ctx, "claim_job", "cap_reached", null);
    return { acquired: false, reclaimed: false, cap_reached: true, company, max: cap ?? null, used, held_by: null, status: null, job: null };
  }
  if (row.claimedBy === claimedBy) {
    await ctx.db.update(jobClaims).set({ updatedAt: now, notes: input.notes ?? row.notes, url: row.url ?? input.url ?? null, postingId: row.postingId ?? keys.postingIdKey, urlKey: row.urlKey ?? keys.urlKey }).where(eq(jobClaims.id, row.id));
    const [fresh] = await ctx.db.select().from(jobClaims).where(eq(jobClaims.id, row.id));
    await logActivity(ctx, "claim_job", "refreshed", row.id);
    return { acquired: true, reclaimed: false, cap_reached: false, held_by: claimedBy, status: fresh!.status, job: view(fresh!, opts.payBarUsd) };
  }
  const holder = row.claimedBy;
  const stale = !!holder && opts.staleAfterMs > 0 && RECLAIMABLE.includes(row.status as ClaimStatus) && now.getTime() - row.updatedAt.getTime() >= opts.staleAfterMs;
  if (stale && holder) {
    const [won] = await ctx.db
      .update(jobClaims)
      .set({ claimedBy, status: "claimed", company, companyKey, role, notes: input.notes ?? row.notes, source: input.source ?? row.source, url: input.url ?? row.url, postingId: keys.postingIdKey ?? row.postingId, urlKey: keys.urlKey ?? row.urlKey, updatedAt: now })
      .where(and(eq(jobClaims.id, row.id), eq(jobClaims.userId, ctx.userId), eq(jobClaims.claimedBy, holder), eq(jobClaims.updatedAt, row.updatedAt)))
      .returning();
    if (won) {
      await logActivity(ctx, "claim_job", "reclaimed", won.id);
      return { acquired: true, reclaimed: true, cap_reached: false, held_by: claimedBy, status: "claimed", job: view(won, opts.payBarUsd) };
    }
    const [again] = await findByKeys(ctx, keys.postingKey, keys.urlKey, companyKey, titleKey);
    if (again) return { acquired: again.claimedBy === claimedBy, reclaimed: false, cap_reached: false, held_by: again.claimedBy, status: again.status, job: view(again, opts.payBarUsd) };
  }
  return { acquired: false, reclaimed: false, cap_reached: false, held_by: row.claimedBy, status: row.status, job: view(row, opts.payBarUsd) };
}

/**
 * The submit gate. A claim is only marked submitted when the exact PDF that went out is stored on it (ats_check with
 * this claim_id) and that check cleared the bar: PDF, score 80+, and the verified-fact check. Sites that take no file
 * pass noResumeReason instead, which is kept on the claim's notes for the audit.
 */
async function assertResumeVerified(ctx: Ctx, claimId: string, input: { resumeId?: string | null; noResumeReason?: string | null }) {
  if (!input.resumeId && input.noResumeReason?.trim()) return;
  const rows = await ctx.db
    .select({ id: resumes.id, source: resumes.source, score: resumes.score, breakdown: resumes.breakdown })
    .from(resumes)
    .where(and(eq(resumes.userId, ctx.userId), input.resumeId ? eq(resumes.id, input.resumeId) : eq(resumes.claimId, claimId)));
  const hint = "Call ats_check with the exact PDF you uploaded (resume_base64 or resume_id), this claim_id and your claimed_by, fix what it reports, then mark submitted with submission.resume_id. If the site took no resume file, pass no_resume_reason.";
  if (!rows.length) throw new ToolError("resume_not_stored", input.resumeId ? "No stored resume with that resume_id." : "No resume is stored for this claim, so the tracker can't verify what was sent.", { hint });
  const ready = rows.filter((r) => r.source === "pdf" && (r.breakdown as { summary?: { ready_to_submit?: boolean } }).summary?.ready_to_submit === true);
  if (!ready.length) {
    const best = rows.reduce((a, b) => (b.score > a.score ? b : a));
    const facts = (best.breakdown as { summary?: { fact_check?: { status?: string; fixes?: string[] } } }).summary?.fact_check;
    const why = best.source !== "pdf" ? "only a text check is stored; score the real PDF" : facts?.status === "fail" ? `the fact check failed: ${(facts.fixes ?? []).join(" ")}` : `its best score is ${best.score}, under 80`;
    throw new ToolError("resume_not_verified", `The resume for this claim hasn't cleared the gate: ${why}`.slice(0, 600), { hint });
  }
}

export async function updateClaim(
  ctx: Ctx,
  input: {
    id?: string | null;
    url?: string | null;
    postingId?: string | null;
    claimedBy: string;
    status?: ClaimStatus;
    notes?: string | null;
    baseMin?: number | null;
    baseMax?: number | null;
    currency?: string | null;
    closesAt?: Date | null;
    resumeUrl?: string | null;
    answersUrl?: string | null;
    outcomeKind?: OutcomeKind;
    outcomeOn?: string | null;
    outcomeNotes?: string | null;
    applicationId?: string | null;
    /** Why it is skipped or blocked. Required with those statuses; notes are used when it is missing. */
    reason?: string | null;
    waitingOn?: WaitingOn | null;
    retryAfter?: Date | null;
    /** The resume_id of the PDF attached, from ats_check. Submitting needs it (or noResumeReason). */
    resumeId?: string | null;
    /** Submitting when the site took no resume file (e.g. YC Work at a Startup sends only a note). */
    noResumeReason?: string | null;
  },
  payBarUsd: number,
): Promise<Record<string, unknown>> {
  const claimedBy = input.claimedBy.trim();
  if (!claimedBy) throw new ToolError("invalid_job", "claimed_by is required.");
  const parked = input.status === "skipped" || input.status === "blocked";
  const reason = (input.reason?.trim() || (parked ? input.notes?.trim() : "") || "").slice(0, 500);
  if (parked && !reason) {
    throw new ToolError("reason_required", `status ${input.status} needs a reason.`, {
      field: "reason",
      hint:
        input.status === "blocked"
          ? "Say what it waits on and exactly where (browser, tab title, URL), and set waiting_on, e.g. owner_sign_in or weekly_cap with retry_after."
          : "Say which bar it fails, e.g. 'base $90-100k under bar' or 'needs 3+ years'.",
    });
  }
  if ((input.waitingOn || input.retryAfter) && input.status && input.status !== "blocked") {
    throw new ToolError("invalid_job", "waiting_on and retry_after go with status blocked.", { field: "waiting_on" });
  }
  let row: ClaimRow | undefined;
  if (input.id) {
    const [byId] = await ctx.db.select().from(jobClaims).where(and(eq(jobClaims.id, input.id), eq(jobClaims.userId, ctx.userId)));
    row = byId;
  }
  if (!row && (input.url || input.postingId)) {
    const keys = postingKeyOf(input.url, input.postingId);
    row = (await findByKeys(ctx, keys.postingKey, keys.urlKey))[0];
  }
  if (!row) throw new ToolError("not_found", "No claim with that id, URL, or posting id.");
  if (row.claimedBy !== claimedBy) throw new ToolError("not_holder", `Held by ${row.claimedBy} (${row.status}).`);
  if (input.status === "submitted" && row.status !== "submitted") await assertResumeVerified(ctx, row.id, input);
  const patch: Partial<ClaimRow> = { updatedAt: ctx.now() };
  if (input.status) patch.status = input.status;
  if (parked) {
    patch.statusReason = reason;
    patch.waitingOn = input.status === "blocked" ? (input.waitingOn ?? "other") : null;
    patch.retryAfter = input.status === "blocked" ? (input.retryAfter ?? null) : null;
  } else if (input.status) {
    patch.waitingOn = null;
    patch.retryAfter = null;
    if (input.status !== row.status) patch.statusReason = null;
  } else if (row.status === "blocked" && (input.reason || input.waitingOn || input.retryAfter)) {
    if (input.reason) patch.statusReason = input.reason.trim().slice(0, 500);
    if (input.waitingOn) patch.waitingOn = input.waitingOn;
    if (input.retryAfter) patch.retryAfter = input.retryAfter;
  }
  if (input.notes !== undefined) patch.notes = input.notes;
  if (input.status === "submitted" && !input.resumeId && input.noResumeReason?.trim()) {
    patch.notes = [input.notes ?? row.notes, `No resume file sent: ${input.noResumeReason.trim().slice(0, 200)}`].filter(Boolean).join("\n");
  }
  if (input.baseMin !== undefined) patch.baseMin = input.baseMin;
  if (input.baseMax !== undefined) patch.baseMax = input.baseMax;
  if (input.currency !== undefined) patch.currency = input.currency?.toUpperCase() ?? null;
  if (input.closesAt !== undefined) patch.closesAt = input.closesAt;
  if (input.resumeUrl !== undefined) patch.resumeUrl = input.resumeUrl;
  if (input.answersUrl !== undefined) patch.answersUrl = input.answersUrl;
  // A claim found by id can take a corrected posting id or URL; its dedupe keys follow.
  if (input.id && row.id === input.id && (input.url !== undefined || input.postingId !== undefined)) {
    const nextUrl = input.url !== undefined ? input.url?.trim() || null : row.url;
    const nextPostingRaw = input.postingId !== undefined ? input.postingId : row.postingId;
    if (!nextUrl && !normalizePostingId(nextPostingRaw)) throw new ToolError("invalid_job", "A claim needs a posting URL or a posting id.");
    const keys = postingKeyOf(nextUrl, nextPostingRaw);
    const postingChanged = (keys.postingIdKey ?? null) !== (row.postingId ?? null);
    const urlChanged = (keys.urlKey ?? null) !== (row.urlKey ?? null) || (nextUrl ?? null) !== (row.url ?? null);
    if (postingChanged || urlChanged) {
      patch.url = nextUrl;
      patch.postingId = keys.postingIdKey;
      patch.urlKey = keys.urlKey;
      patch.postingKey = keys.postingKey;
      if (postingChanged) patch.titleKey = await titleKeyForInsert(ctx, row.companyKey, row.role, keys.postingIdKey, row.id);
    }
  }
  if (input.applicationId) {
    const [app] = await ctx.db.select({ id: applications.id }).from(applications).where(and(eq(applications.id, input.applicationId), eq(applications.userId, ctx.userId)));
    if (!app) throw new ToolError("not_found", "No application with that id.", { field: "application_id" });
    patch.applicationId = app.id;
  }
  let fresh: ClaimRow | undefined;
  try {
    [fresh] = await ctx.db.update(jobClaims).set(patch).where(and(eq(jobClaims.id, row.id), eq(jobClaims.userId, ctx.userId))).returning();
  } catch (err) {
    if (isUnique(err)) throw new ToolError("conflict", "Another claim already uses that posting id or URL.");
    throw err;
  }
  let outcome: { id: string; kind: string; occurred_on: string | null } | null = null;
  if (input.outcomeKind) {
    const occurredOn = input.outcomeOn ?? ctx.now().toISOString().slice(0, 10);
    const oid = newId("oc");
    await ctx.db
      .insert(jobOutcomes)
      .values({ id: oid, userId: ctx.userId, claimId: row.id, kind: input.outcomeKind, occurredOn, notes: input.outcomeNotes ?? null, recordedBy: claimedBy, createdAt: ctx.now() })
      .onConflictDoNothing();
    const [saved] = await ctx.db
      .select()
      .from(jobOutcomes)
      .where(and(eq(jobOutcomes.claimId, row.id), eq(jobOutcomes.kind, input.outcomeKind), eq(jobOutcomes.occurredOn, occurredOn)));
    outcome = saved ? { id: saved.id, kind: saved.kind, occurred_on: saved.occurredOn } : null;
  }
  const warnings: string[] = [];
  if (input.status === "submitted" || input.status === "in_progress" || input.outcomeKind) {
    await linkClaimsToApplications(ctx, { claimId: row.id });
  }
  await logActivity(ctx, "update_job", input.status ?? input.outcomeKind ?? "patch", row.id);
  return warnings.length ? { job: view(fresh!, payBarUsd), outcome, warnings } : { job: view(fresh!, payBarUsd), outcome };
}

export async function listOutcomes(ctx: Ctx, claimId: string) {
  const rows = await ctx.db.select().from(jobOutcomes).where(and(eq(jobOutcomes.claimId, claimId), eq(jobOutcomes.userId, ctx.userId))).orderBy(asc(jobOutcomes.occurredOn), asc(jobOutcomes.createdAt));
  return rows.map((r) => ({ id: r.id, kind: r.kind, occurred_on: r.occurredOn, notes: r.notes, recorded_by: r.recordedBy }));
}

export async function markSeen(
  ctx: Ctx,
  input: { url?: string | null; postingId?: string | null; company?: string | null; role?: string | null; reason?: string | null; seenBy: string },
) {
  const seenBy = input.seenBy.trim();
  if (!seenBy) throw new ToolError("invalid_job", "claimed_by is required.");
  const keys = postingKeyOf(input.url, input.postingId);
  const now = ctx.now();
  await ctx.db
    .insert(seenPostings)
    .values({
      id: newId("sn"),
      userId: ctx.userId,
      postingKey: keys.postingKey,
      url: input.url ?? null,
      postingId: keys.postingIdKey,
      company: input.company ?? null,
      role: input.role ?? null,
      reason: input.reason ?? null,
      seenBy,
      createdAt: now,
    })
    .onConflictDoUpdate({
      target: [seenPostings.userId, seenPostings.postingKey],
      set: { reason: input.reason ?? null, seenBy, company: input.company ?? null, role: input.role ?? null },
    });
  await logActivity(ctx, "check_job", "seen", keys.postingKey);
  return { posting_key: keys.postingKey, seen: { seen_by: seenBy, reason: input.reason ?? null } };
}

export async function lookupJob(ctx: Ctx, input: { url?: string | null; postingId?: string | null; id?: string | null }, opts: { caps: Record<string, number>; payBarUsd: number }) {
  let row: ClaimRow | undefined;
  let keys: ReturnType<typeof postingKeyOf> | null = null;
  if (input.id?.startsWith("jc_")) {
    const [byId] = await ctx.db.select().from(jobClaims).where(and(eq(jobClaims.id, input.id), eq(jobClaims.userId, ctx.userId)));
    row = byId;
  }
  if (!row && (input.url || input.postingId)) {
    keys = postingKeyOf(input.url, input.postingId);
    row = (await findByKeys(ctx, keys.postingKey, keys.urlKey))[0];
  }
  const postingKey = row?.postingKey ?? keys?.postingKey ?? null;
  const seen = postingKey
    ? (await ctx.db.select().from(seenPostings).where(and(eq(seenPostings.userId, ctx.userId), eq(seenPostings.postingKey, postingKey))))[0]
    : undefined;
  const companyKey = row ? row.companyKey : null;
  const cap = companyKey ? opts.caps[companyKey] : undefined;
  const used = companyKey && cap != null ? await countOpen(ctx, companyKey) : null;
  const outcomes = row ? await listOutcomes(ctx, row.id) : [];
  return {
    posting_key: postingKey,
    claim: row ? summary(row, opts.payBarUsd) : null,
    seen: seen ? { seen_by: seen.seenBy, reason: seen.reason, at: seen.createdAt.toISOString() } : null,
    cap: cap != null && companyKey ? { company_key: companyKey, max: cap, used, remaining: Math.max(0, cap - (used ?? 0)) } : null,
    outcomes,
  };
}

async function titleKeyForInsert(ctx: Ctx, companyKey: string, title: string, postingId: string | null, excludeId?: string): Promise<string> {
  const base = titleKeyOf(title);
  if (!postingId) return base;
  const siblings = await ctx.db.select({ id: jobClaims.id, role: jobClaims.role, postingId: jobClaims.postingId }).from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.companyKey, companyKey)));
  const conflict = siblings.some((s) => s.id !== excludeId && compareTitles(s.role, title).verdict === "same" && reqIdsConflict(s.postingId, postingId));
  return conflict ? `${base}|${normalizePostingId(postingId)}` : base;
}

export type LeadInput = {
  company: string;
  title: string;
  url: string;
  postingId?: string | null;
  location?: string | null;
  baseMin?: number | null;
  baseMax?: number | null;
  currency?: string | null;
  source?: string | null;
  foundBy: string;
  postedOn?: string | null;
  notes?: string | null;
  barCheck?: { result: "pass" | "fail"; reason?: string } | null;
};

async function flagsFor(ctx: Ctx, row: ClaimRow, opts: { payBarUsd: number; caps: Record<string, number> }): Promise<JobFlag[]> {
  const flags = payFlags(row.baseMin, row.baseMax, row.currency, opts.payBarUsd);
  if (!allowsUs(row.location)) flags.push("non_us");
  const cap = opts.caps[row.companyKey];
  if (cap != null && (await countOpen(ctx, row.companyKey)) >= cap) flags.push("over_cap");
  const [seen] = await ctx.db
    .select({ id: seenPostings.id })
    .from(seenPostings)
    .where(and(eq(seenPostings.userId, ctx.userId), eq(seenPostings.postingKey, row.postingKey)))
    .limit(1);
  if (seen) flags.push("seen");
  return flags;
}

/** Log unclaimed leads. A certain URL or title match returns the existing row. A close title returns possible_duplicate and writes nothing. */
export async function addLeads(ctx: Ctx, leads: LeadInput[], opts: { payBarUsd: number; caps: Record<string, number> }) {
  if (leads.length < 1 || leads.length > 25) throw new ToolError("invalid_job", "Pass 1 to 25 leads.", { field: "leads", hint: "Pass 1 to 25 leads, then retry add_job." });
  const results: Array<{
    result: "added" | "existing" | "possible_duplicate";
    id: string | null;
    status: string | null;
    flags: JobFlag[];
    holder: string | null;
    candidates?: Array<{ id: string; title: string; status: string; holder: string | null; score: number }>;
  }> = [];
  for (const lead of leads) {
    const company = lead.company.trim();
    const title = lead.title.trim();
    const foundBy = lead.foundBy.trim();
    if (!company || !title || !foundBy) throw new ToolError("invalid_job", "company, title, and found_by are required.");
    const keys = postingKeyOf(lead.url, lead.postingId);
    const companyKey = normalizeCompany(company) || company.toLowerCase();
    const now = ctx.now();
    const siblings = await ctx.db.select().from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.companyKey, companyKey)));
    const urlHit = siblings.find((s) => (keys.urlKey && (s.urlKey === keys.urlKey || s.postingKey === `url:${keys.urlKey}`)) || s.postingKey === keys.postingKey);
    if (urlHit && !reqIdsConflict(urlHit.postingId, lead.postingId)) {
      const flags = await flagsFor(ctx, urlHit, opts);
      await logActivity(ctx, "add_job", "existing", urlHit.id);
      results.push({ result: "existing", id: urlHit.id, status: urlHit.status, flags, holder: urlHit.claimedBy });
      continue;
    }
    const judged = siblings
      .filter((s) => !reqIdsConflict(s.postingId, lead.postingId))
      .map((s) => ({ s, ...compareTitles(s.role, title) }));
    const same = judged.find((x) => x.verdict === "same");
    if (same) {
      const flags = await flagsFor(ctx, same.s, opts);
      await logActivity(ctx, "add_job", "existing", same.s.id);
      results.push({ result: "existing", id: same.s.id, status: same.s.status, flags, holder: same.s.claimedBy });
      continue;
    }
    const possible = judged.filter((x) => x.verdict === "possible");
    if (possible.length) {
      await logActivity(ctx, "add_job", "possible_duplicate", possible[0]!.s.id);
      results.push({
        result: "possible_duplicate",
        id: null,
        status: null,
        flags: [],
        holder: null,
        candidates: possible.map((x) => ({ id: x.s.id, title: x.s.role, status: x.s.status, holder: x.s.claimedBy, score: x.score })),
      });
      continue;
    }
    const titleKey = await titleKeyForInsert(ctx, companyKey, title, keys.postingIdKey);
    let insertedId: string | null = null;
    try {
      const inserted = await ctx.db
        .insert(jobClaims)
        .values({
          id: newId("jc"),
          userId: ctx.userId,
          company,
          companyKey,
          role: title,
          titleKey,
          postingId: keys.postingIdKey,
          url: lead.url,
          source: lead.source ?? null,
          postingKey: keys.postingKey,
          urlKey: keys.urlKey,
          location: lead.location ?? null,
          postedOn: lead.postedOn ?? null,
          foundBy,
          barCheck: lead.barCheck ?? null,
          claimedBy: null,
          status: "found",
          notes: lead.notes ?? null,
          baseMin: lead.baseMin ?? null,
          baseMax: lead.baseMax ?? null,
          currency: lead.currency ? lead.currency.toUpperCase() : null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: jobClaims.id });
      insertedId = inserted[0]?.id ?? null;
    } catch (err) {
      if (!isUnique(err)) throw err;
    }
    const row = insertedId
      ? (await ctx.db.select().from(jobClaims).where(eq(jobClaims.id, insertedId)))[0]
      : pickExisting(await findByKeys(ctx, keys.postingKey, keys.urlKey, companyKey, titleKey), keys.postingKey, keys.urlKey);
    if (!row) throw new ToolError("conflict", "Could not log that lead. Try again.");
    const flags = await flagsFor(ctx, row, opts);
    await logActivity(ctx, "add_job", insertedId ? "added" : "existing", row.id);
    results.push({ result: insertedId ? "added" as const : "existing", id: row.id, status: row.status, flags, holder: row.claimedBy });
  }
  return { results };
}

export async function listClaims(
  ctx: Ctx,
  q: { status?: ClaimStatus; claimedBy?: string; company?: string; meetsBar?: boolean; dueWithinDays?: number; limit?: number; offset?: number; fields?: "summary" | "detail" },
  payBarUsd: number,
  caps: Record<string, number> = {},
) {
  const limit = Math.min(q.limit ?? 10, 50);
  const offset = q.offset ?? 0;
  const conds = [eq(jobClaims.userId, ctx.userId)];
  if (q.status) conds.push(eq(jobClaims.status, q.status));
  if (q.claimedBy) conds.push(eq(jobClaims.claimedBy, q.claimedBy));
  if (q.company) conds.push(eq(jobClaims.companyKey, normalizeCompany(q.company) || q.company.toLowerCase()));
  if (q.meetsBar === true) conds.push(sql`coalesce(${jobClaims.currency}, 'USD') = 'USD' and coalesce(${jobClaims.baseMax}, ${jobClaims.baseMin}) > ${payBarUsd}`);
  if (q.meetsBar === false) conds.push(sql`coalesce(${jobClaims.currency}, 'USD') = 'USD' and coalesce(${jobClaims.baseMax}, ${jobClaims.baseMin}) <= ${payBarUsd}`);
  if (q.dueWithinDays != null) {
    const until = new Date(ctx.now().getTime() + q.dueWithinDays * 86_400_000);
    conds.push(and(gte(jobClaims.closesAt, ctx.now()), lte(jobClaims.closesAt, until))!);
  }
  const rows = await ctx.db
    .select()
    .from(jobClaims)
    .where(and(...conds))
    .orderBy(desc(jobClaims.updatedAt))
    .limit(limit + 1)
    .offset(offset);
  const page = rows.slice(0, limit);
  const show = q.fields === "detail" ? (r: ClaimRow) => view(r, payBarUsd) : (r: ClaimRow) => summary(r, payBarUsd);
  const seenKeys = new Set<string>();
  if (page.length) {
    const seen = await ctx.db
      .select({ postingKey: seenPostings.postingKey })
      .from(seenPostings)
      .where(and(eq(seenPostings.userId, ctx.userId), inArray(seenPostings.postingKey, page.map((r) => r.postingKey))));
    for (const s of seen) seenKeys.add(s.postingKey);
  }
  const openByCompany = new Map<string, number>();
  const jobs = [];
  for (const row of page) {
    const flags = payFlags(row.baseMin, row.baseMax, row.currency, payBarUsd);
    if (!allowsUs(row.location)) flags.push("non_us");
    const cap = caps[row.companyKey];
    if (cap != null) {
      if (!openByCompany.has(row.companyKey)) openByCompany.set(row.companyKey, await countOpen(ctx, row.companyKey));
      if ((openByCompany.get(row.companyKey) ?? 0) >= cap) flags.push("over_cap");
    }
    if (seenKeys.has(row.postingKey)) flags.push("seen");
    jobs.push({ ...show(row), flags });
  }
  return { jobs, next_offset: rows.length > limit ? offset + limit : null };
}

export async function listActivity(ctx: Ctx, q: { actor?: string; tool?: string; company?: string; limit?: number; offset?: number }) {
  const limit = Math.min(q.limit ?? 10, 50);
  const offset = q.offset ?? 0;
  const conds = [eq(activityLog.userId, ctx.userId)];
  if (q.actor) conds.push(eq(activityLog.actor, q.actor));
  if (q.tool) conds.push(eq(activityLog.tool, q.tool));
  if (q.company) {
    const key = normalizeCompany(q.company) || q.company.toLowerCase();
    const claims = await ctx.db.select({ id: jobClaims.id }).from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.companyKey, key)));
    const apps = await ctx.db
      .select({ id: applications.id })
      .from(applications)
      .innerJoin(companies, eq(companies.id, applications.companyId))
      .where(and(eq(applications.userId, ctx.userId), eq(companies.normalized, key)));
    const ids = [...claims.map((r) => r.id), ...apps.map((r) => r.id)];
    if (!ids.length) return { events: [], next_offset: null };
    conds.push(inArray(activityLog.targetId, ids));
  }
  const rows = await ctx.db
    .select()
    .from(activityLog)
    .where(and(...conds))
    .orderBy(desc(activityLog.createdAt))
    .limit(limit + 1)
    .offset(offset);
  const page = rows.slice(0, limit);
  return {
    events: page.map((r) => ({ at: r.createdAt.toISOString(), actor: r.actor, tool: r.tool, action: r.action, target_id: r.targetId })),
    next_offset: rows.length > limit ? offset + limit : null,
  };
}
