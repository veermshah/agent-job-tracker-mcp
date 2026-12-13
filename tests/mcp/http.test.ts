import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "@/auth";
import type { Db } from "@/db/client";
import { createApiKey } from "@/lib/apikeys";
import { mcpRouteHandler } from "@/mcp/route";
import { createMcpServer } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { NOW, seedUser } from "../helpers/fixtures";

const RESOURCE = "https://jobs.example.com/api/mcp";
const authEnv = { BETTER_AUTH_SECRET: "s".repeat(40), BETTER_AUTH_URL: "https://jobs.example.com", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "gs", ALLOWED_EMAILS: ["owner@example.com"] };

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});
afterEach(() => vi.restoreAllMocks());

describe("MCP over HTTP", () => {
  it("does not advertise listChanged (so clients never hold a listen stream open on serverless)", () => {
    const caps = createMcpServer({ db, userId: "u1", now: () => NOW, mail: null }).server.getCapabilities();
    expect(caps.tools?.listChanged).toBe(false);
    expect(caps.prompts?.listChanged).toBe(false);
  });

  it("serves a full client session through the route, every response finishes, and each request is logged", async () => {
    const logs: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void logs.push(JSON.parse(line)));
    const handler = mcpRouteHandler(createAuth(db, authEnv), {
      db,
      allowedEmails: authEnv.ALLOWED_EMAILS,
      openSignup: false,
      resource: RESOURCE,
      buildDeps: (userId, access) => ({ db, userId, now: () => NOW, mail: null, ...access }),
    });
    const { key } = await createApiKey(db, "u1", "test", "read");
    const open: Promise<unknown>[] = [];
    const fetchLike = async (url: string | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${key}`);
      const res = await handler(new Request(url, { ...init, headers }));
      // Every body must reach EOF on its own: a body that never ends is a function stuck until maxDuration.
      const [a, b] = res.body ? res.body.tee() : [null, null];
      if (a) open.push(new Response(a).arrayBuffer());
      return new Response(b, { status: res.status, headers: res.headers });
    };
    const client = new Client({ name: "t", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { fetch: fetchLike }));
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(false);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    const res = await client.callTool({ name: "list_jobs", arguments: {} });
    expect(res.isError).toBeFalsy();
    await client.close();
    const finished = await Promise.race([Promise.all(open).then(() => true), new Promise((r) => setTimeout(() => r(false), 5000))]);
    expect(finished).toBe(true);

    const requests = logs.filter((l) => l.event === "mcp_request");
    expect(requests.map((l) => l.method)).toEqual(expect.arrayContaining(["initialize", "tools/list", "tools/call"]));
    expect(requests.find((l) => l.method === "tools/call")?.tool).toBe("list_jobs");
    for (const l of requests) expect(typeof l.ms).toBe("number");
  });
});
