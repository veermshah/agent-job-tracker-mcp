import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { loadCompetition } from "@/lib/competition";
import { listResumes, resumeAgents } from "@/lib/resumes";
import { getAuth } from "@/server-auth";
import { Frame, Gate } from "../frame";
import { ResumesView } from "../resumes-view";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Resume race", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

function scoreParam(value: string): number | null {
  if (!/^\d{1,3}$/.test(value)) return null;
  const n = Number(value);
  return n <= 100 ? n : null;
}

export default async function ResumesPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined} />;
  const ctx = { db: getAppDb(), userId: access.userId, now: () => new Date() };
  const agent = one(params.agent).slice(0, 80);
  const company = one(params.company).slice(0, 200);
  const min = scoreParam(one(params.min));
  const max = scoreParam(one(params.max));
  const filter = { claimedBy: agent || null, company: company || null, minScore: min, maxScore: max };
  const [competition, page, agents] = await Promise.all([loadCompetition(ctx), listResumes(ctx, { ...filter, limit: 100 }), resumeAgents(ctx)]);
  const agentOptions = agent && !agents.includes(agent) ? [agent, ...agents] : agents;
  return (
    <Frame title="Resume race" current="resumes" email={access.email}>
      <ResumesView
        competition={competition}
        resumes={page.resumes}
        agents={agentOptions}
        filters={{ agent, company, min: min == null ? "" : String(min), max: max == null ? "" : String(max) }}
      />
    </Frame>
  );
}
