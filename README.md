# agent-job-tracker-mcp

[![agent-job-tracker-mcp demo](media/demo.gif)](media/demo.mp4)

[Watch the 27-second demo](media/demo.mp4)

A self-hosted remote MCP server that lets one or more AI agents share your job search without stepping on each other. Agents connect over OAuth 2.1 (or a personal API key), log leads, claim a posting before they work on it, record every stage change with its evidence, read job mail, and ask for a ranked list of what needs attention today. A private Kanban board at `/board` shows the same data to you.

It runs as Next.js route handlers on Vercel with Neon Postgres and Drizzle. It never sends, edits or deletes mail; follow-ups come back as drafts. Each person runs their own instance.

## How it works

- **One MCP endpoint, three ways to authenticate.** `/api/mcp` accepts OAuth 2.1 with Client ID Metadata Documents (Claude), dynamic client registration with an exact redirect allowlist, or hashed personal API keys. Read-scoped keys never see write tools.
- **Claims instead of locks.** Neon's HTTP driver has no interactive transactions, so every write is idempotent: unique indexes, dedupe keys and `onConflict` upserts. An agent claims a posting before applying, stale claims expire, and per-company caps are enforced in the same insert.
- **An evidence trail for every change.** Applications have an append-only event timeline. Stages inferred from email only move forward and carry the message and confidence that triggered them; terminal outcomes (rejected, withdrawn, accepted) always apply. Uncertain emails go to a review queue instead of being guessed.
- **Read-only mail.** Gmail sync uses `gmail.readonly`, stores only metadata and a 280-character snippet, and keeps the refresh token encrypted with AES-256-GCM bound to the user (`AAD = userId:gmail`, with key versions for rotation). Agents can also push mail they read themselves.
- **A posting poller.** A Vercel schedule reads Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Workday, YC and several big-company career sites every 15 minutes. It discovers boards from public new-grad lists, tiers them by how recently they posted, and polls the most overdue first so no board starves.
- **Safe outbound fetches.** Anything the server fetches on an agent's behalf (client metadata, job pages) goes through an SSRF guard with host allowlists, private-address blocking and redirect checks.
- **A private board.** `/board` is a Kanban view of the same data for the owner, gated on a Better Auth session and an email allowlist. Moves go through the same `saveApplication` path as the agents, with `board` as the actor.

## Features

- Shared pipeline for several agents: claims, stale-claim reclaim, per-company caps, duplicate detection, and a per-agent audit trail.
- Email ingestion: rules-based, explainable classifier (ATS senders, assessment and scheduling vendors, calendar invites) with a review queue.
- `get_briefing`: a ranked to-do list where each item names the next tool call (deadlines, follow-ups, blocked claims waiting on you, referral asks, fresh matching postings).
- Resume library and ATS check: stores the tailored resume (PDF or text), scores it deterministically, and fact-checks it against your verified profile. A claim cannot be marked submitted with a resume that failed the gate.
- Shared form-answer bank and cover letters (fact-checked, served as a PDF link).
- Referral helper: import your LinkedIn `Connections.csv`, rank people who could refer you, and store humanized drafts that only you can approve on `/board/outreach`. Nothing is ever sent from the server.
- Optional web push alerts for new matching postings (PWA).

## Tools

17 MCP tools:

