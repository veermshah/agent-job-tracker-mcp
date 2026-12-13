import { and, desc, eq, inArray, like, lte } from "drizzle-orm";
import { applicationContacts, applications, companies, contacts, emails, events, followUps, jobClaims } from "@/db/schema";
import { waitingLeads } from "./auto-leads";
import { unansweredFor } from "./messages";
import { appsWithOpenOutreach, outreachCounts } from "./network";
import { appsWithReferral, bestResumeScores, MAX_REFERRAL_ITEMS, REFERRAL_WINDOW_DAYS, referralContacts, STRONG_MATCH_SCORE } from "./referrals";
import { getSettings, localDate, weekCounts, weekGoal, type Ctx } from "./tracker";

export type ActionItem = {
  priority: 1 | 2 | 3;
  type:
    | "offer_decision"
    | "assessment_due"
    | "reply_to_interview"
    | "interview_upcoming"
    | "send_thank_you"
    | "follow_up_due"
    | "review_email"
    | "check_in"
    | "likely_ghosted"
    | "apply_to_saved"
    | "posting_closed"
    | "ask_for_referral"
    | "review_outreach"
    | "send_outreach"
    | "outreach_follow_up"
    | "claim_new_leads"
    | "waiting_on_owner"
    | "retry_blocked"
    | "agent_question";
  title: string;
  why: string;
  due: string | null;
  application_id: string | null;
  company: string | null;
  role: string | null;
  suggested_action: { tool: string; arguments: Record<string, unknown> } | null;
};

const DAY = 86_400_000;

/**
 * The agent's to-do list for the job search: ranked items that need the user (or the agent) now, each with the
 * reason and the next tool call to make. Computed fresh from stored state, so it is safe to call every check-in.
 */
