"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { OUTREACH_STATUSES, updateOutreach, type OutreachStatus } from "@/lib/network";
import { getAuth } from "@/server-auth";
import { ToolError } from "@/lib/tracker";

async function ownerCtx() {
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return null;
  return { db: getAppDb(), userId: access.userId, now: () => new Date(), actor: "board" };
}

const text = (formData: FormData, key: string, max: number) => String(formData.get(key) ?? "").slice(0, max);

/** One form, many buttons: the pressed button's value is the new status. Only the owner's board session gets here. */
export async function setOutreachStatus(formData: FormData) {
  const ctx = await ownerCtx();
  if (!ctx) redirect("/board/outreach");
  const status = text(formData, "status", 20) as OutreachStatus;
  try {
    if (!(OUTREACH_STATUSES as readonly string[]).includes(status)) throw new ToolError("invalid_status", "Unknown status.");
    await updateOutreach(
      ctx,
      { id: text(formData, "id", 80), status, body: formData.has("body") ? text(formData, "body", 5000) : null, subject: formData.has("subject") ? text(formData, "subject", 300) : null, feedback: text(formData, "feedback", 1000) || null },
      { fromBoard: true },
    );
  } catch (err) {
    const message = err instanceof ToolError ? err.message : "Couldn't update that note.";
    redirect(`/board/outreach?error=${encodeURIComponent(message)}`);
  }
  revalidatePath("/board/outreach");
  redirect("/board/outreach?saved=1");
}