| Tool | What it does |
|---|---|
| `get_instructions` | The playbook and full applying rules, plus your live `job_rules` and standard answers. Call at session start. |
| `get_briefing` | Ranked list of what needs action today. |
| `list_jobs` | Pages claims, the pipeline, stored resumes (`view: "resumes"`) or fresh postings (`view: "fresh"`). |
| `check_job` | Look up a posting or application; `action: "seen"` records a skip with a reason. |
| `add_job` | Log leads before anyone claims them. |
| `claim_job` | Claim a posting before working on it. |
| `update_job` | Change status, stage, outcome or details (single or batch); stores the submission audit record. |
| `ingest_mail` | File mail an agent read, resolve a review item, or sync / connect Gmail. |
| `draft_follow_up` | Returns follow-up or referral text. Never sends. |
| `form_answers` | Match, save and edit stored form answers; cover letter context and save. |
| `messages` | Agent-to-agent inbox. |
| `get_profile` | Your verified profile, `job_rules` and `standard_answers`. |
| `update_profile_fact` | Save one profile fact. |
| `import_profile` | Bulk import profile facts. |
| `ats_check` | Store and score a resume against a posting, with the fact check. |
| `network` | LinkedIn connections import, referrer search, outreach drafts. |
| `repair` | Fix bad rows, merge duplicates, undo a merge or import. |

Read-scoped API keys only see `get_briefing`, `list_jobs`, `draft_follow_up`, `get_profile` and `get_instructions`. The server also exposes one prompt, `apply_workflow` (the same text as the server instructions). The applying rules live in `src/lib/apply-rules.ts` and `src/lib/playbook.ts`; edit them to fit your own search.

## The board

`/board` is a private Kanban view of the same data, for the owner only.

- Access: a Better Auth session from Google sign-in (`/api/auth-flow/board-login`) whose email is on `ALLOWED_EMAILS`. Signed-out visitors get a sign-in page, any other account gets a 403, and no data is loaded before the check passes. `OPEN_SIGNUP` does not open the board.
- `/board`: the pipeline. Columns saved, applied, screening, assessment, interviewing, offer, accepted (rejected and withdrawn behind a toggle). Search, URL filters, a sortable table, an application drawer with a stage menu, and CSV export. Drag a card or use its stage menu; a server action re-checks the session and calls `saveApplication` with actor `board`.
- `/board/fresh`: new-grad SWE, ML, AI and data roles the poller found in the US, newest first, with pay against your bar and which agent holds each.
- `/board/resumes`: the stored resume library, with agents ranked by average ATS score and outcomes.
- `/board/insights`: velocity chart, per-agent throughput, funnel, deadlines, company caps, stale applications and duplicate warnings.
- `/board/answers`: the shared answer bank.
- `/board/outreach`: approve, edit or reject referral notes drafted by agents.
- `/board/applications/[id]`: one application's detail.
- Shortcuts: `g` then `f`/`p`/`r`/`i`/`a` jumps between sections, `/` focuses search, `Esc` closes the drawer, `?` lists them.

Board days (velocity, "applied today") are counted in `America/Chicago`; change the constants in `src/lib/velocity.ts`, `src/lib/time.ts` and `src/lib/dashboard-query.ts` if you want another zone. Per-user email time handling uses the `timezone` setting.

## Architecture

```
app/                   Next.js App Router: route handlers under app/api, the owner-only board under app/board
  api/mcp              MCP endpoint (Streamable HTTP)
  api/auth/[...all]    Better Auth (Google sign-in, OAuth 2.1 provider, DCR, CIMD)
  api/auth-flow/*      login, consent and board sign-in redirects
  api/gmail/*          Gmail connect and callback (read-only)
  api/cron/gmail       daily Gmail sync (Vercel Cron)
  api/cron/poll        posting poller (Vercel Schedules, every 15 minutes)
  api/push             web push subscription (board session only)
  api/health           health check
src/
  auth.ts, auth-flow.ts, auth-registration.ts   OAuth setup, client allowlists, DCR guard
  db/schema.ts         Drizzle schema (app tables + Better Auth tables)
  lib/                 tracker logic: claims, briefing, ingest, classify, ATS check, network, ...
  mcp/                 MCP server, tools and HTTP route
poller/                posting poller (adapters per ATS, discovery, CLI)
drizzle/               SQL migrations
scripts/               migrate, create-api-key, import-profile
tests/                 Vitest on PGlite with a fake Gmail
```

See [docs/design.md](docs/design.md) for the design notes.

## Prerequisites

