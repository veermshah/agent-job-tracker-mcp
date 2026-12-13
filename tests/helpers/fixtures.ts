import type { Db } from "@/db/client";
import { user } from "@/db/schema";
import type { Ctx } from "@/lib/tracker";

export const NOW = new Date("2026-11-25T15:00:00Z");
export const daysAgo = (n: number, from = NOW) => new Date(from.getTime() - n * 86_400_000);

export async function seedUser(db: Db, id = "u1", email = "owner@example.com", name = "Alex Example") {
  await db.insert(user).values({ id, email, name, emailVerified: true, createdAt: NOW, updatedAt: NOW });
  return id;
}

export const ctxFor = (db: Db, userId = "u1", now = NOW): Ctx => ({ db, userId, now: () => now });

let n = 0;
export function email(over: Partial<{ messageId: string; threadId: string; from: string; subject: string; date: string; text: string }> = {}) {
  n += 1;
  return {
    messageId: over.messageId ?? `m${n}`,
    threadId: over.threadId ?? `t${n}`,
    from: over.from ?? "Acme Recruiting <no-reply@greenhouse.io>",
    subject: over.subject ?? "Thank you for applying to Acme",
    date: over.date ?? daysAgo(1).toISOString(),
    text: over.text ?? "Hi Alex, thank you for applying to the Software Engineer, New Grad position at Acme. We will review your application.",
  };
}
