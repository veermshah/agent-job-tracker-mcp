import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { listOutreach } from "@/lib/network";
import { getAuth } from "@/server-auth";
import { Frame, Gate } from "../frame";
import { setOutreachStatus } from "../outreach-actions";
import { OutreachView } from "../outreach-view";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Outreach", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const one = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";

export default async function OutreachPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined && params.saved === undefined} />;
  const ctx = { db: getAppDb(), userId: access.userId, now: () => new Date() };
  const [review, approved, live, done] = await Promise.all([
    listOutreach(ctx, { statuses: ["drafted"], limit: 100 }),
    listOutreach(ctx, { statuses: ["approved"], limit: 100 }),
    listOutreach(ctx, { statuses: ["sent", "accepted"], limit: 100 }),
    listOutreach(ctx, { statuses: ["replied", "referred", "declined", "no_response", "rejected"], limit: 50 }),
  ]);
  const error = one(params.error).slice(0, 300);
  const notice = error || (params.saved !== undefined ? "Saved." : null);
  return (
    <Frame title="Outreach" current="outreach" email={access.email}>
      <OutreachView review={review} approved={approved} live={live} done={done} notice={notice} action={setOutreachStatus} />
    </Frame>
  );
}
