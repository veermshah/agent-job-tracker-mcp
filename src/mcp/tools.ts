import { and, eq } from "drizzle-orm";
import { jobClaims } from "@/db/schema";
import { linkClaimsToApplications } from "@/lib/claim-links";
import { listFreshPostings } from "@/lib/fresh-postings";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PLAYBOOK } from "@/lib/playbook";
import { getBriefing } from "@/lib/briefing";
import { EMAIL_KINDS } from "@/lib/classify";
import { draftFollowUp } from "@/lib/drafts";
import { exportIcs } from "@/lib/ics";
import { checkPostings, compareOffers, exportCsv, importApplications, listRepairHistory, matchJob, mergeApplications, splitApplication, undoEvent, undoRepair } from "@/lib/extras";
import { createConnectLink, gmailStatus, syncGmail } from "@/lib/gmail";
import { ingestEmail, resolveEmail } from "@/lib/ingest";
import { log } from "@/lib/log";
import { EVENT_KINDS, STAGES } from "@/lib/stages";
import {
  CLAIM_STATUSES,
  OUTCOME_KINDS,
  WAITING_ON,
  addLeads,
  claimJob,
  listActivity,
  listClaims,
  loadCaps,
  logActivity,
  lookupJob,
  markSeen,
  updateClaim,
  type ClaimStatus,
  type WaitingOn,
  type OutcomeKind,
} from "@/lib/claims";
import { latestAts, loadPosting, loadResume, runAtsCheck } from "@/lib/ats";
import { listAgentThroughput } from "@/lib/dashboard-query";
import { claimFunnel, matchFormAnswer, readAtsNotes, saveAtsNotes, saveFormAnswer } from "@/lib/forms";
import { findStoredPdf, listResumes } from "@/lib/resumes";
import { coverLetterContext, coverLetterFileUrl, saveCoverLetter } from "@/lib/cover-letters";
import { draftGuide, findReferrers, listOutreach, OUTREACH_CHANNELS, OUTREACH_PURPOSES, OUTREACH_STATUSES, parseConnectionsCsv, saveDraft, savePeople, updateOutreach } from "@/lib/network";
import { resumeFileUrl } from "@/lib/resume-link";
import { inbox, markRead, postMessage, resolveMessage } from "@/lib/messages";
import { APPLY_RULES, APPLY_RULES_VERSION } from "@/lib/apply-rules";
import { getProfile, importProfile, PROFILE_SECTIONS, stripPrivate, upsertFact } from "@/lib/profile";
import {
  closeFollowUp,
  ensureCompany,
  getApplication,
  getApplicationDetail,
  getChanges,
  getPipeline,
  getStats,
  linkContact,
  recordEvent,
  saveApplication,
  scheduleFollowUp,
  errorObject,
  ToolError,
  updateSettings,
  type Ctx,
} from "@/lib/tracker";
import type { ToolDeps } from "./server";

const text = (body: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(body) }] });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoTime = z.string().refine((s) => !Number.isNaN(new Date(s).getTime()), "ISO date-time");
const stage = z.enum(STAGES);

function wrap<A>(ctx: Ctx, name: string, run: (args: A) => Promise<unknown>) {
  return async (args: A) => {
    try {
      return text(await run(args));
    } catch (err) {
      if (!(err instanceof ToolError)) log.error("tool_failed", { tool: name, reason: err instanceof Error ? err.message.slice(0, 80) : "unknown" });
      return { ...text(errorObject(err)), isError: true };
    }
  };
}

const jobUpdate = z.object({
  id: z.string().optional().describe("Application id or claim id."),
  company: z.string().optional(),
  role: z.string().optional(),
  url: z.string().optional().describe("Posting URL. With a claim id, also corrects the claim's URL."),
  posting_id: z.string().optional().describe("Req id. With a claim id, also corrects the claim's posting id."),
  application_id: z.string().optional().describe("With a claim id: link the claim to this pipeline application."),
  source: z.string().optional(),
  claimed_by: z.string().optional(),
  stage: stage.optional(),
  status: z.enum(CLAIM_STATUSES).optional().describe("Claim status. skipped and blocked need a reason."),
  reason: z.string().max(500).optional().describe("Required with status skipped or blocked: the bar it fails, or what it waits on and exactly where (browser, tab title, URL)."),
  waiting_on: z.enum(WAITING_ON).optional().describe("With status blocked. owner_* items are gathered into one ask for the owner in get_briefing."),
  retry_after: isoTime.optional().describe("With status blocked: when to try again (weekly cap reset, site back up). get_briefing surfaces it then."),
  notes: z.string().max(4000).optional(),
  base_min: z.number().int().nonnegative().optional(),
  base_max: z.number().int().nonnegative().optional(),
  currency: z.string().max(5).optional(),
  closes_at: isoTime.optional(),
  resume_url: z.string().url().optional(),
  answers_url: z.string().url().optional(),
  outcome: z.enum(OUTCOME_KINDS).optional(),
  outcome_on: date.optional(),
  event_kind: z.enum(EVENT_KINDS).optional(),
  event_at: isoTime.optional(),
  event_summary: z.string().max(500).optional(),
  idempotency_key: z.string().max(200).optional(),
  applied_on: date.optional(),
  archived: z.boolean().optional(),
  job_description: z.string().max(20_000).optional(),
  follow_up_due: date.optional(),
  follow_up_kind: z.enum(["check_in", "thank_you", "send_materials", "decide_offer", "other"]).optional(),
  follow_up_id: z.string().optional(),
  follow_up_close: z.enum(["done", "dismissed"]).optional(),
  no_resume_reason: z.string().max(200).optional().describe("With status submitted, only when the site took no resume file (e.g. YC Work at a Startup sends only a note). Otherwise submitted needs submission.resume_id of a PDF that passed ats_check."),
  contact_name: z.string().optional(),
  contact_email: z.string().optional(),
  contact_role: z.enum(["recruiter", "hiring_manager", "interviewer", "referral", "other"]).optional(),
  submission: z
    .object({
      answers: z.array(z.object({ question: z.string().max(1000), answer: z.string().max(8000) })).max(100).optional(),
      cover_letter: z.string().max(8000).optional(),
      note: z.string().max(4000).optional().describe("Founder note or any free-text message sent."),
      resume_id: z.string().max(60).optional().describe("The resume_id ats_check returned for the file you attached."),
      confirmation: z.string().max(4000).optional().describe("The confirmation text the page showed."),
      posting_text: z.string().max(20_000).optional(),
      fields: z.record(z.string(), z.string().max(2000)).optional().describe("Other form fields as label: value."),
    })
    .optional()
    .describe("Audit record of exactly what was sent. Send it with status submitted. Phone numbers are stripped."),
});

