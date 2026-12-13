import { and, desc, eq, isNotNull } from "drizzle-orm";
import { applications, emails } from "@/db/schema";
import { classifyEmail, EMAIL_EVENT, type Classification, type EmailInput, type EmailKind } from "./classify";
import { newId } from "./ids";
import { injectionFlags } from "./safety";
import { domainOf, normalizeTitle, parseAddress } from "./normalize";
import type { EventKind, Stage } from "./stages";
import { CLOSED_STAGES, EMAIL_TITLE_SCORE, ensureCompany, getApplication, getSettings, isUnknownTitle, linkContact, matchApplication, recordEvent, saveApplication, ToolError, UNKNOWN_ROLE, type Ctx } from "./tracker";

export const AUTO_APPLY_CONFIDENCE = 0.6;

export type EmailHint = {
  kind?: EmailKind;
  company?: string;
  role?: string;
  applicationId?: string;
  scheduledAt?: string;
  deadlineAt?: string;
};

export type IngestItem = EmailInput & { provider?: string; hint?: EmailHint };

export type IngestResult = {
  message_id: string;
  status: "matched" | "created_application" | "needs_review" | "skipped" | "duplicate";
  classification: EmailKind;
  confidence: number;
  evidence: string[];
  company: string | null;
  role: string | null;
  application_id: string | null;
  stage_before?: Stage;
  stage_after?: Stage;
  review_reason?: string;
  email_id?: string;
  injection_warning?: string[];
};

const ROBOT_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|notifications?|mailer|careers|jobs|recruiting|talent|hr|hiring|apply|applications?|info|team)([-+._].*)?$/i;

export function isPersonAddress(address: string | null): boolean {
  if (!address) return false;
  const local = address.split("@")[0] ?? "";
  return !ROBOT_LOCAL.test(local) && !/greenhouse|lever\.co|myworkday|ashbyhq|icims|smartrecruiters|workable|jobvite|taleo/.test(domainOf(address) ?? "");
}

const snippetOf = (text: string | null | undefined) => (text ?? "").replace(/\s+/g, " ").trim().slice(0, 280) || null;

function summaryFor(kind: EmailKind, subject: string, ats: string | null): string {
  const label: Record<string, string> = {
    application_received: "Application confirmation",
    rejection: "Rejection",
    assessment_invite: "Assessment invite",
    assessment_completed: "Assessment completed",
    interview_invite: "Interview invite",
    interview_scheduled: "Interview booked",
    interview_canceled: "Interview canceled",
    offer: "Offer",
    recruiter_reachout: "Recruiter outreach",
  };
  return `${label[kind] ?? "Email"}${ats ? ` via ${ats}` : ""}: "${subject.slice(0, 120)}"`;
}

/**
 * Turns one job email into tracker state: classify (or take the agent's judgment), find or create the
 * application, record the event with its evidence, and move the stage. Safe to call twice with the same email.
 */
