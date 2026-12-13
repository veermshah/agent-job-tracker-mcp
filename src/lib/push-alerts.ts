import { and, eq, gte, isNull } from "drizzle-orm";
import { sendNotification } from "web-push";
import type { Db } from "@/db/client";
import { postings, pushAlertsSent, pushSubscriptions, settings } from "@/db/schema";
import { misfits, roleCategory } from "@/lib/fresh-postings";
import { newId } from "@/lib/ids";
import { log } from "@/lib/log";
import { updateSettings, type Ctx } from "@/lib/tracker";
import { usVerdict } from "@/lib/us-location";

export type VapidConfig = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

export type PushSubscriptionInput = {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
};

export type PushPostingInput = {
  id: string;
  company: string;
  title: string;
  url: string;
  location: string | null;
  payMin: number | null;
  payMax: number | null;
  currency: string | null;
  payUnknown: boolean;
};

export type PushPayload = {
  title: string;
  body: string;
  url: string;
  postingId: string;
  company: string;
  role: string;
  pay: string;
};

export type SendWebPushFn = (
  subscription: PushSubscriptionInput,
  payload: string,
  vapid: VapidConfig,
) => Promise<void>;

export function readVapidConfig(env: Record<string, string | undefined>): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  if (!publicKey || !privateKey) return null;
  const subject = env.VAPID_SUBJECT?.trim() || "mailto:alerts@jobs.example.com";
  return { publicKey, privateKey, subject };
}

/** Reuses the existing "fits my rules" filter from fresh-postings.ts (misfits === []). */
export function fitsRules(posting: Pick<PushPostingInput, "title" | "location" | "payMin" | "payMax" | "currency">, payBarUsd: number): boolean {
  const category = roleCategory(posting.title);
  const country = usVerdict(posting.location);
  const usdTop = posting.currency && posting.currency !== "USD" ? null : (posting.payMax ?? posting.payMin);
  const belowBar = usdTop != null && usdTop < payBarUsd;
  return misfits({ title: posting.title, category, country, belowBar }).length === 0;
}

export function formatPay(posting: Pick<PushPostingInput, "payMin" | "payMax" | "currency" | "payUnknown">): string {
  if (posting.payUnknown || (posting.payMin == null && posting.payMax == null)) return "Pay not listed";
  const prefix = !posting.currency || posting.currency === "USD" ? "$" : `${posting.currency} `;
  const fmt = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  if (posting.payMin != null && posting.payMax != null && posting.payMin !== posting.payMax) {
    return `${prefix}${fmt(posting.payMin)}-${prefix}${fmt(posting.payMax)}`;
  }
  const single = posting.payMax ?? posting.payMin!;
  return `${prefix}${fmt(single)}`;
}

export function buildPushPayload(posting: PushPostingInput): PushPayload {
  const pay = formatPay(posting);
  return {
    title: `${posting.company} - ${posting.title}`,
    body: pay,
    url: posting.url,
    postingId: posting.id,
    company: posting.company,
    role: posting.title,
    pay,
  };
}

const ALLOWED_PUSH_HOST_SUFFIXES = [
  "fcm.googleapis.com",
  "android.googleapis.com",
  ".push.services.mozilla.com",
  ".push.apple.com",
  ".notify.windows.com",
];

/** Restricts push endpoints to HTTPS URLs on standard browser Web Push services. */
export function isAllowedPushEndpoint(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return ALLOWED_PUSH_HOST_SUFFIXES.some((s) => (s.startsWith(".") ? host.endsWith(s) : host === s));
  } catch {
    return false;
  }
}

export async function defaultSendWebPush(subscription: PushSubscriptionInput, payload: string, vapid: VapidConfig): Promise<void> {
  if (!isAllowedPushEndpoint(subscription.endpoint)) {
    throw new Error("disallowed_push_endpoint");
  }
  await sendNotification(subscription, payload, {
    vapidDetails: {
      subject: vapid.subject,
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    },
    TTL: 3600,
  });
}

export async function savePushSubscription(ctx: Ctx, sub: PushSubscriptionInput): Promise<void> {
  const now = ctx.now();
  await ctx.db
    .insert(pushSubscriptions)
    .values({
      id: newId("ps"),
      userId: ctx.userId,
      endpoint: sub.endpoint,
      p256dh: sub.keys.p256dh,
      auth: sub.keys.auth,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [pushSubscriptions.userId, pushSubscriptions.endpoint],
      set: { p256dh: sub.keys.p256dh, auth: sub.keys.auth, updatedAt: now },
    });
}

export async function removePushSubscription(ctx: Ctx, endpoint?: string): Promise<void> {
  if (endpoint) {
    await ctx.db
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.userId, ctx.userId), eq(pushSubscriptions.endpoint, endpoint)));
    return;
  }
  await ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, ctx.userId));
}

