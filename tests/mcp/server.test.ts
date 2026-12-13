import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { beforeEach, describe, expect, it } from "vitest";
import { createAuth } from "@/auth";
import type { Db } from "@/db/client";
import { createApiKey, revokeApiKey } from "@/lib/apikeys";
import { mcpRouteHandler } from "@/mcp/route";
import { createMcpServer, type ToolDeps } from "@/mcp/server";
import { createTestDb } from "../helpers/db";
import { daysAgo, NOW, seedUser } from "../helpers/fixtures";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const CORE = [
  "add_job",
  "ats_check",
  "check_job",
  "claim_job",
  "draft_follow_up",
  "form_answers",
  "get_briefing",
  "get_instructions",
  "get_profile",
  "import_profile",
  "ingest_mail",
  "list_jobs",
  "messages",
  "network",
  "repair",
  "update_job",
  "update_profile_fact",
];

async function connect(mail: ToolDeps["mail"] = null, userId = "u1", extra: Partial<ToolDeps> = {}) {
  const server = createMcpServer({ db, userId, now: () => NOW, mail, ...extra }, "test");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ type: string; text: string }>)[0]?.text ?? "";
  return { res, body: JSON.parse(text) as Record<string, any> };
}

describe("tool surface", () => {
  it("exposes one compact tool list, with or without Gmail sync", async () => {
    const names = (await (await connect()).listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(CORE);
    const fakeMail = { gmail: {} as never, keys: {}, key: Buffer.alloc(32), keyVersion: 1, publicBaseUrl: "https://x" };
    const withMail = (await (await connect(fakeMail)).listTools()).tools.map((t) => t.name).sort();
    expect(withMail).toEqual(CORE);
    const off = await call(await connect(), "ingest_mail", { action: "sync" });
    expect(off.res.isError).toBe(true);
    expect(off.body.code).toBe("gmail_off");
    expect(off.body.hint).toContain("ingest");
  });

  it("has no tool that can send or delete mail", async () => {
    const names = (await (await connect()).listTools()).tools.map((t) => t.name).join(" ");
    expect(names).not.toMatch(/send|delete|remove|trash/);
  });

  it("annotates reads as read-only and gives the agent instructions", async () => {
    const client = await connect();
    const tools = (await client.listTools()).tools;
    for (const t of tools.filter((x) => ["get_briefing", "get_instructions", "get_profile", "list_jobs", "draft_follow_up"].includes(x.name))) expect(t.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((x) => x.name === "claim_job")?.annotations?.readOnlyHint).toBe(false);
    expect(client.getInstructions()).toContain("claim_job");
    expect(client.getInstructions()).toContain("check_job");
    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toEqual(["apply_workflow"]);
    const prompt = await client.getPrompt({ name: "apply_workflow" });
    const promptText = prompt.messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
    expect(promptText).toBe(client.getInstructions());
  });
});

describe("agent identity and read-only access", () => {
  it("a read-only connection only sees read tools", async () => {
    const names = (await (await connect(null, "u1", { readOnly: true })).listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["draft_follow_up", "get_briefing", "get_instructions", "get_profile", "list_jobs"]);
  });

  it("records which agent made each change", async () => {
    const client = await connect(null, "u1", { actor: "key:grok" });
    const saved = await call(client, "update_job", { company: "Globex", role: "SWE" });
    await call(client, "update_job", { id: saved.body.application.id, event_kind: "interview_completed", event_summary: "System design on rate limiters; went well" });
    const detail = await call(client, "check_job", { application_id: saved.body.application.id, fields: "detail" });
    expect(detail.body.timeline.map((e: { by: string }) => e.by)).toEqual(["key:grok", "key:grok"]);
    expect(detail.body.timeline[1].data.debrief).toContain("rate limiters");
  });
});

describe("an agent's check-in, end to end", () => {
  it("ingests mail, briefs, drafts and logs the follow-up", async () => {
    const client = await connect();
    const saved = await call(client, "update_job", { company: "Linear", role: "Software Engineer", applied_on: "2026-11-01", source: "referral" });
    expect(saved.body.created).toBe(true);

    const ing = await call(client, "ingest_mail", {
      emails: [
        { message_id: "1", thread_id: "t1", from: "Kim Park <kim@linear.app>", subject: "Next steps with Linear", date: daysAgo(1).toISOString(), body: "Hi Alex, we'd like to invite you to a technical interview. Please share your availability." },
        { message_id: "2", from: "LinkedIn <jobalerts-noreply@linkedin.com>", subject: "New jobs for you", date: daysAgo(1).toISOString(), body: "Recommended jobs" },
        { message_id: "1", thread_id: "t1", from: "Kim Park <kim@linear.app>", subject: "Next steps with Linear", date: daysAgo(1).toISOString() },
      ],
    });
    expect(ing.body.summary).toEqual({ matched: 1, skipped: 1, duplicate: 1 });

    const brief = await call(client, "get_briefing");
    expect(brief.body.items[0]).toMatchObject({ type: "reply_to_interview", company: "Linear", priority: 1 });
    const next = brief.body.items[0].suggested_action;
    expect(next.tool).toBe("draft_follow_up");

    const draft = await call(client, "draft_follow_up", next.arguments);
    expect(draft.body).toMatchObject({ status: "draft_only", to: "kim@linear.app", reply_to: { thread_id: "t1" } });

    const logged = await call(client, "update_job", { id: saved.body.application.id, event_kind: "interview_scheduled", event_at: "2026-11-26T16:00:00Z", idempotency_key: "k1" });
    expect(logged.body.stage_after).toBe("interviewing");
    const again = await call(client, "update_job", { id: saved.body.application.id, event_kind: "interview_scheduled", event_at: "2026-11-26T16:00:00Z", idempotency_key: "k1" });
    expect(again.body.created).toBe(false);

    const brief2 = await call(client, "get_briefing");
    expect(brief2.body.items[0]).toMatchObject({ type: "interview_upcoming", priority: 1 });
  });

  it("updates a batch and names the missing field", async () => {
    const client = await connect();
    const bulk = await call(client, "update_job", {
      updates: [
        { company: "OpenAI", role: "Software Engineer" },
        { company: "Globex", role: "Backend Engineer" },
      ],
    });
    expect(bulk.body.results).toHaveLength(2);
    expect(bulk.body.results.every((r: { created?: boolean }) => r.created)).toBe(true);
    const bad = await call(client, "messages", { action: "inbox" });
    expect(bad.res.isError).toBe(true);
    expect(bad.body).toMatchObject({ code: "missing_fields" });
    expect(bad.body.error).toContain("from");
    expect(bad.body.hint).toContain("from");
  });

  it("corrects a claim's posting id or URL and links it to an application by id", async () => {
    const client = await connect();
    const claimed = await call(client, "claim_job", { company: "Globex", role: "SWE", url: "https://example.com/jobs/1", claimed_by: "grok" });
    const id = claimed.body.job.id as string;
    const onlyPosting = await call(client, "update_job", { id, claimed_by: "grok", posting_id: "4735080006" });
    expect(onlyPosting.res.isError).toBeFalsy();
    expect(onlyPosting.body.job).toMatchObject({ id, posting_id: "4735080006" });
    const onlyUrl = await call(client, "update_job", { id, claimed_by: "grok", url: "https://example.com/jobs/1b" });
    expect(onlyUrl.res.isError).toBeFalsy();
    expect(onlyUrl.body.job).toMatchObject({ posting_id: "4735080006", url: "https://example.com/jobs/1b" });

    const existing = await call(client, "update_job", { company: "Linear", role: "Engineer" });
    const linked = await call(client, "update_job", { id, claimed_by: "grok", application_id: existing.body.application.id });
    expect(linked.res.isError).toBeFalsy();
    expect(linked.body.job.application_id).toBe(existing.body.application.id);
  });

  it("returns actionable errors as tool errors", async () => {
    const { res, body } = await call(await connect(), "check_job", { application_id: "app_nope" });
    expect(res.isError).toBe(true);
    expect(body.code).toBe("not_found");
    expect(body.error).toContain("list_jobs");
    expect(body.hint).toContain("list_jobs");
  });
});

describe("personal access tokens", () => {
  const RESOURCE = "https://jobs.example.com/api/mcp";
  const authEnv = { BETTER_AUTH_SECRET: "s".repeat(40), BETTER_AUTH_URL: "https://jobs.example.com", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "gs", ALLOWED_EMAILS: ["owner@example.com"] };
  const rpc = (key: string) =>
    new Request(RESOURCE, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${key}`, "mcp-protocol-version": "2025-11-25" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "grok", version: "1" } } }),
    });

  it("lets a bearer-only agent in with a valid key and refuses revoked or fake ones", async () => {
    const seen: string[] = [];
    const handler = mcpRouteHandler(createAuth(db, authEnv), {
      db,
      allowedEmails: authEnv.ALLOWED_EMAILS,
      openSignup: false,
      resource: RESOURCE,
      buildDeps: (userId, access) => {
        seen.push(userId);
        if (access.actor === "key:duet-routine") expect(access.readOnly).toBe(true);
        return { db, userId, now: () => NOW, mail: null, ...access };
      },
    });
    const { id, key } = await createApiKey(db, "u1", "grok");
    const ok = await handler(rpc(key));
    expect(ok.status).toBe(200);
    expect(seen).toEqual(["u1"]);
    const readKey = await createApiKey(db, "u1", "duet-routine", "read");
    expect((await handler(rpc(readKey.key))).status).toBe(200);
    expect((await handler(rpc("jtk_" + "x".repeat(43)))).status).toBe(401);
    await revokeApiKey(db, "u1", id);
    expect((await handler(rpc(key))).status).toBe(401);
  });
});
