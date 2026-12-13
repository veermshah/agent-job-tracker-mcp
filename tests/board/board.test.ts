import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "@/auth";
import { BOARD_PATH, boardLoginRedirect } from "@/auth-flow";
import { checkBoardAccess, getBoardAccess, moveFromBoard, type SessionSource } from "@/board-access";
import type { Db } from "@/db/client";
import { applications, events } from "@/db/schema";
import { BOARD_ACTOR, BOARD_STAGES, CLOSED_STAGES, getBoard, moveCard, safeHttpUrl } from "@/lib/board";
import { getApplication, recordEvent, saveApplication, scheduleFollowUp } from "@/lib/tracker";
import { createTestDb } from "../helpers/db";
import { ctxFor, daysAgo, NOW, seedUser } from "../helpers/fixtures";

const OWNER = "owner@example.com";
const authEnv = {
  BETTER_AUTH_SECRET: "s".repeat(40),
  BETTER_AUTH_URL: "https://jobs.example.com",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "gs",
  ALLOWED_EMAILS: [OWNER],
};

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

/** A real, signed Better Auth session cookie for a user row, the same way the browser would hold one. */
async function sessionHeaders(auth: ReturnType<typeof createAuth>, userId: string, tamper = false): Promise<Headers> {
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(userId);
  const sig = createHmac("sha256", authEnv.BETTER_AUTH_SECRET).update(session.token).digest("base64");
  const value = encodeURIComponent(`${session.token}.${tamper ? sig.replace(/^./, (c) => (c === "A" ? "B" : "A")) : sig}`);
  return new Headers({ cookie: `${ctx.authCookies.sessionToken.name}=${value}` });
}

const stub = (session: { user: { id: string; email: string } } | null): SessionSource => ({ api: { getSession: async () => session } });

describe("board access check", () => {
  it("lets in only a session whose email is on the allowlist, case-insensitively", () => {
    expect(checkBoardAccess(null, [OWNER])).toEqual({ ok: false, reason: "signed_out" });
    expect(checkBoardAccess({ user: { id: "", email: OWNER } }, [OWNER])).toEqual({ ok: false, reason: "signed_out" });
    expect(checkBoardAccess({ user: { id: "u2", email: "intruder@example.org" } }, [OWNER])).toEqual({ ok: false, reason: "forbidden" });
    expect(checkBoardAccess({ user: { id: "u2", email: null } }, [OWNER])).toEqual({ ok: false, reason: "forbidden" });
    expect(checkBoardAccess({ user: { id: "u1", email: "u1@x.com" } }, [])).toEqual({ ok: false, reason: "forbidden" });
    expect(checkBoardAccess({ user: { id: "u1", email: "Owner@Example.com" } }, [OWNER])).toEqual({ ok: true, userId: "u1", email: "Owner@Example.com" });
  });

  it("treats a failing session lookup as signed out", async () => {
    const broken: SessionSource = { api: { getSession: async () => Promise.reject(new Error("db down")) } };
    expect(await getBoardAccess(broken, new Headers(), [OWNER])).toEqual({ ok: false, reason: "signed_out" });
  });

  it("checks real Better Auth session cookies: none, owner, tampered and a non-owner", async () => {
    const auth = createAuth(db, authEnv);
    expect(await getBoardAccess(auth, new Headers(), [OWNER])).toEqual({ ok: false, reason: "signed_out" });
    expect(await getBoardAccess(auth, await sessionHeaders(auth, "u1"), [OWNER])).toMatchObject({ ok: true, userId: "u1" });
    expect(await getBoardAccess(auth, await sessionHeaders(auth, "u1", true), [OWNER])).toEqual({ ok: false, reason: "signed_out" });
    // A user row that slipped past the sign-up hook (e.g. created while OPEN_SIGNUP was on) still can't see the board.
    await seedUser(db, "u2", "intruder@example.org", "Intruder");
    expect(await getBoardAccess(auth, await sessionHeaders(auth, "u2"), [OWNER])).toEqual({ ok: false, reason: "forbidden" });
  });
});

