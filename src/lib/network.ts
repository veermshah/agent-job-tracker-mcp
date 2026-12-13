import { and, desc, eq, inArray, lte, or } from "drizzle-orm";
import { applicationContacts, applications, companies, contacts, outreach } from "@/db/schema";
import { newId } from "./ids";
import { normalizeCompany } from "./normalize";
import { logActivity } from "./claims";
import { getApplication, getSettings, localDate, ToolError, type Ctx } from "./tracker";

/**
 * Networking for referrals. Two safe ways people get in:
 *  1. The owner's own LinkedIn data export (Connections.csv): every 1st-degree connection with company and title.
 *  2. An agent browsing the owner's logged-in LinkedIn in their own Chrome, at human pace, saving what it saw.
 * No third-party LinkedIn automation or scraping service, and nothing is ever sent from here: drafts wait for the owner's
 * approval on /board/outreach.
 */

export const OUTREACH_CHANNELS = ["connection_request", "inmail", "linkedin_message", "email"] as const;
export const OUTREACH_PURPOSES = ["referral", "intro", "recruiter", "follow_up", "thank_you"] as const;
export const OUTREACH_STATUSES = ["drafted", "rejected", "approved", "sent", "accepted", "replied", "referred", "declined", "no_response", "cancelled"] as const;
export type OutreachChannel = (typeof OUTREACH_CHANNELS)[number];
export type OutreachPurpose = (typeof OUTREACH_PURPOSES)[number];
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number];

