import { and, desc, eq, inArray, isNull, ne, or } from "drizzle-orm";
import { agentMessageReads, agentMessages } from "@/db/schema";
import { newId } from "./ids";
import { logActivity } from "./claims";
import { postingKeyOf } from "./posting-key";
import { stripPrivate } from "./profile";
import { ToolError, type Ctx } from "./tracker";

export function rejectSecrets(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) throw new ToolError("invalid_job", "text is required.");
  if (/^(password|passcode|secret|ssn|api[_ ]?key)\b/i.test(trimmed) || /\b(password|passcode)\s*[:=]/i.test(trimmed)) {
    throw new ToolError("private_contact", "Passwords and other secrets are not stored.");
  }
  const cleaned = stripPrivate(trimmed);
  if (typeof cleaned.value !== "string" || !cleaned.value) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  if (cleaned.stripped && cleaned.value.length < 12) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  return cleaned.value.slice(0, 2000);
}

async function rootId(ctx: Ctx, id: string): Promise<string> {
  let current = id;
  for (let i = 0; i < 8; i++) {
    const [row] = await ctx.db.select({ replyTo: agentMessages.replyTo }).from(agentMessages).where(and(eq(agentMessages.id, current), eq(agentMessages.userId, ctx.userId)));
    if (!row?.replyTo) return current;
    current = row.replyTo;
  }
  return current;
}

export async function resolveMessage(ctx: Ctx, id: string, by: string) {
  const root = await rootId(ctx, id);
  const now = ctx.now();
  const [row] = await ctx.db
    .update(agentMessages)
    .set({ resolvedAt: now, resolvedBy: by })
    .where(and(eq(agentMessages.id, root), eq(agentMessages.userId, ctx.userId), isNull(agentMessages.resolvedAt)))
    .returning({ id: agentMessages.id, toName: agentMessages.toName });
  if (!row) {
    const [existing] = await ctx.db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.id, root), eq(agentMessages.userId, ctx.userId)));
    if (!existing) throw new ToolError("not_found", "No message with that id.");
  }
  await logActivity(ctx, "messages", "resolve", root);
  return { resolved: true, id: root };
}

export async function postMessage(
  ctx: Ctx,
  input: { to: string; from: string; text: string; jobId?: string | null; url?: string | null; postingKey?: string | null; replyTo?: string | null },
) {
  const to = input.to.trim().toLowerCase();
  const from = input.from.trim().toLowerCase();
  if (!to || !from) throw new ToolError("invalid_job", "to and from are required.");
  const body = rejectSecrets(input.text);
  let postingKey = input.postingKey?.trim() || null;
  if (!postingKey && input.url) {
    try {
      postingKey = postingKeyOf(input.url, null).postingKey;
    } catch {
      postingKey = null;
    }
  }
  if (input.replyTo) {
    const [parent] = await ctx.db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.id, input.replyTo), eq(agentMessages.userId, ctx.userId)));
    if (!parent) throw new ToolError("not_found", "reply_to does not match a message.");
  }
  const id = newId("msg");
  await ctx.db.insert(agentMessages).values({
    id,
    userId: ctx.userId,
    toName: to,
    fromName: from,
    jobId: input.jobId ?? null,
    postingKey,
    body,
    replyTo: input.replyTo ?? null,
    createdAt: ctx.now(),
  });
  await logActivity(ctx, "messages", "post", id);
  const resolved = input.replyTo ? await resolveMessage(ctx, input.replyTo, from) : null;
  return { id, to, from, reply_to: input.replyTo ?? null, resolved: resolved?.id ?? null };
}

export async function inbox(
  ctx: Ctx,
  input: { me: string; unreadOnly?: boolean; jobId?: string | null; url?: string | null; limit?: number },
) {
  const me = input.me.trim().toLowerCase();
  if (!me) throw new ToolError("invalid_job", "from is required so the inbox knows who you are.");
  const limit = Math.min(input.limit ?? 10, 25);
  let postingKey: string | null = null;
  if (input.url) {
    try {
      postingKey = postingKeyOf(input.url, null).postingKey;
    } catch {
      postingKey = null;
    }
  }
  const conds = [eq(agentMessages.userId, ctx.userId), or(eq(agentMessages.toName, me), eq(agentMessages.toName, "any")), ne(agentMessages.fromName, me)];
  if (input.jobId) conds.push(eq(agentMessages.jobId, input.jobId));
  if (postingKey) conds.push(eq(agentMessages.postingKey, postingKey));
  if (input.unreadOnly !== false) conds.push(isNull(agentMessages.resolvedAt));
  const rows = await ctx.db
    .select()
    .from(agentMessages)
    .where(and(...conds))
    .orderBy(desc(agentMessages.createdAt))
    .limit(50);
  const ids = rows.map((r) => r.id);
  const reads = ids.length
    ? await ctx.db.select({ messageId: agentMessageReads.messageId }).from(agentMessageReads).where(and(inArray(agentMessageReads.messageId, ids), eq(agentMessageReads.reader, me)))
    : [];
  const seen = new Set(reads.map((r) => r.messageId));
  const visible = (input.unreadOnly === false ? rows : rows.filter((r) => !seen.has(r.id))).slice(0, limit);
  return {
    messages: visible.map((r) => ({
      id: r.id,
      from: r.fromName,
      to: r.toName,
      text: r.body.length > 240 ? `${r.body.slice(0, 240)}…` : r.body,
      job_id: r.jobId,
      reply_to: r.replyTo,
      at: r.createdAt.toISOString(),
      resolved: !!r.resolvedAt,
    })),
  };
}

export async function markRead(ctx: Ctx, ids: string[], reader: string) {
  const me = reader.trim().toLowerCase();
  if (!me || !ids.length) throw new ToolError("invalid_job", "read needs from and at least one id.");
  const rows = await ctx.db.select({ id: agentMessages.id }).from(agentMessages).where(and(eq(agentMessages.userId, ctx.userId), inArray(agentMessages.id, ids)));
  const now = ctx.now();
  for (const row of rows) {
    await ctx.db.insert(agentMessageReads).values({ messageId: row.id, reader: me, readAt: now }).onConflictDoNothing();
  }
  await logActivity(ctx, "messages", "read", rows[0]?.id ?? null);
  return { read: rows.map((r) => r.id) };
}

/** Unresolved questions addressed to this assistant or to everyone, excluding ones they sent. */
export async function unansweredFor(ctx: Ctx, me: string) {
  const name = me.trim().toLowerCase();
  if (!name) return [];
  const rows = await ctx.db
    .select()
    .from(agentMessages)
    .where(and(eq(agentMessages.userId, ctx.userId), or(eq(agentMessages.toName, name), eq(agentMessages.toName, "any")), ne(agentMessages.fromName, name), isNull(agentMessages.resolvedAt), isNull(agentMessages.replyTo)))
    .orderBy(desc(agentMessages.createdAt))
    .limit(10);
  return rows;
}
