import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { parseFilters } from "@/lib/dashboard";
import { getDashboard } from "@/lib/dashboard-query";
import { getAuth } from "@/server-auth";
import { Insights } from "../dashboard";
import { Frame, Gate } from "../frame";
import { VelocityChart } from "../velocity-chart";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Insights", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function InsightsPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined} />;
  const env = getEnv();
  const filters = { ...parseFilters(params), view: "table" as const, id: "" };
  const data = await getDashboard({ db: getAppDb(), userId: access.userId, now: () => new Date() }, filters, { payBarUsd: env.PAY_BAR_USD, envCaps: env.COMPANY_CAPS, staleMs: env.JOB_CLAIM_STALE_HOURS * 3_600_000 });
  return (
    <Frame title="Insights" current="insights" email={access.email}>
      <Insights data={data} velocity={<VelocityChart report={data.velocity} />} />
    </Frame>
  );
}
