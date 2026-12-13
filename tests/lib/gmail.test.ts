import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { emails, mailConnections, postings } from "@/db/schema";
import { cronResponse } from "@/lib/cron";
import { encryptToken } from "@/lib/crypto";
import { buildQuery, connectCallback, connectRedirect, createConnectLink, GmailAuthError, parseGmailMessage, syncGmail, type GmailPort, type MailDeps } from "@/lib/gmail";
import { getPipeline } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, NOW, seedUser } from "../helpers/fixtures";

const KEY = Buffer.alloc(32, 9);
type Msg = { id: string; threadId: string; from: string; subject: string; date: string; text: string };

function fakeGmail(msgs: Msg[], opts: { email?: string; failAuth?: boolean } = {}) {
  const calls: string[] = [];
  const port: GmailPort = {
    authUrl: ({ state }) => `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`,
    exchangeCode: async () => ({ refreshToken: "refresh-1", email: opts.email ?? "owner@example.com" }),
    accessToken: async () => {
      calls.push("token");
      if (opts.failAuth) throw new GmailAuthError("invalid_grant");
      return "access";
    },
    listMessages: async (_a, q) => {
      calls.push(`list:${q.slice(0, 20)}`);
      // The Wellfound alert query only matches Wellfound mail; the main query never does.
      const wellfound = q.includes("wellfound.com");
      return { messages: msgs.filter((m) => /wellfound\.com/.test(m.from) === wellfound).map((m) => ({ id: m.id, threadId: m.threadId })) };
    },
    getMessage: async (_a, id) => {
      calls.push(`get:${id}`);
      return msgs.find((m) => m.id === id)!;
    },
  };
  return { port, calls };
}

const deps = (gmail: GmailPort): MailDeps => ({ gmail, keys: { 1: KEY }, key: KEY, keyVersion: 1, publicBaseUrl: "https://jobs.example.com" });

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

async function connect(userId = "u1") {
  await db.insert(mailConnections).values({ id: `mc_${userId}`, userId, provider: "gmail", email: "owner@example.com", refreshTokenEnc: encryptToken("refresh-1", `${userId}:gmail`, KEY, 1), keyVersion: 1 });
}

const msgs: Msg[] = [
  { id: "a", threadId: "ta", from: "Stripe <no-reply@greenhouse.io>", subject: "Thank you for applying to Stripe", date: daysAgo(3).toISOString(), text: "Thanks for applying to the Software Engineer role at Stripe." },
  { id: "b", threadId: "tb", from: "Mom <mom@example.org>", subject: "dinner", date: daysAgo(2).toISOString(), text: "Sunday?" },
];

describe("connect flow", () => {
  it("issues a one-time link, redirects to Google, and stores an encrypted token for the same account", async () => {
    const { port } = fakeGmail([]);
    const link = await createConnectLink(ctxFor(db), deps(port));
    const state = new URL(link).searchParams.get("state")!;
    const redirect = await connectRedirect(db, deps(port), new Request(link), NOW);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toContain("accounts.google.com");
    const done = await connectCallback(db, deps(port), new Request(`https://jobs.example.com/api/gmail/callback?state=${state}&code=c`), NOW);
    expect(done.status).toBe(200);
    const [row] = await db.select().from(mailConnections);
    expect(row?.refreshTokenEnc).not.toContain("refresh-1");
    const reuse = await connectCallback(db, deps(port), new Request(`https://jobs.example.com/api/gmail/callback?state=${state}&code=c`), NOW);
    expect(reuse.status).toBe(400);
  });

  it("refuses a different Google account", async () => {
    const { port } = fakeGmail([], { email: "someone-else@example.org" });
    const link = await createConnectLink(ctxFor(db), deps(port));
    const state = new URL(link).searchParams.get("state")!;
    const res = await connectCallback(db, deps(port), new Request(`https://x/api/gmail/callback?state=${state}&code=c`), NOW);
    expect(res.status).toBe(403);
    expect(await db.select().from(mailConnections)).toHaveLength(0);
  });

  it("rejects expired links", async () => {
    const { port } = fakeGmail([]);
    const link = await createConnectLink(ctxFor(db), deps(port));
    const res = await connectRedirect(db, deps(port), new Request(link), new Date(NOW.getTime() + 16 * 60_000));
    expect(res.status).toBe(400);
  });
});

