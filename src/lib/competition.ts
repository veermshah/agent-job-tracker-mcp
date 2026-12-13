import { and, eq, inArray } from "drizzle-orm";
import { applications, jobClaims, jobOutcomes, resumes } from "@/db/schema";
import { agentFamily, familyLabel } from "./agents";
import { normalizeTitle } from "./normalize";
import type { Ctx } from "./tracker";

/**
 * Resume competition. Each bot family (Claude Duet, Muse, Grok Bot) is rated on two things:
 *  - ATS: the average deterministic ATS score of the resumes it stored.
 *  - Outcomes: how often an application sent with its resume got a response or an interview,
 *    smoothed toward the field average so five lucky applications do not top the table.
 * Rating = half ATS, half outcome index. With no outcomes yet the index is 50 for everyone,
 * so the ranking falls back to ATS alone.
 */

export type ResumeOutcome = { submitted: boolean; responded: boolean; interviewed: boolean };

export type CompetitionEntry = {
  id: string;
  agent: string;
  score: number;
  /** Same job across bots: application id, else company + normalized title. */
  matchKey: string;
  company: string | null;
  title: string | null;
  at: string;
  outcome: ResumeOutcome;
};

export type FamilyStanding = {
  family: string;
  label: string;
  agents: string[];
  resumes: number;
  avgAts: number;
  bestAts: number;
  submitted: number;
  responded: number;
  interviewed: number;
  responseRate: number | null;
  interviewRate: number | null;
  outcomeIndex: number;
  rating: number;
  wins: number;
  losses: number;
  ties: number;
  trend: number[];
};

export type Matchup = {
  matchKey: string;
  company: string | null;
  title: string | null;
  entries: Array<{ family: string; label: string; resumeId: string; score: number }>;
  winner: string | null;
};

export type Competition = {
  standings: FamilyStanding[];
  matchups: Matchup[];
  field: { resumes: number; submitted: number; responseRate: number | null; interviewRate: number | null; avgAts: number | null };
  /** True until enough submitted applications exist for outcomes to mean much. */
  earlyOutcomes: boolean;
};

/** Pseudo-applications of field-average performance added to each bot before comparing rates. */
export const PRIOR_WEIGHT = 10;
/** Below this many submitted resumes per bot on average, the board says outcomes are early. */
export const EARLY_SUBMITTED = 15;

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (num: number, den: number) => (den > 0 ? round1((num / den) * 100) : null);

/** Response counts once, an interview counts twice: an interview is the signal that matters most. */
function outcomePoints(o: { responded: number; interviewed: number }) {
  return o.responded + 2 * o.interviewed;
}

export function scoreCompetition(entries: CompetitionEntry[]): Competition {
  const byFamily = new Map<string, CompetitionEntry[]>();
  for (const e of entries) {
    const family = agentFamily(e.agent);
    byFamily.set(family, [...(byFamily.get(family) ?? []), e]);
  }
  const submittedAll = entries.filter((e) => e.outcome.submitted);
  const fieldPoints = outcomePoints({
    responded: submittedAll.filter((e) => e.outcome.responded).length,
    interviewed: submittedAll.filter((e) => e.outcome.interviewed).length,
  });
  // Points per submitted application across every bot. 3 is the most one application can earn.
  const fieldRate = submittedAll.length ? fieldPoints / submittedAll.length : 0;

  const matchups = headToHead(entries);
  const record = new Map<string, { wins: number; losses: number; ties: number }>();
  for (const m of matchups) {
    for (const e of m.entries) {
      const r = record.get(e.family) ?? { wins: 0, losses: 0, ties: 0 };
      if (m.winner === null) r.ties += 1;
      else if (m.winner === e.family) r.wins += 1;
      else r.losses += 1;
      record.set(e.family, r);
    }
  }

  const standings: FamilyStanding[] = [...byFamily.entries()].map(([family, rows]) => {
    const scores = rows.map((r) => r.score);
    const sent = rows.filter((r) => r.outcome.submitted);
    const responded = sent.filter((r) => r.outcome.responded).length;
    const interviewed = sent.filter((r) => r.outcome.interviewed).length;
    const smoothed = (outcomePoints({ responded, interviewed }) + PRIOR_WEIGHT * fieldRate) / (sent.length + PRIOR_WEIGHT);
    // 50 is the field average. Each 10% of field rate above or below moves it 5 points.
    const outcomeIndex = fieldRate > 0 ? Math.max(0, Math.min(100, Math.round(50 + 50 * ((smoothed - fieldRate) / fieldRate)))) : 50;
    const avgAts = round1(scores.reduce((s, n) => s + n, 0) / scores.length);
    const sorted = [...rows].sort((a, b) => a.at.localeCompare(b.at));
    const r = record.get(family) ?? { wins: 0, losses: 0, ties: 0 };
    return {
      family,
      label: familyLabel(family),
      agents: [...new Set(rows.map((x) => x.agent))].sort(),
      resumes: rows.length,
      avgAts,
      bestAts: Math.max(...scores),
      submitted: sent.length,
      responded,
      interviewed,
      responseRate: pct(responded, sent.length),
      interviewRate: pct(interviewed, sent.length),
      outcomeIndex,
      rating: Math.round(avgAts * 0.5 + outcomeIndex * 0.5),
      ...r,
      trend: sorted.slice(-12).map((x) => x.score),
    };
  });
  standings.sort((a, b) => b.rating - a.rating || b.avgAts - a.avgAts || b.resumes - a.resumes || a.family.localeCompare(b.family));
  const allScores = entries.map((e) => e.score);
  return {
    standings,
    matchups,
    field: {
      resumes: entries.length,
      submitted: submittedAll.length,
      responseRate: pct(submittedAll.filter((e) => e.outcome.responded).length, submittedAll.length),
      interviewRate: pct(submittedAll.filter((e) => e.outcome.interviewed).length, submittedAll.length),
      avgAts: allScores.length ? round1(allScores.reduce((s, n) => s + n, 0) / allScores.length) : null,
    },
    earlyOutcomes: standings.length === 0 || submittedAll.length / standings.length < EARLY_SUBMITTED,
  };
}

