import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@/db/client";
import { apiKeys } from "@/db/schema";
import { newId } from "./ids";

export const KEY_PREFIX = "jtk_";
const hash = (key: string) => createHash("sha256").update(key).digest("hex");

/** Mints a personal access token for agents that only send a static bearer header (Grok API, Muse, scripts). Shown once. */
export async function createApiKey(db: Db, userId: string, name: string, scope: "read" | "write" = "write"): Promise<{ id: string; key: string }> {
  const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const id = newId("key");
  await db.insert(apiKeys).values({ id, userId, name, keyHash: hash(key), prefix: key.slice(0, 10), scope });
  return { id, key };
}

export async function verifyApiKey(db: Db, key: string, now = new Date()): Promise<{ userId: string; name: string; scope: string } | null> {
  if (!key.startsWith(KEY_PREFIX) || key.length < 40) return null;
  const [row] = await db
    .select({ id: apiKeys.id, userId: apiKeys.userId, name: apiKeys.name, scope: apiKeys.scope })
    .from(apiKeys)
    .where(and(eq(apiKeys.keyHash, hash(key)), isNull(apiKeys.revokedAt)));
  if (!row) return null;
  await db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, row.id));
  return { userId: row.userId, name: row.name, scope: row.scope };
}

export async function revokeApiKey(db: Db, userId: string, id: string): Promise<boolean> {
  const res = await db
    .update(apiKeys)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId)))
    .returning({ id: apiKeys.id });
  return res.length > 0;
}
