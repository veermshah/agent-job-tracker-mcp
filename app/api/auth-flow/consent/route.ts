import { consentRedirect } from "@/auth-flow";
import { getDb } from "@/db/client";
import { getEnv } from "@/env";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";
export const GET = (req: Request) => {
  const env = getEnv();
  return consentRedirect(getAuth(), req, env.ALLOWED_CLIENT_HOSTS, { db: getDb(env.DATABASE_URL), allowedRedirectUris: env.ALLOWED_REDIRECT_URIS });
};
