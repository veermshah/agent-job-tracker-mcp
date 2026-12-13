import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { connectStates, emails, mailConnections, user } from "@/db/schema";
import { decryptToken, encryptToken } from "./crypto";
import { newId } from "./ids";
import { ingestEmail, type IngestResult } from "./ingest";
import { log } from "./log";
import type { Ctx } from "./tracker";
import { resolveFilterConfig } from "../../poller/src/config";
import { resolveOwnerId } from "../../poller/src/store";
import { saveWellfoundAlert, WELLFOUND_ALERT_QUERY } from "./wellfound-alerts";

export const GMAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** Everything the server needs from Google. Read-only by construction: there is no send, modify or draft method. */
export interface GmailPort {
  authUrl(p: { state: string; redirectUri: string; loginHint?: string }): string;
  exchangeCode(code: string, redirectUri: string): Promise<{ refreshToken: string | null; email: string | null }>;
  accessToken(refreshToken: string): Promise<string>;
  listMessages(accessToken: string, q: string, pageToken?: string): Promise<{ messages: Array<{ id: string; threadId: string }>; nextPageToken?: string }>;
  getMessage(accessToken: string, id: string): Promise<{ id: string; threadId: string; from: string; subject: string; date: string; text: string }>;
}

export class GmailAuthError extends Error {}

export type MailDeps = { gmail: GmailPort; keys: Record<number, Buffer>; key: Buffer; keyVersion: number; publicBaseUrl: string };

const ATS_FROM = [
  "greenhouse.io",
  "greenhouse-mail.io",
  "lever.co",
  "myworkday.com",
  "ashbyhq.com",
  "icims.com",
  "smartrecruiters.com",
  "jobvite.com",
  "workablemail.com",
  "taleo.net",
  "successfactors.com",
  "hackerrank.com",
  "codesignal.com",
  "codility.com",
  "hirevue.com",
  "goodtime.io",
  "rippling.com",
  "dover.com",
];
const SUBJECT_TERMS = ["application", "applying", "applied", "interview", "assessment", "offer", "candidacy", "\"next steps\"", "position", "opportunity", "recruiting", "challenge"];

/** Gmail search for job mail since a time. Includes Promotions on purpose: Greenhouse mail often lands there. */
export function buildQuery(after: Date): string {
  const unix = Math.floor(after.getTime() / 1000);
  return `after:${unix} -in:chats -in:sent (from:(${ATS_FROM.join(" OR ")}) OR subject:(${SUBJECT_TERMS.join(" OR ")}))`;
}

const aad = (userId: string) => `${userId}:gmail`;

export async function createConnectLink(ctx: Ctx, deps: Pick<MailDeps, "publicBaseUrl">) {
  const state = randomBytes(24).toString("base64url");
  await ctx.db.delete(connectStates).where(lt(connectStates.expiresAt, ctx.now()));
  await ctx.db.insert(connectStates).values({ state, userId: ctx.userId, provider: "gmail", expiresAt: new Date(ctx.now().getTime() + 15 * 60_000) });
  return `${deps.publicBaseUrl.replace(/\/$/, "")}/api/gmail/connect?state=${state}`;
}

/** GET /api/gmail/connect: checks the one-time state and sends the user to Google's consent screen. */
export async function connectRedirect(db: Ctx["db"], deps: MailDeps, req: Request, now = new Date()): Promise<Response> {
  const state = new URL(req.url).searchParams.get("state") ?? "";
  const [row] = await db.select().from(connectStates).where(eq(connectStates.state, state));
  if (!row || row.expiresAt < now) return new Response("This link has expired. Ask your agent for a new one.", { status: 400 });
  const [owner] = await db.select({ email: user.email }).from(user).where(eq(user.id, row.userId));
  const url = deps.gmail.authUrl({ state, redirectUri: callbackUrl(deps), loginHint: owner?.email });
  return new Response(null, { status: 302, headers: { location: url } });
}

export const callbackUrl = (deps: Pick<MailDeps, "publicBaseUrl">) => `${deps.publicBaseUrl.replace(/\/$/, "")}/api/gmail/callback`;

/**
 * GET /api/gmail/callback: stores the encrypted refresh token. The Google account must be the same email the user
 * signed in with, so nobody can attach their own inbox to someone else's tracker (or the reverse) with a shared link.
 */
