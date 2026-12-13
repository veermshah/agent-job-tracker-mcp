"use server";

import { headers } from "next/headers";
import { getBoardAccess, moveFromBoard, type MoveResult } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { getAuth } from "@/server-auth";

/** Server action behind drag-and-drop and the stage select. Re-checks the session on every call. */
export async function moveApplication(applicationId: string, stage: string): Promise<MoveResult> {
  return moveFromBoard({ auth: getAuth(), headers: await headers(), allowedEmails: getEnv().ALLOWED_EMAILS, db: getAppDb() }, applicationId, stage);
}

async function boardCtx() {
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return null;
  return { db: getAppDb(), userId: access.userId, now: () => new Date() };
}

/** Returns follow-up text for the owner to copy. It does not send mail. */
export async function draftFollowUpFromBoard(applicationId: string): Promise<{ ok: true; to: string | null; subject: string; body: string } | { ok: false; message: string }> {
  const ctx = await boardCtx();
  if (!ctx) return { ok: false, message: "Sign in again." };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(applicationId)) return { ok: false, message: "Unknown application." };
  try {
    const { draftFollowUp } = await import("@/lib/drafts");
    const draft = await draftFollowUp(ctx, applicationId, "check_in");
    return { ok: true, to: draft.to, subject: draft.subject, body: draft.body };
  } catch {
    return { ok: false, message: "Couldn't draft that follow-up." };
  }
}

/** Folds one application into another after an explicit confirm. Never called on its own. */
export async function mergeFromBoard(keepId: string, dropId: string): Promise<{ ok: true } | { ok: false; message: string }> {
  const ctx = await boardCtx();
  if (!ctx) return { ok: false, message: "Sign in again." };
  if (keepId === dropId) return { ok: false, message: "Pick two different applications." };
  try {
    const { mergeApplications } = await import("@/lib/extras");
    await mergeApplications({ ...ctx, actor: "board" }, keepId, dropId);
    return { ok: true };
  } catch {
    return { ok: false, message: "Couldn't merge those applications." };
  }
}