/** LinkedIn's own limits: connection notes are 300 characters (200 on free accounts), InMail subject 200 and body 1,900. */
export const CHANNEL_LIMITS: Record<OutreachChannel, { body: number; subject?: number }> = {
  connection_request: { body: 300 },
  inmail: { body: 1900, subject: 200 },
  linkedin_message: { body: 1500 },
  email: { body: 2500, subject: 200 },
};
/** Days after sending before a single nudge is suggested. */
export const FOLLOW_UP_DAYS = 7;
/** Stock phrases that make a note read as generated. The humanizer should already have removed them. */
const STOCK = [/\bpassionate\b/i, /\bthrilled\b/i, /\bleverag(e|ing)\b/i, /\bi hope this (message|note) finds you well\b/i, /\bexcited to (apply|reach out)\b/i, /\bsynerg/i, /\bdelve\b/i, /\bin today's\b/i, /—/];

const OPEN = new Set<OutreachStatus>(["drafted", "rejected", "approved", "sent", "accepted"]);
const AFTER_SEND = new Set<OutreachStatus>(["accepted", "replied", "referred", "declined", "no_response"]);

// ---------- LinkedIn identities ----------

/** The lowercased public slug of a linkedin.com/in/ URL, or null when it is not a profile URL. */
export function linkedinKey(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = url.trim().match(/linkedin\.com\/in\/([^/?#\s]+)/i);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!).toLowerCase();
  } catch {
    return m[1]!.toLowerCase();
  }
}

export function profileUrl(key: string): string {
  return `https://www.linkedin.com/in/${encodeURIComponent(key)}/`;
}

export type PersonKind = "recruiter" | "engineer" | "manager" | "other";

/** Rough kind of person from a LinkedIn headline or title. A recruiter can't refer you; an engineer or manager can. */
export function personKind(position: string | null | undefined): PersonKind {
  const p = (position ?? "").toLowerCase();
  if (/recruit|talent|sourc(er|ing)|university relations|campus|people partner|\bhr\b|human resources/.test(p)) return "recruiter";
  if (/engineer|developer|scientist|\bswe\b|\bsde\b|\bml\b|architect|\bcto\b|tech lead|programmer|researcher/.test(p)) return "engineer";
  if (/manager|director|head of|\bvp\b|vice president|founder|\bceo\b|lead\b/.test(p)) return "manager";
  return "other";
}

// ---------- Connections.csv ----------

/** RFC 4180 CSV rows (quoted fields, doubled quotes, CRLF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

/** "05 Dec 2026" (LinkedIn's export) or ISO to YYYY-MM-DD. */
function exportDate(s: string): string | null {
  const t = s.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  const m = t.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{4})$/);
  if (!m) return null;
  const mm = MONTHS[m[2]!.toLowerCase()];
  return mm ? `${m[3]}-${mm}-${m[1]!.padStart(2, "0")}` : null;
}

export type PersonInput = {
  name?: string | null;
  linkedin_url?: string | null;
  email?: string | null;
  company?: string | null;
  position?: string | null;
  degree?: number | null;
  school?: string | null;
  connected_on?: string | null;
  notes?: string | null;
};

/**
 * Reads LinkedIn's Connections.csv (Settings, Data privacy, Get a copy of your data, Connections). The file starts with
 * a few "Notes:" lines before the header row: First Name, Last Name, URL, Email Address, Company, Position, Connected On.
 */
export function parseConnectionsCsv(text: string): PersonInput[] {
  const rows = parseCsv(text.replace(/^﻿/, ""));
  const headerAt = rows.findIndex((r) => r.some((c) => c.trim().toLowerCase() === "first name") && r.some((c) => c.trim().toLowerCase() === "url"));
  if (headerAt < 0) throw new ToolError("invalid_csv", "No header row with First Name and URL. Send LinkedIn's Connections.csv as it was exported.");
  const head = rows[headerAt]!.map((c) => c.trim().toLowerCase());
  const col = (name: string) => head.indexOf(name);
  const [fn, ln, url, em, co, pos, on] = ["first name", "last name", "url", "email address", "company", "position", "connected on"].map(col);
  const out: PersonInput[] = [];
  for (const r of rows.slice(headerAt + 1)) {
    const get = (i: number | undefined) => (i != null && i >= 0 ? (r[i] ?? "").trim() : "");
    const name = `${get(fn)} ${get(ln)}`.trim();
    const link = get(url);
    if (!name && !link) continue;
    out.push({
      name: name || null,
      linkedin_url: link || null,
      email: get(em) || null,
      company: get(co) || null,
      position: get(pos) || null,
      degree: 1,
      connected_on: exportDate(get(on)),
    });
  }
  return out;
}

// ---------- saving people ----------

type ContactRow = typeof contacts.$inferSelect;

/**
 * Upserts people by LinkedIn slug (or email). Bulk: one read of what's on file, chunked inserts, and updates only for
 * rows whose company, title or degree changed. Never downgrades a role (a saved referral stays a referral).
 */
export async function savePeople(ctx: Ctx, people: PersonInput[], source: "linkedin_export" | "linkedin_browse" | "manual") {
  const clean = people
    .map((p) => ({ ...p, key: linkedinKey(p.linkedin_url), email: p.email?.trim().toLowerCase() || null, name: p.name?.trim().slice(0, 200) || null }))
    .filter((p) => p.key || p.email);
  const skipped = people.length - clean.length;
  if (!clean.length) return { added: 0, updated: 0, unchanged: 0, skipped };

  const keys = [...new Set(clean.map((p) => p.key).filter(Boolean))] as string[];
  const mails = [...new Set(clean.map((p) => p.email).filter(Boolean))] as string[];
  const existing: ContactRow[] = [];
  for (let i = 0; i < Math.max(keys.length, mails.length); i += 500) {
    const k = keys.slice(i, i + 500);
    const m = mails.slice(i, i + 500);
    const conds = [k.length ? inArray(contacts.linkedinKey, k) : undefined, m.length ? inArray(contacts.email, m) : undefined].filter(Boolean);
    if (conds.length) existing.push(...(await ctx.db.select().from(contacts).where(and(eq(contacts.userId, ctx.userId), or(...conds)))));
  }
  const byKey = new Map(existing.filter((c) => c.linkedinKey).map((c) => [c.linkedinKey!, c]));
  const byMail = new Map(existing.filter((c) => c.email).map((c) => [c.email!, c]));

  const companyKeys = [...new Set(clean.map((p) => (p.company ? normalizeCompany(p.company) : "")).filter(Boolean))];
  const companyIds = new Map<string, string>();
  for (let i = 0; i < companyKeys.length; i += 500) {
    const rows = await ctx.db.select({ id: companies.id, normalized: companies.normalized }).from(companies).where(and(eq(companies.userId, ctx.userId), inArray(companies.normalized, companyKeys.slice(i, i + 500))));
    for (const r of rows) companyIds.set(r.normalized, r.id);
  }

  const inserts: Array<typeof contacts.$inferInsert> = [];
  const seen = new Set<string>();
  let updated = 0;
  let unchanged = 0;
  for (const p of clean) {
    const dedupe = p.key ?? `mail:${p.email}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const companyKey = p.company ? normalizeCompany(p.company) : null;
    const kind = personKind(p.position);
    const row = (p.key ? byKey.get(p.key) : undefined) ?? (p.email ? byMail.get(p.email) : undefined);
    if (row) {
      const patch: Partial<typeof contacts.$inferInsert> = {};
      if (p.key && !row.linkedinKey) {
        patch.linkedinKey = p.key;
        patch.linkedinUrl = profileUrl(p.key);
      }
      if (p.name && !row.name) patch.name = p.name;
      if (p.email && !row.email && !byMail.has(p.email)) patch.email = p.email;
      if (p.company && p.company !== row.companyName) {
        patch.companyName = p.company.slice(0, 200);
        patch.companyKey = companyKey;
        if (companyKey && companyIds.get(companyKey)) patch.companyId = companyIds.get(companyKey)!;
      }
      if (p.position && p.position !== row.position) patch.position = p.position.slice(0, 300);
      if (p.degree && (!row.degree || p.degree < row.degree)) patch.degree = p.degree;
      if (p.school && !row.school) patch.school = p.school.slice(0, 200);
      if (p.connected_on && !row.connectedOn) patch.connectedOn = p.connected_on;
      if (p.notes) patch.notes = p.notes.slice(0, 2000);
      if (row.role === "other" && kind === "recruiter") patch.role = "recruiter";
      if (Object.keys(patch).length) {
        await ctx.db.update(contacts).set(patch).where(and(eq(contacts.id, row.id), eq(contacts.userId, ctx.userId)));
        updated++;
      } else unchanged++;
      continue;
    }
    inserts.push({
      id: newId("ct"),
      userId: ctx.userId,
      companyId: companyKey ? (companyIds.get(companyKey) ?? null) : null,
      name: p.name,
      email: p.email,
      role: kind === "recruiter" ? "recruiter" : "other",
      linkedinUrl: p.key ? profileUrl(p.key) : null,
      linkedinKey: p.key,
      notes: p.notes?.slice(0, 2000) ?? null,
      companyName: p.company?.slice(0, 200) ?? null,
      companyKey,
      position: p.position?.slice(0, 300) ?? null,
      degree: p.degree ?? null,
      school: p.school?.slice(0, 200) ?? null,
      source,
      connectedOn: p.connected_on ?? null,
    });
  }
  for (let i = 0; i < inserts.length; i += 200) await ctx.db.insert(contacts).values(inserts.slice(i, i + 200)).onConflictDoNothing();
  await logActivity(ctx, "network", `save_people:${source}`, null);
  return { added: inserts.length, updated, unchanged, skipped };
}

/** Gives a company a stored key on contacts saved before it existed, so a new job sees old connections. */
async function companyFor(ctx: Ctx, input: { applicationId?: string; company?: string }) {
  if (input.applicationId) {
    const app = await getApplication(ctx, input.applicationId);
    const [co] = await ctx.db.select().from(companies).where(eq(companies.id, app.companyId));
    return { companyId: co?.id ?? null, name: co?.name ?? input.company ?? "", key: co?.normalized ?? normalizeCompany(input.company ?? ""), app };
  }
  if (!input.company?.trim()) throw new ToolError("missing_fields", "Pass application_id or company.");
  const key = normalizeCompany(input.company);
  const [co] = await ctx.db.select().from(companies).where(and(eq(companies.userId, ctx.userId), eq(companies.normalized, key)));
  return { companyId: co?.id ?? null, name: co?.name ?? input.company.trim(), key, app: null };
}

// ---------- finding referrers ----------

export type Referrer = {
  contact_id: string;
  name: string | null;
  position: string | null;
  degree: number | null;
  school: string | null;
  kind: PersonKind;
  linkedin_url: string | null;
  email: string | null;
  why: string;
  outreach: { id: string; status: string; channel: string; purpose: string } | null;
};

/** Lower is better: someone who agreed to refer, then 1st-degree engineers and managers, then alumni, then 2nd degree. */
export function referrerRank(c: { role: string; degree: number | null; school: string | null; position: string | null }): number {
  if (c.role === "referral") return 0;
  const kind = personKind(c.position);
  if (c.role === "recruiter" || kind === "recruiter") return 90;
  const deg = c.degree ?? 4;
  let r = deg * 10;
  if (c.school) r -= 5;
  if (kind === "engineer") r -= 3;
  else if (kind === "manager") r -= 2;
  if (c.role === "hiring_manager") r -= 4;
  return r;
}

function why(c: ContactRow, company: string): string {
  const parts: string[] = [];
  if (c.role === "referral") parts.push("already agreed to refer or was asked");
  if (c.degree === 1) parts.push("1st-degree connection");
  else if (c.degree === 2) parts.push("2nd-degree connection");
  if (c.school) parts.push(`went to ${c.school}`);
  parts.push(c.position ? `${c.position} at ${c.companyName ?? company}` : `at ${c.companyName ?? company}`);
  return parts.join(", ");
}

/** Contacts at these companies, matched by company id or by LinkedIn's company name key. */
export async function contactsAtCompanies(ctx: Ctx, companyIds: string[]): Promise<Map<string, ContactRow[]>> {
  const out = new Map<string, ContactRow[]>();
  if (!companyIds.length) return out;
  const cos = await ctx.db.select({ id: companies.id, normalized: companies.normalized }).from(companies).where(and(eq(companies.userId, ctx.userId), inArray(companies.id, companyIds)));
  const idByKey = new Map(cos.map((c) => [c.normalized, c.id]));
  const rows = await ctx.db
    .select()
    .from(contacts)
    .where(and(eq(contacts.userId, ctx.userId), or(inArray(contacts.companyId, companyIds), cos.length ? inArray(contacts.companyKey, [...idByKey.keys()]) : undefined)));
  for (const r of rows) {
    const id = (r.companyId && companyIds.includes(r.companyId) ? r.companyId : null) ?? (r.companyKey ? idByKey.get(r.companyKey) : undefined);
    if (!id) continue;
    out.set(id, [...(out.get(id) ?? []), r]);
  }
  return out;
}

function searchLinks(company: string, school: string | null) {
  const net = encodeURIComponent('["F","S"]');
  const q = (s: string) => `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(s)}`;
  return {
    engineers: `${q(`${company} software engineer`)}&network=${net}`,
    alumni: school ? q(`${company} ${school}`) : null,
    recruiters: q(`${company} university recruiter`),
  };
}

/**
 * Who could refer the owner for this job, best first, plus recruiters to know about, LinkedIn searches to run in their browser
 * when nobody is on file, and the rules for writing the note.
 */
export async function findReferrers(ctx: Ctx, input: { applicationId?: string; company?: string; school?: string | null; limit?: number }) {
  const co = await companyFor(ctx, input);
  const rows = co.companyId
    ? ((await contactsAtCompanies(ctx, [co.companyId])).get(co.companyId) ?? [])
    : await ctx.db.select().from(contacts).where(and(eq(contacts.userId, ctx.userId), eq(contacts.companyKey, co.key)));
  const ids = rows.map((r) => r.id);
  const out = ids.length
    ? await ctx.db.select().from(outreach).where(and(eq(outreach.userId, ctx.userId), inArray(outreach.contactId, ids))).orderBy(desc(outreach.updatedAt))
    : [];
  const latest = new Map<string, (typeof out)[number]>();
  for (const o of out) if (!latest.has(o.contactId)) latest.set(o.contactId, o);
  const view = (c: ContactRow): Referrer => {
    const o = latest.get(c.id);
    return {
      contact_id: c.id,
      name: c.name,
      position: c.position,
      degree: c.degree,
      school: c.school,
      kind: personKind(c.position),
      linkedin_url: c.linkedinUrl,
      email: c.email,
      why: why(c, co.name),
      outreach: o ? { id: o.id, status: o.status, channel: o.channel, purpose: o.purpose } : null,
    };
  };
  const ranked = [...rows].sort((a, b) => referrerRank(a) - referrerRank(b));
  const limit = input.limit ?? 10;
  const referrers = ranked.filter((c) => referrerRank(c) < 90).slice(0, limit).map(view);
  const recruiters = ranked.filter((c) => referrerRank(c) >= 90).slice(0, 5).map(view);
  const school = input.school ?? null;
  return {
    company: co.name,
    application: co.app ? { id: co.app.id, title: co.app.title, stage: co.app.stage, job_url: co.app.jobUrl } : null,
    referrers,
    recruiters,
    linkedin_search: searchLinks(co.name, school),
    next_steps: [
      referrers.length
        ? "Pick the best referrer with no outreach yet. Write a note (network action draft_guide shows the rules), run it through the humanizer, and save it with action save_draft. The owner approves it on /board/outreach."
        : "Nobody on file. In the owner's own Chrome (Claude in Chrome), open the linkedin_search links, read the first page or two at a human pace, and save engineers, managers and alumni with action save_people (source linkedin_browse, with degree and school). Don't click Connect or Message.",
      "Never send anything yourself unless the draft's status is approved. Never use third-party LinkedIn automation or scraping tools.",
    ],
  };
}

// ---------- drafts ----------

/** Rules and facts for writing the note. The agent writes it, humanizes it, then calls save_draft. */
export function draftGuide(channel: OutreachChannel, purpose: OutreachPurpose) {
  const lim = CHANNEL_LIMITS[channel];
  return {
    channel,
    purpose,
    max_body_chars: lim.body,
    max_subject_chars: lim.subject ?? null,
    rules: [
      `Body at most ${lim.body} characters${lim.subject ? `, subject at most ${lim.subject}` : ""}. Connection notes: 300 on Premium, so aim for 250.`,
      "Run it through the humanizer skill before saving. save_draft refuses drafts not marked humanized and rejects stock phrases (passionate, thrilled, leverage, em dashes).",
      "One specific reason you are writing to this person (same school, their team, a post or project of theirs), one concrete line from the owner's verified project bank, one small ask.",
      purpose === "referral" ? "Ask for a referral or for the right person to talk to. Include the job link or req id. Offer to send the resume." : "Ask for 15 minutes or one question, not a job.",
      "Plain words, first person, no flattery, no claims that aren't in the profile. Sign with the owner's first name.",
      "Never send it. The owner approves on /board/outreach first.",
    ],
  };
}

function lint(body: string, subject: string | null, channel: OutreachChannel): string[] {
  const issues: string[] = [];
  const lim = CHANNEL_LIMITS[channel];
  if (body.length > lim.body) issues.push(`body is ${body.length} characters; ${channel} allows ${lim.body}`);
  if (subject && lim.subject && subject.length > lim.subject) issues.push(`subject is ${subject.length} characters; limit ${lim.subject}`);
  if ((channel === "inmail" || channel === "email") && !subject?.trim()) issues.push(`${channel} needs a subject`);
  for (const re of STOCK) if (re.test(body) || (subject && re.test(subject))) issues.push(`stock phrase or em dash: ${re.source.replace(/\\b/g, "")}`);
  if (/\[[^\]]+\]/.test(body)) issues.push("unfilled [bracketed] placeholder");
  return issues;
}

export async function saveDraft(
  ctx: Ctx,
  input: { contactId: string; applicationId?: string | null; channel: OutreachChannel; purpose: OutreachPurpose; body: string; subject?: string | null; humanized: boolean; draftedBy: string; notes?: string | null },
) {
  if (!input.humanized) throw new ToolError("not_humanized", "Run the note through the humanizer skill first, then save it with humanized true.");
  const body = input.body.trim();
  const subject = input.subject?.trim() || null;
  const issues = lint(body, subject, input.channel);
  if (issues.length) throw new ToolError("draft_rejected", `Fix and resave: ${issues.join("; ")}.`);
  const [person] = await ctx.db.select().from(contacts).where(and(eq(contacts.id, input.contactId), eq(contacts.userId, ctx.userId)));
  if (!person) throw new ToolError("not_found", "No contact with that id.", { hint: "Use a contact_id from network action find_referrers, or save the person first with save_people." });
  if (input.applicationId) await getApplication(ctx, input.applicationId);
  const dedupeKey = `${input.contactId}:${input.applicationId ?? "-"}:${input.channel}:${input.purpose}`;
  const [prior] = await ctx.db.select().from(outreach).where(and(eq(outreach.userId, ctx.userId), eq(outreach.dedupeKey, dedupeKey)));
  const now = ctx.now();
  if (prior && !["drafted", "rejected", "cancelled"].includes(prior.status)) {
    throw new ToolError("already_approved", `That note is already ${prior.status}; it can't be redrafted.`, { hint: "Use another channel or purpose (e.g. follow_up) for a new message." });
  }
  if (prior) {
    await ctx.db
      .update(outreach)
      .set({ body, subject, status: "drafted", draftedBy: input.draftedBy, notes: input.notes ?? prior.notes, updatedAt: now })
      .where(and(eq(outreach.id, prior.id), eq(outreach.userId, ctx.userId)));
  } else {
    await ctx.db
      .insert(outreach)
      .values({ id: newId("or"), userId: ctx.userId, contactId: input.contactId, applicationId: input.applicationId ?? null, channel: input.channel, purpose: input.purpose, status: "drafted", subject, body, draftedBy: input.draftedBy, notes: input.notes ?? null, dedupeKey, createdAt: now, updatedAt: now })
      .onConflictDoNothing();
  }
  const [row] = await ctx.db.select().from(outreach).where(and(eq(outreach.userId, ctx.userId), eq(outreach.dedupeKey, dedupeKey)));
  if (input.purpose === "follow_up") {
    // The nudge is drafted, so the earlier note stops asking for one.
    await ctx.db
      .update(outreach)
      .set({ followUpOn: null })
      .where(and(eq(outreach.userId, ctx.userId), eq(outreach.contactId, input.contactId), inArray(outreach.status, ["sent", "accepted"])));
  }
  await logActivity(ctx, "network", "save_draft", row!.id);
  return { outreach_id: row!.id, status: row!.status, chars: body.length, review_url: "/board/outreach", note: "Saved for the owner's review. Do not send it until its status is approved." };
}