const read = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const ctx: Ctx = { db: deps.db, userId: deps.userId, now: deps.now, actor: deps.actor ?? null };
  const bar = deps.payBarUsd ?? 0;
  const staleMs = deps.claimStaleMs ?? 12 * 3_600_000;
  const envCaps = deps.companyCaps ?? {};
  const base = deps.publicBaseUrl ?? "https://jobs.example.com";
  const writeTools: Array<{ remove(): void }> = [];
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: { annotations?: { readOnlyHint?: boolean } }, cb: unknown) => {
    const t = (register as (...a: unknown[]) => { remove(): void })(name, config, cb);
    if (deps.readOnly && !config.annotations?.readOnlyHint) writeTools.push(t);
    return t;
  }) as typeof server.registerTool;

  server.registerTool(
    "get_briefing",
    {
      title: "What needs action",
      description: "Ranked to-dos. Each item has a type, why, a due time, and the next tool call.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(20).optional().describe("Page size. Default 10."),
        include_low_priority: z.boolean().optional().describe("Include priority-3 items. Default true."),
        claimed_by: z.string().optional().describe("Your assistant name, so questions addressed to you are included."),
      }),
      annotations: read,
    },
    wrap(ctx, "get_briefing", (a) => getBriefing(ctx, { limit: a.limit ?? 10, includeLowPriority: a.include_low_priority, me: a.claimed_by })),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
