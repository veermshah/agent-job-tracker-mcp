import type { Db } from "@/db/client";
import seed from "../../poller/seed/registry.json";
import type { RegistryFile } from "../../poller/src/registry";
import { runPoll } from "../../poller/src/run";
import { secretMatches } from "./cron";

/** Two minutes of board polling per run keeps 96 runs a day inside Hobby function limits; list sync, claim linking and auto-leads follow it. */
export const CRON_POLL_BUDGET_MS = 120_000;

/**
 * GET /api/cron/poll: the Vercel schedule (every 15 minutes) that finds new postings and logs fresh US roles as
 * leads. Boards are polled stalest first within the budget, so consecutive runs cover the whole registry.
 * POLLER_CRON=off pauses it without a deploy-time change to the schedule.
 */
export async function pollCronResponse(db: Db, secret: string, req: Request, env: Record<string, string | undefined>, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (!secretMatches(req.headers.get("authorization"), secret)) return new Response("unauthorized", { status: 401 });
  if (env.POLLER_CRON === "off") return Response.json({ skipped: "poller cron is off" });
  const budgetMs = Math.min(Number(env.POLL_CRON_BUDGET_MS) || CRON_POLL_BUDGET_MS, 240_000);
  const { summary } = await runPoll({ seed: seed as RegistryFile, env, db, fetchImpl, budgetMs });
  return Response.json(summary);
}
