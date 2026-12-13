import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CLAUDE_REDIRECT_URI, createAuth, DEFAULT_ALLOWED_REDIRECT_URIS, isAllowedClient, isAllowedEmail, PUBLIC_OAUTH_CLIENT_ID, rejectOtherUsers } from "@/auth";
import { dynamicClientMayConsent } from "@/auth-registration";
import { oauthClient } from "@/db/schema";
import { eq } from "drizzle-orm";
import { mcpRouteHandler } from "@/mcp/route";
import { createTestDb } from "../helpers/db";

const RESOURCE = "https://jobs.example.com/api/mcp";
const authEnv = {
  BETTER_AUTH_SECRET: "s".repeat(40),
  BETTER_AUTH_URL: "https://jobs.example.com",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "gs",
  ALLOWED_EMAILS: ["owner@example.com"],
};

describe("allowlists", () => {
  it("accepts only the owner's email, case-insensitively", () => {
    expect(isAllowedEmail("owner@example.com", authEnv.ALLOWED_EMAILS)).toBe(true);
    expect(isAllowedEmail("Owner@Example.com", authEnv.ALLOWED_EMAILS)).toBe(true);
    expect(isAllowedEmail("someone@example.org", authEnv.ALLOWED_EMAILS)).toBe(false);
    expect(isAllowedEmail("", authEnv.ALLOWED_EMAILS)).toBe(false);
  });

  it("supports extra client hosts when configured", () => {
    expect(isAllowedClient("https://chatgpt.com/oauth/meta.json")).toBe(false);
    expect(isAllowedClient("https://chatgpt.com/oauth/meta.json", ["claude.ai", "chatgpt.com"])).toBe(true);
  });

  it("lets anyone sign up only when OPEN_SIGNUP is on", async () => {
    await expect(rejectOtherUsers({ email: "new@user.com" }, ["owner@example.com"], true)).resolves.toBeUndefined();
  });

  it("accepts Claude metadata hosts by default, other hosts only when configured, and rejects a random host", () => {
    expect(isAllowedClient("https://claude.ai/oauth/mcp-oauth-client-metadata")).toBe(true);
    expect(isAllowedClient("https://claude.com/oauth/metadata.json")).toBe(true);
    expect(isAllowedClient("https://cursor.com/oauth/mcp-client.json")).toBe(false);
    expect(isAllowedClient("https://cursor.com/oauth/mcp-client.json", ["claude.ai", "cursor.com"])).toBe(true);
    expect(isAllowedClient("https://evil.example/oauth/client.json")).toBe(false);
    expect(isAllowedClient("https://cursor.com.evil.example/oauth/mcp-client.json")).toBe(false);
    expect(isAllowedClient("https://notcursor.com/oauth/mcp-client.json")).toBe(false);
    expect(isAllowedClient("https://evil.example/claude.ai")).toBe(false);
    expect(isAllowedClient("https://claude.ai.evil.example/x")).toBe(false);
    expect(isAllowedClient("http://claude.ai/x")).toBe(false);
    expect(isAllowedClient("http://cursor.com/oauth/mcp-client.json")).toBe(false);
    expect(isAllowedClient("not a url")).toBe(false);
    expect(isAllowedClient(PUBLIC_OAUTH_CLIENT_ID)).toBe(true);
    expect(isAllowedClient(PUBLIC_OAUTH_CLIENT_ID, ["claude.ai"])).toBe(true);
    expect(isAllowedClient("https://cursor.com/oauth/mcp-client.json", ["claude.ai", "claude.com"])).toBe(false);
  });

  it("refuses to create any user other than the owner", async () => {
    await expect(rejectOtherUsers({ email: "intruder@example.org" }, authEnv.ALLOWED_EMAILS)).rejects.toThrow();
    await expect(rejectOtherUsers({ email: "owner@example.com" }, authEnv.ALLOWED_EMAILS)).resolves.toBeUndefined();
  });
});