export async function getBriefing(ctx: Ctx, opts: { limit?: number; includeLowPriority?: boolean; me?: string } = {}) {
  const now = ctx.now();
  const s = await getSettings(ctx);
  const tz = s.timezone;
  const today = localDate(now, tz);
  const items: ActionItem[] = [];

  const apps = await ctx.db
    .select({ app: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), eq(applications.archived, false), inArray(applications.stage, ["saved", "applied", "screening", "assessment", "interviewing", "offer"])));
  const ids = apps.map((a) => a.app.id);
  const evs = ids.length
    ? await ctx.db.select().from(events).where(inArray(events.applicationId, ids)).orderBy(desc(events.occurredAt))
    : [];
  const evByApp = new Map<string, typeof evs>();
  for (const e of evs) evByApp.set(e.applicationId, [...(evByApp.get(e.applicationId) ?? []), e]);
  const linked = ids.length
    ? await ctx.db.select({ applicationId: applicationContacts.applicationId, email: contacts.email }).from(applicationContacts).innerJoin(contacts, eq(contacts.id, applicationContacts.contactId)).where(inArray(applicationContacts.applicationId, ids))
    : [];
  const hasContact = new Set(linked.filter((l) => l.email).map((l) => l.applicationId));
  const openFollowUps = await ctx.db
    .select({ fu: followUps })
    .from(followUps)
    .where(and(eq(followUps.userId, ctx.userId), eq(followUps.status, "open")));
  const hasOpenFollowUp = new Set(openFollowUps.map((f) => f.fu.applicationId));

  for (const { app, company } of apps) {
    const list = evByApp.get(app.id) ?? [];
    const base = { application_id: app.id, company, role: app.title };
    const lastTouch = [app.lastInboundAt, app.lastOutboundAt, app.appliedAt].filter(Boolean).sort((a, b) => b!.getTime() - a!.getTime())[0] ?? app.createdAt;
    const idle = Math.floor((now.getTime() - lastTouch.getTime()) / DAY);

    if (app.stage === "offer") {
      const days = app.deadlineAt ? Math.ceil((app.deadlineAt.getTime() - now.getTime()) / DAY) : null;
      items.push({
        ...base,
        priority: 1,
        type: "offer_decision",
        title: `Decide on the ${company} offer`,
        why: days !== null ? `Offer deadline in ${days} day${days === 1 ? "" : "s"}.` : "Offer is open with no deadline recorded.",
        due: app.deadlineAt?.toISOString() ?? null,
        suggested_action: { tool: "check_job", arguments: { application_id: app.id } },
      });
      continue;
    }

    if (app.stage === "assessment") {
      const invite = list.find((e) => e.kind === "assessment_invite");
      const done = list.find((e) => e.kind === "assessment_completed" && (!invite || e.occurredAt >= invite.occurredAt));
      if (invite && !done) {
        const deadline = app.deadlineAt;
        const daysLeft = deadline ? Math.ceil((deadline.getTime() - now.getTime()) / DAY) : null;
        items.push({
          ...base,
          priority: daysLeft !== null && daysLeft <= 3 ? 1 : 2,
          type: "assessment_due",
          title: `Finish the ${company} assessment`,
          why: daysLeft !== null ? `Due in ${daysLeft} day${daysLeft === 1 ? "" : "s"}.` : `Invited ${Math.floor((now.getTime() - invite.occurredAt.getTime()) / DAY)} days ago; no deadline found in the email.`,
          due: deadline?.toISOString() ?? null,
          suggested_action: { tool: "update_job", arguments: { id: app.id, event_kind: "assessment_completed" } },
        });
        continue;
      }
    }

    if (app.stage === "interviewing" || app.stage === "screening") {
      const canceledTimes = new Set(list.filter((e) => e.data?.canceled && e.data?.scheduled_at).map((e) => String(e.data.scheduled_at)));
      const upcoming = list
        .filter((e) => (e.kind === "interview_scheduled" || e.kind === "screen_scheduled") && !canceledTimes.has(String(e.data?.scheduled_at)))
        .map((e) => ({ e, at: e.data?.scheduled_at ? new Date(String(e.data.scheduled_at)) : null }))
        .filter((x) => x.at && x.at.getTime() > now.getTime() && x.at.getTime() - now.getTime() < 8 * DAY)
        .sort((a, b) => a.at!.getTime() - b.at!.getTime())[0];
      if (upcoming) {
        const hours = (upcoming.at!.getTime() - now.getTime()) / 3_600_000;
        items.push({
          ...base,
          priority: hours <= 48 ? 1 : 2,
          type: "interview_upcoming",
          title: `Prep for the ${company} interview`,
          why: `Scheduled for ${upcoming.at!.toISOString()}.`,
          due: upcoming.at!.toISOString(),
          suggested_action: { tool: "check_job", arguments: { application_id: app.id } },
        });
        continue;
      }
      const latest = list[0];
      if (latest && (latest.kind === "interview_invite" || latest.kind === "recruiter_reachout") && now.getTime() - latest.occurredAt.getTime() < 10 * DAY) {
        items.push({
          ...base,
          priority: 1,
          type: "reply_to_interview",
          title: `Reply to ${company} about ${latest.kind === "interview_invite" ? "interview times" : "their outreach"}`,
          why: `They wrote ${Math.floor((now.getTime() - latest.occurredAt.getTime()) / DAY)} days ago and nothing has been logged since.`,
          due: null,
          suggested_action: { tool: "draft_follow_up", arguments: { application_id: app.id, kind: "reply" } },
        });
        continue;
      }
      if (latest?.kind === "interview_completed" && now.getTime() - latest.occurredAt.getTime() < 3 * DAY) {
        items.push({
          ...base,
          priority: 2,
          type: "send_thank_you",
          title: `Send a thank-you note to ${company}`,
          why: "Interview logged as completed in the last 3 days with no follow-up sent.",
          due: null,
          suggested_action: { tool: "draft_follow_up", arguments: { application_id: app.id, kind: "thank_you" } },
        });
        continue;
      }
    }

    if (hasOpenFollowUp.has(app.id)) continue;

    if (app.stage === "saved") {
      const age = Math.floor((now.getTime() - app.createdAt.getTime()) / DAY);
      if (age >= 5) {
        items.push({
          ...base,
          priority: app.priority === 1 ? 2 : 3,
          type: "apply_to_saved",
          title: `Apply to ${company} (${app.title})`,
          why: `Saved ${age} days ago and not applied yet.`,
          due: null,
          suggested_action: { tool: "update_job", arguments: { id: app.id, stage: "applied" } },
        });
      }
      continue;
    }

    if (app.postingStatus === "closed" && (app.stage === "applied" || app.stage === "saved")) {
      items.push({
        ...base,
        priority: 3,
        type: "posting_closed",
        title: `The ${company} posting is down`,
        why: "The job is no longer on their job board and you have not heard back. It was probably filled.",
        due: null,
        suggested_action: { tool: "update_job", arguments: { id: app.id, archived: true } },
      });
      continue;
    }

    const repliedEver = list.some((e) => ["recruiter_reachout", "screen_scheduled", "interview_invite", "interview_scheduled", "assessment_invite", "reply_received"].includes(e.kind));
    if (idle >= s.ghostAfterDays && !repliedEver) {
      items.push({
        ...base,
        priority: 3,
        type: "likely_ghosted",
        title: `${company} has gone quiet`,
        why: `No reply in ${idle} days since applying. Consider archiving it, or one last check-in if you have a contact.`,
        due: null,
        suggested_action: { tool: "update_job", arguments: { id: app.id, archived: true } },
      });
      continue;
    }
    const threshold = app.stage === "applied" ? Math.max(s.followUpAfterDays, 10) : s.followUpAfterDays;
    const worthNudging = app.stage !== "applied" || hasContact.has(app.id) || app.priority === 1;
    if (idle >= threshold && worthNudging) {
      items.push({
        ...base,
        priority: app.stage === "applied" ? 3 : 2,
        type: "check_in",
        title: `Check in with ${company}`,
        why: `${idle} days since the last message${hasContact.has(app.id) ? "" : "; no contact on file, so find the recruiter first"}.`,
        due: null,
        suggested_action: { tool: "draft_follow_up", arguments: { application_id: app.id, kind: "check_in" } },
      });
    }
  }

  items.push(...(await referralItems(ctx, apps, evByApp, now)));
  items.push(...(await outreachItems(ctx, today)));

  // Roles go fast: new unclaimed leads (most come from the poller within minutes of posting) go to the top.
  const waiting = await waitingLeads(ctx);
  if (waiting.length) {
    const newest = waiting.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0]!;
    const mins = Math.max(0, Math.round((now.getTime() - newest.createdAt.getTime()) / 60_000));
    items.push({
      priority: 1,
      type: "claim_new_leads",
      title: `Claim and apply: ${waiting.length} new role${waiting.length === 1 ? "" : "s"} waiting`,
      why: `Newest is ${newest.company} (${newest.role}), logged ${mins < 60 ? `${mins} min` : `${Math.round(mins / 60)} h`} ago. Early applicants get seen first.`,
      due: null,
      application_id: null,
      company: null,
      role: null,
      suggested_action: { tool: "list_jobs", arguments: { status: "found", limit: 10 } },
    });
  }

  items.push(...(await blockedItems(ctx, now)));

  const due = await ctx.db
    .select({ fu: followUps, title: applications.title, company: companies.name })
    .from(followUps)
    .innerJoin(applications, eq(applications.id, followUps.applicationId))
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(followUps.userId, ctx.userId), eq(followUps.status, "open"), lte(followUps.dueOn, today)));
  for (const d of due) {
    items.push({
      priority: d.fu.kind === "decide_offer" ? 1 : 2,
      type: "follow_up_due",
      title: `${d.fu.kind.replace(/_/g, " ")}: ${d.company}`,
      why: d.fu.reason ?? `Follow-up due ${d.fu.dueOn}.`,
      due: d.fu.dueOn,
      application_id: d.fu.applicationId,
      company: d.company,
      role: d.title,
      suggested_action: { tool: "draft_follow_up", arguments: { application_id: d.fu.applicationId, kind: d.fu.kind === "thank_you" ? "thank_you" : "check_in", follow_up_id: d.fu.id } },
    });
  }

  const review = await ctx.db
    .select()
    .from(emails)
    .where(and(eq(emails.userId, ctx.userId), eq(emails.status, "needs_review")))
    .orderBy(desc(emails.receivedAt))
    .limit(20);
  for (const r of review) {
    items.push({
      priority: ["offer", "interview_invite", "assessment_invite"].includes(r.classification) ? 1 : 2,
      type: "review_email",
      title: `Sort an email: "${(r.subject ?? "").slice(0, 80)}"`,
      why: `Looks like ${r.classification.replace(/_/g, " ")} (${Math.round(r.confidence * 100)}%), but ${r.reviewReason ?? "it could not be matched"}.`,
      due: null,
      application_id: r.applicationId,
      company: r.companyGuess,
      role: r.roleGuess,
      suggested_action: { tool: "ingest_mail", arguments: { action: "resolve", email_id: r.id, resolve: r.companyGuess ? "create" : "assign" } },
    });
  }

  const questions = opts.me ? await unansweredFor(ctx, opts.me) : [];
  for (const q of questions) {
    items.push({
      priority: 1,
      type: "agent_question",
      title: `Question from ${q.fromName}`,
      why: q.body.slice(0, 180),
      due: "",
      application_id: q.jobId,
      company: null,
      role: null,
      suggested_action: { tool: "messages", arguments: { action: "post", to: q.fromName, from: opts.me, reply_to: q.id, job_id: q.jobId ?? undefined } },
    });
  }

  items.sort((a, b) => a.priority - b.priority || (a.due ?? "9999").localeCompare(b.due ?? "9999"));
  const visible = opts.includeLowPriority === false ? items.filter((i) => i.priority < 3) : items;
  const limit = Math.min(opts.limit ?? 15, 50);
  return {
    today,
    timezone: tz,
    counts: {
      urgent: items.filter((i) => i.priority === 1).length,
      this_week: items.filter((i) => i.priority === 2).length,
      low: items.filter((i) => i.priority === 3).length,
      active_applications: apps.filter((a) => a.app.stage !== "saved").length,
    },
    this_week: await (async () => {
      const w = await weekCounts(ctx);
      return weekGoal(w.thisWeek, w.goal, w.pastWeeks);
    })(),
    items: visible.slice(0, limit),
    truncated: visible.length > limit,
    note: "Nothing here is sent anywhere. Follow-ups come back as drafts for the user to approve.",
  };
}