/** Jobs where two or more bot families each made a resume. Each family's best score counts; a 2-point gap or less is a tie. */
export function headToHead(entries: CompetitionEntry[]): Matchup[] {
  const byKey = new Map<string, CompetitionEntry[]>();
  for (const e of entries) byKey.set(e.matchKey, [...(byKey.get(e.matchKey) ?? []), e]);
  const out: Matchup[] = [];
  for (const [matchKey, rows] of byKey) {
    const best = new Map<string, CompetitionEntry>();
    for (const r of rows) {
      const family = agentFamily(r.agent);
      const cur = best.get(family);
      if (!cur || r.score > cur.score) best.set(family, r);
    }
    if (best.size < 2) continue;
    const ranked = [...best.entries()].sort((a, b) => b[1].score - a[1].score);
    const winner = ranked[0]![1].score - ranked[1]![1].score > 2 ? ranked[0]![0] : null;
    const latest = rows.reduce((a, b) => (a.at > b.at ? a : b));
    out.push({
      matchKey,
      company: latest.company,
      title: latest.title,
      entries: ranked.map(([family, r]) => ({ family, label: familyLabel(family), resumeId: r.id, score: r.score })),
      winner,
    });
  }
  return out.sort((a, b) => (a.company ?? "").localeCompare(b.company ?? ""));
}

const RESPONDED_STAGES = ["screening", "assessment", "interviewing", "offer", "accepted", "rejected"];
const INTERVIEW_STAGES = ["interviewing", "offer", "accepted"];

export function outcomeOf(input: { claimStatus: string | null; stage: string | null; outcomeKinds: string[] }): ResumeOutcome {
  const kinds = new Set(input.outcomeKinds);
  const submitted = input.claimStatus === "submitted" || (input.stage != null && input.stage !== "saved") || kinds.size > 0;
  const interviewed = (input.stage != null && INTERVIEW_STAGES.includes(input.stage)) || kinds.has("interview") || kinds.has("offer");
  const responded = interviewed || (input.stage != null && RESPONDED_STAGES.includes(input.stage)) || kinds.has("oa") || kinds.has("rejected");
  return { submitted, responded, interviewed };
}

export async function loadCompetition(ctx: Ctx): Promise<Competition> {
  const rows = await ctx.db
    .select({
      id: resumes.id,
      agent: resumes.agent,
      score: resumes.score,
      company: resumes.company,
      companyKey: resumes.companyKey,
      title: resumes.title,
      applicationId: resumes.applicationId,
      claimId: resumes.claimId,
      createdAt: resumes.createdAt,
      claimStatus: jobClaims.status,
      claimApp: jobClaims.applicationId,
    })
    .from(resumes)
    .leftJoin(jobClaims, and(eq(jobClaims.id, resumes.claimId), eq(jobClaims.userId, resumes.userId)))
    .where(eq(resumes.userId, ctx.userId));
  if (!rows.length) return scoreCompetition([]);
  const appIds = [...new Set(rows.map((r) => r.applicationId ?? r.claimApp).filter((x): x is string => Boolean(x)))];
  const claimIds = [...new Set(rows.map((r) => r.claimId).filter((x): x is string => Boolean(x)))];
  const [apps, outcomes] = await Promise.all([
    appIds.length
      ? ctx.db.select({ id: applications.id, stage: applications.stage }).from(applications).where(and(eq(applications.userId, ctx.userId), inArray(applications.id, appIds)))
      : Promise.resolve([] as Array<{ id: string; stage: string }>),
    claimIds.length
      ? ctx.db.select({ claimId: jobOutcomes.claimId, kind: jobOutcomes.kind }).from(jobOutcomes).where(and(eq(jobOutcomes.userId, ctx.userId), inArray(jobOutcomes.claimId, claimIds)))
      : Promise.resolve([] as Array<{ claimId: string; kind: string }>),
  ]);
  const stageOf = new Map(apps.map((a) => [a.id, a.stage]));
  const kindsOf = new Map<string, string[]>();
  for (const o of outcomes) kindsOf.set(o.claimId, [...(kindsOf.get(o.claimId) ?? []), o.kind]);
  return scoreCompetition(
    rows.map((r) => {
      const appId = r.applicationId ?? r.claimApp;
      return {
        id: r.id,
        agent: r.agent,
        score: r.score,
        matchKey: appId ? `app:${appId}` : r.companyKey && r.title ? `job:${r.companyKey}|${normalizeTitle(r.title)}` : `rs:${r.id}`,
        company: r.company,
        title: r.title,
        at: r.createdAt.toISOString(),
        outcome: outcomeOf({ claimStatus: r.claimStatus, stage: appId ? (stageOf.get(appId) ?? null) : null, outcomeKinds: r.claimId ? (kindsOf.get(r.claimId) ?? []) : [] }),
      };
    }),
  );
}
