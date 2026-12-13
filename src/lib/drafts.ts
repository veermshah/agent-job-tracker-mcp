import { and, desc, eq } from "drizzle-orm";
import { applicationContacts, applications, contacts, emails, events, user } from "@/db/schema";
import { referralContacts } from "./referrals";
import { isPersonAddress } from "./ingest";
import { getApplicationDetail, getSettings, ToolError, type Ctx } from "./tracker";

export type DraftKind = "check_in" | "thank_you" | "reply" | "withdraw" | "decline_offer" | "referral";

/**
 * Builds a follow-up email as text. It never sends and never touches a mailbox: the calling agent shows the draft
 * to the user, or saves it as a Gmail draft with its own mail tool, and logs follow_up_sent once the user sends it.
 */
export async function draftFollowUp(ctx: Ctx, applicationId: string, kind: DraftKind) {
  const detail = await getApplicationDetail(ctx, applicationId);
  const app = detail.application;
  const s = await getSettings(ctx);
  const [me] = await ctx.db.select({ name: user.name }).from(user).where(eq(user.id, ctx.userId));
  const firstName = (me?.name ?? "").split(" ")[0] || "";

  const people = await ctx.db
    .select({ name: contacts.name, email: contacts.email, role: contacts.role })
    .from(applicationContacts)
    .innerJoin(contacts, eq(contacts.id, applicationContacts.contactId))
    .where(eq(applicationContacts.applicationId, applicationId));
  const lastHuman = await ctx.db
    .select({ from: emails.fromAddress, fromName: emails.fromName, subject: emails.subject, threadId: emails.threadId, messageId: emails.messageId, provider: emails.provider, receivedAt: emails.receivedAt })
    .from(emails)
    .where(and(eq(emails.applicationId, applicationId)))
    .orderBy(desc(emails.receivedAt))
    .limit(10);
  const replyable = lastHuman.find((m) => isPersonAddress(m.from));
  const contact = people.find((p) => p.email && (p.role === "recruiter" || p.role === "hiring_manager")) ?? people.find((p) => p.email);
  const to = replyable?.from ?? contact?.email ?? null;
  const toName = (replyable?.fromName ?? contact?.name ?? "").split(" ")[0] || null;
  const greeting = toName ? `Hi ${toName},` : "Hi,";
  const lastInterview = await ctx.db
    .select({ occurredAt: events.occurredAt })
    .from(events)
    .where(and(eq(events.applicationId, applicationId), eq(events.kind, "interview_completed")))
    .orderBy(desc(events.occurredAt))
    .limit(1);

  if (kind === "referral") return referralDraft(ctx, { ...app, job_url: app.job_url ?? null }, s.signature ?? firstName);

  const role = app.title === "Unknown role" ? "the role" : `the ${app.title} role`;
  const sign = s.signature ?? firstName;
  let subject: string;
  let body: string;
  switch (kind) {
    case "thank_you":
      subject = `Thank you, ${app.company} interview`;
      body = `${greeting}\n\nThank you for taking the time to speak with me${lastInterview[0] ? "" : " recently"} about ${role}. I enjoyed learning more about the team and the work, and I'm even more excited about the opportunity.\n\nPlease let me know if there's anything else I can share.\n\n${sign}`;
      break;
    case "reply":
      subject = replyable?.subject ? `Re: ${replyable.subject.replace(/^re:\s*/i, "")}` : `${app.company}: ${app.title}`;
      body = `${greeting}\n\nThank you for reaching out. I'm very interested in ${role} and would be glad to talk. I am available at these times (${s.timezone.split("/").pop()?.replace(/_/g, " ")} time): [add two or three windows].\n\n${sign}`;
      break;
    case "withdraw":
      subject = `Withdrawing my application, ${app.title}`;
      body = `${greeting}\n\nThank you for considering me for ${role}. I've decided to withdraw my application at this time. I appreciate your time and hope our paths cross again.\n\n${sign}`;
      break;
    case "decline_offer":
      subject = `${app.company} offer`;
      body = `${greeting}\n\nThank you so much for the offer for ${role}. After a lot of thought, I've decided to decline. I'm grateful for the time the team spent with me and hope to stay in touch.\n\n${sign}`;
      break;
    default:
      subject = replyable?.subject ? `Re: ${replyable.subject.replace(/^re:\s*/i, "")}` : `Following up on my application, ${app.title}`;
      body = `${greeting}\n\nI applied for ${role} at ${app.company}${app.applied_on ? ` on ${app.applied_on}` : ""} and wanted to check in on where things stand. I'm still very interested and happy to share anything else that would help.\n\n${sign}`;
  }
  return {
    status: "draft_only",
    to,
    to_known: !!to,
    subject,
    body,
    reply_to: replyable ? { provider: replyable.provider, thread_id: replyable.threadId, message_id: replyable.messageId } : null,
    application: { id: app.id, company: app.company, title: app.title, stage: app.stage },
    instructions: [
      "This was not sent. Show it to the user or save it as a draft with your own mail tool; do not send without the user's explicit yes.",
      to ? null : "No reply-able address is on file (only no-reply ATS mail). Ask the user for the recruiter's email, or add one with update_job (contact_email).",
      "Rewrite in the user's voice if you know it. Fill any [bracketed] parts.",
      "After the user sends it, call update_job with event_kind follow_up_sent.",
    ].filter(Boolean),
  };
}

