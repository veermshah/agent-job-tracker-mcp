import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { jwt } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import { registrationGuard, type RegistrationLimits } from "@/auth-registration";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import { oauthClient, oauthClientResource, oauthResource } from "@/db/schema";

export type AuthEnv = {
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ALLOWED_EMAILS: string[];
  OPEN_SIGNUP?: boolean;
  ALLOWED_CLIENT_HOSTS?: string[];
  /** Exact redirect URIs accepted by dynamic client registration. Unset uses the built-in default. */
  ALLOWED_REDIRECT_URIS?: string[];
  /** Extra redirect URIs for the pre-registered public PKCE client, beyond the localhost callbacks. */
  PUBLIC_CLIENT_REDIRECT_URIS?: string[];
};

/** CIMD hosts accepted when ALLOWED_CLIENT_HOSTS is unset: Claude only. Add other assistants' hosts in env. */
export const DEFAULT_CLIENT_HOSTS = ["claude.ai", "claude.com"];

/** Pre-registered public PKCE client. Fallback when a connector cannot use CIMD. No client secret. */
export const PUBLIC_OAUTH_CLIENT_ID = "job-tracker-public";

/** Local callbacks for the public client (CLI tools, scripts). PUBLIC_CLIENT_REDIRECT_URIS adds more. */
export const PUBLIC_OAUTH_REDIRECT_URIS = ["http://localhost:8787/callback", "http://127.0.0.1:8787/callback"];

export function publicClientRedirectUris(extra: readonly string[] = []): string[] {
  return [...new Set([...PUBLIC_OAUTH_REDIRECT_URIS, ...extra])];
}

/** Claude's client metadata document registers this callback. */
export const CLAUDE_REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";

/**
 * Exact URIs accepted by dynamic client registration when ALLOWED_REDIRECT_URIS is unset.
 * Setting ALLOWED_REDIRECT_URIS replaces this list (add another assistant's OAuth callback there).
 */
export const DEFAULT_ALLOWED_REDIRECT_URIS = [CLAUDE_REDIRECT_URI, ...PUBLIC_OAUTH_REDIRECT_URIS];

export function isAllowedEmail(email: string | null | undefined, allowed: string | string[]): boolean {
  const list = (Array.isArray(allowed) ? allowed : [allowed]).map((a) => a.trim().toLowerCase());
  return !!email && list.includes(email.trim().toLowerCase());
}

/**
 * CIMD clients must be https on an allowlisted host (by default claude.ai and claude.com; see ALLOWED_CLIENT_HOSTS).
 * The one pre-registered public client id is also accepted. Any other host or client id is rejected.
 */
export function isAllowedClient(clientIdUrl: string, hosts: string[] = DEFAULT_CLIENT_HOSTS): boolean {
  if (clientIdUrl === PUBLIC_OAUTH_CLIENT_ID) return true;
  try {
    const u = new URL(clientIdUrl);
    return u.protocol === "https:" && hosts.includes(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Idempotent seed of the public PKCE client and its link to the MCP resource. */
export async function ensurePublicPkceClient(db: Db, resource: string, extraRedirectUris: readonly string[] = []): Promise<void> {
  const now = new Date();
  const redirectUris = publicClientRedirectUris(extraRedirectUris);
  await db
    .insert(oauthResource)
    .values({ id: "ors_job_tracker_mcp", identifier: resource, name: "job-tracker-mcp", createdAt: now, updatedAt: now })
    .onConflictDoNothing({ target: oauthResource.identifier });
  await db
    .insert(oauthClient)
    .values({
      id: "ocl_job_tracker_public",
      clientId: PUBLIC_OAUTH_CLIENT_ID,
      name: "Public PKCE client",
      redirectUris,
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      applicationType: "native",
      requirePKCE: true,
      disabled: false,
      skipConsent: false,
      scopes: ["openid", "profile", "email", "offline_access"],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: oauthClient.clientId,
      set: {
        redirectUris,
        tokenEndpointAuthMethod: "none",
        grantTypes: ["authorization_code", "refresh_token"],
        responseTypes: ["code"],
        applicationType: "native",
        requirePKCE: true,
        disabled: false,
        updatedAt: now,
      },
    });
  const [linked] = await db.select({ id: oauthClientResource.id }).from(oauthClientResource).where(eq(oauthClientResource.clientId, PUBLIC_OAUTH_CLIENT_ID));
  if (!linked) {
    await db.insert(oauthClientResource).values({ id: "ocr_job_tracker_public", clientId: PUBLIC_OAUTH_CLIENT_ID, resourceId: resource }).onConflictDoNothing();
  }
}

/** Database hook: unless sign-up is open, no account outside the allowlist can ever be created. */
export async function rejectOtherUsers(user: { email?: string | null }, allowed: string | string[], openSignup = false): Promise<void> {
  if (!openSignup && !isAllowedEmail(user.email, allowed)) throw new Error("sign-up is restricted");
}

export function mcpResource(baseUrl: string) {
  return `${baseUrl.replace(/\/$/, "")}/api/mcp`;
}

export function createAuth(
  db: Db,
  env: AuthEnv,
  options: { fetchClientMetadataResource?: ClientMetadataResourceFetch; registrationLimits?: RegistrationLimits } = {},
) {
  const allowedRedirectUris = env.ALLOWED_REDIRECT_URIS ?? DEFAULT_ALLOWED_REDIRECT_URIS;
  return betterAuth({
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: false },
    socialProviders: {
      google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, prompt: "select_account" },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            await rejectOtherUsers(user, env.ALLOWED_EMAILS, env.OPEN_SIGNUP);
            return { data: user };
          },
        },
      },
    },
    // The MCP access token is issued at /oauth2/token; Better Auth's legacy /token endpoint is not needed.
    disabledPaths: ["/token"],
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      registrationGuard(db, allowedRedirectUris, PUBLIC_OAUTH_CLIENT_ID, options.registrationLimits),
      mcp({
        loginPage: "/api/auth-flow/login",
        consentPage: "/api/auth-flow/consent",
        resource: mcpResource(env.BETTER_AUTH_URL),
        cachedTrustedClients: new Set([PUBLIC_OAUTH_CLIENT_ID]),
        // Assistants without CIMD use the RFC 7591 endpoint and may register a public client (token_endpoint_auth_method "none").
        // registrationGuard rejects any redirect URI outside ALLOWED_REDIRECT_URIS.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
      }),
      cimd({
        fetchClientMetadataResource: options.fetchClientMetadataResource ?? fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
        isMetadataDocumentUrlAllowed: (url) => isAllowedClient(url, env.ALLOWED_CLIENT_HOSTS ?? DEFAULT_CLIENT_HOSTS),
      }),
      {
        id: "public-pkce-client",
        init: () => ensurePublicPkceClient(db, mcpResource(env.BETTER_AUTH_URL), env.PUBLIC_CLIENT_REDIRECT_URIS),
      },
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