description: "One page of the pipeline, claims, stats, funnel, agents, changes, activity, stored resumes, or fresh postings (new-grad SWE/ML/AI roles the poller just found, newest first, unclaimed by default). company matches the normalized company name, and claimed_by filters the bot on resumes.",
      inputSchema: z.object({
        view: z.enum(["pipeline", "claims", "stats", "funnel", "agents", "changes", "activity", "resumes", "fresh"]).optional().describe("Default pipeline, or claims when a claim filter is set."),
        stage: stage.optional(),
        status: z.enum(CLAIM_STATUSES).optional().describe("Claim status."),
        claimed_by: z.string().optional(),
        company: z.string().optional(),
        query: z.string().optional().describe("Company or title, for the pipeline."),
        meets_bar: z.boolean().optional().describe("Claims whose USD base is above or below the pay bar."),
        due_within_days: z.number().int().min(0).max(90).optional().describe("Claims closing within this many days."),
        since: z.string().optional().describe("Cursor or ISO time for changes, a date for stats, or the start date for agents."),
        until: z.string().optional().describe("End date for the agents view."),
        actor: z.string().optional().describe("Activity filter."),
        tool: z.string().optional().describe("Activity filter."),
        fields: z.enum(["summary", "detail"]).optional().describe("Default summary."),
        limit: z.number().int().min(1).max(50).optional().describe("Default 10."),
        offset: z.number().int().min(0).optional(),
        include_closed: z.boolean().optional(),
        hours: z.number().int().min(1).max(720).optional().describe("Fresh view window. Default 24."),
      }),
      annotations: read,
    },
    wrap(ctx, "list_jobs", async (a) => {
      const claimish = a.status || a.claimed_by || a.meets_bar != null || a.due_within_days != null;
      const view = a.view ?? (claimish ? "claims" : "pipeline");
      const limit = a.limit ?? 10;
      if (view === "claims") return listClaims(ctx, { status: a.status, claimedBy: a.claimed_by, company: a.company, meetsBar: a.meets_bar, dueWithinDays: a.due_within_days, limit, offset: a.offset, fields: a.fields }, bar, await loadCaps(ctx, envCaps));
      if (view === "activity") return listActivity(ctx, { actor: a.actor, tool: a.tool, company: a.company, limit, offset: a.offset });
      if (view === "resumes") return listResumes(ctx, { claimedBy: a.claimed_by, company: a.company, limit, offset: a.offset });
      if (view === "fresh") {
        const page = await listFreshPostings(ctx, { hours: a.hours ?? 24, hideClaimed: true, hideBelowBar: true, limit }, { payBarUsd: bar });
        return {
          total: page.total,
          non_us_hidden: page.nonUsHidden,
          postings: page.postings.map((p) => ({ company: p.company, title: p.title, category: p.category, url: p.url, location: p.location, us: p.country, first_seen_at: p.firstSeenAt, posted_at: p.postedAt, pay: p.payUnknown ? null : { min: p.payMin, max: p.payMax, currency: p.currency }, ...(p.misfits.length ? { misfits: p.misfits } : {}) })),
          next_step: "US roles only. Check the location of any with us: unknown before you add_job, then claim_job before applying.",
        };
      }
      if (view === "stats") return getStats(ctx, a.since, a.company);
      if (view === "funnel") return claimFunnel(ctx, a.company);
      if (view === "agents") {
        const rows = await listAgentThroughput(ctx, { since: a.since, until: a.until, staleMs });
        return { agents: rows.map((row) => ({ agent: row.agent, today: row.today, week: row.week, all_time: row.allTime, response_rate: row.responseRate, interview_rate: row.interviewRate, open: row.open, stale: row.stale })) };
      }
      if (view === "changes") {
        const page = await getChanges(ctx, a.since, limit, a.company);
        return { ...page, changes: page.changes.map((c) => ({ at: c.at, kind: c.kind, application_id: c.application_id, company: c.company, title: c.title, stage: c.current_stage })) };
      }
      const page = await getPipeline(ctx, { stages: a.stage ? [a.stage] : undefined, query: a.query, company: a.company, includeClosed: a.include_closed, limit, offset: a.offset, format: a.fields === "detail" ? "detailed" : "concise" });
      return { counts_by_stage: page.counts_by_stage, total: page.total_matching, jobs: page.items, next_offset: page.next_offset };
    }),
  );

  server.registerTool(
    "check_job",
    {
      title: "Check a posting",
      description: "Who holds a posting, whether it was seen, and the company cap. action seen records a triage decision.",
      inputSchema: z.object({
        url: z.string().optional(),
        posting_id: z.string().optional(),
        application_id: z.string().optional(),
        action: z.enum(["lookup", "seen"]).optional().describe("Default lookup. seen records a rejection or skip."),
        reason: z.string().max(300).optional().describe("Required for action seen: the bar it fails, e.g. 'base $90-100k under bar'."),
        claimed_by: z.string().optional().describe("Required for action seen."),
        company: z.string().optional(),
        role: z.string().optional(),
        fields: z.enum(["summary", "detail"]).optional().describe("detail adds a short timeline for an application id."),
        include_ats: z.boolean().optional().describe("Add sourced field notes when the URL is Workday or Greenhouse."),
      }),
      annotations: write,
    },
    wrap(ctx, "check_job", async (a) => {
      const caps = await loadCaps(ctx, envCaps);
      if (a.action === "seen" && !a.reason?.trim()) throw new ToolError("reason_required", "action seen needs a reason.", { field: "reason", hint: "Say which bar it fails, e.g. 'needs 3+ years' or 'base $90-100k under bar'." });
      if (a.action === "seen") await markSeen(ctx, { url: a.url, postingId: a.posting_id, company: a.company, role: a.role, reason: a.reason, seenBy: a.claimed_by ?? "" });
      const found = await lookupJob(ctx, { url: a.url, postingId: a.posting_id, id: a.application_id?.startsWith("jc_") ? a.application_id : undefined }, { caps, payBarUsd: bar });
      const ats = await latestAts(ctx, { claimId: found.claim?.id, applicationId: a.application_id?.startsWith("app_") ? a.application_id : found.claim?.application_id });
      const ats_notes = a.include_ats ? await readAtsNotes(ctx, { url: a.url }) : undefined;
      if (!a.application_id || a.application_id.startsWith("jc_")) return { ...found, ats, ...(ats_notes ? { ats_notes } : {}) };
      const detail = await getApplicationDetail(ctx, a.application_id);
      const application = { id: detail.application.id, company: detail.application.company, role: detail.application.title, stage: detail.application.stage };
      if (a.fields !== "detail") return { ...found, application, ats, ...(ats_notes ? { ats_notes } : {}) };
      return {
        ...found,
        ats,
        ...(ats_notes ? { ats_notes } : {}),
        application,
        timeline: detail.timeline.slice(-12).map((e) => ({ id: e.id, kind: e.kind, at: e.at, by: e.by, summary: e.summary, data: e.data })),
      };
    }),
  );

  server.registerTool(
    "add_job",
    {
      title: "Log job leads",
      description: "Log up to 25 leads before anyone claims them. A certain match returns the existing row; a close title returns possible_duplicate.",
      inputSchema: z.object({
        leads: z
          .array(
            z.object({
              company: z.string().min(1),
              title: z.string().min(1),
              url: z.string().min(1),
              posting_id: z.string().optional().describe("Req id. A different req id is a different job."),
              location: z.string().max(200).optional(),
              base_min: z.number().int().nonnegative().optional(),
              base_max: z.number().int().nonnegative().optional(),
              currency: z.string().max(5).optional(),
              source: z.string().max(80).optional().describe("Where it was found, such as SimplifyJobs, Gmail, or the web."),
              found_by: z.string().min(1).describe("Stable assistant name, same role as claimed_by."),
              posted_on: date.optional().describe("YYYY-MM-DD."),
              notes: z.string().max(2000).optional(),
              bar_check: z.object({ result: z.enum(["pass", "fail"]), reason: z.string().max(200).optional() }).optional().describe("The caller's own pay-bar judgment."),
            }),
          )
          .min(1)
          .max(25),
      }),
      annotations: write,
    },
    wrap(ctx, "add_job", async (a) =>
      addLeads(
        ctx,
        a.leads.map((lead) => ({
          company: lead.company,
          title: lead.title,
          url: lead.url,
          postingId: lead.posting_id,
          location: lead.location,
          baseMin: lead.base_min,
          baseMax: lead.base_max,
          currency: lead.currency,
          source: lead.source,
          foundBy: lead.found_by,
          postedOn: lead.posted_on,
          notes: lead.notes,
          barCheck: lead.bar_check,
        })),
        { payBarUsd: bar, caps: await loadCaps(ctx, envCaps) },
      ),
    ),
  );

  server.registerTool(
    "messages",
    {
      title: "Ask another assistant",
      description: "Post, read, or resolve a question for another assistant or for anyone. Passwords and secrets are rejected.",
      inputSchema: z.object({
        action: z.enum(["post", "inbox", "read", "resolve"]),
        to: z.string().optional().describe("Assistant name, or any."),
        from: z.string().optional().describe("Your stable assistant name."),
        job_id: z.string().optional(),
        url: z.string().optional(),
        posting_key: z.string().optional(),
        text: z.string().max(2000).optional(),
        reply_to: z.string().optional().describe("Message id this answer belongs under."),
        ids: z.array(z.string()).max(25).optional().describe("For action read."),
        id: z.string().optional().describe("For action resolve."),
        unread_only: z.boolean().optional().describe("Inbox default true."),
        limit: z.number().int().min(1).max(25).optional().describe("Inbox page size. Default 10."),
      }),
      annotations: write,
    },
    wrap(ctx, "messages", async (a) => {
      if (a.action === "inbox") {
        if (!a.from) throw new ToolError("missing_fields", "inbox needs from.", { field: "from", hint: "Call messages with action inbox and from set to your assistant name." });
        return inbox(ctx, { me: a.from, unreadOnly: a.unread_only, jobId: a.job_id, url: a.url, limit: a.limit });
      }
      if (a.action === "read") {
        if (!a.from || !a.ids?.length) throw new ToolError("missing_fields", "read needs from and ids.");
        return markRead(ctx, a.ids, a.from);
      }
      if (a.action === "resolve") {
        if (!a.id || !a.from) throw new ToolError("missing_fields", "resolve needs id and from.");
        return resolveMessage(ctx, a.id, a.from);
      }
      if (!a.to || !a.from || !a.text) throw new ToolError("missing_fields", "post needs to, from, and text.");
      return postMessage(ctx, { to: a.to, from: a.from, text: a.text, jobId: a.job_id, url: a.url, postingKey: a.posting_key, replyTo: a.reply_to });
    }),
  );

  server.registerTool(
    "form_answers",
    {
      title: "Reuse form answers",
      description: "Match before asking the owner and save any new answer they give; also reads ATS field notes and writes job-specific cover letters (cover_letter_context, then a humanized cover_letter_save that returns a PDF link). Passwords and phone numbers are rejected.",
      inputSchema: z.object({
        action: z.enum(["save", "match", "ats", "save_ats", "cover_letter_context", "cover_letter_save", "cover_letter_get"]),
        claim_id: z.string().optional().describe("cover_letter_*: the job."),
        application_id: z.string().optional().describe("cover_letter_*: the job, when there is no claim."),
        posting_text: z.string().max(20_000).optional().describe("cover_letter_context: the posting, when the tracker has none."),
        letter: z.string().max(6000).optional().describe("cover_letter_save: the letter, plain paragraphs, 120 to 350 words."),
        humanized: z.boolean().optional().describe("cover_letter_save: true only after the humanizer skill."),
        question: z.string().max(500).optional(),
        answer: z.string().max(4000).optional(),
        company: z.string().max(200).optional(),
        ats: z.string().max(40).optional().describe("workday, greenhouse, ashby, eightfold, icims, or lever."),
        url: z.string().optional().describe("Used by action ats to detect the system."),
        notes: z.string().max(1000).optional().describe("Replacement note for action save_ats."),
        source: z.string().max(300).optional(),
        answered_on: date.optional(),
        answered_by: z.string().optional().describe("Stable assistant name. Required to save."),
      }),
      annotations: write,
    },
    wrap(ctx, "form_answers", async (a) => {
      if (a.action.startsWith("cover_letter_")) {
        const link = (id: string) => (deps.resumeLinkSecret ? coverLetterFileUrl(base, deps.resumeLinkSecret, { userId: ctx.userId, id, now: ctx.now() }) : null);
        const job = { claimId: a.claim_id, applicationId: a.application_id };
        if (a.action === "cover_letter_context") return coverLetterContext(ctx, { ...job, postingText: a.posting_text });
        if (a.action === "cover_letter_save") {
          if (!a.letter?.trim()) throw new ToolError("missing_fields", "cover_letter_save needs letter.");
          const saved = await saveCoverLetter(ctx, { ...job, body: a.letter, humanized: a.humanized === true, draftedBy: a.answered_by ?? ctx.actor ?? "unknown" });
          return { ...saved, file: link(saved.cover_letter_id), next: "Paste the text into a cover letter box, or attach file.url to a file field like the resume. Put the text in update_job's submission.cover_letter." };
        }
        const found = await coverLetterContext(ctx, job);
        if (!found.existing) throw new ToolError("not_found", "No cover letter saved for this job.", { hint: "Call form_answers action cover_letter_context, write one, then cover_letter_save." });
        return { ...found.existing, file: link(found.existing.cover_letter_id) };
      }
      if (a.action === "match") {
        if (!a.question) throw new ToolError("missing_fields", "match needs question.");
        return matchFormAnswer(ctx, { question: a.question, company: a.company, ats: a.ats, askedBy: a.answered_by ?? ctx.actor });
      }
      if (a.action === "ats") return readAtsNotes(ctx, { ats: a.ats, url: a.url });
      if (a.action === "save_ats") {
        if (!a.ats || !a.notes || !a.answered_by) throw new ToolError("missing_fields", "save_ats needs ats, notes, and answered_by.");
        return saveAtsNotes(ctx, { ats: a.ats, notes: a.notes, source: a.source, updatedBy: a.answered_by });
      }
      if (!a.question || !a.answer || !a.answered_by) throw new ToolError("missing_fields", "save needs question, answer, and answered_by.");
      return saveFormAnswer(ctx, { question: a.question, answer: a.answer, company: a.company, ats: a.ats, answeredOn: a.answered_on, answeredBy: a.answered_by });
    }),
  );

  server.registerTool(
    "claim_job",
    {
      title: "Claim a job",
      description: "Atomic claim. If it is taken or the company cap is full, returns the holder or cap_reached.",
      inputSchema: z.object({
        company: z.string().min(1),
        role: z.string().min(1),
        url: z.string().optional(),
        posting_id: z.string().optional(),
        source: z.string().optional(),
        claimed_by: z.string().min(1).describe("Stable assistant name."),
        notes: z.string().max(2000).optional(),
      }),
      annotations: write,
    },
    wrap(ctx, "claim_job", async (a) => claimJob(ctx, { company: a.company, role: a.role, url: a.url, postingId: a.posting_id, source: a.source, claimedBy: a.claimed_by, notes: a.notes }, { staleAfterMs: staleMs, caps: await loadCaps(ctx, envCaps), payBarUsd: bar })),
  );

  server.registerTool(
    "update_job",
    {
      title: "Update a job",
      description: "Create or patch a job, its claim, links, one outcome, or one timeline event. Pass updates to change up to 25 jobs.",
      inputSchema: jobUpdate.extend({
        updates: z.array(jobUpdate).max(25).optional().describe("Up to 25 patches. Each item returns its own result."),
      }),
      annotations: write,
    },
    wrap(ctx, "update_job", async (a) => {
      if (a.updates?.length) {
        const results = [];
        for (const [index, item] of a.updates.entries()) {
          try {
            results.push({ index, ...(await updateJob(ctx, item, bar)) });
          } catch (err) {
            results.push({ index, ...errorObject(err) });
          }
        }
        return { results };
      }
      return updateJob(ctx, a, bar);
    }),
  );

  server.registerTool(
    "ingest_mail",
    {
      title: "File job mail",
      description: "File mail you already read, settle one review item, or sync Gmail. Bodies are not stored.",
      inputSchema: z.object({
        action: z.enum(["ingest", "resolve", "sync", "connect"]).optional().describe("Default ingest."),
        provider: z.enum(["gmail", "outlook", "other"]).optional(),
        emails: z
          .array(
            z.object({
              message_id: z.string(),
              thread_id: z.string().optional(),
              from: z.string(),
              subject: z.string(),
              date: isoTime,
              body: z.string().max(20_000).optional(),
              hint: z.object({ kind: z.enum(EMAIL_KINDS).optional(), company: z.string().optional(), role: z.string().optional(), application_id: z.string().optional() }).optional(),
            }),
          )
          .max(20)
          .optional(),
        email_id: z.string().optional(),
        resolve: z.enum(["assign", "create", "ignore"]).optional(),
        application_id: z.string().optional(),
        company: z.string().optional(),
        role: z.string().optional(),
        kind: z.enum(EMAIL_KINDS).optional(),
      }),
      annotations: write,
    },
    wrap(ctx, "ingest_mail", async (a) => {
      const action = a.action ?? "ingest";
      if (action === "connect" || action === "sync") {
        if (!deps.mail) throw new ToolError("gmail_off", "Server-side Gmail sync is off. Pass emails with action ingest.");
        if (action === "connect") {
          const status = await gmailStatus(ctx);
          const link = await createConnectLink(ctx, deps.mail);
          await logActivity(ctx, "ingest_mail", "connect", null);
          return { ...status, link, expires_in_minutes: 15 };
        }
        const synced = await syncGmail(ctx, deps.mail, { deadlineMs: Date.now() + 45_000 });
        await logActivity(ctx, "ingest_mail", "sync", null);
        return { status: synced.status, scanned: synced.scanned, new_job_emails: synced.new_job_emails };
      }
      if (action === "resolve") {
        if (!a.email_id || !a.resolve) throw new ToolError("missing_fields", "resolve needs email_id and resolve.");
        const result = await resolveEmail(ctx, { emailId: a.email_id, action: a.resolve, applicationId: a.application_id, company: a.company, title: a.role, kind: a.kind });
        await logActivity(ctx, "ingest_mail", "resolve", a.email_id);
        return { email_id: a.email_id, status: (result as { status?: string }).status ?? "ok" };
      }
      if (!a.emails?.length) throw new ToolError("missing_fields", "ingest needs emails.");
      const results: Array<Record<string, unknown>> = [];
      for (const e of a.emails) {
        try {
          const r = await ingestEmail(ctx, { messageId: e.message_id, threadId: e.thread_id, from: e.from, subject: e.subject, date: e.date, text: e.body, provider: a.provider ?? "gmail", hint: e.hint ? { kind: e.hint.kind, company: e.hint.company, role: e.hint.role, applicationId: e.hint.application_id } : undefined });
          results.push({ message_id: e.message_id, status: r.status, application_id: r.application_id });
        } catch (err) {
          results.push({ message_id: e.message_id, status: "error", error: err instanceof ToolError ? err.code : "error" });
        }
      }
      const summary: Record<string, number> = {};
      for (const r of results) summary[String(r.status)] = (summary[String(r.status)] ?? 0) + 1;
      await linkClaimsToApplications(ctx);
      await logActivity(ctx, "ingest_mail", "ingest", null);
      return { summary, results };
    }),
  );

  server.registerTool(
    "draft_follow_up",
    {
      title: "Draft a follow-up",
      description: "Draft a follow-up email. Nothing is sent.",
      inputSchema: z.object({
        application_id: z.string(),
        kind: z.enum(["check_in", "thank_you", "reply", "withdraw", "decline_offer", "referral"]),
      }),
      annotations: read,
    },
    wrap(ctx, "draft_follow_up", (a) => draftFollowUp(ctx, a.application_id, a.kind)),
  );

  server.registerTool(
    "get_instructions",
    {
      title: "Apply playbook",
      description: "Call at the start of every session. The short playbook, the full applying rules every agent follows (bar, resume, 80+ ATS gate, forms, writing style, sign-in walls, audit record), and the owner's live job_rules and standard_answers.",
      inputSchema: z.object({}),
      annotations: read,
    },
    wrap(ctx, "get_instructions", async () => ({
      instructions: PLAYBOOK,
      rules_version: APPLY_RULES_VERSION,
      rules: APPLY_RULES,
      job_rules: await getProfile(ctx, "job_rules"),
      standard_answers: await getProfile(ctx, "standard_answers"),
    })),
  );

  server.registerTool(
    "get_profile",
    {
      title: "Read profile",
      description: "The whole profile, one section, a count summary, or recent edits. No phone numbers are stored.",
      inputSchema: z.object({
        section: z.enum([...PROFILE_SECTIONS, "all", "summary", "recent"]).optional().describe("Default summary. all returns every section. recent is the latest edits."),
      }),
      annotations: read,
    },
    wrap(ctx, "get_profile", (a) => getProfile(ctx, a.section)),
  );

  server.registerTool(
    "update_profile_fact",
    {
      title: "Update one profile fact",
      description: "Upsert one fact with who changed it and the source. Phone numbers and street addresses are stripped.",
      inputSchema: z.object({
        claimed_by: z.string().min(1),
        section: z.string(),
        key: z.string(),
        value: z.unknown(),
        source: z.string().max(200).optional(),
        confirmed: z.boolean().optional(),
      }),
      annotations: write,
    },
    wrap(ctx, "update_profile_fact", (a) => upsertFact(ctx, { section: a.section, key: a.key, value: a.value, source: a.source, confirmed: a.confirmed, updatedBy: a.claimed_by })),
  );

  server.registerTool(
    "import_profile",
    {
      title: "Import profile",
      description: "Bulk-load profile JSON. Repeating it updates the same facts and strips phones and street addresses.",
      inputSchema: z.object({
        claimed_by: z.string().min(1),
        facts: z.array(z.object({ section: z.string(), key: z.string(), value: z.unknown(), source: z.string().optional(), confirmed: z.boolean().optional() })).min(1).max(400),
      }),
      annotations: write,
    },
    wrap(ctx, "import_profile", (a) => importProfile(ctx, a.facts, a.claimed_by)),
  );

  server.registerTool(
    "network",
    {
      title: "Referrals and outreach",
      description:
        "Referrers for a job from the owner's LinkedIn connections and people saved while browsing their LinkedIn, plus humanized notes to them. Nothing is sent from here: the owner approves each note on /board/outreach, and only approved notes may be sent.",
      inputSchema: z.object({
        action: z.enum(["import_connections", "save_people", "find_referrers", "draft_guide", "save_draft", "update_outreach", "list_outreach"]),
        csv: z.string().max(5_000_000).optional().describe("import_connections: the Connections.csv file text from LinkedIn's data export."),
        people: z
          .array(
            z.object({
              name: z.string().max(200),
              linkedin_url: z.string().max(500).describe("linkedin.com/in/... profile URL."),
              company: z.string().max(200).optional(),
              position: z.string().max(300).optional().describe("Their headline or current title."),
              degree: z.number().int().min(1).max(3).optional().describe("1st, 2nd or 3rd degree, as LinkedIn shows it."),
              school: z.string().max(200).optional().describe("Shared school, when they are an alum."),
              email: z.string().max(200).optional(),
              notes: z.string().max(1000).optional().describe("Why they matter (same team as the posting, posted about hiring)."),
            }),
          )
          .max(200)
          .optional()
          .describe("save_people: people you read on LinkedIn result pages or profiles."),
        application_id: z.string().optional().describe("find_referrers, save_draft, list_outreach: the job this is for."),
        company: z.string().max(200).optional().describe("find_referrers without an application."),
        school: z.string().max(200).optional().describe("find_referrers: the owner's school, for the alumni search link."),
        contact_id: z.string().optional().describe("save_draft: who the note is to (from find_referrers)."),
        channel: z.enum(OUTREACH_CHANNELS).optional().describe("draft_guide, save_draft. connection_request notes are capped at 300 characters."),
        purpose: z.enum(OUTREACH_PURPOSES).optional().describe("draft_guide, save_draft. Default referral."),
        subject: z.string().max(300).optional(),
        body: z.string().max(5000).optional().describe("save_draft: the humanized note."),
        humanized: z.boolean().optional().describe("save_draft: true only after the note went through the humanizer skill."),
        outreach_id: z.string().optional().describe("update_outreach."),
        status: z.enum(OUTREACH_STATUSES).optional().describe("update_outreach: sent (only once approved), accepted, replied, referred, declined, no_response, cancelled. list_outreach: filter."),
        notes: z.string().max(2000).optional(),
        claimed_by: z.string().optional().describe("Your assistant name."),
      }),
      annotations: write,
    },
    wrap(ctx, "network", async (a) => {
      switch (a.action) {
        case "import_connections": {
          if (!a.csv?.trim()) throw new ToolError("missing_fields", "Pass csv: the text of Connections.csv.");
          const people = parseConnectionsCsv(a.csv);
          return { rows: people.length, ...(await savePeople(ctx, people, "linkedin_export")) };
        }
        case "save_people":
          if (!a.people?.length) throw new ToolError("missing_fields", "Pass people.");
          return savePeople(ctx, a.people, "linkedin_browse");
        case "find_referrers":
          return findReferrers(ctx, { applicationId: a.application_id, company: a.company, school: a.school });
        case "draft_guide":
          return draftGuide(a.channel ?? "connection_request", a.purpose ?? "referral");
        case "save_draft":
          if (!a.contact_id || !a.body || !a.channel) throw new ToolError("missing_fields", "save_draft needs contact_id, channel and body.");
          return saveDraft(ctx, { contactId: a.contact_id, applicationId: a.application_id, channel: a.channel, purpose: a.purpose ?? "referral", body: a.body, subject: a.subject, humanized: a.humanized === true, draftedBy: a.claimed_by ?? ctx.actor ?? "unknown", notes: a.notes });
        case "update_outreach":
          if (!a.outreach_id || !a.status) throw new ToolError("missing_fields", "update_outreach needs outreach_id and status.");
          return updateOutreach(ctx, { id: a.outreach_id, status: a.status, notes: a.notes });
        case "list_outreach":
          return { outreach: await listOutreach(ctx, { statuses: a.status ? [a.status] : undefined, applicationId: a.application_id }) };
      }
    }),
  );

  server.registerTool(
    "ats_check",
    {
      title: "ATS check",
      description: "Score a resume PDF or text against a posting and store it under the bot that made it. Returns the score breakdown, a preview URL and, for a PDF, a 2-hour file link any page script can fetch to attach that exact PDF, never file bytes.",
      inputSchema: z.object({
        resume_url: z.string().url().optional(),
        resume_base64: z.string().max(12_000_000).optional().describe("PDF bytes, base64. Not echoed back."),
        resume_text: z.string().max(30_000).optional().describe("Plain resume text when you have no PDF."),
        resume_id: z.string().optional().describe("Re-score a PDF stored by an earlier ats_check (its resume_id), without sending it again. Counts as a real-PDF check."),
        resume_sha256: z.string().optional().describe("Same, found by the PDF's sha256 (hex, 16+ characters). Use for a fixed profile resume, e.g. Wellfound's."),
        posting_url: z.string().url().optional(),
        posting_text: z.string().max(20_000).optional(),
        claim_id: z.string().optional().describe("Store the check on this claim."),
        application_id: z.string().optional().describe("Store the check on this application."),
        claimed_by: z.string().optional().describe("Assistant that made this resume. Blank is unassigned."),
        file_name: z.string().max(200).optional().describe("The PDF's file name as uploaded. Checked for another company's name."),
      }),
      annotations: write,
    },
    wrap(ctx, "ats_check", async (a) => {
      let stored: { id: string; pdf: Uint8Array } | null = null;
      if (a.resume_id || a.resume_sha256) {
        stored = await findStoredPdf(ctx, { resumeId: a.resume_id, sha256: a.resume_sha256 });
        if (!stored) throw new ToolError("not_found", "No stored PDF with that resume_id or sha256.", { hint: "Send it once with resume_base64; reuse the resume_id it returns." });
      }
      if (!stored && !a.resume_base64 && !a.resume_url && !a.resume_text?.trim()) throw new ToolError("invalid_resume", "Pass resume_base64, resume_url, resume_id, resume_sha256, or resume_text.");
      const resume = stored ? stored.pdf : a.resume_base64 || a.resume_url ? await loadResume({ resumeBase64: a.resume_base64, resumeUrl: a.resume_url }, deps.fetch) : null;
      const posting = await loadPosting({ postingText: a.posting_text, postingUrl: a.posting_url }, deps.fetch);
      const result = await runAtsCheck(ctx, { resume, resumeText: a.resume_text, posting, claimId: a.claim_id, applicationId: a.application_id, claimedBy: a.claimed_by, publicBaseUrl: base, fileName: a.file_name ?? (a.resume_url ? decodeURIComponent(new URL(a.resume_url).pathname.split("/").pop() ?? "") : null) });
      if (result.stored !== "pdf" || !deps.resumeLinkSecret) return result;
      // A page script can fetch this URL and set a form's file input, so the bot attaches the exact resume it scored.
      return { ...result, file: resumeFileUrl(base, deps.resumeLinkSecret, { userId: ctx.userId, resumeId: result.resume_id, now: ctx.now() }) };
    }),
  );

  server.registerTool(
    "repair",
    {
      title: "Repair or export",
      description: "Merge, split, undo, import, export, match, compare offers, check a posting, list repair history, or link bot claims to the applications they became. undo with repair_id reverses a merge, split, or import.",
      inputSchema: z.object({
        action: z.enum(["merge", "split", "undo", "import", "export", "match", "compare", "posting", "settings", "history", "link"]),
        keep_id: z.string().optional(),
        merge_id: z.string().optional(),
        id: z.string().optional(),
        title: z.string().optional().describe("With split, peel this title into its own application."),
        event_id: z.string().optional(),
        repair_id: z.string().optional().describe("With undo, the repair to reverse."),
        limit: z.number().int().min(1).max(25).optional().describe("History page size. Default 10."),
        dry_run: z.boolean().optional().describe("Split only. Default true."),
        format: z.enum(["csv", "ics"]).optional(),
        resume_text: z.string().max(30_000).optional(),
        timezone: z.string().optional(),
        follow_up_after_days: z.number().int().min(2).max(60).optional(),
        ghost_after_days: z.number().int().min(7).max(120).optional(),
        rows: z.array(z.object({ company: z.string(), title: z.string(), stage: z.string().optional(), applied_on: z.string().optional(), job_url: z.string().optional(), req_id: z.string().optional(), source: z.string().optional(), notes: z.string().optional() })).max(100).optional(),
      }),
      annotations: write,
    },
    wrap(ctx, "repair", async (a) => {
      const wrote = async (target: string | null, body: unknown) => {
        await logActivity(ctx, "repair", a.action, target);
        return body;
      };
      if (a.action === "merge") {
        if (!a.keep_id || !a.merge_id) throw new ToolError("missing_fields", "merge needs keep_id and merge_id.");
        return wrote(a.keep_id, await mergeApplications(ctx, a.keep_id, a.merge_id));
      }
      if (a.action === "split") {
        if (!a.id) throw new ToolError("missing_fields", "split needs id.", { field: "id", hint: "Pass id of the application to split. Add title and dry_run false to peel one role off." });
        const body = a.title ? await splitApplication(ctx, a.id, a.dry_run ?? true, a.title) : await splitApplication(ctx, a.id, a.dry_run ?? true);
        if (a.dry_run === false) await logActivity(ctx, "repair", "split", a.id);
        return body;
      }
      if (a.action === "undo") {
        if (a.repair_id) return wrote(a.repair_id, await undoRepair(ctx, a.repair_id));
        if (!a.event_id) throw new ToolError("missing_fields", "undo needs repair_id or event_id.", { field: "repair_id", hint: "Call repair with action history, then undo with that repair_id." });
        return wrote(a.event_id, await undoEvent(ctx, a.event_id));
      }
      if (a.action === "history") return listRepairHistory(ctx, a.limit);
      if (a.action === "link") return linkClaimsToApplications(ctx);
      if (a.action === "import") return wrote(null, await importApplications(ctx, a.rows ?? []));
      if (a.action === "export") return a.format === "ics" ? exportIcs(ctx) : exportCsv(ctx, false);
      if (a.action === "match") {
        if (!a.id) throw new ToolError("missing_fields", "match needs id.");
        return matchJob(ctx, a.id, a.resume_text);
      }
      if (a.action === "compare") return compareOffers(ctx, a.id ? [a.id] : undefined);
      if (a.action === "posting") return checkPostings(ctx, a.id, deps.fetch ?? fetch);
      const changing = a.timezone != null || a.follow_up_after_days != null || a.ghost_after_days != null;
      const s = await updateSettings(ctx, { timezone: a.timezone, followUpAfterDays: a.follow_up_after_days, ghostAfterDays: a.ghost_after_days });
      if (changing) await logActivity(ctx, "repair", "settings", ctx.userId);
      return { timezone: s.timezone, follow_up_after_days: s.followUpAfterDays, ghost_after_days: s.ghostAfterDays, resume_on_file: !!s.resumeText };
    }),
  );

  for (const t of writeTools) t.remove();

  server.registerPrompt(
    "apply_workflow",
    { title: "Apply workflow", description: "How the three appliers share one job search." },
    () => ({ messages: [{ role: "user" as const, content: { type: "text" as const, text: PLAYBOOK } }] }),
  );
}