/**
 * Status changes. Only the board (the owner) approves or rejects; an agent may mark a note sent only once it is approved,
 * which is the guard that keeps unreviewed messages from going out.
 */
export async function updateOutreach(
  ctx: Ctx,
  input: { id: string; status: OutreachStatus; body?: string | null; subject?: string | null; feedback?: string | null; notes?: string | null },
  /** Set only by /board server actions, after the owner-session check. Agents (MCP) never pass it. */
  opts: { fromBoard?: boolean } = {},
) {
  const [row] = await ctx.db.select().from(outreach).where(and(eq(outreach.id, input.id), eq(outreach.userId, ctx.userId)));
  if (!row) throw new ToolError("not_found", "No outreach with that id.");
  const fromBoard = opts.fromBoard === true;
  const cur = row.status as OutreachStatus;
  const to = input.status;
  if ((to === "approved" || to === "rejected") && !fromBoard) throw new ToolError("owner_only", "Only the owner approves or rejects drafts, on /board/outreach.");
  if (to === "approved" && !["drafted", "rejected"].includes(cur)) throw new ToolError("invalid_status", `Can't approve a note that is ${cur}.`);
  if (to === "rejected" && cur !== "drafted" && cur !== "approved") throw new ToolError("invalid_status", `Can't send back a note that is ${cur}.`);
  if (to === "sent" && cur !== "approved" && !(fromBoard && cur === "drafted")) throw new ToolError("not_approved", "This note isn't approved. Don't send it; wait for the owner to approve it on /board/outreach.");
  if (AFTER_SEND.has(to) && !["sent", "accepted", "replied"].includes(cur)) throw new ToolError("invalid_status", `Can't mark ${to} before the note is sent (it is ${cur}).`);
  if (to === "drafted") throw new ToolError("invalid_status", "Use save_draft to redraft.");

  const now = ctx.now();
  const patch: Partial<typeof outreach.$inferInsert> = { status: to, updatedAt: now };
  if (fromBoard && input.body?.trim() && (to === "approved" || to === "sent")) {
    const issues = lint(input.body.trim(), input.subject?.trim() || row.subject, row.channel as OutreachChannel).filter((i) => i.startsWith("body is") || i.startsWith("subject is"));
    if (issues.length) throw new ToolError("draft_rejected", issues.join("; "));
    patch.body = input.body.trim();
    if (input.subject != null) patch.subject = input.subject.trim() || null;
  }
  if (to === "approved") patch.approvedAt = now;
  if (to === "rejected") patch.feedback = input.feedback?.slice(0, 1000) ?? null;
  if (to === "sent") {
    patch.sentAt = now;
    if (fromBoard && cur === "drafted") patch.approvedAt = now;
    const s = await getSettings(ctx);
    patch.followUpOn = localDate(new Date(now.getTime() + FOLLOW_UP_DAYS * 86_400_000), s.timezone);
  }
  if (to === "replied" || to === "referred" || to === "declined") {
    patch.repliedAt = now;
    patch.followUpOn = null;
  }
  if (to === "accepted") {
    const s = await getSettings(ctx);
    patch.followUpOn = localDate(now, s.timezone);
  }
  if (to === "no_response" || to === "cancelled") patch.followUpOn = null;
  if (input.notes) patch.notes = input.notes.slice(0, 2000);
  await ctx.db.update(outreach).set(patch).where(and(eq(outreach.id, row.id), eq(outreach.userId, ctx.userId)));
  if (to === "referred") {
    await ctx.db.update(contacts).set({ role: "referral" }).where(and(eq(contacts.id, row.contactId), eq(contacts.userId, ctx.userId)));
    if (row.applicationId) await ctx.db.insert(applicationContacts).values({ applicationId: row.applicationId, contactId: row.contactId }).onConflictDoNothing();
  }
  await logActivity(ctx, "network", `outreach_${to}`, row.id);
  return { outreach_id: row.id, status: to, follow_up_on: patch.followUpOn ?? row.followUpOn ?? null };
}

