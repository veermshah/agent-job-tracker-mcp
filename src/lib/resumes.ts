import { createHash } from "node:crypto";
import { and, desc, eq, gte, ilike, lte, or, sql } from "drizzle-orm";
import { applications, companies, jobClaims, resumes, type ResumeBreakdown } from "@/db/schema";
import { agentKey } from "./agents";
import { readResumeBlob } from "./resume-blob";
import { normalizeCompany } from "./normalize";
import { stripPrivate } from "./profile";
import { ToolError, type Ctx } from "./tracker";

export type ResumeScoreParts = ResumeBreakdown["score_parts"];

export type ResumeListItem = {
  id: string;
  agent: string;
  score: number;
  company: string | null;
  title: string | null;
  application_id: string | null;
  claim_id: string | null;
  at: string;
};

export type ResumeDetail = ResumeListItem & {
  text: string | null;
  has_pdf: boolean;
  source: "pdf" | "text";
  score_parts: ResumeScoreParts;
  fixes: string[];
  preview_url: string | null;
  keywords: { score: number; missing_required: string[]; missing_nice: string[] } | null;
  /** Whether this check clears the submit gate (a scored PDF at or above min_score). Null for checks made before the gate. */
  ready_to_submit: boolean | null;
  min_score: number | null;
  ats: { name: string | null; note: string | null } | null;
};

export type ResumeStat = { agent: string; count: number; average: number; median: number };

const like = (q: string) => `%${q.replace(/[%_\\]/g, "")}%`;

export function redactResumeText(text: string): string {
  const noSecrets = text.replace(/\b(password|passcode|secret|ssn|api[_ ]?key)\s*[:=]\s*\S+/gi, " ");
  const cleaned = stripPrivate(noSecrets);
  const value = typeof cleaned.value === "string" ? cleaned.value : "";
  return value.replace(/[ \t]{2,}/g, " ").trim().slice(0, 30_000);
}

export function sha256(value: string | Uint8Array): string {
  const hash = createHash("sha256");
  hash.update(value);
  return hash.digest("hex");
}

export function resumeDedupeKey(parts: { userId: string; applicationId: string; claimId: string; agent: string; contentHash: string }): string {
  return sha256([parts.userId, parts.applicationId, parts.claimId, parts.agent, parts.contentHash].join("|"));
}

export function resumeMedian(scores: number[]): number | null {
  if (!scores.length) return null;
  const sorted = [...scores].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value * 10) / 10;
}

export async function loadResumeTarget(ctx: Ctx, input: { applicationId?: string | null; claimId?: string | null }) {
  let applicationId = input.applicationId ?? null;
  let claimId = input.claimId ?? null;
  let company: string | null = null;
  let companyKey = "";
  let title: string | null = null;
  let claimedBy: string | null = null;
  let url: string | null = null;
  if (claimId) {
    const [claim] = await ctx.db.select().from(jobClaims).where(and(eq(jobClaims.id, claimId), eq(jobClaims.userId, ctx.userId)));
    if (!claim) claimId = null;
    else {
      company = claim.company;
      companyKey = claim.companyKey;
      title = claim.role;
      claimedBy = claim.claimedBy;
      url = claim.url;
      applicationId = applicationId ?? claim.applicationId;
    }
  }
  if (applicationId) {
    const [row] = await ctx.db
      .select({ id: applications.id, title: applications.title, company: companies.name, companyKey: companies.normalized, jobUrl: applications.jobUrl })
      .from(applications)
      .innerJoin(companies, eq(companies.id, applications.companyId))
      .where(and(eq(applications.id, applicationId), eq(applications.userId, ctx.userId)));
    if (!row) applicationId = null;
    else {
      company = row.company;
      companyKey = row.companyKey;
      title = row.title;
      url = url ?? row.jobUrl;
    }
  }
  return { applicationId, claimId, company, companyKey, title, claimedBy, url };
}