type JobPatch = {
  id?: string;
  application_id?: string;
  company?: string;
  role?: string;
  url?: string;
  posting_id?: string;
  source?: string;
  claimed_by?: string;
  stage?: (typeof STAGES)[number];
  status?: ClaimStatus;
  reason?: string;
  waiting_on?: WaitingOn;
  retry_after?: string;
  notes?: string;
  base_min?: number;
  base_max?: number;
  currency?: string;
  closes_at?: string;
  resume_url?: string;
  answers_url?: string;
  outcome?: OutcomeKind;
  outcome_on?: string;
  event_kind?: (typeof EVENT_KINDS)[number];
  event_at?: string;
  event_summary?: string;
  idempotency_key?: string;
  applied_on?: string;
  archived?: boolean;
  job_description?: string;
  follow_up_due?: string;
  follow_up_kind?: "check_in" | "thank_you" | "send_materials" | "decide_offer" | "other";
  follow_up_id?: string;
  follow_up_close?: "done" | "dismissed";
  no_resume_reason?: string;
  contact_name?: string;
  contact_email?: string;
  contact_role?: "recruiter" | "hiring_manager" | "interviewer" | "referral" | "other";
  submission?: {
    answers?: Array<{ question: string; answer: string }>;
    cover_letter?: string;
    note?: string;
    resume_id?: string;
    confirmation?: string;
    posting_text?: string;
    fields?: Record<string, string>;
  };
};

