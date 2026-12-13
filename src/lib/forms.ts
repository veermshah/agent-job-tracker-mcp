import { and, desc, eq, ilike, ne, or, sql } from "drizzle-orm";
import { agentFamily, agentKey, familyLabel } from "./agents";
import { sourceKey } from "./sources";
import { atsNotes, formAnswers, jobClaims, unansweredQuestions } from "@/db/schema";
import { newId } from "./ids";
import { logActivity } from "./claims";
import { normalizeCompany } from "./normalize";
import { stripPrivate } from "./profile";
import { ToolError, type Ctx } from "./tracker";

export const ATS_NAMES = ["workday", "greenhouse", "ashby", "eightfold", "icims", "lever"] as const;
export type AtsName = (typeof ATS_NAMES)[number];

/** Field notes taken from https://www.applyd.app/ats on 2026-12-03. Employers change their own forms. */
const SEEDED_ATS: Partial<Record<AtsName, { notes: string; source: string }>> = {
  workday: {
    notes: "Account is usually required, one per employer. Multi-step wizard. Autofill with Resume is optional; check every block it fills. US forms have a voluntary disclosures step. Self-ID should offer a way to decline.",
    source: "https://www.applyd.app/ats",
  },
  greenhouse: {
    notes: "Usually one page and no account. MyGreenhouse is optional and is the only resume autofill. US forms put optional self-ID at the end. Self-ID should offer a way to decline.",
    source: "https://www.applyd.app/ats",
  },
};

export function questionKey(question: string): string {
  return question
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function detectAts(url: string | null | undefined): AtsName | null {
  if (!url) return null;
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = url.toLowerCase();
  }
  if (host.includes("myworkdayjobs.com") || host.includes("workday")) return "workday";
  if (host.includes("greenhouse.io")) return "greenhouse";
  if (host.includes("ashbyhq.com")) return "ashby";
  if (host.includes("eightfold")) return "eightfold";
  if (host.includes("icims.com")) return "icims";
  if (host.includes("lever.co")) return "lever";
  return null;
}

const like = (q: string) => `%${q.replace(/[%_\\]/g, "")}%`;

function companyKeyOf(company?: string | null): string {
  return company ? normalizeCompany(company) || company.trim().toLowerCase() : "";
}

async function clearUnanswered(ctx: Ctx, key: string) {
  await ctx.db.delete(unansweredQuestions).where(and(eq(unansweredQuestions.userId, ctx.userId), eq(unansweredQuestions.questionKey, key)));
}

function cleanAnswer(answer: string): string {
  const trimmed = answer.trim();
  if (/^(password|passcode|secret|ssn)\b/i.test(trimmed)) throw new ToolError("private_contact", "Passwords and other secrets are not stored.");
  const cleaned = stripPrivate(trimmed);
  if (typeof cleaned.value !== "string" || !cleaned.value) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  if (cleaned.stripped && cleaned.value.length < 12) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  return cleaned.value;
}

export async function saveFormAnswer(
  ctx: Ctx,
  input: { question: string; answer: string; company?: string | null; ats?: string | null; answeredOn?: string | null; answeredBy: string },
) {
  const question = input.question.trim();
  const key = questionKey(question);
  const answeredBy = input.answeredBy.trim();
  if (!key || !answeredBy) throw new ToolError("invalid_job", "question and answered_by are required.");
  const answer = cleanAnswer(input.answer);
  const companyKey = companyKeyOf(input.company);
  const ats = (input.ats ?? "").trim().toLowerCase();
  const storedBy = agentKey(answeredBy);
  const now = ctx.now();
  const [row] = await ctx.db
    .insert(formAnswers)
    .values({
      id: newId("fa"),
      userId: ctx.userId,
      questionKey: key,
      question: question.slice(0, 500),
      answer: answer.slice(0, 4000),
      company: input.company?.trim() || null,
      companyKey,
      ats,
      answeredOn: input.answeredOn ?? now.toISOString().slice(0, 10),
      answeredBy: storedBy,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [formAnswers.userId, formAnswers.questionKey, formAnswers.companyKey, formAnswers.ats],
      set: { answer: answer.slice(0, 4000), question: question.slice(0, 500), answeredBy: storedBy, answeredOn: input.answeredOn ?? now.toISOString().slice(0, 10), updatedAt: now },
    })
    .returning({ id: formAnswers.id });
  await clearUnanswered(ctx, key);
  await logActivity(ctx, "form_answers", "save", key.slice(0, 80));
  return { saved: true, question_key: key, id: row?.id ?? "" };
}