export async function findStoredResume(ctx: Ctx, dedupeKey: string) {
  const [row] = await ctx.db
    .select({ id: resumes.id, postingHash: resumes.postingHash, breakdown: resumes.breakdown, resumeText: resumes.resumeText })
    .from(resumes)
    .where(and(eq(resumes.userId, ctx.userId), eq(resumes.dedupeKey, dedupeKey)));
  return row ?? null;
}

export async function insertResume(
  ctx: Ctx,
  row: {
    id: string;
    applicationId: string | null;
    claimId: string | null;
    atsCheckId: string;
    agent: string;
    company: string | null;
    companyKey: string;
    title: string | null;
    source: "pdf" | "text";
    resumeText: string | null;
    pdf: Buffer | null;
    blobUrl: string | null;
    blobPath: string | null;
    contentHash: string;
    postingHash: string;
    dedupeKey: string;
    score: number;
    breakdown: ResumeBreakdown;
  },
) {
  await ctx.db
    .insert(resumes)
    .values({ ...row, userId: ctx.userId, createdAt: ctx.now() })
    .onConflictDoUpdate({
      target: [resumes.userId, resumes.dedupeKey],
      set: { score: row.score, breakdown: row.breakdown, postingHash: row.postingHash, atsCheckId: row.atsCheckId, resumeText: row.resumeText },
    });
}

export async function updateResumeScore(
  ctx: Ctx,
  id: string,
  patch: { score: number; breakdown: ResumeBreakdown; postingHash: string; atsCheckId: string; resumeText: string | null },
) {
  await ctx.db.update(resumes).set(patch).where(and(eq(resumes.id, id), eq(resumes.userId, ctx.userId)));
}

type ResumeFilter = { claimedBy?: string | null; company?: string | null; minScore?: number | null; maxScore?: number | null; applicationId?: string | null };

function whereFor(ctx: Ctx, q: ResumeFilter) {
  const company = q.company?.trim();
  const key = company ? normalizeCompany(company) : "";
  return and(
    eq(resumes.userId, ctx.userId),
    q.claimedBy != null && q.claimedBy !== "" ? eq(resumes.agent, agentKey(q.claimedBy)) : undefined,
    q.applicationId ? eq(resumes.applicationId, q.applicationId) : undefined,
    q.minScore != null ? gte(resumes.score, q.minScore) : undefined,
    q.maxScore != null ? lte(resumes.score, q.maxScore) : undefined,
    company ? or(key ? eq(resumes.companyKey, key) : undefined, ilike(resumes.company, like(company))) : undefined,
  );
}

function toItem(row: { id: string; agent: string; score: number; company: string | null; title: string | null; applicationId: string | null; claimId: string | null; createdAt: Date }): ResumeListItem {
  return {
    id: row.id,
    agent: row.agent,
    score: row.score,
    company: row.company,
    title: row.title,
    application_id: row.applicationId,
    claim_id: row.claimId,
    at: row.createdAt.toISOString(),
  };
}

export async function listResumes(ctx: Ctx, q: ResumeFilter & { limit?: number; offset?: number }) {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
  const offset = Math.max(q.offset ?? 0, 0);
  const where = whereFor(ctx, q);
  const [countRow] = await ctx.db.select({ n: sql<number>`count(*)::int` }).from(resumes).where(where);
  const rows = await ctx.db
    .select({
      id: resumes.id,
      agent: resumes.agent,
      score: resumes.score,
      company: resumes.company,
      title: resumes.title,
      applicationId: resumes.applicationId,
      claimId: resumes.claimId,
      createdAt: resumes.createdAt,
    })
    .from(resumes)
    .where(where)
    .orderBy(desc(resumes.createdAt), desc(resumes.id))
    .limit(limit)
    .offset(offset);
  const total = Number(countRow?.n ?? 0);
  return { total, resumes: rows.map(toItem), next_offset: offset + rows.length < total ? offset + rows.length : null };
}