export async function ingestEmail(ctx: Ctx, item: IngestItem): Promise<IngestResult> {
  const provider = item.provider ?? "gmail";
  const [dup] = await ctx.db
    .select({ id: emails.id, status: emails.status, classification: emails.classification, confidence: emails.confidence, applicationId: emails.applicationId })
    .from(emails)
    .where(and(eq(emails.userId, ctx.userId), eq(emails.provider, provider), eq(emails.messageId, item.messageId)));
  if (dup) {
    return { message_id: item.messageId, status: "duplicate", classification: dup.classification as EmailKind, confidence: dup.confidence, evidence: [], company: null, role: null, application_id: dup.applicationId, email_id: dup.id };
  }

  const { timezone } = await getSettings(ctx);
  const auto: Classification = classifyEmail(item, { timezone });
  const hint = item.hint ?? {};
  const c: Classification = {
    ...auto,
    kind: hint.kind ?? auto.kind,
    company: hint.company ?? auto.company,
    role: hint.role ?? auto.role,
    deadlineAt: hint.deadlineAt ? new Date(hint.deadlineAt) : auto.deadlineAt,
    scheduledAt: hint.scheduledAt ? new Date(hint.scheduledAt) : auto.scheduledAt,
    // The agent read the email; its judgment is treated as high confidence.
    confidence: hint.kind ? Math.max(auto.confidence, 0.9) : auto.confidence,
    evidence: hint.kind ? [...auto.evidence, "agent judgment"] : auto.evidence,
  };
  const flags = injectionFlags(item.subject, item.text);
  const base = { message_id: item.messageId, classification: c.kind, confidence: c.confidence, evidence: c.evidence, company: c.company, role: c.role, ...(flags.length ? { injection_warning: flags } : {}) };

  if (c.kind === "not_job" || c.kind === "job_alert") {
    return { ...base, status: "skipped", application_id: null };
  }

  const { name: fromName, address } = parseAddress(item.from);
  const receivedAt = new Date(item.date);
  if (Number.isNaN(receivedAt.getTime())) throw new ToolError("invalid_date", `Email ${item.messageId} has an unreadable date.`);

  let reviewReason: string | null = null;
  let applicationId: string | null = null;

  if (hint.applicationId) {
    applicationId = (await getApplication(ctx, hint.applicationId)).id;
  }
  if (!applicationId && item.threadId) {
    const [prev] = await ctx.db
      .select({ applicationId: emails.applicationId })
      .from(emails)
      .where(and(eq(emails.userId, ctx.userId), eq(emails.provider, provider), eq(emails.threadId, item.threadId), isNotNull(emails.applicationId)))
      .orderBy(desc(emails.receivedAt))
      .limit(1);
    if (prev?.applicationId) applicationId = prev.applicationId;
  }

  let created = false;
  if (!applicationId) {
    if (!c.company) reviewReason = "no_company: could not tell which company sent this";
    else if (c.confidence < AUTO_APPLY_CONFIDENCE) reviewReason = `low_confidence: ${c.confidence}`;
    else if (c.kind === "recruiter_reachout") reviewReason = "recruiter_outreach: not tracked until the user is interested";
    else {
      const company = await ensureCompany(ctx, c.company, isPersonAddress(address) ? domainOf(address) : null);
      const m = await matchApplication(ctx, { companyId: company.id, title: c.role, reqId: c.reqId }, { allowOnlyOpen: true, minTitleScore: EMAIL_TITLE_SCORE });
      // A confirmation starts (or restarts) an application; any other email only moves one that exists.
      const startsApplication = c.kind === "application_received";
      let create = false;
      let newCycle = false;
      if (m && "application" in m) {
        const app = m.application;
        // Applying again after a rejection is a new cycle: the old record stays closed with its own history.
        if (startsApplication && (app.stage === "rejected" || app.stage === "withdrawn") && receivedAt > app.stageChangedAt) {
          create = true;
          newCycle = true;
        } else applicationId = app.id;
      } else if (m && "possible_duplicate" in m) {
        reviewReason = `possible_duplicate: ask before matching (${m.possible_duplicate.map((a) => `${a.id} ${a.title}`).join("; ")})`;
      } else if (m && "ambiguous" in m) {
        reviewReason = `ambiguous: ${m.ambiguous.length} applications at ${company.name} could match (${m.ambiguous.map((a) => `${a.id} ${a.title}`).join("; ")})`;
      } else if (!startsApplication && !isUnknownTitle(c.role)) {
        // A rejection or invite for a role nothing here matches. Never close or move a differently titled application.
        const open = (
          await ctx.db
            .select({ id: applications.id, title: applications.title, stage: applications.stage })
            .from(applications)
            .where(and(eq(applications.userId, ctx.userId), eq(applications.companyId, company.id), eq(applications.archived, false)))
        ).filter((a) => !CLOSED_STAGES.includes(a.stage));
        if (open.length) reviewReason = `ambiguous: no application at ${company.name} matches this role; ${open.length} open could be it (${open.map((a) => `${a.id} ${a.title}`).join("; ")})`;
        else create = true;
      } else create = true;
      if (create) {
        const saved = await saveApplication(
          ctx,
          {
            company: company.name,
            title: c.role ?? UNKNOWN_ROLE,
            reqId: c.reqId,
            source: c.ats ?? (address ? domainOf(address) : null),
            stage: "applied",
            appliedAt: receivedAt,
          },
          { forceNew: newCycle },
        );
        if (!saved.application) throw new ToolError("possible_duplicate", "That title is close to an existing application.", { field: "role", hint: "Ask which job this email belongs to, then ingest_mail action resolve with application_id." });
        applicationId = saved.application.id;
        created = true;
      }
    }
  } else if (c.confidence < AUTO_APPLY_CONFIDENCE && !hint.kind && !hint.applicationId) {
    // Same thread as a tracked application, but the content is unclear: link it without moving the stage.
    reviewReason = `low_confidence: ${c.confidence} (linked by thread)`;
  }

  const emailId = newId("em");
  await ctx.db
    .insert(emails)
    .values({
      id: emailId,
      userId: ctx.userId,
      provider,
      messageId: item.messageId,
      threadId: item.threadId ?? null,
      fromAddress: address,
      fromName,
      subject: item.subject?.slice(0, 500) ?? null,
      receivedAt,
      snippet: snippetOf(item.text),
      classification: c.kind,
      confidence: c.confidence,
      ats: c.ats,
      companyGuess: c.company,
      roleGuess: c.role,
      applicationId,
      status: reviewReason ? "needs_review" : "matched",
      reviewReason,
      createdAt: ctx.now(),
    })
    .onConflictDoNothing();

  if (reviewReason || !applicationId) {
    return { ...base, status: "needs_review", application_id: applicationId, review_reason: reviewReason ?? "unmatched", email_id: emailId };
  }

  if (!created && c.role && !isUnknownTitle(c.role)) {
    // A placeholder application learns its real title from the first email that names it.
    const app = await getApplication(ctx, applicationId);
    if (isUnknownTitle(app.title)) await ctx.db.update(applications).set({ title: c.role, titleNormalized: normalizeTitle(c.role), updatedAt: ctx.now() }).where(eq(applications.id, app.id));
  }
  const kind = (c.kind === "interview_scheduled" && c.round === "screen" ? "screen_scheduled" : EMAIL_EVENT[c.kind]) as EventKind;
  const data: Record<string, unknown> = { email_id: emailId, evidence: c.evidence, confidence: c.confidence, from: address, subject: item.subject };
  if (c.deadlineAt && !Number.isNaN(c.deadlineAt.getTime())) data.deadline_at = c.deadlineAt.toISOString();
  if (c.scheduledAt && !Number.isNaN(c.scheduledAt.getTime())) data.scheduled_at = c.scheduledAt.toISOString();
  if (c.kind === "interview_canceled") data.canceled = true;
  const res = await recordEvent(ctx, {
    applicationId,
    kind,
    occurredAt: receivedAt,
    source: "email",
    summary: summaryFor(c.kind, item.subject ?? "", c.ats),
    data,
    dedupeKey: `email:${provider}:${item.messageId}`,
  });
  if (isPersonAddress(address) && ["interview_invite", "recruiter_reachout", "offer", "rejection", "assessment_invite"].includes(c.kind)) {
    const app = await getApplication(ctx, applicationId);
    await linkContact(ctx, { applicationId, companyId: app.companyId, name: fromName, email: address, role: "recruiter" });
  }
  return { ...base, status: created ? "created_application" : "matched", application_id: applicationId, stage_before: res.stageBefore, stage_after: res.stageAfter, email_id: emailId };
}

