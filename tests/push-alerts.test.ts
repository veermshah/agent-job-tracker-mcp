import { describe, expect, it } from "vitest";
import { atsCompanies, postings, pushSubscriptions, user } from "@/db/schema";
import {
  buildPushPayload,
  fitsRules,
  formatPay,
  getPushStatus,
  recentUnalertedPostings,
  removePushSubscription,
  savePushSubscription,
  sendPushAlertsForPostings,
  setPushAlertsEnabled,
  type PushPostingInput,
} from "@/lib/push-alerts";
import { createTestDb } from "./helpers/db";

const VAPID_ENV = {
  VAPID_PUBLIC_KEY: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
  VAPID_PRIVATE_KEY: "test-private-key-value",
  VAPID_SUBJECT: "mailto:owner@example.com",
};

const SUB = {
  endpoint: "https://fcm.googleapis.com/fcm/send/device-1",
  keys: { p256dh: "p256dh-key-1", auth: "auth-secret-1" },
};

async function seedOwnerAndPostings() {
  const db = await createTestDb();
  const now = new Date("2026-12-11T18:00:00Z");
  await db.insert(user).values({
    id: "owner-1",
    name: "Owner",
    email: "owner@example.com",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(atsCompanies).values({
    id: "ac-1",
    name: "Acme AI",
    normalized: "acme ai",
    ats: "greenhouse",
    slug: "acme-ai",
    source: "known",
    tier: 1,
    createdAt: now,
  });

  const qualifying: PushPostingInput = {
    id: "po-fit-1",
    company: "Acme AI",
    title: "Software Engineer, New Grad 2027",
    url: "https://boards.greenhouse.io/acme-ai/jobs/1",
    location: "San Francisco, CA",
    payMin: 150_000,
    payMax: 185_000,
    currency: "USD",
    payUnknown: false,
  };
  const nonFitSenior: PushPostingInput = {
    id: "po-senior-1",
    company: "Acme AI",
    title: "Senior Staff Software Engineer",
    url: "https://boards.greenhouse.io/acme-ai/jobs/2",
    location: "San Francisco, CA",
    payMin: 220_000,
    payMax: 260_000,
    currency: "USD",
    payUnknown: false,
  };
  const nonFitLowPay: PushPostingInput = {
    id: "po-lowpay-1",
    company: "Acme AI",
    title: "Software Engineer I",
    url: "https://boards.greenhouse.io/acme-ai/jobs/3",
    location: "Austin, TX",
    payMin: 80_000,
    payMax: 95_000,
    currency: "USD",
    payUnknown: false,
  };
  const nonFitNonUs: PushPostingInput = {
    id: "po-uk-1",
    company: "Acme AI",
    title: "ML Engineer, New Grad",
    url: "https://boards.greenhouse.io/acme-ai/jobs/4",
    location: "London, United Kingdom",
    payMin: null,
    payMax: null,
    currency: null,
    payUnknown: true,
  };

  for (const p of [qualifying, nonFitSenior, nonFitLowPay, nonFitNonUs]) {
    await db.insert(postings).values({
      id: p.id,
      companyId: "ac-1",
      companyName: p.company,
      companyNormalized: "acme ai",
      title: p.title,
      titleNormalized: p.title.toLowerCase(),
      url: p.url,
      urlKey: p.url,
      location: p.location,
      remote: false,
      firstSeenAt: now,
      payMin: p.payMin,
      payMax: p.payMax,
      currency: p.currency,
      payUnknown: p.payUnknown,
      source: "greenhouse",
      boardSlug: "acme-ai",
      externalId: p.id,
      rawHash: `hash-${p.id}`,
      isNewGrad: true,
      updatedAt: now,
    });
  }

  return { db, now, qualifying, nonFitSenior, nonFitLowPay, nonFitNonUs };
}

describe("web push alerts", () => {
  it("formats pay and builds payload with company, title, pay, and link", () => {
    expect(formatPay({ payMin: 150_000, payMax: 185_000, currency: "USD", payUnknown: false })).toBe("$150k-$185k");
    expect(formatPay({ payMin: null, payMax: null, currency: null, payUnknown: true })).toBe("Pay not listed");
    const payload = buildPushPayload({
      id: "po-1",
      company: "Acme AI",
      title: "ML Engineer",
      url: "https://example.com/jobs/1",
      location: "New York, NY",
      payMin: 160_000,
      payMax: 200_000,
      currency: "USD",
      payUnknown: false,
    });
    expect(payload).toMatchObject({
      title: "Acme AI - ML Engineer",
      body: "$160k-$200k",
      url: "https://example.com/jobs/1",
      company: "Acme AI",
      role: "ML Engineer",
      pay: "$160k-$200k",
    });
  });

  it("matches the existing fits-my-rules filter", () => {
    expect(fitsRules({ title: "Software Engineer, New Grad", location: "Remote, US", payMin: 140_000, payMax: 170_000, currency: "USD" }, 125_000)).toBe(true);
    expect(fitsRules({ title: "Software Engineer, New Grad", location: "Remote, US", payMin: null, payMax: null, currency: null }, 125_000)).toBe(true);
    expect(fitsRules({ title: "Senior Software Engineer", location: "San Francisco, CA", payMin: 200_000, payMax: 250_000, currency: "USD" }, 125_000)).toBe(false);
    expect(fitsRules({ title: "Software Engineer Intern", location: "Seattle, WA", payMin: 150_000, payMax: 150_000, currency: "USD" }, 125_000)).toBe(false);
    expect(fitsRules({ title: "Software Engineer", location: "London, UK", payMin: null, payMax: null, currency: null }, 125_000)).toBe(false);
    expect(fitsRules({ title: "Software Engineer", location: "Austin, TX", payMin: 90_000, payMax: 100_000, currency: "USD" }, 125_000)).toBe(false);
  });

  it("respects settings toggle, sends only fitting postings, and dedupes per posting", async () => {
    const { db, now, qualifying, nonFitSenior, nonFitLowPay, nonFitNonUs } = await seedOwnerAndPostings();
    const ctx = { db, userId: "owner-1", now: () => now };

    await savePushSubscription(ctx, SUB);
    expect(await getPushStatus(ctx, VAPID_ENV)).toEqual({
      configured: true,
      vapidPublicKey: VAPID_ENV.VAPID_PUBLIC_KEY,
      enabled: false,
      subscriptions: 1,
    });

    const delivered: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
    const sendImpl = async (sub: { endpoint: string }, payload: string) => {
      delivered.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) as Record<string, unknown> });
    };

    // Toggle OFF: nothing sent.
    const disabledRes = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl,
    });
    expect(disabledRes.skipped).toBe("disabled");
    expect(delivered).toHaveLength(0);

    // Toggle ON: sends only the qualifying posting.
    await setPushAlertsEnabled(ctx, true);
    const first = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying, nonFitSenior, nonFitLowPay, nonFitNonUs],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl,
    });
    expect(first).toEqual({ sent: 1, deduped: 0, filtered: 3, failed: 0, expiredRemoved: 0 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.payload).toMatchObject({
      company: "Acme AI",
      role: "Software Engineer, New Grad 2027",
      pay: "$150k-$185k",
      url: "https://boards.greenhouse.io/acme-ai/jobs/1",
    });

    // Re-running with the same posting dedupes and sends nothing.
    const second = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl,
    });
    expect(second).toEqual({ sent: 0, deduped: 1, filtered: 0, failed: 0, expiredRemoved: 0 });
    expect(delivered).toHaveLength(1);
  });

  it("removes expired (410 Gone) subscriptions and skips cleanly when VAPID env is unset", async () => {
    const { db, now, qualifying } = await seedOwnerAndPostings();
    const ctx = { db, userId: "owner-1", now: () => now };
    await savePushSubscription(ctx, SUB);
    await setPushAlertsEnabled(ctx, true);

    const noVapid = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: {},
      now: () => now,
    });
    expect(noVapid.skipped).toBe("no_vapid");

    const goneRes = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl: async () => {
        const err = new Error("Gone") as Error & { statusCode: number };
        err.statusCode = 410;
        throw err;
      },
    });
    expect(goneRes.expiredRemoved).toBe(1);
    expect(await db.select().from(pushSubscriptions)).toHaveLength(0);

    // Removing a non-existent subscription is idempotent.
    await removePushSubscription(ctx, SUB.endpoint);
    expect(await getPushStatus(ctx, VAPID_ENV)).toMatchObject({ subscriptions: 0 });
  });

  it("finds recent postings with no alert yet, and retries a posting no device received", async () => {
    const { db, now, qualifying } = await seedOwnerAndPostings();
    const ctx = { db, userId: "owner-1", now: () => now };
    const since = new Date(now.getTime() - 60_000);

    // Logged by a run without VAPID keys: still pending.
    expect((await recentUnalertedPostings(db, "owner-1", since)).map((p) => p.id).sort()).toEqual(
      ["po-fit-1", "po-lowpay-1", "po-senior-1", "po-uk-1"],
    );
    expect(await recentUnalertedPostings(db, "owner-1", new Date(now.getTime() + 60_000))).toHaveLength(0);

    await savePushSubscription(ctx, SUB);
    await setPushAlertsEnabled(ctx, true);
    const failed = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl: async () => {
        throw Object.assign(new Error("boom"), { statusCode: 500 });
      },
    });
    expect(failed).toMatchObject({ sent: 0, failed: 1 });
    expect((await recentUnalertedPostings(db, "owner-1", since)).map((p) => p.id)).toContain("po-fit-1");

    const ok = await sendPushAlertsForPostings({
      db,
      ownerId: "owner-1",
      postings: [qualifying],
      payBarUsd: 125_000,
      env: VAPID_ENV,
      now: () => now,
      sendImpl: async () => undefined,
    });
    expect(ok.sent).toBe(1);
    expect((await recentUnalertedPostings(db, "owner-1", since)).map((p) => p.id)).not.toContain("po-fit-1");
  });
});
