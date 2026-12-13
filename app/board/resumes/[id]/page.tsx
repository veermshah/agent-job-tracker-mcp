import type { Metadata } from "next";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { getResume } from "@/lib/resumes";
import { getAuth } from "@/server-auth";
import { Frame, Gate } from "../../frame";
import { ResumePreview } from "../../resume-preview";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Resume", robots: { index: false, follow: false } };

type Props = { params: Promise<{ id: string }> };

export default async function ResumePage({ params }: Props) {
  const { id } = await params;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={false} />;
  const resume = await getResume({ db: getAppDb(), userId: access.userId, now: () => new Date() }, id);
  if (!resume) notFound();
  return (
    <Frame title={resume.company ?? "Resume"} crumb={{ href: "/board/resumes", label: "Resume race" }} current="resumes" email={access.email}>
      <ResumePreview
        resume={{
          ...resume,
          missing: resume.keywords?.missing_required ?? [],
        }}
      />
    </Frame>
  );
}