export async function resumeLeaderboard(ctx: Ctx, q: ResumeFilter): Promise<ResumeStat[]> {
  const rows = await ctx.db.select({ agent: resumes.agent, score: resumes.score }).from(resumes).where(whereFor(ctx, q));
  const byAgent = new Map<string, number[]>();
  for (const row of rows) byAgent.set(row.agent, [...(byAgent.get(row.agent) ?? []), row.score]);
  return [...byAgent.entries()]
    .map(([agent, scores]) => ({
      agent,
      count: scores.length,
      average: Math.round((scores.reduce((sum, n) => sum + n, 0) / scores.length) * 10) / 10,
      median: resumeMedian(scores) ?? 0,
    }))
    .sort((a, b) => b.average - a.average || b.count - a.count || a.agent.localeCompare(b.agent));
}

export async function getResume(ctx: Ctx, id: string): Promise<ResumeDetail | null> {
  if (!id.startsWith("rs_")) return null;
  const [row] = await ctx.db.select().from(resumes).where(and(eq(resumes.id, id), eq(resumes.userId, ctx.userId)));
  if (!row) return null;
  const summary = row.breakdown.summary ?? {};
  const keywords = summary.keywords;
  return {
    ...toItem(row),
    text: row.resumeText,
    has_pdf: Boolean(row.pdf?.length || row.blobUrl),
    source: row.source === "text" ? "text" : "pdf",
    score_parts: row.breakdown.score_parts,
    fixes: Array.isArray(summary.fixes) ? summary.fixes.filter((f): f is string => typeof f === "string") : [],
    preview_url: typeof summary.preview_url === "string" ? summary.preview_url : null,
    keywords: keywords && typeof keywords === "object" ? (keywords as ResumeDetail["keywords"]) : null,
    ready_to_submit: typeof summary.ready_to_submit === "boolean" ? summary.ready_to_submit : null,
    min_score: typeof summary.min_score === "number" ? summary.min_score : null,
    ats: summary.ats && typeof summary.ats === "object" ? (summary.ats as ResumeDetail["ats"]) : null,
  };
}

export async function readResumePdf(ctx: Ctx, id: string): Promise<Uint8Array | null> {
  if (!id.startsWith("rs_")) return null;
  const [row] = await ctx.db
    .select({ pdf: resumes.pdf, blobUrl: resumes.blobUrl })
    .from(resumes)
    .where(and(eq(resumes.id, id), eq(resumes.userId, ctx.userId)));
  if (!row) return null;
  if (row.pdf?.length) return row.pdf;
  if (row.blobUrl) return readResumeBlob(row.blobUrl);
  return null;
}

/**
 * A PDF stored by an earlier ats_check, by resume id or by the sha256 of its bytes (the full hex or a 16+ character
 * prefix). Lets an agent re-score the same file against a new posting without sending it again.
 */
export async function findStoredPdf(ctx: Ctx, input: { resumeId?: string | null; sha256?: string | null }): Promise<{ id: string; pdf: Uint8Array } | null> {
  let id = input.resumeId?.trim() || null;
  const sha = input.sha256?.trim().toLowerCase() || null;
  if (!id && sha) {
    if (!/^[0-9a-f]{16,64}$/.test(sha)) throw new ToolError("invalid_resume", "resume_sha256 must be the file's sha256 in hex, at least 16 characters.");
    const rows = await ctx.db
      .select({ id: resumes.id })
      .from(resumes)
      .where(and(eq(resumes.userId, ctx.userId), eq(resumes.source, "pdf"), sql`${resumes.contentHash} like ${`${sha}%`}`))
      .orderBy(desc(resumes.createdAt))
      .limit(1);
    id = rows[0]?.id ?? null;
  }
  if (!id) return null;
  const pdf = await readResumePdf(ctx, id);
  return pdf?.length ? { id, pdf } : null;
}

/** Agents that have stored a resume, for the filter. */
export async function resumeAgents(ctx: Ctx): Promise<string[]> {
  const rows = await ctx.db.select({ agent: resumes.agent }).from(resumes).where(eq(resumes.userId, ctx.userId));
  return [...new Set(rows.map((r) => r.agent))].sort();
}
