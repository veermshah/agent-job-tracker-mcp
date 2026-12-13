import type { RegistryCompany } from "./registry";

export function phase1Markdown(input: { companies: RegistryCompany[]; comparison: string }): string {
  const byAts: Record<string, number> = {};
  for (const company of input.companies) byAts[company.ats] = (byAts[company.ats] ?? 0) + 1;
  const atsLine = Object.entries(byAts)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([ats, count]) => `${ats} ${count}`)
    .join(", ");
  return `# Poller phase 1

The poller lives in \`poller/\` inside this package, not as a second npm package. It imports the tracker's \`normalizeCompany\`, \`compareTitles\`, \`normalizeJobUrl\`, \`payFlags\`, and \`matchApplication\`, and the new tables sit in the same Drizzle schema so one migration stream and one database cover both. A separate package would have forked the schema and the dedupe rules.

The tracker's \`companies\` table is per user and was not changed. The global registry is \`ats_companies\`. Migration \`0007_poller\` is additive and comes after \`0006_repair_ops\`.

## Registry

${input.companies.length} boards verified against the ATS (the API's own company name had to match). ${atsLine}.

Tier 1 is the well-known employer list plus any company \`import-tracker\` resolves from the database. Tier 2 is the yc-oss long tail. The committed seed is only public companies. Tracker companies are written to the database by \`npm run poll:import-tracker\` and are not saved to a file, because that list is application history.

## What a poll stores

Each posting is normalized to company, title, url, location, remote, posted_at (Greenhouse \`first_published\`, Lever \`createdAt\`, Ashby \`publishedAt\`, Workable \`published\`, SmartRecruiters \`releasedDate\`), first_seen_at, pay_min, pay_max, currency, source, external_id, and a raw hash. Ashby pay comes from \`compensation.summaryComponents\` with \`includeCompensation=true\`. The others use a salary regex on the description. Ashby rows with \`isListed: false\` are skipped. Descriptions are not stored.

Distinct ATS job ids stay distinct. The same normalized URL updates the existing row and keeps \`first_seen_at\`. Dedupe against the tracker uses \`matchApplication\` and the claim matcher's \`compareTitles\` (normalized URL, or company plus a "same" title verdict). A conflicting posting id, or a different title, does not link.

## Filters (routing is phase 3)

- New-grad / early-career is rules-first. Internships never match. Explicit phrases (new grad, new college grad, university grad, early career, entry level, junior) win over a seniority word. A bare 2026 or 2027 does not override Senior or Staff. Engineer I, associate engineer, and 0–2 years of experience match. Everything else does not.
- Unknown pay passes and is stored as \`pay_unknown\`. Rejection uses the tracker's \`payFlags\`: a role is rejected only when its posted base max is at or below \`PAY_BAR_USD\` (default 0, which means no bar). \`SKIP_IF_NO_RANGE\` defaults to false, matching \`job_rules.skip_if_no_range\`. Non-USD ranges are not compared to the dollar bar.
- \`FIT_DISPATCH_MIN\` defaults to 4. \`routePosting\` sends fit at or above that straight to the appliers, the score just below it to a digest, and unscored survivors to hold. The poll command does not call it and does not notify anyone. Phase 3 will.

Per-owner rows (\`owner_settings\`, \`posting_marks\`, \`owner_company_lists\`, \`posting_tracker_links\`) are keyed by \`owner_id\`, default \`owner\`. There is no users table and no auth on them. Fetching boards does not read that id. It is only passed in when linking a posting to that owner's applications or claims.

## Phase 2

Fit scoring and alerts. Score the new-grad survivors that are not below the pay bar, alert the owner's agents (no email is sent), and insert leads with the existing \`add_job\` path at status \`found\` and \`found_by\` set to the poller. Tier 1 keeps the 15-minute cadence and tier 2 slows down. \`claim_job\` still happens before an applier starts. Auto-dispatch when the fit score is at least \`FIT_DISPATCH_MIN\` (default 4), with no confirmation step.

## Phase 4

Multi-user. Add sign-in and point \`owner_id\` at the tracker's existing \`user.id\` (the foreign key is intentionally absent now). Backfill the default owner \`owner\` to the owner's user id. Postings and \`ats_companies\` stay global. Filters, saved and seen marks, private company lists, and the early-access window (\`owner_settings.early_access\` / \`early_access_until\`, plus \`owner_company_lists.list = 'early_access'\`) are already one row per owner, so a second user is more rows, not a schema rewrite.

## Scheduler

\`.github/workflows/poll.yml\` is scheduled every 15 minutes and the job is skipped unless the repository variable \`POLLER_ENABLED\` is the string \`true\`. The CLI also no-ops unless that variable is set or \`--once\` is passed. GitHub's hosted cron is the scheduler because Vercel Hobby crons are daily.

Secrets and variables, set in GitHub and not committed:

- Secret \`DATABASE_URL\`
- Variable \`POLLER_ENABLED\`=\`true\` when the cron should actually poll
- Optional variable \`PAY_BAR_USD\` (default 0, no bar), \`FIT_DISPATCH_MIN\` (default 4), \`SKIP_IF_NO_RANGE\` (default false)

\`npm run poll:import-tracker\` reads \`DATABASE_URL\`, takes distinct companies from a \`jobs\` table when that table has rows, otherwise from \`job_claims\`, otherwise from the owner's \`companies\` rows, probes ATS slugs, and upserts them as tier 1 with source \`tracker\`. It prints counts only. This environment had no \`DATABASE_URL\`, so the import was not run.

## Comparison

Lists fetched from GitHub raw files: SimplifyJobs/New-Grad-Positions README (default branch \`dev\`), vanshb03/New-Grad-2027 README and Canada.md, and the new-grad USA and international files in speedyapply/2027-SWE-College-Jobs and speedyapply/2027-AI-College-Jobs. Internship files are not part of the comparison. A list internship that still appears in a new-grad file is counted as out of scope. Rows are not deduped across those files, so a role on two lists counts twice. A miss whose apply link is Workday, Eightfold, iCIMS, or another unsupported host is counted as unsupported ATS even when that company is also absent from the registry.

SmartRecruiters' \`robots.txt\` is \`Disallow: /\` for every agent except LinkedInBot. The adapter is implemented and tested, and the live poller refuses those URLs instead of ignoring the file. None of the verified boards in this seed are SmartRecruiters for that reason.

${input.comparison}
`;
}