describe("MCP route protection", () => {
  it("returns 401 with a WWW-Authenticate challenge without a token", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const handler = mcpRouteHandler(auth, { db, allowedEmails: authEnv.ALLOWED_EMAILS, openSignup: false, resource: RESOURCE, buildDeps: () => { throw new Error("must not build deps"); } });
    const res = await handler(new Request(RESOURCE, { method: "POST", body: "{}", headers: { "content-type": "application/json" } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toMatch(/Bearer/i);
  });

  it("returns 401 for a garbage token", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const handler = mcpRouteHandler(auth, { db, allowedEmails: authEnv.ALLOWED_EMAILS, openSignup: false, resource: RESOURCE, buildDeps: () => { throw new Error("must not build deps"); } });
    const res = await handler(new Request(RESOURCE, { method: "POST", body: "{}", headers: { "content-type": "application/json", authorization: "Bearer nope" } }));
    expect(res.status).toBe(401);
  });
});

describe("OAuth discovery", () => {
  it("serves protected-resource metadata at the path the 401 challenge points to", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const handler = mcpRouteHandler(auth, { db, allowedEmails: authEnv.ALLOWED_EMAILS, openSignup: false, resource: RESOURCE, buildDeps: () => { throw new Error("no"); } });
    const challenge = (await handler(new Request(RESOURCE, { method: "POST", body: "{}" }))).headers.get("www-authenticate") ?? "";
    const metaUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
    expect(metaUrl).toBe("https://jobs.example.com/.well-known/oauth-protected-resource/api/mcp");
    const res = await auth.handler(new Request(metaUrl!));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { resource: string; authorization_servers: string[] };
    expect(body.resource).toBe(RESOURCE);
    expect(body.authorization_servers).toEqual(["https://jobs.example.com/api/auth"]);
  });

  it("advertises registration_endpoint on both authorization-server metadata URLs", async () => {
    const auth = createAuth(await createTestDb(), authEnv);
    const urls = [
      "https://jobs.example.com/.well-known/oauth-authorization-server/api/auth",
      "https://jobs.example.com/api/auth/.well-known/oauth-authorization-server",
    ];
    for (const url of urls) {
      const res = await auth.handler(new Request(url));
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.client_id_metadata_document_supported).toBe(true);
      expect(body.registration_endpoint).toBe("https://jobs.example.com/api/auth/oauth2/register");
      expect(body.code_challenge_methods_supported).toContain("S256");
      const methods = body.token_endpoint_auth_methods_supported as string[];
      expect(methods).toContain("none");
      expect(methods).toContain("client_secret_basic");
    }
  });
});

describe("consent", () => {
  it("approves claude.ai and the public client, a configured host on request, and denies any other client", async () => {
    const { consentRedirect } = await import("@/auth-flow");
    const seen: boolean[] = [];
    const fake = { api: { oauth2Consent: async ({ body }: { body: { accept: boolean } }) => { seen.push(body.accept); return Response.json({ url: "https://claude.ai/api/mcp/auth_callback?code=x" }); } } };
    const ok = await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fclaude.ai%2Foauth%2Fmeta&sig=abc"));
    await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fcursor.com%2Foauth%2Fmcp-client.json&sig=abc"));
    await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fcursor.com%2Foauth%2Fmcp-client.json&sig=abc"), ["claude.ai", "cursor.com"]);
    await consentRedirect(fake as never, new Request(`https://x/api/auth-flow/consent?client_id=${PUBLIC_OAUTH_CLIENT_ID}&sig=abc`));
    await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=https%3A%2F%2Fevil.example%2Fmeta&sig=abc"));
    expect(seen).toEqual([true, false, true, true, false]);
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toContain("claude.ai");
  });
});

const AGENT_CLIENT = "https://agent.example.com/oauth/mcp-client.json";
const AGENT_REDIRECT = "https://agent.example.com/oauth/callback";
const LOCAL_REDIRECT = "http://127.0.0.1:8787/callback";

function authorizeUrl(clientId: string, redirect = AGENT_REDIRECT) {
  const challenge = createHash("sha256").update("verifier-verifier-verifier-verifier").digest("base64url");
  const url = new URL("https://jobs.example.com/api/auth/oauth2/authorize");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirect);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", "s");
  url.searchParams.set("scope", "openid");
  url.searchParams.set("resource", RESOURCE);
  return url;
}

