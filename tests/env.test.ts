import { describe, expect, it } from "vitest";
import { CLAUDE_REDIRECT_URI, DEFAULT_ALLOWED_REDIRECT_URIS } from "@/auth";
import { parseEnv } from "@/env";

const key = Buffer.alloc(32, 7).toString("base64");
const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "https://jobs.example.com",
  GOOGLE_CLIENT_ID: "g",
  GOOGLE_CLIENT_SECRET: "super-secret-value",
  CRON_SECRET: "c".repeat(16),
  PUBLIC_BASE_URL: "https://jobs.example.com",
  ALLOWED_EMAILS: "owner@example.com",
};

describe("parseEnv", () => {
  it("names a missing key without echoing any value", () => {
    const { GOOGLE_CLIENT_SECRET: _omit, ...rest } = base;
    let msg = "";
    try {
      parseEnv(rest);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toContain("GOOGLE_CLIENT_SECRET");
    expect(msg).not.toContain("postgres://u:p@h/db");
  });

  it("requires ALLOWED_EMAILS, with no default", () => {
    const { ALLOWED_EMAILS: _omit, ...rest } = base;
    expect(() => parseEnv(rest)).toThrow(/ALLOWED_EMAILS/);
    expect(() => parseEnv({ ...base, ALLOWED_EMAILS: " , " })).toThrow(/ALLOWED_EMAILS/);
  });

  it("defaults to Claude clients only, no pay bar, and no Gmail sync", () => {
    const env = parseEnv(base);
    expect(env.ALLOWED_EMAILS).toEqual(["owner@example.com"]);
    expect(env.ALLOWED_CLIENT_HOSTS).toEqual(["claude.ai", "claude.com"]);
    expect(env.ALLOWED_REDIRECT_URIS).toEqual([...DEFAULT_ALLOWED_REDIRECT_URIS]);
    expect(env.ALLOWED_REDIRECT_URIS).toContain(CLAUDE_REDIRECT_URI);
    expect(env.PUBLIC_CLIENT_REDIRECT_URIS).toEqual([]);
    expect(env.PAY_BAR_USD).toBe(0);
    expect(env.GMAIL_SYNC_ENABLED).toBe(false);
    expect(env.OPEN_SIGNUP).toBe(false);
    expect(env.JOB_CLAIM_STALE_HOURS).toBe(12);
  });

  it("parses comma-separated lists", () => {
    const env = parseEnv({ ...base, ALLOWED_EMAILS: "A@x.com, b@y.com", ALLOWED_CLIENT_HOSTS: "claude.ai,chatgpt.com" });
    expect(env.ALLOWED_EMAILS).toEqual(["a@x.com", "b@y.com"]);
    expect(env.ALLOWED_CLIENT_HOSTS).toEqual(["claude.ai", "chatgpt.com"]);
  });

  it("keeps redirect URI case and replaces the default list when set", () => {
    const env = parseEnv({ ...base, ALLOWED_REDIRECT_URIS: " https://agent.example.com/oauth/callback, https://Claude.example/cb " });
    expect(env.ALLOWED_REDIRECT_URIS).toEqual(["https://agent.example.com/oauth/callback", "https://Claude.example/cb"]);
    expect(parseEnv({ ...base, ALLOWED_REDIRECT_URIS: "" }).ALLOWED_REDIRECT_URIS).toEqual([]);
  });

  it("accepts a stale-claim window, including zero to disable reclaim", () => {
    expect(parseEnv({ ...base, JOB_CLAIM_STALE_HOURS: "0" }).JOB_CLAIM_STALE_HOURS).toBe(0);
    expect(parseEnv({ ...base, JOB_CLAIM_STALE_HOURS: "36" }).JOB_CLAIM_STALE_HOURS).toBe(36);
    expect(() => parseEnv({ ...base, JOB_CLAIM_STALE_HOURS: "-1" })).toThrow(/JOB_CLAIM_STALE_HOURS/);
  });

  it("requires a 32-byte encryption key when Gmail sync is on", () => {
    expect(() => parseEnv({ ...base, GMAIL_SYNC_ENABLED: "true" })).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(() => parseEnv({ ...base, GMAIL_SYNC_ENABLED: "true", TOKEN_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64") })).toThrow(/TOKEN_ENCRYPTION_KEY/);
    expect(parseEnv({ ...base, GMAIL_SYNC_ENABLED: "true", TOKEN_ENCRYPTION_KEY: key }).GMAIL_SYNC_ENABLED).toBe(true);
  });
});