export type OutreachView = {
  id: string;
  status: string;
  channel: string;
  purpose: string;
  subject: string | null;
  body: string;
  feedback: string | null;
  drafted_by: string | null;
  follow_up_on: string | null;
  sent_at: string | null;
  updated_at: string;
  person: { id: string; name: string | null; position: string | null; company: string | null; degree: number | null; school: string | null; linkedin_url: string | null; email: string | null };
  application: { id: string; title: string; job_url: string | null } | null;
};

export async function listOutreach(ctx: Ctx, input: { statuses?: OutreachStatus[]; applicationId?: string; limit?: number } = {}): Promise<OutreachView[]> {
  const conds = [eq(outreach.userId, ctx.userId)];
  if (input.statuses?.length) conds.push(inArray(outreach.status, input.statuses));
  if (input.applicationId) conds.push(eq(outreach.applicationId, input.applicationId));
  const rows = await ctx.db
    .select({ o: outreach, c: contacts, appTitle: applications.title, appUrl: applications.jobUrl })
    .from(outreach)
    .innerJoin(contacts, eq(contacts.id, outreach.contactId))
    .leftJoin(applications, eq(applications.id, outreach.applicationId))
    .where(and(...conds))
    .orderBy(desc(outreach.updatedAt))
    .limit(Math.min(input.limit ?? 50, 200));
  return rows.map(({ o, c, appTitle, appUrl }) => ({
    id: o.id,
    status: o.status,
    channel: o.channel,
    purpose: o.purpose,
    subject: o.subject,
    body: o.body,
    feedback: o.feedback,
    drafted_by: o.draftedBy,
    follow_up_on: o.followUpOn,
    sent_at: o.sentAt?.toISOString() ?? null,
    updated_at: o.updatedAt.toISOString(),
    person: { id: c.id, name: c.name, position: c.position, company: c.companyName, degree: c.degree, school: c.school, linkedin_url: c.linkedinUrl, email: c.email },
    application: o.applicationId ? { id: o.applicationId, title: appTitle ?? "", job_url: appUrl ?? null } : null,
  }));
}

