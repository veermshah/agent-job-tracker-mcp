import { and, eq, inArray } from "drizzle-orm";
import { applicationContacts, contacts, jobClaims, resumes } from "@/db/schema";
import { contactsAtCompanies, referrerRank } from "./network";
import type { Ctx } from "./tracker";

/** A resume that scores this well against the posting makes the role a strong match worth a referral ask. */
export const STRONG_MATCH_SCORE = 80;
/** Referrals help most while the application is fresh. After this many days with no reply, the ask is stale. */
export const REFERRAL_WINDOW_DAYS = 21;
/** Keep the briefing readable: at most this many referral asks a day, best scores first. */
export const MAX_REFERRAL_ITEMS = 5;

export type ReferralContact = { id: string; name: string | null; email: string | null; linkedinUrl: string | null; role: string; degree: number | null; school: string | null; position: string | null };

/** Best stored ATS score per application, directly or through its claim. */
export async function bestResumeScores(ctx: Ctx, appIds: string[]): Promise<Map<string, number>> {
  const best = new Map<string, number>();
  if (!appIds.length) return best;
  const note = (appId: string | null | undefined, score: number) => {
    if (appId && score > (best.get(appId) ?? -1)) best.set(appId, score);
  };
  for (let i = 0; i < appIds.length; i += 500) {
    const chunk = appIds.slice(i, i + 500);
    const [direct, claims] = await Promise.all([
      ctx.db.select({ applicationId: resumes.applicationId, score: resumes.score }).from(resumes).where(and(eq(resumes.userId, ctx.userId), inArray(resumes.applicationId, chunk))),
      ctx.db.select({ id: jobClaims.id, applicationId: jobClaims.applicationId }).from(jobClaims).where(and(eq(jobClaims.userId, ctx.userId), inArray(jobClaims.applicationId, chunk))),
    ]);
    for (const r of direct) note(r.applicationId, r.score);
    const claimApp = new Map(claims.map((c) => [c.id, c.applicationId]));
    if (claimApp.size) {
      const viaClaim = await ctx.db.select({ claimId: resumes.claimId, score: resumes.score }).from(resumes).where(and(eq(resumes.userId, ctx.userId), inArray(resumes.claimId, [...claimApp.keys()])));
      for (const r of viaClaim) note(r.claimId ? claimApp.get(r.claimId) : null, r.score);
    }
  }
  return best;
}

/**
 * People on file at the company who could refer the owner, best first: saved referral contacts, then 1st-degree engineers
 * and managers from their LinkedIn, alumni, then everyone else who is not a recruiter (a recruiter is already on the other
 * side). Matches by company id or by the company name LinkedIn shows, so connections imported earlier match new jobs.
 */
export async function referralContacts(ctx: Ctx, companyIds: string[]): Promise<Map<string, ReferralContact[]>> {
  const out = new Map<string, ReferralContact[]>();
  const byCompany = await contactsAtCompanies(ctx, companyIds);
  for (const [companyId, rows] of byCompany) {
    const list = rows
      .filter((r) => referrerRank(r) < 90)
      .sort((a, b) => referrerRank(a) - referrerRank(b))
      .map((r) => ({ id: r.id, name: r.name, email: r.email, linkedinUrl: r.linkedinUrl, role: r.role, degree: r.degree, school: r.school, position: r.position }));
    if (list.length) out.set(companyId, list);
  }
  return out;
}

/** Applications that already have a referral contact linked, so the ask was made or is in hand. */
export async function appsWithReferral(ctx: Ctx, appIds: string[]): Promise<Set<string>> {
  if (!appIds.length) return new Set();
  const rows = await ctx.db
    .select({ applicationId: applicationContacts.applicationId })
    .from(applicationContacts)
    .innerJoin(contacts, eq(contacts.id, applicationContacts.contactId))
    .where(and(inArray(applicationContacts.applicationId, appIds), eq(contacts.role, "referral")));
  return new Set(rows.map((r) => r.applicationId));
}