/** Exact normalized question. Prefer the same company, then the same ATS, then the newest. A miss is flagged. */
export async function matchFormAnswer(ctx: Ctx, input: { question: string; company?: string | null; ats?: string | null; askedBy?: string | null }) {
  const key = questionKey(input.question);
  if (!key) throw new ToolError("invalid_job", "question is required.");
  const rows = await ctx.db.select().from(formAnswers).where(and(eq(formAnswers.userId, ctx.userId), eq(formAnswers.questionKey, key))).orderBy(desc(formAnswers.updatedAt));
  if (!rows.length) {
    const shown = stripPrivate(input.question.trim());
    const question = (typeof shown.value === "string" ? shown.value : "").slice(0, 500);
    if (questionKey(question)) {
      const companyKey = companyKeyOf(input.company);
      const ats = (input.ats ?? "").trim().toLowerCase();
      const now = ctx.now();
      await ctx.db
        .insert(unansweredQuestions)
        .values({
          id: newId("uq"),
          userId: ctx.userId,
          questionKey: key,
          question,
          company: input.company?.trim() || null,
          companyKey,
          ats,
          askedBy: agentKey(input.askedBy),
          createdAt: now,
        })
        .onConflictDoUpdate({
          target: [unansweredQuestions.userId, unansweredQuestions.questionKey, unansweredQuestions.companyKey, unansweredQuestions.ats],
          set: { question, askedBy: agentKey(input.askedBy), company: input.company?.trim() || null },
        });
    }
    return { found: false, flagged: true };
  }
  await clearUnanswered(ctx, key);
  const companyKey = companyKeyOf(input.company);
  const ats = (input.ats ?? "").trim().toLowerCase();
  const ranked = [...rows].sort((a, b) => {
    const as = (a.companyKey && a.companyKey === companyKey ? 2 : 0) + (a.ats && a.ats === ats ? 1 : 0);
    const bs = (b.companyKey && b.companyKey === companyKey ? 2 : 0) + (b.ats && b.ats === ats ? 1 : 0);
    return bs - as;
  });
  const best = ranked[0]!;
  return {
    found: true,
    question: best.question,
    answer: best.answer,
    company: best.company,
    ats: best.ats || null,
    answered_on: best.answeredOn,
    answered_by: agentKey(best.answeredBy),
  };
}

export async function listUnanswered(ctx: Ctx) {
  const rows = await ctx.db.select().from(unansweredQuestions).where(eq(unansweredQuestions.userId, ctx.userId)).orderBy(desc(unansweredQuestions.createdAt));
  return rows.map((row) => ({
    id: row.id,
    question: row.question,
    company: row.company,
    ats: row.ats || null,
    asked_by: row.askedBy,
    at: row.createdAt.toISOString(),
  }));
}

export async function dismissUnanswered(ctx: Ctx, id: string) {
  const [row] = await ctx.db.delete(unansweredQuestions).where(and(eq(unansweredQuestions.id, id), eq(unansweredQuestions.userId, ctx.userId))).returning({ id: unansweredQuestions.id });
  return { dismissed: Boolean(row) };
}

export async function listFormAnswers(ctx: Ctx, q: { query?: string | null; limit?: number; offset?: number }) {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
  const offset = Math.max(q.offset ?? 0, 0);
  const query = q.query?.trim();
  const where = and(
    eq(formAnswers.userId, ctx.userId),
    query ? or(ilike(formAnswers.question, like(query)), ilike(formAnswers.answer, like(query)), ilike(formAnswers.company, like(query))) : undefined,
  );
  const [countRow] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(formAnswers).where(where);
  const rows = await ctx.db.select().from(formAnswers).where(where).orderBy(desc(formAnswers.updatedAt), desc(formAnswers.id)).limit(limit).offset(offset);
  return {
    total: Number(countRow?.n ?? 0),
    answers: rows.map((row) => ({
      id: row.id,
      question: row.question,
      answer: row.answer,
      company: row.company,
      ats: row.ats || null,
      answered_by: agentKey(row.answeredBy),
      answered_on: row.answeredOn,
      updated_at: row.updatedAt.toISOString(),
    })),
  };
}