describe("syncGmail", () => {
  it("ingests job mail, skips personal mail, and never refetches seen messages", async () => {
    await connect();
    const { port, calls } = fakeGmail(msgs);
    const first = await syncGmail(ctxFor(db), deps(port));
    expect(first.status).toBe("synced");
    expect(first.new_job_emails).toBe(1);
    expect((await getPipeline(ctxFor(db), {})).items[0]).toMatchObject({ company: "Stripe", stage: "applied" });
    calls.length = 0;
    const second = await syncGmail(ctxFor(db), deps(port));
    expect(second.status).toBe("synced");
    expect(calls.filter((c) => c === "get:a")).toHaveLength(0);
  });

  it("turns Wellfound job alerts into postings without storing the email", async () => {
    await connect();
    const alert: Msg = {
      id: "wf1",
      threadId: "twf1",
      from: "Wellfound <team@hi.wellfound.com>",
      subject: "New jobs: Full Stack Software Engineer, New Grad at Quora and 6 more jobs",
      date: daysAgo(1).toISOString(),
      text: readFileSync(resolve(__dirname, "../fixtures/wellfound-alert.txt"), "utf8"),
    };
    const { port } = fakeGmail([...msgs, alert]);
    const first = await syncGmail(ctxFor(db), deps(port));
    expect(first.wellfound).toEqual({ alerts: 1, jobs: 6, inserted: 6 });
    expect(first.new_job_emails).toBe(1);
    expect((await db.select().from(postings)).map((p) => p.companyName)).toContain("Quora");
    expect((await db.select({ id: emails.messageId }).from(emails)).map((r) => r.id)).not.toContain("wf1");
    const again = await syncGmail(ctxFor(db), deps(port));
    expect(again.wellfound).toEqual({ alerts: 1, jobs: 6, inserted: 0 });
  });

  it("marks the connection for re-auth when Google revokes access", async () => {
    await connect();
    const r = await syncGmail(ctxFor(db), deps(fakeGmail(msgs, { failAuth: true }).port));
    expect(r.status).toBe("reauth_required");
    const [row] = await db.select().from(mailConnections);
    expect(row?.status).toBe("reauth_required");
  });

  it("does not run twice at once", async () => {
    await connect();
    await db.update(mailConnections).set({ syncLockUntil: new Date(NOW.getTime() + 60_000) }).where(eq(mailConnections.userId, "u1"));
    expect((await syncGmail(ctxFor(db), deps(fakeGmail(msgs).port))).status).toBe("busy");
  });

  it("says how to connect when there is no mailbox", async () => {
    const r = await syncGmail(ctxFor(db), deps(fakeGmail(msgs).port));
    expect(r.status).toBe("not_connected");
    expect(r.hint).toContain("ingest_mail");
  });

  it("cron requires the secret and syncs every connected user", async () => {
    await connect();
    const { port } = fakeGmail(msgs);
    expect((await cronResponse(db, deps(port), "s".repeat(16), new Request("https://x/api/cron/gmail"))).status).toBe(401);
    const res = await cronResponse(db, deps(port), "s".repeat(16), new Request("https://x/api/cron/gmail", { headers: { authorization: `Bearer ${"s".repeat(16)}` } }), () => NOW);
    expect(await res.json()).toEqual({ users: 1, results: { synced: 1 } });
  });
});

describe("Gmail parsing", () => {
  it("builds a query that keeps Promotions and skips sent mail", () => {
    const q = buildQuery(new Date("2026-11-01T00:00:00Z"));
    expect(q).toContain("after:1793491200");
    expect(q).toContain("-in:sent");
    expect(q).not.toContain("category:");
    expect(q).toContain("greenhouse-mail.io");
  });

  it("prefers text/plain and falls back to stripped HTML", () => {
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    const html = parseGmailMessage({
      id: "1",
      threadId: "t",
      internalDate: String(Date.parse("2026-11-20T10:00:00Z")),
      payload: { headers: [{ name: "From", value: "A <a@b.com>" }, { name: "Subject", value: "Hi" }], mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64("<p>Thanks&nbsp;for <b>applying</b></p><style>x{}</style>") } }] },
    });
    expect(html.text).toBe("Thanks for applying");
    expect(html.date).toBe("2026-11-20T10:00:00.000Z");
    expect(html.from).toBe("A <a@b.com>");
  });
});
