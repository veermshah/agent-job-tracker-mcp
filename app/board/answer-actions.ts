"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { deleteFormAnswer, dismissUnanswered, saveFormAnswer, updateFormAnswer } from "@/lib/forms";
import { getAuth } from "@/server-auth";
import { ToolError } from "@/lib/tracker";

async function ownerCtx() {
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return null;
  return { db: getAppDb(), userId: access.userId, now: () => new Date(), actor: "board" };
}

function text(formData: FormData, key: string, max: number) {
  return String(formData.get(key) ?? "").slice(0, max);
}

export async function saveAnswer(formData: FormData) {
  const ctx = await ownerCtx();
  if (!ctx) redirect("/board/answers");
  try {
    const id = text(formData, "id", 80);
    const input = {
      question: text(formData, "question", 500),
      answer: text(formData, "answer", 4000),
      company: text(formData, "company", 200),
      ats: text(formData, "ats", 40),
      answeredBy: id ? text(formData, "answered_by", 80) || "board" : "board",
    };
    if (id) await updateFormAnswer(ctx, { id, ...input });
    else await saveFormAnswer(ctx, input);
  } catch (err) {
    const message = err instanceof ToolError ? err.message : "Couldn't save that answer.";
    redirect(`/board/answers?error=${encodeURIComponent(message)}`);
  }
  revalidatePath("/board/answers");
  redirect("/board/answers?saved=1");
}

export async function deleteAnswer(formData: FormData) {
  const ctx = await ownerCtx();
  if (!ctx) redirect("/board/answers");
  await deleteFormAnswer(ctx, text(formData, "id", 80));
  revalidatePath("/board/answers");
  redirect("/board/answers?saved=1");
}

export async function dismissAnswer(formData: FormData) {
  const ctx = await ownerCtx();
  if (!ctx) redirect("/board/answers");
  await dismissUnanswered(ctx, text(formData, "id", 80));
  revalidatePath("/board/answers");
  redirect("/board/answers");
}