export async function connectCallback(db: Ctx["db"], deps: MailDeps, req: Request, now = new Date()): Promise<Response> {
  const params = new URL(req.url).searchParams;
  const state = params.get("state") ?? "";
  const [row] = await db.select().from(connectStates).where(eq(connectStates.state, state));
  if (!row || row.expiresAt < now) return new Response("This link has expired. Ask your agent for a new one.", { status: 400 });
  await db.delete(connectStates).where(eq(connectStates.state, state));
  if (params.get("error")) return new Response("Gmail was not connected.", { status: 400 });
  const code = params.get("code");
  if (!code) return new Response("Missing authorization code.", { status: 400 });
  let tokens: { refreshToken: string | null; email: string | null };
  try {
    tokens = await deps.gmail.exchangeCode(code, callbackUrl(deps));
  } catch {
    log.error("gmail_exchange_failed");
    return new Response("Google did not accept the sign-in. Try again from a new link.", { status: 400 });
  }
  const [owner] = await db.select({ email: user.email }).from(user).where(eq(user.id, row.userId));
  if (!tokens.email || !owner || tokens.email.toLowerCase() !== owner.email.toLowerCase()) {
    return new Response("That Google account is not the one you signed in with. Connect the same Gmail account.", { status: 403 });
  }
  if (!tokens.refreshToken) return new Response("Google did not return offline access. Remove the app's access at myaccount.google.com/permissions and try again.", { status: 400 });
  const enc = encryptToken(tokens.refreshToken, aad(row.userId), deps.key, deps.keyVersion);
  await db
    .insert(mailConnections)
    .values({ id: newId("mc"), userId: row.userId, provider: "gmail", email: tokens.email.toLowerCase(), refreshTokenEnc: enc, keyVersion: deps.keyVersion, status: "ok" })
    .onConflictDoUpdate({ target: [mailConnections.userId, mailConnections.provider], set: { refreshTokenEnc: enc, keyVersion: deps.keyVersion, status: "ok", email: tokens.email.toLowerCase(), lastError: null } });
  return new Response("Gmail is connected (read-only). You can close this tab and go back to your agent.", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
}

export async function gmailStatus(ctx: Ctx) {
  const [c] = await ctx.db
    .select()
    .from(mailConnections)
    .where(and(eq(mailConnections.userId, ctx.userId), eq(mailConnections.provider, "gmail")));
  if (!c) return { connected: false as const };
  return { connected: true as const, email: c.email, status: c.status, last_synced_at: c.lastSyncedAt?.toISOString() ?? null };
}

export type SyncSummary = {
  status: "synced" | "partial" | "not_connected" | "reauth_required" | "busy" | "error";
  scanned: number;
  new_job_emails: number;
  results: IngestResult[];
  last_synced_at?: string | null;
  hint?: string;
  /** Jobs read from Wellfound alert emails this sync, and how many were new postings. */
  wellfound?: { alerts: number; jobs: number; inserted: number };
};

/**
 * Pulls job mail since the last sync (first run: `firstSyncDays` back) and ingests it. Idempotent: emails already
 * stored are skipped by id, and the sync window overlaps by two days so nothing falls through the cracks.
 */
export async function syncGmail(ctx: Ctx, deps: MailDeps, opts: { firstSyncDays?: number; maxMessages?: number; deadlineMs?: number } = {}): Promise<SyncSummary> {
  const now = ctx.now();
  const [conn] = await ctx.db
    .select()
    .from(mailConnections)
    .where(and(eq(mailConnections.userId, ctx.userId), eq(mailConnections.provider, "gmail")));
  if (!conn) return { status: "not_connected", scanned: 0, new_job_emails: 0, results: [], hint: "Call ingest_mail with action connect for a link, or pass emails with action ingest." };
  if (conn.status === "reauth_required") return { status: "reauth_required", scanned: 0, new_job_emails: 0, results: [], hint: "Gmail access was revoked or expired. Call ingest_mail with action connect for a new link." };

  const leased = await ctx.db
    .update(mailConnections)
    .set({ syncLockUntil: new Date(now.getTime() + 90_000) })
    .where(and(eq(mailConnections.id, conn.id), or(isNull(mailConnections.syncLockUntil), lt(mailConnections.syncLockUntil, now))))
    .returning({ id: mailConnections.id });
  if (!leased.length) return { status: "busy", scanned: 0, new_job_emails: 0, results: [], last_synced_at: conn.lastSyncedAt?.toISOString() ?? null };

  const results: IngestResult[] = [];
  let scanned = 0;
  let complete = true;
  try {
    let access: string;
    try {
      access = await deps.gmail.accessToken(decryptToken(conn.refreshTokenEnc, aad(ctx.userId), deps.keys));
    } catch (err) {
      if (err instanceof GmailAuthError) {
        await ctx.db.update(mailConnections).set({ status: "reauth_required", lastError: "invalid_grant" }).where(eq(mailConnections.id, conn.id));
        return { status: "reauth_required", scanned: 0, new_job_emails: 0, results: [], hint: "Gmail access was revoked or expired. Call ingest_mail with action connect for a new link." };
      }
      throw err;
    }
    const after = conn.lastSyncedAt ? new Date(conn.lastSyncedAt.getTime() - 2 * 86_400_000) : new Date(now.getTime() - (opts.firstSyncDays ?? 60) * 86_400_000);
    const q = buildQuery(after);
    const max = opts.maxMessages ?? 200;
    const deadline = opts.deadlineMs ?? Date.now() + 45_000;
    let pageToken: string | undefined;
    outer: do {
      const page = await deps.gmail.listMessages(access, q, pageToken);
      const ids = page.messages.map((m) => m.id);
      const seen = ids.length
        ? new Set(
            (await ctx.db.select({ m: emails.messageId }).from(emails).where(and(eq(emails.userId, ctx.userId), eq(emails.provider, "gmail"), inArray(emails.messageId, ids)))).map((r) => r.m),
          )
        : new Set<string>();
      for (const ref of page.messages) {
        if (seen.has(ref.id)) continue;
        if (scanned >= max || Date.now() > deadline) {
          complete = false;
          break outer;
        }
        scanned += 1;
        const msg = await deps.gmail.getMessage(access, ref.id);
        const r = await ingestEmail(ctx, { messageId: msg.id, threadId: msg.threadId, from: msg.from, subject: msg.subject, date: msg.date, text: msg.text, provider: "gmail" });
        if (r.status !== "skipped") results.push(r);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    const wellfound = await syncWellfoundAlerts(ctx, deps, access, after, deadline);
    const patch: Partial<typeof mailConnections.$inferInsert> = { lastError: null, status: "ok" };
    if (complete) patch.lastSyncedAt = now;
    await ctx.db.update(mailConnections).set(patch).where(eq(mailConnections.id, conn.id));
    return {
      status: complete ? "synced" : "partial",
      scanned,
      new_job_emails: results.length,
      results,
      last_synced_at: (complete ? now : conn.lastSyncedAt)?.toISOString() ?? null,
      hint: complete ? undefined : "More mail is waiting. Call sync_gmail again to continue.",
      ...(wellfound ? { wellfound } : {}),
    };
  } catch (err) {
    log.error("gmail_sync_failed", { reason: err instanceof Error ? err.message.slice(0, 60) : "unknown" });
    await ctx.db.update(mailConnections).set({ lastError: "sync_failed" }).where(eq(mailConnections.id, conn.id));
    return { status: "error", scanned, new_job_emails: results.length, results, hint: "Gmail sync failed; stored data is unchanged. Try again later." };
  } finally {
    await ctx.db.update(mailConnections).set({ syncLockUntil: null }).where(eq(mailConnections.id, conn.id));
  }
}

/**
 * Wellfound job alerts become postings in the fresh feed (Wellfound blocks reading its site directly). Only for the
 * poller's owner, since postings are shared. The alert itself is not stored. A failure here never fails the sync.
 */
async function syncWellfoundAlerts(ctx: Ctx, deps: MailDeps, access: string, after: Date, deadline: number) {
  try {
    const owner = await resolveOwnerId(ctx.db, resolveFilterConfig(process.env).ownerId, process.env.POLLER_OWNER_EMAIL);
    if (owner !== ctx.userId) return null;
    const totals = { alerts: 0, jobs: 0, inserted: 0 };
    const q = `after:${Math.floor(after.getTime() / 1000)} -in:sent ${WELLFOUND_ALERT_QUERY}`;
    const page = await deps.gmail.listMessages(access, q);
    for (const ref of page.messages.slice(0, 20)) {
      if (Date.now() > deadline) break;
      const msg = await deps.gmail.getMessage(access, ref.id);
      if (!/@(?:[a-z0-9-]+\.)*wellfound\.com>?\s*$/i.test(msg.from.trim())) continue;
      const saved = await saveWellfoundAlert(ctx.db, msg.text, ctx.now());
      totals.alerts += 1;
      totals.jobs += saved.jobs;
      totals.inserted += saved.inserted;
    }
    return totals;
  } catch (err) {
    log.error("wellfound_alerts_failed", { reason: err instanceof Error ? err.message.slice(0, 60) : "unknown" });
    return null;
  }
}

// ---------- Real Google adapter ----------

type Part = { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: Array<{ name: string; value: string }> };

const b64url = (s: string) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");

function findText(part: Part | undefined, mime: string): string | null {
  if (!part) return null;
  if (part.mimeType === mime && part.body?.data) return b64url(part.body.data);
  for (const p of part.parts ?? []) {
    const t = findText(p, mime);
    if (t) return t;
  }
  return null;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/tr>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;|&#8217;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

export function parseGmailMessage(raw: { id: string; threadId: string; snippet?: string; internalDate?: string; payload?: Part }) {
  const headers = raw.payload?.headers ?? [];
  const h = (n: string) => headers.find((x) => x.name.toLowerCase() === n)?.value ?? "";
  const plain = findText(raw.payload, "text/plain");
  const html = plain ? null : findText(raw.payload, "text/html");
  const text = (plain ?? (html ? htmlToText(html) : raw.snippet ?? "")).slice(0, 20_000);
  const date = raw.internalDate ? new Date(Number(raw.internalDate)).toISOString() : new Date(h("date")).toISOString();
  return { id: raw.id, threadId: raw.threadId, from: h("from"), subject: h("subject"), date, text };
}

export function createGoogleGmail(clientId: string, clientSecret: string, fetchImpl: typeof fetch = fetch): GmailPort {
  async function api<T>(accessToken: string, path: string): Promise<T> {
    const res = await fetchImpl(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`, { headers: { authorization: `Bearer ${accessToken}` } });
    if (res.status === 401) throw new GmailAuthError("unauthorized");
    if (!res.ok) throw new Error(`gmail_http_${res.status}`);
    return (await res.json()) as T;
  }
  return {
    authUrl({ state, redirectUri, loginHint }) {
      const p = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: `openid email ${GMAIL_SCOPE}`,
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      });
      if (loginHint) p.set("login_hint", loginHint);
      return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
    },
    async exchangeCode(code, redirectUri) {
      const res = await fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
      });
      if (!res.ok) throw new Error(`token_http_${res.status}`);
      const body = (await res.json()) as { refresh_token?: string; id_token?: string; scope?: string };
      if (!body.scope?.split(" ").includes(GMAIL_SCOPE)) throw new Error("gmail_scope_not_granted");
      // The id_token came straight from Google's token endpoint over TLS, so its payload can be read without re-verifying.
      const payload = body.id_token ? (JSON.parse(Buffer.from(body.id_token.split(".")[1] ?? "", "base64url").toString("utf8")) as { email?: string; email_verified?: boolean }) : {};
      return { refreshToken: body.refresh_token ?? null, email: payload.email_verified === false ? null : (payload.email ?? null) };
    },
    async accessToken(refreshToken) {
      const res = await fetchImpl("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ refresh_token: refreshToken, client_id: clientId, client_secret: clientSecret, grant_type: "refresh_token" }),
      });
      if (res.status === 400 || res.status === 401) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (body.error === "invalid_grant" || res.status === 401) throw new GmailAuthError("invalid_grant");
      }
      if (!res.ok) throw new Error(`token_http_${res.status}`);
      return ((await res.json()) as { access_token: string }).access_token;
    },
    async listMessages(accessToken, q, pageToken) {
      const p = new URLSearchParams({ q, maxResults: "100" });
      if (pageToken) p.set("pageToken", pageToken);
      const body = await api<{ messages?: Array<{ id: string; threadId: string }>; nextPageToken?: string }>(accessToken, `messages?${p}`);
      return { messages: body.messages ?? [], nextPageToken: body.nextPageToken };
    },
    async getMessage(accessToken, id) {
      return parseGmailMessage(await api(accessToken, `messages/${encodeURIComponent(id)}?format=full`));
    },
  };
}