/** Settles an email from the review queue: attach it to an application, create one for it, or ignore it. */
export async function resolveEmail(
  ctx: Ctx,
  r: { emailId: string; action: "assign" | "create" | "ignore"; applicationId?: string; company?: string; title?: string; kind?: EmailKind },
) {
  const [row] = await ctx.db
    .select()
    .from(emails)
    .where(and(eq(emails.id, r.emailId), eq(emails.userId, ctx.userId)));
  if (!row) throw new ToolError("not_found", `No email with id ${r.emailId}. get_briefing lists emails needing review.`);
  if (r.action === "ignore") {
    await ctx.db.update(emails).set({ status: "ignored", reviewReason: null }).where(eq(emails.id, row.id));
    return { email_id: row.id, status: "ignored" };
  }
  let applicationId = r.applicationId ?? null;
  if (r.action === "create") {
    const company = r.company ?? row.companyGuess;
    const title = r.title ?? row.roleGuess ?? UNKNOWN_ROLE;
    if (!company) throw new ToolError("missing_fields", "Give company (and ideally title) to create an application from this email.", { field: "company", hint: "Call ingest_mail action resolve with company and title." });
    const saved = await saveApplication(ctx, { company, title, source: row.ats ?? null, appliedAt: row.receivedAt });
    if (!saved.application) throw new ToolError("possible_duplicate", "That title is close to an existing application.", { field: "title", hint: "Ask which job this is, then resolve with application_id." });
    applicationId = saved.application.id;
  }
  if (!applicationId) throw new ToolError("missing_fields", "assign needs application_id.");
  await getApplication(ctx, applicationId);
  const kind = (r.kind ?? row.classification) as EmailKind;
  await ctx.db.update(emails).set({ status: "matched", reviewReason: null, applicationId, classification: kind }).where(eq(emails.id, row.id));
  const eventKind = EMAIL_EVENT[kind] as EventKind | undefined;
  const res = await recordEvent(ctx, {
    applicationId,
    kind: eventKind ?? "note",
    occurredAt: row.receivedAt,
    source: "email",
    summary: summaryFor(kind, row.subject ?? "", row.ats),
    data: { email_id: row.id, from: row.fromAddress, subject: row.subject, resolved_by: "agent" },
    dedupeKey: `email:${row.provider}:${row.messageId}`,
  });
  return { email_id: row.id, status: "matched", application_id: applicationId, stage_before: res.stageBefore, stage_after: res.stageAfter };
}
