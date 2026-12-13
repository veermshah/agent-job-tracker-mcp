import { isAllowedClient, type Auth } from "@/auth";
import { dynamicClientMayConsent } from "@/auth-registration";
import type { Db } from "@/db/client";

/** Turns a Better Auth `{ url }` JSON response into a 302, keeping its Set-Cookie headers. */
async function toRedirect(res: Response): Promise<Response> {
  const body = (await res.clone().json().catch(() => ({}))) as { url?: string; redirect_uri?: string };
  const location = body.url ?? body.redirect_uri ?? res.headers.get("location");
  if (!location) return new Response("authorization failed", { status: 400 });
  const out = new Response(null, { status: 302, headers: { location } });
  for (const c of res.headers.getSetCookie()) out.headers.append("set-cookie", c);
  return out;
}

const signedQuery = (req: Request) => new URL(req.url).search.replace(/^\?/, "");

/** Login "page" with no HTML: starts Google sign-in carrying the signed authorization request. */
export async function loginRedirect(auth: Auth, req: Request): Promise<Response> {
  const oauth_query = signedQuery(req);
  if (!oauth_query) return new Response("missing authorization request", { status: 400 });
  const res = await auth.api.signInSocial({
    body: { provider: "google", oauth_query } as never,
    headers: req.headers,
    asResponse: true,
  });
  return toRedirect(res);
}

/** Consent "page" with no HTML: auto-approves allowlisted CIMD hosts, the public PKCE client, and dynamic clients whose redirects are still allowlisted. */
export async function consentRedirect(
  auth: Auth,
  req: Request,
  clientHosts?: string[],
  registration?: { db: Db; allowedRedirectUris: readonly string[] },
): Promise<Response> {
  const oauth_query = signedQuery(req);
  const clientId = new URLSearchParams(oauth_query).get("client_id") ?? "";
  let accept = isAllowedClient(clientId, clientHosts);
  if (!accept && registration && clientId.length > 0 && !clientId.includes("://")) {
    accept = await dynamicClientMayConsent(registration.db, clientId, registration.allowedRedirectUris);
  }
  const res = await auth.api.oauth2Consent({
    body: { accept, oauth_query } as never,
    headers: req.headers,
    asResponse: true,
  });
  return toRedirect(res);
}

/** Where the board's Google sign-in returns to. Fixed, never taken from the request, so it can't be an open redirect. */
export const BOARD_PATH = "/board";

/** Starts the same Google sign-in for the owner-only /board page. No oauth_query, so the MCP authorize flow is untouched. */
export async function boardLoginRedirect(auth: Auth, req: Request): Promise<Response> {
  const res = await auth.api.signInSocial({
    body: { provider: "google", callbackURL: BOARD_PATH, errorCallbackURL: BOARD_PATH },
    headers: req.headers,
    asResponse: true,
  });
  return toRedirect(res);
}
