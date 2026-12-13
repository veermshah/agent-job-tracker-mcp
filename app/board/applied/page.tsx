import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { loadAppliedDay } from "@/lib/applied-day";
import { getAuth } from "@/server-auth";
import { AppliedView } from "../applied-view";
import { Frame, Gate } from "../frame";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Applied today", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

export default async function AppliedPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined} />;
  const data = await loadAppliedDay({ db: getAppDb(), userId: access.userId, now: () => new Date() }, one(params.day).slice(0, 10));
  const agent = one(params.agent).slice(0, 80);
  return (
    <Frame title={data.day === data.today ? "Applied today" : "Applied"} current="applied" email={access.email}>
      <AppliedView data={data} agent={agent} />
    </Frame>
  );
}
