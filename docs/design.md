# agent-job-tracker-mcp design

## Why agent-first

Every popular tracker (Huntr, Teal, Careerflow, Jobscan, Kickresume) is a board a person updates by hand or with a browser clipper. Only Simplify reads Gmail, and it only suggests status changes for a person to approve. None has a public API. The MCP trackers that exist are either CRUD stores with no email ingestion (jobsync, hobby repos), locked to one SaaS (JobGPT, Dreamwork, LoopCV), or local stdio only.

Agents like Claude already read the user's mail and calendar and run on a schedule. What they lack is durable, structured memory of the search and a reliable answer to "what needs action today". So the product is the state and the judgment layer, not another UI:

- Idempotent writes everywhere, so retries and overlapping syncs never duplicate.
- An append-only event timeline where every inferred stage change carries its evidence and confidence.
- A ranked action queue (get_briefing) where each item names the next tool call.
- A review queue for uncertain emails instead of silent guesses.
- A "changes since cursor" feed so a check-in reports only what is new.
- Drafts only. The server can never send.

A general web app can be added on top of the same API later; the reverse (bolting agent primitives onto a board) is what existing products struggle with.

## Data model (Postgres)

- `companies` (dedup by normalized name per user)
- `applications` (one per posting: title, req id, URL, source, stage, priority, deadline, last inbound/outbound)
- `contacts` + `application_contacts`
- `events` (kind, occurred_at, source email/agent/system, summary, data jsonb with evidence, unique dedupe_key)
- `emails` (metadata + 280-char snippet only, classification, confidence, status matched/needs_review/ignored, unique per provider message id)
- `follow_ups` (one open per application and kind)
- `settings` (time zone, follow-up and ghosting thresholds, signature)
- `mail_connections` (encrypted Gmail refresh token, lease for sync)
- `connect_states`, `api_keys` (hashed)
- Better Auth tables for OAuth.

Stages: saved, applied, screening, assessment, interviewing, offer, accepted, rejected, withdrawn. Inferred signals only move forward; rejection, withdrawal and acceptance always apply; a real interview after an auto-reject reopens.

## Email ingestion

One pipeline, three ways in:

1. `ingest_emails`: the agent reads mail with its own connector and pushes messages. No Google verification needed, works with any mailbox the agent can read (school Outlook too). The agent can pass a `hint` and its judgment wins.
2. `sync_gmail` + daily cron: the server reads Gmail itself with `gmail.readonly`. Off by default (`GMAIL_SYNC_ENABLED`).
3. Possible later: a per-user forwarding address (an email routing service to an inbound route), which avoids Google's restricted-scope audit.

The classifier is rules-based and explainable: ATS sender domains (Greenhouse, Lever, Workday, Ashby, iCIMS, SmartRecruiters and more), assessment and scheduling vendors, weighted phrases with hedge detection ("if we decide not to move forward" is weak). Job alerts and personal mail are skipped and not stored. Matching goes thread id, then company plus title similarity, then the only open application at that company; anything ambiguous goes to review.

## Auth

- OAuth 2.1 via Better Auth with CIMD and RFC 7591 dynamic client registration. Client hosts allowlisted (`ALLOWED_CLIENT_HOSTS`, default claude.ai and claude.com). Registration accepts only exact redirect URIs (`ALLOWED_REDIRECT_URIS`; default is Claude's callback plus localhost). A pre-registered public PKCE client (`job-tracker-public`) is the fallback, with localhost callbacks plus `PUBLIC_CLIENT_REDIRECT_URIS`. The apply playbook is the server instructions and the `apply_workflow` prompt.
- Personal access tokens `jtk_...` for bearer-only clients (API-only agents, scripts), created with `scripts/create-api-key.ts`, stored as SHA-256.
- Sign-in allowlist `ALLOWED_EMAILS`; `OPEN_SIGNUP=true` when selling.

## Added later

- Calendar invites and interview confirmations become booked interviews with the time (Google Calendar, GoodTime and similar); cancellations are tracked.
- Job descriptions are stored with extracted required and preferred skills, minimum years, and flags (US citizenship, clearance, no visa sponsorship, new-grad friendly, remote, hybrid). match_job scores a resume against them.
- Proof of what was sent (resume version, cover letter, form answers) and custom fields.
- Public posting checks on Greenhouse, Lever and Ashby (fixed hosts only).
- Offer comparison, close reasons, rejections by stage reached, results by resume version, weekly goal.
- Import from other trackers with stage mapping, CSV and .ics export, merge duplicates, undo a wrong event with stage replay.
- Which agent made each change is recorded; read-scoped keys only see read tools; prompt-injection warnings on email text.

## Multi-user

Already multi-tenant (user_id on every row, per-user settings and keys). To open it up: OPEN_SIGNUP, more client hosts, and either the forwarding address or a Google CASA assessment for server-side Gmail (required once the app has 100+ users with restricted Gmail scopes). The poller's per-owner tables still key on a plain `owner_id` string.

## Referrals, cover letters and the submit gate

- LinkedIn has no API for a member's connections, and third-party automation breaks its User Agreement, so people come in two safe ways: the owner's own data export (`network` action `import_connections`, Connections.csv) and agents reading the owner's logged-in LinkedIn in their own browser at a human pace (`save_people`). Contacts now carry a LinkedIn slug (dedupe key), LinkedIn company name and its normalized key (so a connection matches jobs added later), position, degree and shared school.
- `find_referrers` ranks people at the company: someone who already referred, 1st-degree engineers and managers, alumni, 2nd degree; recruiters are listed apart. The briefing's ask_for_referral names the best one.
- Outreach notes (`outreach` table) are drafts only. save_draft needs `humanized: true` and passes LinkedIn's length limits and a stock-phrase lint. Only the board's server action (owner session) approves; an agent can mark a note sent only once approved. One nudge after 7 days. Briefing items: review_outreach (one item for the owner), send_outreach, outreach_follow_up.
- Cover letters (`cover_letters`, `form_answers` actions cover_letter_*): context from the posting and the verified profile, 120 to 350 words, humanized, fact-checked, one per job, served as a one-page text PDF at /api/cover-letter/<signed token>.
- Submit gate: a claim can't become submitted unless the resume_id (or a resume stored on the claim) is a PDF whose ats_check cleared 80 and the verified-fact check (job_rules banned_claims, skills absent from the profile, another company's name in the file name). `no_resume_reason` covers sites that take no file.