export function assertDraftKind(k: string): DraftKind {
  if (["check_in", "thank_you", "reply", "withdraw", "decline_offer", "referral"].includes(k)) return k as DraftKind;
  throw new ToolError("invalid_kind", "kind must be check_in, thank_you, reply, withdraw, decline_offer or referral.");
}

/**
 * A short referral ask to someone at the company who is not the recruiter. It goes to a saved referral contact when
 * there is one; otherwise the agent finds a person (an alum of the owner's school or an engineer on the team) and fills in the name.
 */
async function referralDraft(ctx: Ctx, app: { id: string; company: string; title: string; stage: string; job_url: string | null }, sign: string) {
  const [row] = await ctx.db.select({ companyId: applications.companyId }).from(applications).where(and(eq(applications.id, app.id), eq(applications.userId, ctx.userId)));
  const who = row ? (await referralContacts(ctx, [row.companyId])).get(row.companyId)?.[0] : undefined;
  const firstName = who?.name?.split(" ")[0] ?? null;
  const role = app.title === "Unknown role" ? "an engineering role" : `the ${app.title} role`;
  const link = app.job_url ? ` (${app.job_url})` : "";
  return {
    status: "draft_only",
    to: who?.email ?? null,
    to_known: !!who?.email,
    linkedin_url: who?.linkedinUrl ?? null,
    subject: `Referral for ${app.title} at ${app.company}?`,
    body: `Hi ${firstName ?? "[name]"},\n\nI just applied for ${role} at ${app.company}${link} and it looks like a strong fit: [one line on the most relevant project or experience]. Would you be open to referring me, or pointing me to the right person on the team? I'm happy to send my resume or hop on a quick call.\n\nThanks either way,\n${sign}`,
    reply_to: null,
    application: { id: app.id, company: app.company, title: app.title, stage: app.stage },
    instructions: [
      "This was not sent. Show it to the user; do not send without the user's explicit yes. A LinkedIn message works as well as email.",
      who ? null : "No contact on file at this company. Suggest an alum of the owner's school or an engineer on the team (LinkedIn search), fill in [name], and keep it under 80 words.",
      "Fill the [bracketed] line from the resume sent for this job.",
      "Once someone agrees to refer, call update_job with contact_name, contact_email and contact_role referral so the briefing stops asking.",
    ].filter(Boolean),
  };
}