export async function updateFormAnswer(
  ctx: Ctx,
  input: { id: string; question: string; answer: string; company?: string | null; ats?: string | null; answeredBy: string },
) {
  const [existing] = await ctx.db.select().from(formAnswers).where(and(eq(formAnswers.id, input.id), eq(formAnswers.userId, ctx.userId)));
  if (!existing) throw new ToolError("not_found", "No answer with that id.");
  const question = input.question.trim();
  const key = questionKey(question);
  const answeredBy = input.answeredBy.trim();
  if (!key || !answeredBy) throw new ToolError("invalid_job", "question and answered_by are required.");
  const answer = cleanAnswer(input.answer);
  const companyKey = companyKeyOf(input.company);
  const ats = (input.ats ?? "").trim().toLowerCase();
  const [clash] = await ctx.db
    .select({ id: formAnswers.id })
    .from(formAnswers)
    .where(and(eq(formAnswers.userId, ctx.userId), eq(formAnswers.questionKey, key), eq(formAnswers.companyKey, companyKey), eq(formAnswers.ats, ats), ne(formAnswers.id, existing.id)));
  if (clash) throw new ToolError("conflict", "An answer for that question already exists.");
  const now = ctx.now();
  await ctx.db
    .update(formAnswers)
    .set({
      questionKey: key,
      question: question.slice(0, 500),
      answer: answer.slice(0, 4000),
      company: input.company?.trim() || null,
      companyKey,
      ats,
      answeredBy: agentKey(answeredBy),
      updatedAt: now,
    })
    .where(and(eq(formAnswers.id, existing.id), eq(formAnswers.userId, ctx.userId)));
  await clearUnanswered(ctx, key);
  await logActivity(ctx, "form_answers", "edit", key.slice(0, 80));
  return { id: existing.id, saved: true };
}

export async function deleteFormAnswer(ctx: Ctx, id: string) {
  const [row] = await ctx.db.delete(formAnswers).where(and(eq(formAnswers.id, id), eq(formAnswers.userId, ctx.userId))).returning({ id: formAnswers.id });
  if (row) await logActivity(ctx, "form_answers", "delete", row.id);
  return { deleted: Boolean(row), id: row?.id ?? id };
}

export async function readAtsNotes(ctx: Ctx, input: { ats?: string | null; url?: string | null }) {
  const named = (input.ats ?? "").trim().toLowerCase();
  const ats = (ATS_NAMES as readonly string[]).includes(named) ? (named as AtsName) : detectAts(input.url);
  if (!ats) return { ats: null, notes: null, source: null };
  const [row] = await ctx.db.select().from(atsNotes).where(and(eq(atsNotes.userId, ctx.userId), eq(atsNotes.ats, ats)));
  if (row) return { ats, notes: row.notes, source: row.source, updated_by: row.updatedBy };
  const seed = SEEDED_ATS[ats];
  return seed ? { ats, notes: seed.notes, source: seed.source } : { ats, notes: null, source: null };
}

export async function saveAtsNotes(ctx: Ctx, input: { ats: string; notes: string; source?: string | null; updatedBy: string }) {
  const ats = input.ats.trim().toLowerCase();
  if (!(ATS_NAMES as readonly string[]).includes(ats)) throw new ToolError("invalid_job", `ats must be one of: ${ATS_NAMES.join(", ")}.`);
  const notes = input.notes.trim().slice(0, 1000);
  if (!notes) throw new ToolError("invalid_job", "notes are required.");
  const now = ctx.now();
  await ctx.db
    .insert(atsNotes)
    .values({ userId: ctx.userId, ats, notes, source: input.source ?? null, updatedBy: input.updatedBy.trim(), updatedAt: now })
    .onConflictDoUpdate({ target: [atsNotes.userId, atsNotes.ats], set: { notes, source: input.source ?? null, updatedBy: input.updatedBy.trim(), updatedAt: now } });
  await logActivity(ctx, "form_answers", "ats", ats);
  return { saved: true, ats };
}

/** Compact counts of logged leads. claimed_by is omitted when the lead is still unclaimed. */
export async function claimFunnel(ctx: Ctx, company?: string) {
  const key = company ? normalizeCompany(company) || company.toLowerCase() : null;
  const rows = await ctx.db
    .select({ status: jobClaims.status, source: jobClaims.source, claimedBy: jobClaims.claimedBy, url: jobClaims.url, companyKey: jobClaims.companyKey })
    .from(jobClaims)
    .where(and(eq(jobClaims.userId, ctx.userId), key ? eq(jobClaims.companyKey, key) : undefined));
  const tally = (key: (r: (typeof rows)[number]) => string) => {
    const out: Record<string, number> = {};
    for (const r of rows) {
      const k = key(r) || "unknown";
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };
  return {
    total: rows.length,
    by_status: tally((r) => r.status),
    by_source: tally((r) => sourceKey(r.source)),
    by_claimed_by: tally((r) => (r.claimedBy?.trim() ? agentKey(r.claimedBy) : "unclaimed")),
    by_bot: tally((r) => (r.claimedBy?.trim() ? familyLabel(agentFamily(r.claimedBy)) : "Unclaimed")),
    by_ats: tally((r) => detectAts(r.url) ?? "other"),
  };
}