describe("OAuth client acceptance", () => {
  it("rejects a random metadata host before fetching it, and accepts a configured host", async () => {
    const db = await createTestDb();
    const fetched: string[] = [];
    const auth = createAuth(db, { ...authEnv, ALLOWED_CLIENT_HOSTS: ["claude.ai", "claude.com", "agent.example.com"] }, {
      fetchClientMetadataResource: async (input) => {
        const url = String(input);
        fetched.push(url);
        const body = JSON.stringify({
          client_id: url,
          client_name: "Example Agent",
          redirect_uris: [AGENT_REDIRECT, LOCAL_REDIRECT],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        });
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const denied = await auth.handler(new Request(authorizeUrl("https://evil.example/oauth/client.json", "https://evil.example/callback")));
    const deniedBody = (await denied.json()) as { error?: string; error_description?: string };
    expect(denied.status).toBe(400);
    expect(deniedBody.error).toBe("invalid_client");
    expect(deniedBody.error_description).toMatch(/fetch policy/);
    expect(fetched).toEqual([]);

    const allowed = await auth.handler(new Request(authorizeUrl(AGENT_CLIENT)));
    expect(fetched).toEqual([AGENT_CLIENT]);
    expect(allowed.status).toBe(302);
    expect(allowed.headers.get("location") ?? "").toContain("/api/auth-flow/login");
  });

  it("accepts the pre-registered public PKCE client without a metadata fetch", async () => {
    const db = await createTestDb();
    const fetched: string[] = [];
    const auth = createAuth(db, authEnv, {
      fetchClientMetadataResource: async () => {
        fetched.push("called");
        return new Response("no", { status: 500 });
      },
    });
    const res = await auth.handler(new Request(authorizeUrl(PUBLIC_OAUTH_CLIENT_ID, LOCAL_REDIRECT)));
    expect(fetched).toEqual([]);
    expect(res.status).toBe(302);
    expect(res.headers.get("location") ?? "").toContain("/api/auth-flow/login");
    const [row] = await db.select().from(oauthClient).where(eq(oauthClient.clientId, PUBLIC_OAUTH_CLIENT_ID));
    expect(row?.tokenEndpointAuthMethod).toBe("none");
    expect(row?.requirePKCE).toBe(true);
    expect(row?.redirectUris).toContain(LOCAL_REDIRECT);
    expect(row?.redirectUris).not.toContain(AGENT_REDIRECT);

    const extra = createAuth(await createTestDb(), { ...authEnv, PUBLIC_CLIENT_REDIRECT_URIS: [AGENT_REDIRECT] });
    expect((await extra.handler(new Request(authorizeUrl(PUBLIC_OAUTH_CLIENT_ID)))).status).toBe(302);
  });
});

const REGISTER = "https://jobs.example.com/api/auth/oauth2/register";

function registrationRequest(redirectUris: string[], tokenEndpointAuthMethod: string, extra: Record<string, unknown> = {}) {
  return new Request(REGISTER, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "connector",
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: tokenEndpointAuthMethod,
      ...extra,
    }),
  });
}

