import { and, desc, eq } from "drizzle-orm";
import { applications, coverLetters, profileFacts } from "@/db/schema";
import { logActivity } from "./claims";
import { factCheck } from "./fact-check";
import { newId } from "./ids";
import { analyzeJob, extractSkills } from "./keywords";
import { RESUME_LINK_TTL_MS, signResumeLink } from "./resume-link";
import { loadResumeTarget } from "./resumes";
import { textPdf } from "./text-pdf";
import { ToolError, type Ctx } from "./tracker";

/**
 * Job-specific cover letters. Tailored letters get noticeably more callbacks than none or generic ones, so an agent
 * writes one per job from the posting and the owner's verified profile, humanizes it, and saves it here. The tracker
 * refuses generic or unverified letters, keeps the text for the audit, and serves a PDF for upload fields.
 */

export const LETTER_MIN_WORDS = 120;
export const LETTER_MAX_WORDS = 350;
const STOCK = [
  /\bpassionate\b/i,
  /\bthrilled\b/i,
  /\bleverag(e|ing)\b/i,
  /\bI am writing to (express|apply)\b/i,
  /\bto whom it may concern\b/i,
  /\bperfect fit\b/i,
  /\bfast-paced\b/i,
  /\bdynamic team\b/i,
  /\bdelve\b/i,
  /\btapestry\b/i,
  /\bin today's\b/i,
  /—/,
];

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

async function target(ctx: Ctx, input: { claimId?: string | null; applicationId?: string | null }) {
  if (!input.claimId && !input.applicationId) throw new ToolError("missing_fields", "Pass claim_id or application_id.");
  const t = await loadResumeTarget(ctx, input);
  if (!t.claimId && !t.applicationId) throw new ToolError("not_found", "No claim or application with that id.");
  return t;
}

function dedupeKey(t: { claimId: string | null; applicationId: string | null }) {
  return t.claimId ? `claim:${t.claimId}` : `app:${t.applicationId}`;
}

/** The posting text: given, or the application's stored description. */
async function postingFor(ctx: Ctx, t: { claimId: string | null; applicationId: string | null }, given?: string | null) {
  if (given?.trim()) return given.slice(0, 20_000);
  if (t.applicationId) {
    const [app] = await ctx.db.select({ description: applications.description }).from(applications).where(and(eq(applications.id, t.applicationId), eq(applications.userId, ctx.userId)));
    if (app?.description) return app.description;
  }
  return "";
}

/**
 * What to write from: the posting's skills, the profile entries (projects, experience, awards) that share the most
 * skills with it, and the writing rules. The agent writes the letter itself.
 */
export async function coverLetterContext(ctx: Ctx, input: { claimId?: string | null; applicationId?: string | null; postingText?: string | null }) {
  const t = await target(ctx, input);
  const posting = await postingFor(ctx, t, input.postingText);
  const job = posting ? analyzeJob(posting) : null;
  const want = new Set(job?.skills ?? []);
  const facts = await ctx.db.select().from(profileFacts).where(eq(profileFacts.userId, ctx.userId));
  const evidence = facts
    .filter((f) => ["projects", "experience", "hackathons_awards", "leadership"].includes(f.section))
    .map((f) => {
      const skills = extractSkills(JSON.stringify(f.value));
      const overlap = skills.filter((s) => want.has(s));
      return { section: f.section, key: f.factKey, overlap, value: f.value };
    })
    .sort((a, b) => b.overlap.length - a.overlap.length)
    .slice(0, 4);
  const [existing] = await ctx.db.select().from(coverLetters).where(and(eq(coverLetters.userId, ctx.userId), eq(coverLetters.dedupeKey, dedupeKey(t))));
  return {
    company: t.company,
    role: t.title,
    posting_found: !!posting,
    posting_skills: job ? { required: job.required_skills, preferred: job.preferred_skills } : null,
    best_evidence: evidence,
    existing: existing ? { cover_letter_id: existing.id, words: existing.words, body: existing.body } : null,
    rules: [
      posting ? null : "No posting text on file: pass posting_text (copied from the page) so the letter can be specific.",
      `${LETTER_MIN_WORDS} to ${LETTER_MAX_WORDS} words, three or four short paragraphs, no header block, no address. Start with "Dear ${t.company ?? "[Company]"} team," or the hiring manager's name if the posting gives it.`,
      `Paragraph 1: the role (${t.title ?? "the role"}) and one specific reason this company or product, from the posting or their site. No flattery.`,
      "Paragraph 2 (and 3): one or two items from best_evidence that match the posting's required skills, with the real numbers from the profile. Name the skills the way the posting writes them, only when true.",
      "Close: availability (as job_rules says) and one plain line asking to talk. Sign with the owner's full name.",
      "Only facts from the profile. Nothing from unconfirmed, no titles, employers, awards or skills that aren't there. save rejects letters that fail the fact check.",
      "Run it through the humanizer skill, then save it with humanized true. No stock phrases (passionate, thrilled, leverage, perfect fit, fast-paced, I am writing to), no em dashes.",
    ].filter(Boolean),
  };
}

