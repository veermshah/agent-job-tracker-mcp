import { McpServer } from "@modelcontextprotocol/server";
import type { Db } from "@/db/client";
import type { MailDeps } from "@/lib/gmail";
import { PLAYBOOK } from "@/lib/playbook";
import { registerTools } from "./tools";

export type ToolDeps = {
  db: Db;
  userId: string;
  now: () => Date;
  mail: MailDeps | null;
  fetch?: typeof fetch;
  /** Who is calling (OAuth client host or API key name); recorded on every event. */
  actor?: string;
  /** Read-only access (e.g. a read-scoped key for scheduled runs): only read tools are offered. */
  readOnly?: boolean;
  claimStaleMs?: number;
  payBarUsd?: number;
  companyCaps?: Record<string, number>;
  publicBaseUrl?: string;
  /** Signs short-lived resume download links (ats_check file_url). Unset means no links. */
  resumeLinkSecret?: string;
};

export const SERVER_INSTRUCTIONS = PLAYBOOK;

/**
 * One server per request. Tool and prompt lists never change mid-request, so `listChanged` is off:
 * otherwise clients hold `subscriptions/listen` streams until the function is killed.
 */
export function createMcpServer(deps: ToolDeps, version = "1.0.0"): McpServer {
  const server = new McpServer(
    { name: "job-tracker-mcp", version },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } } },
  );
  registerTools(server, deps);
  return server;
}
