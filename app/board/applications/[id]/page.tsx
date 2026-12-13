import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { listResumes } from "@/lib/resumes";
import { STAGE_LABELS } from "@/lib/board-shared";
import { isStage } from "@/lib/stages";
import { getApplicationDetail, ToolError } from "@/lib/tracker";
import { getAuth } from "@/server-auth";
import { ApplicationView } from "../../application-view";
import { Frame, Gate } from "../../frame";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Application", robots: { index: false, follow: false } };

type Props = { params: Promise<{ id: string }> };

export default async function ApplicationPage({ params }: Props) {
  const { id } = await params;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={false} />;
  const ctx = { db: getAppDb(), userId: access.userId, now: () => new Date() };
  let detail: Awaited<ReturnType<typeof getApplicationDetail>>;
  try {
    detail = await getApplicationDetail(ctx, id);
  } catch (err) {
    if (err instanceof ToolError) notFound();
    throw err;
  }
  const resumes = await listResumes(ctx, { applicationId: id, limit: 20 });
  const stage = detail.application.stage;
  return (
    <Frame title={detail.application.company} crumb={{ href: "/board", label: "Pipeline" }} current="application" email={access.email}>
      <ApplicationView
        application={{
          id: detail.application.id,
          company: detail.application.company,
          title: detail.application.title,
          stage: isStage(stage) ? STAGE_LABELS[stage] : stage,
          location: detail.application.location,
        }}
        resumes={resumes.resumes}
        submission={detail.application.submission ?? null}
      />
    </Frame>
  );
}
