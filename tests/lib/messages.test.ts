import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { getBriefing } from "@/lib/briefing";
import { inbox, markRead, postMessage } from "@/lib/messages";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("messages", () => {
  it("threads an answer and resolves the question for everyone", async () => {
    const ctx = ctxFor(db);
    const q = await postMessage(ctx, { to: "any", from: "muse", text: "Is the Stripe role still open?" });
    expect((await inbox(ctx, { me: "claude" })).messages.map((m) => m.id)).toEqual([q.id]);
    const answer = await postMessage(ctx, { to: "muse", from: "grok", text: "Yes, I hold it.", replyTo: q.id });
    expect(answer.reply_to).toBe(q.id);
    expect(answer.resolved).toBe(q.id);
    const claude = await inbox(ctx, { me: "claude" });
    const grok = await inbox(ctx, { me: "grok" });
    expect(claude.messages).toEqual([]);
    expect(grok.messages).toEqual([]);
  });

  it("hides read messages unless unread_only is false", async () => {
    const ctx = ctxFor(db);
    const a = await postMessage(ctx, { to: "grok", from: "claude", text: "Which resume did you send?" });
    const b = await postMessage(ctx, { to: "grok", from: "muse", text: "Any update on the cap?" });
    await markRead(ctx, [a.id], "grok");
    const unread = await inbox(ctx, { me: "grok" });
    expect(unread.messages.map((m) => m.id)).toEqual([b.id]);
    const all = await inbox(ctx, { me: "grok", unreadOnly: false });
    expect(all.messages.map((m) => m.id).sort()).toEqual([a.id, b.id].sort());
  });

  it("puts unanswered questions at the top of the briefing", async () => {
    const ctx = ctxFor(db);
    await postMessage(ctx, { to: "grok", from: "muse", text: "Did you already claim Notion?" });
    const brief = await getBriefing(ctx, { me: "grok", limit: 10 });
    expect(brief.items[0]).toMatchObject({ type: "agent_question", priority: 1, suggested_action: { tool: "messages", arguments: { action: "post", to: "muse", from: "grok" } } });
  });

  it("rejects a password in the text", async () => {
    await expect(postMessage(ctxFor(db), { to: "any", from: "grok", text: "password hunter2" })).rejects.toThrow(/not stored/);
  });
});