/** Applications with a referral note in flight (drafted to sent), so the briefing doesn't ask for another. */
export async function appsWithOpenOutreach(ctx: Ctx, appIds: string[]): Promise<Set<string>> {
  if (!appIds.length) return new Set();
  const rows = await ctx.db
    .select({ applicationId: outreach.applicationId })
    .from(outreach)
    .where(and(eq(outreach.userId, ctx.userId), inArray(outreach.applicationId, appIds), inArray(outreach.status, [...OPEN])));
  return new Set(rows.map((r) => r.applicationId!).filter(Boolean));
}

/** Outreach to-dos: the owner's review queue (one item), approved notes to send, and nudges that are due. */
export async function outreachCounts(ctx: Ctx, today: string) {
  const [review, approved, due] = await Promise.all([
    ctx.db.select({ id: outreach.id, updatedAt: outreach.updatedAt }).from(outreach).where(and(eq(outreach.userId, ctx.userId), eq(outreach.status, "drafted"))),
    listOutreach(ctx, { statuses: ["approved"], limit: 10 }),
    ctx.db
      .select({ o: outreach, name: contacts.name })
      .from(outreach)
      .innerJoin(contacts, eq(contacts.id, outreach.contactId))
      .where(and(eq(outreach.userId, ctx.userId), inArray(outreach.status, ["sent", "accepted"]), lte(outreach.followUpOn, today)))
      .orderBy(outreach.followUpOn)
      .limit(5),
  ]);
  return { review, approved, due };
}
