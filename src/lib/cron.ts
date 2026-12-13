import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { mailConnections } from "@/db/schema";
import { syncGmail, type MailDeps } from "./gmail";

export function secretMatches(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/** GET /api/cron/gmail: background Gmail sync for every connected user, so briefings are fresh without an agent. */
export async function cronResponse(db: Db, mail: MailDeps | null, secret: string, req: Request, now = () => new Date()): Promise<Response> {
  if (!secretMatches(req.headers.get("authorization"), secret)) return new Response("unauthorized", { status: 401 });
  if (!mail) return Response.json({ skipped: "gmail sync disabled" });
  const conns = await db.select({ userId: mailConnections.userId }).from(mailConnections).where(eq(mailConnections.status, "ok"));
  const deadline = Date.now() + 250_000;
  const out: Record<string, number> = {};
  for (const { userId } of conns) {
    if (Date.now() > deadline) break;
    const r = await syncGmail({ db, userId, now }, mail, { deadlineMs: Math.min(deadline, Date.now() + 60_000) });
    out[r.status] = (out[r.status] ?? 0) + 1;
  }
  return Response.json({ users: conns.length, results: out });
}
