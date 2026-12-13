import { isAllowedEmail } from "@/auth";
import type { Db } from "@/db/client";
import { moveCard } from "@/lib/board";
import { log } from "@/lib/log";
import { ToolError } from "@/lib/tracker";

type SessionUser = { id: string; email?: string | null };
/** The slice of Better Auth the board needs, so tests can pass a real instance or a stub. */
export type SessionSource = { api: { getSession(opts: { headers: Headers }): Promise<{ user: SessionUser } | null> } };

export type BoardAccess = { ok: true; userId: string; email: string } | { ok: false; reason: "signed_out" | "forbidden" };

/**
 * Who may see /board: a signed-in Better Auth session whose email is on ALLOWED_EMAILS. Unlike the MCP route,
 * OPEN_SIGNUP does not widen this; the board is for the owner only.
 */
export function checkBoardAccess(session: { user: SessionUser } | null | undefined, allowedEmails: string[]): BoardAccess {
  const user = session?.user;
  if (!user?.id) return { ok: false, reason: "signed_out" };
  if (!user.email || !isAllowedEmail(user.email, allowedEmails)) return { ok: false, reason: "forbidden" };
  return { ok: true, userId: user.id, email: user.email };
}

/** Reads the session from the request cookies and applies checkBoardAccess. Any lookup failure counts as signed out. */
export async function getBoardAccess(auth: SessionSource, headers: Headers, allowedEmails: string[]): Promise<BoardAccess> {
  try {
    return checkBoardAccess(await auth.api.getSession({ headers }), allowedEmails);
  } catch {
    log.error("board_session_failed");
    return { ok: false, reason: "signed_out" };
  }
}

export type MoveResult = { ok: true; id: string; stage: string; changed: boolean } | { ok: false; error: string; message: string };

/**
 * The board's move action. Checks the session again on every call, then moves only the signed-in user's own
 * application through the tracker (events recorded with the board as actor).
 */
export async function moveFromBoard(
  deps: { auth: SessionSource; headers: Headers; allowedEmails: string[]; db: Db; now?: () => Date },
  applicationId: unknown,
  stage: unknown,
): Promise<MoveResult> {
  const access = await getBoardAccess(deps.auth, deps.headers, deps.allowedEmails);
  if (!access.ok) return { ok: false, error: access.reason, message: access.reason === "signed_out" ? "Sign in again to move cards." : "This account can't use the board." };
  try {
    const r = await moveCard({ db: deps.db, userId: access.userId, now: deps.now ?? (() => new Date()) }, applicationId, stage);
    return { ok: true, ...r };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, error: err.code, message: err.code === "not_found" ? "That application no longer exists." : err.message };
    log.error("board_move_failed", { reason: err instanceof Error ? err.name : "unknown" });
    return { ok: false, error: "internal_error", message: "Something went wrong. Try again." };
  }
}