describe("board sign-in", () => {
  it("starts Google sign-in with a fixed /board callback and no MCP oauth_query", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const fake = {
      api: {
        signInSocial: async ({ body }: { body: Record<string, unknown> }) => {
          seen.push(body);
          return Response.json({ url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", redirect: true });
        },
      },
    };
    const res = await boardLoginRedirect(fake as never, new Request("https://x/api/auth-flow/board-login?callbackURL=https%3A%2F%2Fevil.example&oauth_query=a"));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toMatch(/^https:\/\/accounts\.google\.com\//);
    expect(seen).toEqual([{ provider: "google", callbackURL: BOARD_PATH, errorCallbackURL: BOARD_PATH }]);
  });

  it("redirects to Google through the real auth instance", async () => {
    const auth = createAuth(db, authEnv);
    const res = await boardLoginRedirect(auth, new Request("https://jobs.example.com/api/auth-flow/board-login"));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location") ?? "");
    expect(location.hostname).toBe("accounts.google.com");
    expect(location.searchParams.get("redirect_uri")).toBe("https://jobs.example.com/api/auth/callback/google");
  });
});

describe("moveFromBoard", () => {
  const deps = (session: { user: { id: string; email: string } } | null) => ({ auth: stub(session), headers: new Headers(), allowedEmails: [OWNER], db, now: () => NOW });

  it("refuses without a session or for a non-owner, and changes nothing", async () => {
    const { application: app } = await saveApplication(ctxFor(db), { company: "Stripe", title: "SWE" });
    expect(await moveFromBoard(deps(null), app.id, "screening")).toMatchObject({ ok: false, error: "signed_out" });
    await seedUser(db, "u2", "intruder@example.org", "Intruder");
    expect(await moveFromBoard(deps({ user: { id: "u2", email: "intruder@example.org" } }), app.id, "screening")).toMatchObject({ ok: false, error: "forbidden" });
    expect((await getApplication(ctxFor(db), app.id)).stage).toBe("applied");
  });

  it("moves the owner's card through saveApplication, recording the board as actor", async () => {
    const { application: app } = await saveApplication(ctxFor(db), { company: "Stripe", title: "SWE" });
    const r = await moveFromBoard(deps({ user: { id: "u1", email: OWNER } }), app.id, "interviewing");
    expect(r).toEqual({ ok: true, id: app.id, stage: "interviewing", changed: true });
    expect((await getApplication(ctxFor(db), app.id)).stage).toBe("interviewing");
    const evs = await db.select().from(events).where(eq(events.applicationId, app.id));
    const note = evs.find((e) => e.kind === "note");
    expect(note?.actor).toBe(BOARD_ACTOR);
    expect(note?.data).toMatchObject({ stage_before: "applied", stage_after: "interviewing" });
  });

  it("validates the stage and id", async () => {
    const { application: app } = await saveApplication(ctxFor(db), { company: "Stripe", title: "SWE" });
    const owner = deps({ user: { id: "u1", email: OWNER } });
    expect(await moveFromBoard(owner, app.id, "hired")).toMatchObject({ ok: false, error: "invalid_stage" });
    expect(await moveFromBoard(owner, app.id, 3)).toMatchObject({ ok: false, error: "invalid_stage" });
    expect(await moveFromBoard(owner, "'; drop table x;--", "offer")).toMatchObject({ ok: false, error: "invalid_id" });
    expect((await getApplication(ctxFor(db), app.id)).stage).toBe("applied");
  });

  it("can't touch another user's application, even when signed in as the owner", async () => {
    await seedUser(db, "u2", "other@x.com", "Other");
    const { application: theirs } = await saveApplication(ctxFor(db, "u2"), { company: "Acme", title: "SWE" });
    expect(await moveFromBoard(deps({ user: { id: "u1", email: OWNER } }), theirs.id, "offer")).toMatchObject({ ok: false, error: "not_found" });
    expect((await getApplication(ctxFor(db, "u2"), theirs.id)).stage).toBe("applied");
  });

  it("is a no-op when the stage is unchanged", async () => {
    const { application: app } = await saveApplication(ctxFor(db), { company: "Stripe", title: "SWE" });
    expect(await moveCard(ctxFor(db), app.id, "applied")).toEqual({ id: app.id, stage: "applied", changed: false });
  });
});

describe("getBoard", () => {
  it("groups non-archived applications by stage in pipeline order, with closed stages last", async () => {
    const ctx = ctxFor(db);
    await saveApplication(ctx, { company: "Stripe", title: "SWE", stage: "saved" });
    await saveApplication(ctx, { company: "Acme", title: "Backend Engineer" });
    await saveApplication(ctx, { company: "Old Co", title: "SWE", stage: "rejected" });
    await saveApplication(ctx, { company: "Hidden", title: "SWE", archived: true });
    const board = await getBoard(ctx);
    expect(board.columns.map((c) => c.stage)).toEqual([...BOARD_STAGES, ...CLOSED_STAGES]);
    expect(board.columns.filter((c) => c.closed).map((c) => c.stage)).toEqual(["rejected", "withdrawn"]);
    const counts = Object.fromEntries(board.columns.map((c) => [c.stage, c.count]));
    expect(counts).toMatchObject({ saved: 1, applied: 1, rejected: 1, withdrawn: 0 });
    expect(board.openCount).toBe(2);
    expect(board.closedCount).toBe(1);
    expect(board.columns.flatMap((c) => c.cards).some((k) => k.company === "Hidden")).toBe(false);
  });

  it("shows days since activity, the next due item and the recent timeline", async () => {
    const ctx = ctxFor(db);
    const { application: app } = await saveApplication({ ...ctx, now: () => daysAgo(10) }, { company: "Stripe", title: "SWE", jobUrl: "javascript:alert(1)" });
    const first = (await getBoard(ctx)).columns.find((c) => c.stage === "applied")!.cards[0]!;
    expect(first.daysSinceActivity).toBe(10);
    expect(first.next).toBeNull();
    expect(first.jobUrl).toBeNull();

    const interviewAt = new Date(NOW.getTime() + 2 * 86_400_000);
    await recordEvent(ctx, { applicationId: app.id, kind: "interview_scheduled", occurredAt: daysAgo(1), source: "agent", summary: "Onsite booked", data: { scheduled_at: interviewAt.toISOString() }, dedupeKey: "iv1" });
    await db.update(applications).set({ deadlineAt: new Date(NOW.getTime() + 5 * 86_400_000) }).where(eq(applications.id, app.id));
    await scheduleFollowUp(ctx, { applicationId: app.id, dueOn: "2026-12-10", kind: "thank_you" });
    const card = (await getBoard(ctx)).columns.find((c) => c.stage === "interviewing")!.cards[0]!;
    expect(card.daysSinceActivity).toBe(1);
    expect(card.next).toMatchObject({ kind: "interview", at: interviewAt.toISOString(), overdue: false });
    expect(card.timeline[0]).toMatchObject({ kind: "interview_scheduled", summary: "Onsite booked" });
    expect(card.timeline.map((e) => e.kind)).toContain("applied");
  });

  it("only shows the signed-in user's applications", async () => {
    await seedUser(db, "u2", "other@x.com", "Other");
    await saveApplication(ctxFor(db, "u2"), { company: "Acme", title: "SWE" });
    const board = await getBoard(ctxFor(db));
    expect(board.columns.every((c) => c.count === 0)).toBe(true);
  });

  it("renders only http(s) job links", () => {
    expect(safeHttpUrl("https://stripe.com/jobs/1")).toBe("https://stripe.com/jobs/1");
    expect(safeHttpUrl("javascript:alert(1)")).toBeNull();
    expect(safeHttpUrl("data:text/html,hi")).toBeNull();
    expect(safeHttpUrl("not a url")).toBeNull();
  });
});