describe("dynamic client registration", () => {
  it("registers an allowlisted public PKCE client and a confidential client", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);

    const pub = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none"));
    expect(pub.status).toBe(201);
    const publicBody = (await pub.json()) as { client_id?: string; client_secret?: string; token_endpoint_auth_method?: string; redirect_uris?: string[] };
    expect(publicBody.client_id).toEqual(expect.any(String));
    expect(publicBody.client_secret).toBeUndefined();
    expect(publicBody.token_endpoint_auth_method).toBe("none");
    expect(publicBody.redirect_uris).toEqual([CLAUDE_REDIRECT_URI]);

    const confidential = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI], "client_secret_post"));
    expect(confidential.status).toBe(201);
    const confidentialBody = (await confidential.json()) as { client_id?: string; client_secret?: string; token_endpoint_auth_method?: string };
    expect(confidentialBody.client_id).toEqual(expect.any(String));
    expect(typeof confidentialBody.client_secret).toBe("string");
    expect(confidentialBody.client_secret!.length).toBeGreaterThan(0);
    expect(confidentialBody.token_endpoint_auth_method).toBe("client_secret_post");

    const authorized = await auth.handler(new Request(authorizeUrl(publicBody.client_id!, CLAUDE_REDIRECT_URI)));
    expect(authorized.status).toBe(302);
    expect(authorized.headers.get("location") ?? "").toContain("/api/auth-flow/login");
    const confidentialAuthorized = await auth.handler(new Request(authorizeUrl(confidentialBody.client_id!, CLAUDE_REDIRECT_URI)));
    expect(confidentialAuthorized.status).toBe(302);
    expect(confidentialAuthorized.headers.get("location") ?? "").toContain("/api/auth-flow/login");

    expect(await dynamicClientMayConsent(db, publicBody.client_id!, DEFAULT_ALLOWED_REDIRECT_URIS)).toBe(true);
  });

  it("rejects a redirect URI that is not on the allowlist and stores nothing", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const res = await auth.handler(registrationRequest(["https://evil.example/callback"], "none"));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: string; error_description?: string };
    expect(body.error).toBe("invalid_redirect_uri");
    expect(body.error_description ?? "").not.toContain("evil.example");
    const after = await db.select({ clientId: oauthClient.clientId }).from(oauthClient);
    expect(after.map((row) => row.clientId)).toEqual([PUBLIC_OAUTH_CLIENT_ID]);

    const mixed = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI, "https://evil.example/callback"], "client_secret_basic"));
    expect(mixed.status).toBe(400);
    expect(((await mixed.json()) as { error?: string }).error).toBe("invalid_redirect_uri");
    const still = await db.select({ clientId: oauthClient.clientId }).from(oauthClient);
    expect(still.map((row) => row.clientId)).toEqual([PUBLIC_OAUTH_CLIENT_ID]);
  });

  it("rejects a post-logout redirect that is not allowlisted", async () => {
    const auth = createAuth(await createTestDb(), authEnv);
    const res = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none", { post_logout_redirect_uris: ["https://evil.example/logout"] }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toBe("invalid_redirect_uri");
  });

  it("uses ALLOWED_REDIRECT_URIS when it is set", async () => {
    const auth = createAuth(await createTestDb(), { ...authEnv, ALLOWED_REDIRECT_URIS: [AGENT_REDIRECT] });
    const denied = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none"));
    expect(denied.status).toBe(400);
    const allowed = await auth.handler(registrationRequest([AGENT_REDIRECT], "none"));
    expect(allowed.status).toBe(201);
  });

  it("rate-limits registration attempts and caps stored dynamic clients", async () => {
    const limited = createAuth(await createTestDb(), authEnv, { registrationLimits: { maxPerWindow: 1, windowMs: 60_000, cap: 10 } });
    expect((await limited.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none"))).status).toBe(201);
    const again = await limited.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none"));
    expect(again.status).toBe(429);
    expect(((await again.json()) as { error_description?: string }).error_description).toBe("registration rate limit exceeded");

    const capped = createAuth(await createTestDb(), authEnv, { registrationLimits: { maxPerWindow: 10, windowMs: 60_000, cap: 1 } });
    expect((await capped.handler(registrationRequest([CLAUDE_REDIRECT_URI], "client_secret_basic"))).status).toBe(201);
    const overflow = await capped.handler(registrationRequest([CLAUDE_REDIRECT_URI], "client_secret_basic"));
    expect(overflow.status).toBe(429);
    expect(((await overflow.json()) as { error_description?: string }).error_description).toBe("dynamic client limit reached");
  });

  it("approves consent for a dynamic client and denies one whose stored redirect is foreign", async () => {
    const db = await createTestDb();
    const auth = createAuth(db, authEnv);
    const reg = await auth.handler(registrationRequest([CLAUDE_REDIRECT_URI], "none"));
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    await db.insert(oauthClient).values({
      id: "ocl_foreign",
      clientId: "foreign-client",
      redirectUris: ["https://evil.example/callback"],
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const { consentRedirect } = await import("@/auth-flow");
    const seen: boolean[] = [];
    const fake = { api: { oauth2Consent: async ({ body }: { body: { accept: boolean } }) => { seen.push(body.accept); return Response.json({ url: "https://claude.ai/api/mcp/auth_callback?code=x" }); } } };
    const registration = { db, allowedRedirectUris: DEFAULT_ALLOWED_REDIRECT_URIS };
    const ok = await consentRedirect(fake as never, new Request(`https://x/api/auth-flow/consent?client_id=${clientId}&sig=abc`), undefined, registration);
    await consentRedirect(fake as never, new Request("https://x/api/auth-flow/consent?client_id=foreign-client&sig=abc"), undefined, registration);
    expect(seen).toEqual([true, false]);
    expect(ok.status).toBe(302);
    expect(await dynamicClientMayConsent(db, "foreign-client", DEFAULT_ALLOWED_REDIRECT_URIS)).toBe(false);
  });
});
