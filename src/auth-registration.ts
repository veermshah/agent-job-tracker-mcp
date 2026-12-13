import type { BetterAuthPlugin } from "better-auth";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { Db } from "@/db/client";
import { oauthClient } from "@/db/schema";

/** Per server instance. Better Auth also limits /oauth2/register to 5/minute per IP in production. */
export const REGISTRATION_MAX_PER_WINDOW = 20;
export const REGISTRATION_WINDOW_MS = 10 * 60 * 1000;
/** Stored dynamic clients, not the seeded public client and not CIMD clients. */
export const DYNAMIC_CLIENT_CAP = 200;

export type RegistrationLimits = {
  maxPerWindow?: number;
  windowMs?: number;
  cap?: number;
};

function oauthError(status: number, error: string, error_description: string): Response {
  return Response.json({ error, error_description }, { status, headers: { "cache-control": "no-store" } });
}

function listAllowed(value: unknown, allowed: ReadonlySet<string>, required: boolean): Response | undefined {
  if (value === undefined) {
    return required ? oauthError(400, "invalid_redirect_uri", "redirect_uri is not allowed") : undefined;
  }
  if (!Array.isArray(value) || value.length === 0 || value.some((uri) => typeof uri !== "string" || !allowed.has(uri))) {
    return oauthError(400, "invalid_redirect_uri", "redirect_uri is not allowed");
  }
  return undefined;
}

function registrationSource(body: unknown, updating: boolean): Record<string, unknown> | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  if (!updating) return record;
  const update = record.update;
  return update && typeof update === "object" ? (update as Record<string, unknown>) : undefined;
}

async function dynamicClientCount(db: Db, publicClientId: string): Promise<number> {
  const rows = await db
    .select({ clientId: oauthClient.clientId })
    .from(oauthClient)
    .where(and(isNull(oauthClient.clientDiscoveryId), ne(oauthClient.clientId, publicClientId)));
  return rows.length;
}

/**
 * Blocks RFC 7591 registration and client updates whose redirect URIs are not on the exact allowlist.
 * Runs before the OAuth provider writes the client.
 */
export function registrationGuard(
  db: Db,
  allowedRedirectUris: readonly string[],
  publicClientId: string,
  limits: RegistrationLimits = {},
): BetterAuthPlugin {
  const allowed = new Set(allowedRedirectUris);
  const maxPerWindow = limits.maxPerWindow ?? REGISTRATION_MAX_PER_WINDOW;
  const windowMs = limits.windowMs ?? REGISTRATION_WINDOW_MS;
  const cap = limits.cap ?? DYNAMIC_CLIENT_CAP;
  const hits: number[] = [];
  const allowAttempt = () => {
    const now = Date.now();
    const cutoff = now - windowMs;
    while (hits.length > 0 && hits[0]! <= cutoff) hits.shift();
    if (hits.length >= maxPerWindow) return false;
    hits.push(now);
    return true;
  };

  return {
    id: "dcr-redirect-allowlist",
    onRequest: async (request) => {
      if (request.method !== "POST") return;
      const path = new URL(request.url).pathname.replace(/\/+$/, "");
      const registering = path.endsWith("/oauth2/register");
      const updating = path.endsWith("/oauth2/update-client");
      if (!registering && !updating) return;
      if (registering && !allowAttempt()) {
        return { response: oauthError(429, "too_many_requests", "registration rate limit exceeded") };
      }
      let body: unknown;
      try {
        body = await request.clone().json();
      } catch {
        return registering ? { response: oauthError(400, "invalid_redirect_uri", "redirect_uri is not allowed") } : undefined;
      }
      const source = registrationSource(body, updating);
      const redirectError = listAllowed(source?.redirect_uris, allowed, registering);
      if (redirectError) return { response: redirectError };
      const logoutError = listAllowed(source?.post_logout_redirect_uris, allowed, false);
      if (logoutError) return { response: logoutError };
      if (registering && (await dynamicClientCount(db, publicClientId)) >= cap) {
        return { response: oauthError(429, "too_many_requests", "dynamic client limit reached") };
      }
      return undefined;
    },
  };
}

/** A stored dynamic client may skip the consent denial only when every redirect URI is still allowlisted. */
export async function dynamicClientMayConsent(db: Db, clientId: string, allowedRedirectUris: readonly string[]): Promise<boolean> {
  const [row] = await db
    .select({ redirectUris: oauthClient.redirectUris, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId));
  if (!row || row.disabled) return false;
  const allowed = new Set(allowedRedirectUris);
  return row.redirectUris.length > 0 && row.redirectUris.every((uri) => allowed.has(uri));
}
