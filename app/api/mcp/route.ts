import { getAppDb, getMailDeps } from "@/deps";
import { getEnv } from "@/env";
import { normalizeCaps } from "@/lib/claims";
import { mcpRouteHandler } from "@/mcp/route";
import { getAuth, getMcpResource } from "@/server-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

let handler: ((req: Request) => Promise<Response>) | undefined;

function get() {
  const env = getEnv();
  handler ??= mcpRouteHandler(getAuth(), {
    db: getAppDb(),
    allowedEmails: env.ALLOWED_EMAILS,
    openSignup: env.OPEN_SIGNUP,
    resource: getMcpResource(),
    buildDeps: (userId, access) => ({
      db: getAppDb(),
      userId,
      now: () => new Date(),
      mail: getMailDeps(),
      actor: access.actor,
      readOnly: access.readOnly,
      claimStaleMs: env.JOB_CLAIM_STALE_HOURS * 3_600_000,
      payBarUsd: env.PAY_BAR_USD,
      companyCaps: normalizeCaps(env.COMPANY_CAPS ?? {}),
      publicBaseUrl: env.PUBLIC_BASE_URL,
      resumeLinkSecret: env.BETTER_AUTH_SECRET,
    }),
  });
  return handler;
}

export const POST = (req: Request) => get()(req);
export const GET = (req: Request) => get()(req);
export const DELETE = (req: Request) => get()(req);