/** Stores the audit record on the application the claim became (linking creates one for a submitted claim). */
async function saveSubmission(ctx: Ctx, a: JobPatch, applicationId: string | undefined): Promise<Record<string, unknown>> {
  let target = applicationId;
  if (!target && a.id?.startsWith("jc_")) {
    await linkClaimsToApplications(ctx, { claimId: a.id });
    const [claim] = await ctx.db.select({ applicationId: jobClaims.applicationId }).from(jobClaims).where(and(eq(jobClaims.id, a.id), eq(jobClaims.userId, ctx.userId)));
    target = claim?.applicationId ?? undefined;
  }
  if (!target) return { saved: false, reason: "Send submission with status submitted on the claim, or with an application id." };
  // The posting is the company's text, kept as is; everything the owner's side wrote has phones and street addresses removed.
  const { posting_text, ...sent } = a.submission!;
  const { value, stripped } = stripPrivate(sent);
  const clean = value as NonNullable<JobPatch["submission"]>;
  await saveApplication(ctx, { id: target, submission: { ...clean, ...(posting_text ? { posting_text } : {}), submitted_at: ctx.now().toISOString(), submitted_by: a.claimed_by ?? undefined } });
  return stripped ? { saved: true, application_id: target, stripped_private: true } : { saved: true, application_id: target };
}