export async function setPushAlertsEnabled(ctx: Ctx, enabled: boolean): Promise<boolean> {
  const updated = await updateSettings(ctx, { pushAlertsEnabled: enabled });
  return updated.pushAlertsEnabled;
}

export async function getPushStatus(ctx: Ctx, env: Record<string, string | undefined>) {
  const vapid = readVapidConfig(env);
  const [row] = await ctx.db
    .select({ pushAlertsEnabled: settings.pushAlertsEnabled })
    .from(settings)
    .where(eq(settings.userId, ctx.userId));
  const subs = await ctx.db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, ctx.userId));
  return {
    configured: vapid !== null,
    vapidPublicKey: vapid?.publicKey ?? null,
    enabled: row?.pushAlertsEnabled ?? false,
    subscriptions: subs.length,
  };
}

/** How far back a poll run looks for postings that were logged without an alert. */
export const PUSH_CATCH_UP_MS = 2 * 60 * 60 * 1000;

/**
 * Postings first seen since `since` that have no alert row for this owner yet.
 * The GitHub Actions backup sweep has no VAPID keys, so a posting it inserts first
 * would otherwise never alert: the next Vercel run sees it as unchanged.
 */
export async function recentUnalertedPostings(db: Db, ownerId: string, since: Date, limit = 100): Promise<PushPostingInput[]> {
  const rows = await db
    .select({
      id: postings.id,
      company: postings.companyName,
      title: postings.title,
      url: postings.url,
      location: postings.location,
      payMin: postings.payMin,
      payMax: postings.payMax,
      currency: postings.currency,
      payUnknown: postings.payUnknown,
    })
    .from(postings)
    .leftJoin(pushAlertsSent, and(eq(pushAlertsSent.postingId, postings.id), eq(pushAlertsSent.userId, ownerId)))
    .where(and(gte(postings.firstSeenAt, since), isNull(pushAlertsSent.postingId)))
    .limit(limit);
  return rows;
}

export type PushDispatchResult = {
  sent: number;
  deduped: number;
  filtered: number;
  failed: number;
  expiredRemoved: number;
  skipped?: "no_vapid" | "disabled" | "no_subscriptions";
};

/**
 * Sends web push alerts to the owner's subscribed devices for newly logged postings
 * that pass the "fits my rules" filter, deduped per (user_id, posting_id).
 */
export async function sendPushAlertsForPostings(input: {
  db: Db;
  ownerId: string;
  postings: PushPostingInput[];
  payBarUsd: number;
  env: Record<string, string | undefined>;
  now?: () => Date;
  sendImpl?: SendWebPushFn;
}): Promise<PushDispatchResult> {
  const result: PushDispatchResult = { sent: 0, deduped: 0, filtered: 0, failed: 0, expiredRemoved: 0 };
  if (!input.postings.length) return result;

  const vapid = readVapidConfig(input.env);
  if (!vapid) return { ...result, skipped: "no_vapid" };

  const [pref] = await input.db
    .select({ pushAlertsEnabled: settings.pushAlertsEnabled })
    .from(settings)
    .where(eq(settings.userId, input.ownerId));
  if (!pref?.pushAlertsEnabled) return { ...result, skipped: "disabled" };

  const subs = await input.db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, input.ownerId));
  if (!subs.length) return { ...result, skipped: "no_subscriptions" };

  const send = input.sendImpl ?? defaultSendWebPush;
  const now = input.now ? input.now() : new Date();

  for (const posting of input.postings) {
    if (!fitsRules(posting, input.payBarUsd)) {
      result.filtered += 1;
      continue;
    }

    const claimed = await input.db
      .insert(pushAlertsSent)
      .values({ userId: input.ownerId, postingId: posting.id, sentAt: now })
      .onConflictDoNothing()
      .returning({ postingId: pushAlertsSent.postingId });
    if (!claimed.length) {
      result.deduped += 1;
      continue;
    }

    const payload = JSON.stringify(buildPushPayload(posting));
    let delivered = false;
    for (const sub of subs) {
      try {
        await send({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload, vapid);
        delivered = true;
      } catch (err) {
        const statusCode = (err as { statusCode?: number } | null)?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await input.db
            .delete(pushSubscriptions)
            .where(and(eq(pushSubscriptions.userId, input.ownerId), eq(pushSubscriptions.id, sub.id)));
          result.expiredRemoved += 1;
        } else {
          result.failed += 1;
        }
      }
    }
    if (delivered) {
      result.sent += 1;
    } else {
      // No device got it: release the claim so a later run (catch-up window) retries.
      await input.db
        .delete(pushAlertsSent)
        .where(and(eq(pushAlertsSent.userId, input.ownerId), eq(pushAlertsSent.postingId, posting.id)));
    }
  }

  log.info("push.dispatch", {
    sent: result.sent,
    deduped: result.deduped,
    filtered: result.filtered,
    failed: result.failed,
    expired: result.expiredRemoved,
  });
  return result;
}