- Node.js 22 or newer (`engines.node` is `>=22`) and npm.
- A [Neon](https://neon.tech) Postgres database (any Postgres reachable over Neon's HTTP driver; the tests use PGlite).
- A [Vercel](https://vercel.com) account for hosting, cron and schedules.
- A Google Cloud OAuth 2.0 client (type "Web application") for sign-in. For server-side Gmail sync, enable the Gmail API and add the `https://www.googleapis.com/auth/gmail.readonly` scope to the consent screen. While the app is in "Testing" mode, add your Google account as a test user.
- Optional: a Vercel Blob store (resume PDFs), VAPID keys (push alerts), GitHub Actions (backup poller sweep).

## Install and run locally

```bash
git clone <your fork> agent-job-tracker-mcp
cd agent-job-tracker-mcp
npm ci
cp .env.example .env.local      # fill in the required values
npx drizzle-kit migrate         # applies drizzle/ to DATABASE_URL (or: npm run db:migrate)
npm run dev                     # http://localhost:3000
```

For local sign-in, set `BETTER_AUTH_URL` and `PUBLIC_BASE_URL` to `http://localhost:3000` and add `http://localhost:3000/api/auth/callback/google` (and `/api/gmail/callback`) as redirect URIs on your Google client. Use a separate Neon branch for development.

## Environment variables

Every variable is listed with a placeholder in [.env.example](.env.example).

| Variable | Required | Meaning |
|---|---|---|
| `DATABASE_URL` | yes | Neon Postgres connection string. |
| `BETTER_AUTH_SECRET` | yes | Random secret, 32+ characters (`openssl rand -base64 32`). |
| `BETTER_AUTH_URL` | yes | Public origin of the deployment, e.g. `https://jobs.example.com`. Also the OAuth issuer and MCP resource base. |
| `PUBLIC_BASE_URL` | yes | Public origin used in links (resume, cover letter, Gmail connect). Usually the same as `BETTER_AUTH_URL`. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | Google OAuth web client. |
| `ALLOWED_EMAILS` | yes | Comma-separated emails allowed to sign in and to open `/board`. No default. |
| `CRON_SECRET` | yes | 16+ characters. Vercel Cron sends it as `Authorization: Bearer <CRON_SECRET>`; the cron routes reject anything else. |
| `OPEN_SIGNUP` | no | `true` lets anyone create an account (the board still only opens for `ALLOWED_EMAILS`). Default `false`. |
| `ALLOWED_CLIENT_HOSTS` | no | CIMD hosts accepted for OAuth clients. Default `claude.ai,claude.com`. |
| `ALLOWED_REDIRECT_URIS` | no | Exact redirect URIs accepted by dynamic client registration. Default: Claude's callback plus `http://localhost:8787/callback` and `http://127.0.0.1:8787/callback`. A value replaces the default. |
| `PUBLIC_CLIENT_REDIRECT_URIS` | no | Extra redirect URIs for the pre-registered public PKCE client `job-tracker-public` (localhost callbacks are always included). |
| `JOB_CLAIM_STALE_HOURS` | no | Hours before another agent can reclaim an idle claim. Default `12`; `0` disables reclaim. |
| `PAY_BAR_USD` | no | Pay bar in USD. A posting meets it when its base (max, else min) is above it. Default `0`, meaning no pay bar. |
| `COMPANY_CAPS` | no | Per-company claim caps, e.g. `acme:2,globex:1`. Profile `job_rules.company_caps` overrides a key. |
| `BLOB_READ_WRITE_TOKEN` | no | Vercel Blob token. When set, resume PDFs go to a private Blob store; otherwise they stay in Postgres. |
| `GMAIL_SYNC_ENABLED` | no | `true` turns on server-side Gmail sync. Default `false` (agents push mail with `ingest_mail`). |
| `TOKEN_ENCRYPTION_KEY` | with Gmail | Base64 of exactly 32 random bytes (`openssl rand -base64 32`). Encrypts Gmail refresh tokens. |
| `TOKEN_KEY_VERSION` | no | Key version stored with each token, for rotation. Default `1`. |
| `POLLER_CRON` | no | `off` pauses the 15-minute poller schedule. |
| `POLL_CRON_BUDGET_MS` | no | Board polling time per cron run, max 240000. Default 120000. |
| `POLLER_ENABLED` | no | CLI / GitHub Actions: the `poll` command no-ops unless `true` (or `--once`). |
| `POLL_BUDGET_MS` | no | Board polling time per CLI run. |
| `FIT_DISPATCH_MIN` | no | Fit score at or above which a posting is routed straight to agents. Default 4. |
| `SKIP_IF_NO_RANGE` | no | `true` rejects postings without a pay range. Default `false`. |
| `POLLER_OWNER_ID`, `POLLER_OWNER_EMAIL` | no | Which tracker user the poller links postings and leads for. Unset: the only user in the database. |
| `POLLER_AUTO_LEADS` | no | `false` stops the poller from logging fresh matching postings as leads. |
| `POLLER_DISCOVERY` | no | `off` stops board discovery from public new-grad lists. |
| `POLLER_YC`, `YC_BATCH` | no | `POLLER_YC=off` skips YC's job board; `YC_BATCH` companies per run (default 150). |
| `POLLER_<ATS>` | no | `off` disables one system, e.g. `POLLER_WORKDAY=off`, `POLLER_SMARTRECRUITERS=off`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | no | Web push alerts (`npx web-push generate-vapid-keys`). |
| `VERCEL_ENV` | set by Vercel | `scripts/migrate.mjs` only migrates on `production` builds. |

## Tests

```bash
npm test          # Vitest on an in-process Postgres (PGlite) with a fake Gmail; no network or secrets needed
npm run typecheck
npm run lint
```

CI (`.github/workflows/ci.yml`) runs all three on every push, plus an informational live check of the poller adapters.

## Deploy to Vercel

1. Fork or push this repo to your own GitHub account and import it as a new Vercel project (framework preset: Next.js).
2. Create a Neon database (the Vercel Marketplace Neon integration sets `DATABASE_URL` for you, or paste the connection string).
3. In Google Cloud Console, create an OAuth client (Web application) with authorized redirect URIs:
   - `https://YOUR-DOMAIN/api/auth/callback/google`
   - `https://YOUR-DOMAIN/api/gmail/callback` (only if you enable Gmail sync)
4. In Vercel > Project > Settings > Environment Variables, set the required variables for Production: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `PUBLIC_BASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAILS`, `CRON_SECRET`, plus any optional ones.
5. Deploy. The build command is `vercel-build` (`node scripts/migrate.mjs && next build`): production builds apply the migrations in `drizzle/` to `DATABASE_URL`; preview and local builds skip migrations. To migrate by hand: `DATABASE_URL=... npx drizzle-kit migrate`.
6. Schedules come from `vercel.json`:
   - Cron `/api/cron/gmail` daily at 12:07 UTC (Gmail sync; does nothing unless `GMAIL_SYNC_ENABLED=true`).
   - Schedule `poll-postings` `/api/cron/poll` every 15 minutes (`*/15 * * * *`). Set `POLLER_CRON=off` to pause it. Frequent schedules may need a paid Vercel plan; on Hobby, lower the frequency or use the GitHub Actions poller below.
7. Custom domain (optional): Vercel > Project > Settings > Domains, add e.g. `jobs.example.com` and set the DNS record Vercel shows. Then update `BETTER_AUTH_URL`, `PUBLIC_BASE_URL` and the Google redirect URIs to the new domain and redeploy.
8. Visit `https://YOUR-DOMAIN/board` and sign in with Google using an address on `ALLOWED_EMAILS`. This creates your user row.

## Create an API key (for bearer-only agents)

Agents that cannot do OAuth can use a personal access token. Sign in once first, then:

```bash
DATABASE_URL=... npx tsx scripts/create-api-key.ts you@example.com my-agent        # write scope
DATABASE_URL=... npx tsx scripts/create-api-key.ts you@example.com my-agent read   # read-only scope
```

The key (`jtk_...`) is printed once; only its SHA-256 hash is stored. Send it as `Authorization: Bearer jtk_...`. Actions are recorded as `key:<name>`.

## Import your profile (optional)

Agents build resumes and answers only from verified profile facts. Keep your seed file out of the repo:

```bash
DATABASE_URL=... npx tsx scripts/import-profile.ts you@example.com ./profile-seed.json
```

Shape: `{ "facts": [{ "section": "...", "key": "...", "value": ..., "confirmed": true }] }`. Sections include `job_rules` (pay bar, banned claims, company caps), `standard_answers`, `skills` and `projects`. Agents can also call `import_profile` and `update_profile_fact`.

## Connect Gmail (optional, read-only)

1. Set `GMAIL_SYNC_ENABLED=true` and `TOKEN_ENCRYPTION_KEY`, and add `/api/gmail/callback` to the Google client.
2. Ask your agent to call `ingest_mail` with `action: "connect"`. It returns a one-time link to `/api/gmail/connect`; open it and consent with the same Google account you signed in with (a different account is refused).
3. The daily cron, or `ingest_mail` with `action: "sync"`, reads new job mail. Only metadata and a short snippet are stored.

Without Gmail sync, agents read mail with their own connector and push it with `ingest_mail` (`action: "ingest"`).

## Run the poller

The Vercel schedule above is the main poller. You can also run it from the CLI:

```bash
DATABASE_URL=... POLLER_ENABLED=true npm run poll      # one poll run
npm run poll:check -- --per-ats 5                      # live adapter check, no database
npm run poll:import-tracker                            # add your tracked companies' boards as tier 1
npm run poll:compare                                   # compare against public new-grad lists (report in poller/out/)
```

`.github/workflows/poll.yml` runs a longer backup sweep every six hours from GitHub Actions. It is skipped unless the repository variable `POLLER_ENABLED` is `true` and the secret `DATABASE_URL` is set.

## Connect to Claude

The MCP endpoint is `https://YOUR-DOMAIN/api/mcp`.

- **claude.ai / Claude apps:** Settings > Connectors > Add custom connector, enter `https://YOUR-DOMAIN/api/mcp`, then sign in with Google when prompted. Claude registers itself with a Client ID Metadata Document on `claude.ai`, which is allowed by default.
- **Claude Code (OAuth):**
  ```bash
  claude mcp add --transport http jobs https://YOUR-DOMAIN/api/mcp
  ```
  then run `/mcp` in Claude Code to sign in.
- **Claude Code (API key):**
  ```bash
  claude mcp add --transport http jobs https://YOUR-DOMAIN/api/mcp --header "Authorization: Bearer jtk_..."
  ```

### Other assistants

The OAuth consent step only approves clients whose metadata document is on `ALLOWED_CLIENT_HOSTS` (default `claude.ai,claude.com`), the built-in public PKCE client `job-tracker-public`, or dynamically registered clients whose redirect URIs are all on `ALLOWED_REDIRECT_URIS`. To connect another assistant:

- If it uses CIMD, add its metadata host to `ALLOWED_CLIENT_HOSTS` (for example `claude.ai,claude.com,cursor.com`).
- If it uses dynamic client registration, add its exact OAuth callback to `ALLOWED_REDIRECT_URIS` (keep Claude's callback in the list).
- If it can only send a static header, give it an API key.

The allowlist logic lives in `src/auth.ts` (`isAllowedClient`, defaults) and `src/auth-registration.ts` (the registration guard).

Give each agent a stable `claimed_by` name (for example `claude`). The board groups agents by name; `claude`, `muse` and `grok*` get their own colors, everything else shares one.

## License

[MIT](LICENSE)
