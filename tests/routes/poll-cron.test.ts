import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { pollCronResponse } from "@/lib/poll-cron";
import { createTestDb } from "../helpers/db";
import { seedUser } from "../helpers/fixtures";

const SECRET = "s".repeat(32);
let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

const req = (auth?: string) => new Request("https://example.com/api/cron/poll", { headers: auth ? { authorization: auth } : {} });
// Every board and list answers 404, so the run is fast and offline.
const offline = (async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;

describe("GET /api/cron/poll", () => {
  it("rejects calls without the cron secret", async () => {
    expect((await pollCronResponse(db, SECRET, req(), {}, offline)).status).toBe(401);
    expect((await pollCronResponse(db, SECRET, req("Bearer wrong"), {}, offline)).status).toBe(401);
  });

  it("can be paused with POLLER_CRON=off", async () => {
    const res = await pollCronResponse(db, SECRET, req(`Bearer ${SECRET}`), { POLLER_CRON: "off" }, offline);
    expect(await res.json()).toEqual({ skipped: "poller cron is off" });
  });

  it("runs a full poll and reports the summary", async () => {
    const res = await pollCronResponse(db, SECRET, req(`Bearer ${SECRET}`), { POLL_CRON_BUDGET_MS: "5000" }, offline);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, number>;
    expect(body.boards).toBeGreaterThan(0);
    expect(body).toMatchObject({ postings: 0, leads_added: 0 });
  }, 60_000);
});