async function updateJob(ctx: Ctx, a: JobPatch, bar: number): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  const claimTouch = a.status || a.reason || a.waiting_on || a.retry_after || a.base_min != null || a.base_max != null || a.currency || a.closes_at || a.resume_url || a.answers_url || a.outcome;
  const claimEdit = a.id?.startsWith("jc_") && (a.notes || a.url || a.posting_id || a.application_id);
  if (claimTouch || claimEdit) {
    if (!a.claimed_by) throw new ToolError("invalid_job", "claimed_by is required to change a claim.");
    Object.assign(
      out,
      await updateClaim(
        ctx,
        {
          id: a.id,
          url: a.url,
          postingId: a.posting_id,
          claimedBy: a.claimed_by,
          status: a.status,
          notes: a.notes,
          baseMin: a.base_min,
          baseMax: a.base_max,
          currency: a.currency,
          closesAt: a.closes_at ? new Date(a.closes_at) : undefined,
          resumeUrl: a.resume_url,
          answersUrl: a.answers_url,
          outcomeKind: a.outcome,
          outcomeOn: a.outcome_on,
          applicationId: a.id?.startsWith("jc_") ? a.application_id : undefined,
          reason: a.reason,
          waitingOn: a.waiting_on,
          retryAfter: a.retry_after ? new Date(a.retry_after) : undefined,
          resumeId: a.submission?.resume_id,
          noResumeReason: a.no_resume_reason,
        },
        bar,
      ),
    );
  }
  const appId = a.id && !a.id.startsWith("jc_") ? a.id : undefined;
  if (a.company && a.role && !appId) {
    const saved = await saveApplication(ctx, { company: a.company, title: a.role, jobUrl: a.url, reqId: a.posting_id, source: a.source, stage: a.stage, notes: a.notes, appliedAt: a.applied_on ? new Date(`${a.applied_on}T12:00:00Z`) : undefined, description: a.job_description, archived: a.archived });
    if (saved.possible_duplicate?.length) {
      out.possible_duplicate = saved.possible_duplicate;
    } else if (saved.application) {
      out.created = saved.created;
      out.application = { id: saved.application.id, stage: saved.application.stage };
    }
  } else if (appId && (a.stage || a.notes || a.archived != null || a.job_description || a.role || a.company)) {
    const saved = await saveApplication(ctx, { id: appId, company: a.company, title: a.role, stage: a.stage, notes: a.notes, archived: a.archived, description: a.job_description, jobUrl: a.url, reqId: a.posting_id });
    if (!saved.application) throw new ToolError("not_found", "That application was not updated.", { field: "id", hint: "Call list_jobs to find the application id, then retry update_job." });
    out.created = saved.created;
    out.application = { id: saved.application.id, stage: saved.application.stage };
    out.stage_changed = saved.stageChanged;
  }
  const eventApp = appId ?? (out.application as { id?: string } | undefined)?.id;
  if (a.event_kind) {
    if (!eventApp) throw new ToolError("missing_fields", "event_kind needs an application id.");
    await getApplication(ctx, eventApp);
    const at = a.event_at ? new Date(a.event_at) : ctx.now();
    const data: Record<string, unknown> = {};
    if (a.event_at && (a.event_kind === "interview_scheduled" || a.event_kind === "screen_scheduled")) data.scheduled_at = new Date(a.event_at).toISOString();
    if (a.event_summary && a.event_kind === "interview_completed") data.debrief = a.event_summary;
    const r = await recordEvent(ctx, {
      applicationId: eventApp,
      kind: a.event_kind,
      occurredAt: at,
      source: "agent",
      summary: a.event_summary ?? null,
      data,
      dedupeKey: a.idempotency_key ? `agent:${a.idempotency_key}` : `agent:${eventApp}:${a.event_kind}:${at.getTime()}`,
    });
    out.event_id = r.eventId;
    out.created = r.created;
    out.stage_before = r.stageBefore;
    out.stage_after = r.stageAfter;
  }
  if (a.follow_up_due && a.follow_up_kind && eventApp) out.follow_up = await scheduleFollowUp(ctx, { applicationId: eventApp, dueOn: a.follow_up_due, kind: a.follow_up_kind });
  if (a.follow_up_id && a.follow_up_close) out.follow_up = await closeFollowUp(ctx, a.follow_up_id, a.follow_up_close);
  if ((a.contact_email || a.contact_name) && eventApp) {
    const companyId = (await getApplication(ctx, eventApp)).companyId;
    const c = await linkContact(ctx, { applicationId: eventApp, companyId, name: a.contact_name, email: a.contact_email, role: a.contact_role ?? "recruiter" });
    out.contact_id = c.id;
  } else if (a.contact_email && a.company) {
    const companyId = (await ensureCompany(ctx, a.company)).id;
    const c = await linkContact(ctx, { companyId, name: a.contact_name, email: a.contact_email, role: a.contact_role ?? "recruiter" });
    out.contact_id = c.id;
  }
  if (a.submission) out.submission = await saveSubmission(ctx, a, appId ?? (out.application as { id?: string } | undefined)?.id);
  if (!Object.keys(out).length) throw new ToolError("missing_fields", "Pass a field to change.");
  if (out.application || out.event_id) await linkClaimsToApplications(ctx);
  if (out.application || out.event_id || out.follow_up || out.contact_id) {
    const target = (out.application as { id?: string } | undefined)?.id ?? eventApp ?? null;
    await logActivity(ctx, "update_job", a.event_kind ?? a.stage ?? "application", target);
  }
  return out;
}
