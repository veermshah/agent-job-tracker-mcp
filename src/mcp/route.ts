import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Auth } from "@/auth";
import { isAllowedEmail } from "@/auth";
import type { Db } from "@/db/client";
import { KEY_PREFIX, verifyApiKey } from "@/lib/apikeys";
import { log } from "@/lib/log";
import { createMcpServer, type ToolDeps } from "./server";

type Options = {
  db: Db;
  allowedEmails: string[];
  openSignup: boolean;
  resource: string;
  buildDeps: (userId: string, access: { actor: string; readOnly: boolean }) => ToolDeps;
};

const forbidden = () => Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "forbidden" }, id: null }, { status: 403 });

function handlerFor(deps: ToolDeps) {
  return createMcpHandler(() => createMcpServer(deps));
}

/** Serves one MCP request and logs its JSON-RPC method, status, whether it streamed, and latency. */
async function serve(request: Request, deps: ToolDeps): Promise<Response> {
  const started = Date.now();
  const rpc = await request
    .clone()
    .json()
    .then((b: { method?: string; params?: { name?: string } }) => ({ method: b?.method, tool: b?.params?.name }))
    .catch(() => ({ method: undefined, tool: undefined }));
  const res = await handlerFor(deps).fetch(request);
  log.info("mcp_request", {
    method: rpc.method,
    tool: rpc.method === "tools/call" ? rpc.tool : undefined,
    status: res.status,
    sse: res.headers.get("content-type")?.includes("event-stream") ?? false,
    ms: Date.now() - started,
  });
  return res;
}

/**
 * POST /api/mcp. Two ways in:
 * - OAuth 2.1 access token (Claude, ChatGPT, Gemini, Grok Build, Muse Code): verified by Better Auth.
 * - Personal access token "jtk_..." (Grok API, Muse, scripts): SHA-256 hash lookup.
 * Every request resolves to one user, and every tool is scoped to that user's rows.
 */
export function mcpRouteHandler(auth: Auth, opts: Options) {
  const oauth = requireMcpAuth(
    auth,
    async (request, claims) => {
      const ctx = await auth.$context;
      const user = claims.sub ? await ctx.internalAdapter.findUserById(String(claims.sub)) : null;
      if (!user || (!opts.openSignup && !isAllowedEmail(user.email, opts.allowedEmails))) {
        log.error("mcp_forbidden_user");
        return forbidden();
      }
      const client = typeof claims.azp === "string" ? claims.azp : typeof claims.client_id === "string" ? claims.client_id : "oauth";
      const actor = (() => {
        try {
          return new URL(client).hostname;
        } catch {
          return client.slice(0, 60);
        }
      })();
      return serve(request, opts.buildDeps(user.id, { actor, readOnly: false }));
    },
    { resource: opts.resource },
  );
  return async (request: Request): Promise<Response> => {
    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    if (bearer.startsWith(KEY_PREFIX)) {
      const key = await verifyApiKey(opts.db, bearer);
      if (!key) return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "invalid api key" }, id: null }, { status: 401 });
      return serve(request, opts.buildDeps(key.userId, { actor: `key:${key.name}`, readOnly: key.scope === "read" }));
    }
    return oauth(request);
  };
}