export async function saveCoverLetter(ctx: Ctx, input: { claimId?: string | null; applicationId?: string | null; body: string; humanized: boolean; draftedBy: string }) {
  if (!input.humanized) throw new ToolError("not_humanized", "Run the letter through the humanizer skill first, then save it with humanized true.");
  const t = await target(ctx, input);
  const body = input.body.replace(/\r\n/g, "\n").trim();
  const n = words(body);
  const issues: string[] = [];
  if (n < LETTER_MIN_WORDS || n > LETTER_MAX_WORDS) issues.push(`${n} words; keep it between ${LETTER_MIN_WORDS} and ${LETTER_MAX_WORDS}`);
  for (const re of STOCK) if (re.test(body)) issues.push(`stock phrase or em dash: ${re.source.replace(/\\b/g, "")}`);
  if (/\[[^\]]+\]/.test(body)) issues.push("unfilled [bracketed] placeholder");
  if (t.company && !body.toLowerCase().includes(t.company.toLowerCase().split(/[\s,]/)[0]!)) issues.push(`it never names ${t.company}, so it reads as generic`);
  const facts = await factCheck(ctx, { text: body, company: t.company });
  if (facts.status === "fail") issues.push(...facts.fixes);
  if (issues.length) throw new ToolError("letter_rejected", `Fix and resave: ${issues.join("; ")}`.slice(0, 900));

  const key = dedupeKey(t);
  const now = ctx.now();
  await ctx.db
    .insert(coverLetters)
    .values({ id: newId("cl"), userId: ctx.userId, applicationId: t.applicationId, claimId: t.claimId, company: t.company ?? "", role: t.title ?? "", body, words: n, draftedBy: input.draftedBy, dedupeKey: key, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: [coverLetters.userId, coverLetters.dedupeKey], set: { body, words: n, draftedBy: input.draftedBy, applicationId: t.applicationId, updatedAt: now } });
  const [row] = await ctx.db.select().from(coverLetters).where(and(eq(coverLetters.userId, ctx.userId), eq(coverLetters.dedupeKey, key)));
  await logActivity(ctx, "cover_letter", "save", row!.id);
  return { cover_letter_id: row!.id, words: n, fact_check: facts.status };
}

export function coverLetterFileUrl(baseUrl: string, secret: string, input: { userId: string; id: string; now: Date }) {
  const expiresAt = new Date(input.now.getTime() + RESUME_LINK_TTL_MS);
  const token = signResumeLink(secret, { userId: input.userId, resumeId: input.id, expiresAt });
  return { url: `${baseUrl.replace(/\/$/, "")}/api/cover-letter/${token}`, expires_at: expiresAt.toISOString() };
}

export async function getCoverLetter(ctx: Ctx, id: string) {
  const [row] = await ctx.db.select().from(coverLetters).where(and(eq(coverLetters.id, id), eq(coverLetters.userId, ctx.userId)));
  return row ?? null;
}

export async function coverLetterPdf(ctx: Ctx, id: string): Promise<Uint8Array | null> {
  const row = await getCoverLetter(ctx, id);
  return row ? textPdf(row.body, { title: `Cover letter - ${row.company}` }) : null;
}

/** Latest letter for an application, directly or through a claim linked to it (for the application page). */
export async function letterForApplication(ctx: Ctx, applicationId: string) {
  const [row] = await ctx.db.select().from(coverLetters).where(and(eq(coverLetters.userId, ctx.userId), eq(coverLetters.applicationId, applicationId))).orderBy(desc(coverLetters.updatedAt)).limit(1);
  return row ?? null;
}
