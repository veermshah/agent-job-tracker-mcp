import { getDb } from "@/db/client";
import { getEnv } from "@/env";
import { createGoogleGmail, type MailDeps } from "@/lib/gmail";

let cachedMail: MailDeps | null | undefined;

/** Gmail sync dependencies, or null when server-side sync is switched off. Only route handlers call this. */
export function getMailDeps(): MailDeps | null {
  if (cachedMail !== undefined) return cachedMail;
  const env = getEnv();
  if (!env.GMAIL_SYNC_ENABLED || !env.TOKEN_ENCRYPTION_KEY) return (cachedMail = null);
  const key = Buffer.from(env.TOKEN_ENCRYPTION_KEY, "base64");
  cachedMail = {
    gmail: createGoogleGmail(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET),
    keys: { [env.TOKEN_KEY_VERSION]: key },
    key,
    keyVersion: env.TOKEN_KEY_VERSION,
    publicBaseUrl: env.PUBLIC_BASE_URL,
  };
  return cachedMail;
}

export const getAppDb = () => getDb(getEnv().DATABASE_URL);
