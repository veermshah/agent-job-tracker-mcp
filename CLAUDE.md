# agent-job-tracker-mcp

Agent-first job hunt tracker as a remote MCP server (Next.js route handlers on Vercel, Neon Postgres, Drizzle).
Design: docs/design.md. Setup and deployment: README.md.

Hard rules:
- Mail access is read-only. No tool, route or adapter may send, modify, label, trash or draft mail. Follow-ups are returned as text for the agent to show or save with its own mail tool.
- Store only email metadata and a short snippet, never full bodies. Never log subjects, senders, bodies, names, company names or tokens; use src/lib/log.ts.
- Every query is scoped by user_id. Every write is idempotent (dedupe keys, unique indexes, onConflict).
- Stages only move forward from inferred signals; terminal outcomes always apply. Inferred changes carry evidence.
- Gmail refresh tokens: AES-256-GCM, AAD = `${userId}:gmail`, with key_version. The Google account must match the signed-in email.
- Route handlers only, except the owner-only Kanban page at /board (see README). Secrets live only in the deployment's environment (Vercel env), never in the repo.
- /board renders nothing until a Better Auth session passes isAllowedEmail(ALLOWED_EMAILS); OPEN_SIGNUP never widens it. Board moves go through saveApplication with actor "board".
- Neon HTTP has no interactive transactions: rely on unique constraints, not transactions.
- Never commit personal data: no real names, emails, addresses, phone numbers, offers or application history in code, tests, fixtures or docs. Use example.com and obviously fake names.
- Tests use PGlite and fake Gmail. Run `npm test && npm run typecheck && npm run lint` before committing.
