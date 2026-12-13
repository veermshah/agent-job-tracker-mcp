import { and, eq, inArray, isNull, min } from "drizzle-orm";
import { activityLog, companies, jobClaims, resumes } from "@/db/schema";
import { ensureCompany, matchApplication, saveApplication, type Ctx } from "./tracker";

/** Claim statuses that mean a bot actually sent (or is sending) the application. */
const LINKABLE = ["submitted", "in_progress"];

/**
 * Ties bot claims to the tracker's applications, so a rejection or interview that arrives by
 * email counts for the bot (and the resume) that applied. Only a confident match links: same
 * company, and the tracker's matcher says same posting (req id, URL, or title). Idempotent.
 *
 * A submitted claim with no matching application gets one, stage applied and dated by its first submitted update, so
 * the pipeline, charts and Applied page count every bot submission. An in-progress claim is only ever linked.
 */
export async function linkClaimsToApplications(ctx: Ctx, opts: { claimId?: string; companyKey?: string } = {}): Promise<{ linked: number; created: number }> {
  const claims = await ctx.db
    .select({
      id: jobClaims.id,
      company: jobClaims.company,
      companyKey: jobClaims.companyKey,
      role: jobClaims.role,
      url: jobClaims.url,
      postingId: jobClaims.postingId,
      location: jobClaims.location,
      status: jobClaims.status,
      updatedAt: jobClaims.updatedAt,
    })
    .from(jobClaims)
    .where(
      and(
        eq(jobClaims.userId, ctx.userId),
        isNull(jobClaims.applicationId),
        inArray(jobClaims.status, LINKABLE),
        opts.claimId ? eq(jobClaims.id, opts.claimId) : undefined,
        opts.companyKey ? eq(jobClaims.companyKey, opts.companyKey) : undefined,
      ),
    );
  if (!claims.length) return { linked: 0, created: 0 };
  const keys = [...new Set(claims.map((c) => c.companyKey))];
  const owned = await ctx.db
    .select({ id: companies.id, normalized: companies.normalized })
    .from(companies)
    .where(and(eq(companies.userId, ctx.userId), inArray(companies.normalized, keys)));
  const byKey = new Map<string, string[]>();
  for (const row of owned) byKey.set(row.normalized, [...(byKey.get(row.normalized) ?? []), row.id]);
  let linked = 0;
  let created = 0;
  for (const claim of claims) {
    let applicationId: string | null = null;
    for (const companyId of byKey.get(claim.companyKey) ?? []) {
      const match = await matchApplication(ctx, { companyId, title: claim.role, jobUrl: claim.url, reqId: claim.postingId });
      if (match && "application" in match) {
        applicationId = match.application.id;
        break;
      }
    }
    if (!applicationId && claim.status === "submitted") {
      // The tracker's own company row may normalize differently from the claim's key: match once more under it, and
      // never touch an application that matches (its stage and dates stay as they are) or looks like a duplicate.
      const company = await ensureCompany(ctx, claim.company);
      const match = await matchApplication(ctx, { companyId: company.id, title: claim.role, jobUrl: claim.url, reqId: claim.postingId });
      if (match && "application" in match) applicationId = match.application.id;
      else if (!match) {
        const [first] = await ctx.db
          .select({ at: min(activityLog.createdAt) })
          .from(activityLog)
          .where(and(eq(activityLog.userId, ctx.userId), eq(activityLog.tool, "update_job"), eq(activityLog.action, "submitted"), eq(activityLog.targetId, claim.id)));
        const saved = await saveApplication(
          ctx,
          { company: claim.company, title: claim.role, jobUrl: claim.url, reqId: claim.postingId, location: claim.location, stage: "applied", appliedAt: first?.at ?? claim.updatedAt },
          { forceNew: true },
        );
        applicationId = saved.application.id;
        created += 1;
      }
    }
    if (!applicationId) continue;
    await ctx.db
      .update(jobClaims)
      .set({ applicationId })
      .where(and(eq(jobClaims.id, claim.id), eq(jobClaims.userId, ctx.userId), isNull(jobClaims.applicationId)));
    await ctx.db
      .update(resumes)
      .set({ applicationId })
      .where(and(eq(resumes.userId, ctx.userId), eq(resumes.claimId, claim.id), isNull(resumes.applicationId)));
    linked += 1;
  }
  return { linked, created };
}