type BriefingApp = { app: typeof applications.$inferSelect; company: string };

/**
 * Strong matches worth a referral: applied in the last three weeks, no human reply yet, no referral on file, and
 * a stored resume that scored at least STRONG_MATCH_SCORE against the posting. Referred candidates are far more
 * likely to get an interview than cold applicants, so this is where a short message pays off most.
 */
async function referralItems(ctx: Ctx, apps: BriefingApp[], evByApp: Map<string, Array<typeof events.$inferSelect>>, now: Date): Promise<ActionItem[]> {
  const replyKinds = new Set(["recruiter_reachout", "screen_scheduled", "assessment_invite", "interview_invite", "interview_scheduled", "offer", "rejection", "reply_received", "follow_up_sent"]);
  const candidates = apps.filter(({ app }) => {
    if (app.stage !== "applied" || !app.appliedAt) return false;
    if ((now.getTime() - app.appliedAt.getTime()) / DAY > REFERRAL_WINDOW_DAYS) return false;
    return !(evByApp.get(app.id) ?? []).some((e) => replyKinds.has(e.kind));
  });
  if (!candidates.length) return [];
  const ids = candidates.map((c) => c.app.id);
  const [scores, referred, inFlight] = await Promise.all([bestResumeScores(ctx, ids), appsWithReferral(ctx, ids), appsWithOpenOutreach(ctx, ids)]);
  const strong = candidates
    .filter((c) => (scores.get(c.app.id) ?? 0) >= STRONG_MATCH_SCORE && !referred.has(c.app.id) && !inFlight.has(c.app.id))
    .sort((a, b) => (scores.get(b.app.id) ?? 0) - (scores.get(a.app.id) ?? 0))
    .slice(0, MAX_REFERRAL_ITEMS);
  const people = await referralContacts(ctx, [...new Set(strong.map((c) => c.app.companyId))]);
  return strong.map(({ app, company }) => {
    const score = scores.get(app.id)!;
    const list = people.get(app.companyId) ?? [];
    const who = list[0];
    const name = who?.name ?? who?.email ?? null;
    const days = Math.floor((now.getTime() - app.appliedAt!.getTime()) / DAY);
    const tie = who ? [who.degree === 1 ? "1st-degree connection" : who.degree === 2 ? "2nd-degree connection" : null, who.school ? `${who.school} alum` : null, who.position].filter(Boolean).join(", ") : "";
    return {
      priority: 2,
      type: "ask_for_referral",
      title: name ? `Ask ${name} for a referral at ${company}` : `Find a referral at ${company}`,
      why: `Strong match (resume scored ${score}), applied ${days} day${days === 1 ? "" : "s"} ago, no reply yet. ${
        name
          ? `${name}${tie ? ` (${tie})` : ""} is on file at ${company}${list.length > 1 ? `, plus ${list.length - 1} more` : ""}. Draft a humanized note for the owner to approve.`
          : `No contact on file: search LinkedIn in the owner's Chrome for engineers and alumni there, save them with network save_people, then draft a note.`
      }`,
      due: null,
      application_id: app.id,
      company,
      role: app.title,
      suggested_action: { tool: "network", arguments: { action: "find_referrers", application_id: app.id } },
    } satisfies ActionItem;
  });
}

/**
 * Networking to-dos. Drafts waiting for the owner become ONE item (they review them together on /board/outreach). Approved
 * notes go to an agent to send from the owner's own LinkedIn in Chrome. A sent note with no answer after a week gets one nudge.
 */
async function outreachItems(ctx: Ctx, today: string): Promise<ActionItem[]> {
  const { review, approved, due } = await outreachCounts(ctx, today);
  const out: ActionItem[] = [];
  if (review.length) {
    out.push({
      priority: 1,
      type: "review_outreach",
      title: `Owner: ${review.length} networking note${review.length === 1 ? "" : "s"} to review`,
      why: "Drafted referral or intro messages wait for the owner's approval on /board/outreach. Nothing is sent before they approve.",
      due: null,
      application_id: null,
      company: null,
      role: null,
      suggested_action: { tool: "network", arguments: { action: "list_outreach", status: "drafted" } },
    });
  }
  for (const o of approved.slice(0, 5)) {
    out.push({
      priority: 2,
      type: "send_outreach",
      title: `Send the approved note to ${o.person.name ?? "a contact"}${o.person.company ? ` at ${o.person.company}` : ""}`,
      why: `The owner approved this ${o.channel.replace("_", " ")}. Send the approved text exactly as saved, from their LinkedIn in Chrome, then mark it sent.`,
      due: null,
      application_id: o.application?.id ?? null,
      company: o.person.company,
      role: o.application?.title ?? null,
      suggested_action: { tool: "network", arguments: { action: "update_outreach", outreach_id: o.id, status: "sent" } },
    });
  }
  for (const { o, name } of due) {
    out.push({
      priority: 3,
      type: "outreach_follow_up",
      title: o.status === "accepted" ? `${name ?? "A contact"} accepted: send the ask` : `Nudge ${name ?? "a contact"} once`,
      why:
        o.status === "accepted"
          ? "They accepted the connection request. Draft the referral message (channel linkedin_message) for the owner to approve."
          : `No answer since ${o.sentAt?.toISOString().slice(0, 10) ?? "the note was sent"}. Draft one short follow-up (purpose follow_up) for the owner to approve, or mark it no_response.`,
      due: o.followUpOn,
      application_id: o.applicationId,
      company: null,
      role: null,
      suggested_action: { tool: "network", arguments: { action: "list_outreach", status: o.status } },
    });
  }
  return out;
}

/**
 * Blocked claims, two ways: everything waiting on the owner becomes ONE item (so agents send them one list, not a ping per
 * job), and anything whose retry_after has passed (weekly cap reset, site back up) becomes an item to pick back up.
 */
async function blockedItems(ctx: Ctx, now: Date): Promise<ActionItem[]> {
  const out: ActionItem[] = [];
  const ownerWaits = await ctx.db
    .select()
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.status, "blocked"), like(jobClaims.waitingOn, "owner_%")))
    .orderBy(jobClaims.updatedAt)
    .limit(20);
  if (ownerWaits.length) {
    const oldest = ownerWaits[0]!;
    const hours = Math.max(0, Math.round((now.getTime() - oldest.updatedAt.getTime()) / 3_600_000));
    const lines = ownerWaits.map((c) => `${c.company} (${c.role}) [${(c.waitingOn ?? "").replace("owner_", "")}]: ${c.statusReason ?? "no reason recorded"}`);
    out.push({
      priority: 1,
      type: "waiting_on_owner",
      title: `Owner: ${ownerWaits.length} application${ownerWaits.length === 1 ? "" : "s"} need${ownerWaits.length === 1 ? "s" : ""} you`,
      why: `${lines.join(" | ").slice(0, 900)}${hours ? ` (oldest waiting ${hours} h)` : ""}. Send these to the owner as one list with exact browser, tab and URL, then keep applying to other roles.`,
      due: null,
      application_id: null,
      company: null,
      role: null,
      suggested_action: { tool: "list_jobs", arguments: { status: "blocked" } },
    });
  }
  const ready = await ctx.db
    .select()
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), eq(jobClaims.status, "blocked"), lte(jobClaims.retryAfter, now)))
    .orderBy(jobClaims.retryAfter)
    .limit(10);
  for (const c of ready) {
    out.push({
      priority: 1,
      type: "retry_blocked",
      title: `Retry ${c.company}: ${c.role}`,
      why: `Was blocked (${c.waitingOn ?? "other"}): ${c.statusReason ?? "no reason recorded"}. Its retry time has passed.`,
      due: c.retryAfter?.toISOString() ?? null,
      application_id: c.id,
      company: c.company,
      role: c.role,
      suggested_action: { tool: "update_job", arguments: { id: c.id, claimed_by: c.claimedBy, status: "in_progress" } },
    });
  }
  return out;
}
