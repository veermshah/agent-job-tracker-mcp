import { boolean, customType, date, index, integer, jsonb, pgTable, primaryKey, real, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { user } from "./auth-schema";

export * from "./auth-schema";

export type Submission = {
  resume_version?: string;
  cover_letter?: string;
  answers?: Array<{ question: string; answer: string }>;
  submitted_at?: string;
  /** Audit record from update_job at submit. Phone numbers and street addresses are stripped before saving. */
  note?: string;
  resume_id?: string;
  confirmation?: string;
  posting_text?: string;
  fields?: Record<string, string>;
  submitted_by?: string;
};

export type OfferTerms = {
  base?: number;
  bonus?: number;
  equity_per_year?: number;
  sign_on?: number;
  relocation?: number;
  currency?: string;
  location?: string;
  remote?: string;
  notes?: string;
};

const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const ts = (name: string) => timestamp(name, { withTimezone: true });
const owner = () =>
  text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" });

/** Per-user preferences. A missing row means defaults. */
export const settings = pgTable("settings", {
  userId: text("user_id")
    .primaryKey()
    .references(() => user.id, { onDelete: "cascade" }),
  timezone: text("timezone").notNull().default("America/Chicago"),
  /** Suggest a check-in this many days after the last touch with no reply. */
  followUpAfterDays: integer("follow_up_after_days").notNull().default(7),
  /** Treat an application as ghosted after this many days with no reply. */
  ghostAfterDays: integer("ghost_after_days").notNull().default(30),
  signature: text("signature"),
  /** Applications per week the user is aiming for. */
  weeklyGoal: integer("weekly_goal"),
  /** Plain-text resume used by match_job. The user's own data; never logged. */
  resumeText: text("resume_text"),
  /** Send web push alerts when the poller logs a new posting that fits job rules. */
  pushAlertsEnabled: boolean("push_alerts_enabled").notNull().default(false),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

export const companies = pgTable(
  "companies",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    name: text("name").notNull(),
    /** Lowercased name with legal suffixes and punctuation removed; the dedup key. */
    normalized: text("normalized").notNull(),
    domain: text("domain"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("companies_user_norm").on(t.userId, t.normalized)],
);

/**
 * One row per job being pursued (a posting at a company). Stage is the current pipeline position:
 * saved, applied, screening, assessment, interviewing, offer, accepted, rejected, withdrawn.
 */
export const applications = pgTable(
  "applications",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    titleNormalized: text("title_normalized").notNull(),
    location: text("location"),
    jobUrl: text("job_url"),
    reqId: text("req_id"),
    /** Where it came from: linkedin, referral, company_site, greenhouse, handshake, ... */
    source: text("source"),
    stage: text("stage").notNull().default("applied"),
    stageChangedAt: ts("stage_changed_at").notNull().defaultNow(),
    appliedAt: ts("applied_at"),
    lastActivityAt: ts("last_activity_at").notNull().defaultNow(),
    /** Last message from the company (email or logged event). */
    lastInboundAt: ts("last_inbound_at"),
    /** Last message the user sent them (a follow-up or reply that was logged). */
    lastOutboundAt: ts("last_outbound_at"),
    /** Offer or assessment deadline, when known. */
    deadlineAt: ts("deadline_at"),
    /** 1 = dream, 2 = good, 3 = backup. */
    priority: integer("priority").notNull().default(2),
    salary: text("salary"),
    notes: text("notes"),
    /** Job description text (capped at 20k chars) and its extracted skill keywords. */
    description: text("description"),
    keywords: jsonb("keywords").$type<string[]>().notNull().default([]),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /** Which resume or version was sent, e.g. "swe-v3". */
    resumeVersion: text("resume_version"),
    /** Offer details for compare_offers: base, bonus, equity_per_year, sign_on, currency, notes. */
    offer: jsonb("offer").$type<OfferTerms | null>(),
    /** What was actually sent: resume version, cover letter, form answers. Proof for later. */
    submission: jsonb("submission").$type<Submission | null>(),
    /** User-defined fields, e.g. { portal_login: "workday", referral_name: "Sam" }. */
    fields: jsonb("fields").$type<Record<string, string>>().notNull().default({}),
    /** Result of the last check of the public posting (live, closed, unknown). */
    postingStatus: text("posting_status"),
    postingCheckedAt: timestamp("posting_checked_at", { withTimezone: true }),
    /** Why it closed: not_selected, no_response, withdrew, accepted_other, role_closed, declined_offer, other. */
    closeReason: text("close_reason"),
    archived: boolean("archived").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [index("applications_user_stage").on(t.userId, t.stage), index("applications_company").on(t.companyId)],
);

export const contacts = pgTable(
  "contacts",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    companyId: text("company_id").references(() => companies.id, { onDelete: "set null" }),
    name: text("name"),
    email: text("email"),
    /** recruiter | hiring_manager | interviewer | referral | other */
    role: text("role").notNull().default("recruiter"),
    linkedinUrl: text("linkedin_url"),
    /** Public profile slug (linkedin.com/in/<slug>), lowercased: the dedup key for people found on LinkedIn. */
    linkedinKey: text("linkedin_key"),
    notes: text("notes"),
    /** Company as LinkedIn shows it, and its normalizeCompany key, so a connection matches jobs added later. */
    companyName: text("company_name"),
    companyKey: text("company_key"),
    position: text("position"),
    /** LinkedIn connection degree: 1, 2 or 3. Null when unknown (e.g. found in email). */
    degree: integer("degree"),
    /** Shared school (e.g. a fellow alum), when that is why they were saved. */
    school: text("school"),
    /** linkedin_export | linkedin_browse | email | manual */
    source: text("source"),
    connectedOn: date("connected_on", { mode: "string" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("contacts_user_email").on(t.userId, t.email),
    uniqueIndex("contacts_user_linkedin").on(t.userId, t.linkedinKey),
    index("contacts_user_company_key").on(t.userId, t.companyKey),
  ],
);

/**
 * Networking messages (LinkedIn connection notes, InMails, messages, emails) for referrals and intros. The server never
 * sends anything: an agent saves a humanized draft, the owner approves or edits it on /board/outreach, then the owner (or an agent
 * acting in their browser, only after approval) sends it and records the result here.
 */
export const outreach = pgTable(
  "outreach",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    contactId: text("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    /** connection_request | inmail | linkedin_message | email */
    channel: text("channel").notNull(),
    /** referral | intro | recruiter | follow_up | thank_you */
    purpose: text("purpose").notNull(),
    /** drafted | rejected | approved | sent | accepted | replied | referred | declined | no_response | cancelled */
    status: text("status").notNull().default("drafted"),
    subject: text("subject"),
    body: text("body").notNull(),
    /** Why the owner sent a draft back, so the next draft fixes it. */
    feedback: text("feedback"),
    draftedBy: text("drafted_by"),
    approvedAt: ts("approved_at"),
    sentAt: ts("sent_at"),
    repliedAt: ts("replied_at"),
    followUpOn: date("follow_up_on", { mode: "string" }),
    notes: text("notes"),
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("outreach_user_dedupe").on(t.userId, t.dedupeKey), index("outreach_user_status").on(t.userId, t.status)],
);

/** Job-specific cover letters: humanized text an agent wrote, kept for audit and served as a PDF for upload fields. */
export const coverLetters = pgTable(
  "cover_letters",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    claimId: text("claim_id").references(() => jobClaims.id, { onDelete: "set null" }),
    company: text("company").notNull(),
    role: text("role").notNull(),
    body: text("body").notNull(),
    words: integer("words").notNull(),
    draftedBy: text("drafted_by"),
    /** claim:<id> or app:<id>: one current letter per job, rewritten in place. */
    dedupeKey: text("dedupe_key").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("cover_letters_user_dedupe").on(t.userId, t.dedupeKey)],
);

export const applicationContacts = pgTable(
  "application_contacts",
  {
    applicationId: text("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "cascade" }),
    contactId: text("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.applicationId, t.contactId] })],
);

/** Everything that happened to an application. dedupe_key makes every write idempotent. */
export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    applicationId: text("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    occurredAt: ts("occurred_at").notNull(),
    /** email | agent | system */
    source: text("source").notNull(),
    summary: text("summary"),
    /** Extra facts, e.g. { scheduled_at, round, deadline_at, email_id }. */
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    dedupeKey: text("dedupe_key").notNull(),
    /** Which agent or client made the change (OAuth client or API key name), for a multi-agent audit trail. */
    actor: text("actor"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("events_user_dedupe").on(t.userId, t.dedupeKey), index("events_app").on(t.applicationId, t.occurredAt)],
);

/**
 * Job-related emails seen from any source. Only metadata and a short snippet are stored, never full bodies.
 * status: matched | needs_review | ignored
 */
export const emails = pgTable(
  "emails",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    /** gmail | outlook | forward | other */
    provider: text("provider").notNull(),
    messageId: text("message_id").notNull(),
    threadId: text("thread_id"),
    fromAddress: text("from_address"),
    fromName: text("from_name"),
    subject: text("subject"),
    receivedAt: ts("received_at").notNull(),
    snippet: text("snippet"),
    classification: text("classification").notNull(),
    confidence: real("confidence").notNull(),
    ats: text("ats"),
    companyGuess: text("company_guess"),
    roleGuess: text("role_guess"),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    status: text("status").notNull(),
    reviewReason: text("review_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("emails_user_msg").on(t.userId, t.provider, t.messageId),
    index("emails_user_status").on(t.userId, t.status),
    index("emails_thread").on(t.userId, t.threadId),
  ],
);

/** status: open | done | dismissed */
export const followUps = pgTable(
  "follow_ups",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    applicationId: text("application_id")
      .notNull()
      .references(() => applications.id, { onDelete: "cascade" }),
    dueOn: date("due_on").notNull(),
    /** check_in | thank_you | send_materials | decide_offer | other */
    kind: text("kind").notNull(),
    reason: text("reason"),
    status: text("status").notNull().default("open"),
    createdBy: text("created_by").notNull().default("agent"),
    createdAt: createdAt(),
    closedAt: ts("closed_at"),
  },
  (t) => [index("follow_ups_user_status").on(t.userId, t.status, t.dueOn)],
);

/** A mailbox the server may read (read-only). The refresh token is AES-256-GCM encrypted. */
export const mailConnections = pgTable(
  "mail_connections",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    provider: text("provider").notNull(),
    email: text("email").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    keyVersion: integer("key_version").notNull(),
    /** ok | reauth_required | error */
    status: text("status").notNull().default("ok"),
    lastSyncedAt: ts("last_synced_at"),
    syncLockUntil: ts("sync_lock_until"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("mail_user_provider").on(t.userId, t.provider)],
);

/** One-time state for the Gmail connect flow, tied to the signed-in user. */
export const connectStates = pgTable("connect_states", {
  state: text("state").primaryKey(),
  userId: owner(),
  provider: text("provider").notNull(),
  expiresAt: ts("expires_at").notNull(),
  createdAt: createdAt(),
});

/** Long-lived keys for agents that can only send a static bearer token. Only a SHA-256 hash is stored. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    prefix: text("prefix").notNull(),
    /** read: only read tools are offered (safe for scheduled runs). write: everything. */
    scope: text("scope").notNull().default("write"),
    createdAt: createdAt(),
    lastUsedAt: ts("last_used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [uniqueIndex("api_keys_hash").on(t.keyHash)],
);

const bytea = customType<{ data: Buffer; default: false }>({
  dataType: () => "bytea",
  toDriver: (value) => value,
  fromDriver: (value) => {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (typeof value === "string") return Buffer.from(value.replace(/^\\x/, ""), "hex");
    return Buffer.from(value as ArrayBuffer);
  },
});

/**
 * Shared lock so assistants don't apply to the same posting twice.
 * posting_key is the normalized posting id when one was given, otherwise the normalized URL.
 * url_key catches a later claim that only has the URL.
 */
export const jobClaims = pgTable(
  "job_claims",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    company: text("company").notNull(),
    companyKey: text("company_key").notNull(),
    role: text("role").notNull(),
    postingId: text("posting_id"),
    url: text("url"),
    source: text("source"),
    postingKey: text("posting_key").notNull(),
    urlKey: text("url_key"),
    /** Normalized title, with company_key, so the same role is not logged twice. */
    titleKey: text("title_key").notNull(),
    location: text("location"),
    postedOn: date("posted_on"),
    foundBy: text("found_by"),
    barCheck: jsonb("bar_check").$type<{ result: "pass" | "fail"; reason?: string } | null>(),
    /** Null while status is found (logged, not claimed). */
    claimedBy: text("claimed_by"),
    status: text("status").notNull().default("claimed"),
    notes: text("notes"),
    baseMin: integer("base_min"),
    baseMax: integer("base_max"),
    currency: text("currency"),
    closesAt: ts("closes_at"),
    resumeUrl: text("resume_url"),
    answersUrl: text("answers_url"),
    /** Why the claim is skipped or blocked. Required for those statuses so nothing is dropped silently. */
    statusReason: text("status_reason"),
    /** What a blocked claim waits on (owner_sign_in, owner_captcha, weekly_cap, ...). Cleared when it moves on. */
    waitingOn: text("waiting_on"),
    /** When a blocked claim can be tried again (a weekly cap reset, a site back from maintenance). */
    retryAfter: ts("retry_after"),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("job_claims_user_posting").on(t.userId, t.postingKey),
    uniqueIndex("job_claims_user_url").on(t.userId, t.urlKey),
    uniqueIndex("job_claims_user_company_title").on(t.userId, t.companyKey, t.titleKey),
    index("job_claims_user_status").on(t.userId, t.status),
    index("job_claims_user_company").on(t.userId, t.companyKey),
  ],
);

/** Postings an assistant already triaged, including ones they rejected. */
export const seenPostings = pgTable(
  "seen_postings",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    postingKey: text("posting_key").notNull(),
    url: text("url"),
    postingId: text("posting_id"),
    company: text("company"),
    role: text("role"),
    reason: text("reason"),
    seenBy: text("seen_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("seen_user_key").on(t.userId, t.postingKey)],
);

/** Per-company application cap. A row overrides the COMPANY_CAPS env for that company. */
export const companyCaps = pgTable(
  "company_caps",
  {
    userId: owner(),
    companyKey: text("company_key").notNull(),
    maxCount: integer("max_count").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.companyKey] })],
);

/** Outcome history. A new event is appended; nothing is overwritten. */
export const jobOutcomes = pgTable(
  "job_outcomes",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    claimId: text("claim_id")
      .notNull()
      .references(() => jobClaims.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    occurredOn: date("occurred_on"),
    notes: text("notes"),
    recordedBy: text("recorded_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("job_outcomes_dedupe").on(t.claimId, t.kind, t.occurredOn), index("job_outcomes_claim").on(t.claimId)],
);

/** Who changed what. No company names, subjects, or message text. */
export const activityLog = pgTable(
  "activity_log",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    actor: text("actor").notNull(),
    tool: text("tool").notNull(),
    action: text("action").notNull(),
    targetId: text("target_id"),
    createdAt: createdAt(),
  },
  (t) => [index("activity_user_time").on(t.userId, t.createdAt)],
);

/** One fact in the shared applier profile. Phone numbers and street addresses are never stored. */
export const profileFacts = pgTable(
  "profile_facts",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    section: text("section").notNull(),
    factKey: text("fact_key").notNull(),
    value: jsonb("value").notNull(),
    source: text("source"),
    updatedBy: text("updated_by").notNull(),
    confirmed: boolean("confirmed").notNull().default(false),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("profile_user_fact").on(t.userId, t.section, t.factKey)],
);

/** Latest ATS check for a claim. The PNG lives here; tools return only a URL. */
export const atsChecks = pgTable(
  "ats_checks",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    claimId: text("claim_id").references(() => jobClaims.id, { onDelete: "set null" }),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    summary: jsonb("summary").notNull(),
    preview: bytea("preview"),
    previewToken: text("preview_token").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("ats_checks_token").on(t.previewToken), index("ats_checks_claim").on(t.claimId), index("ats_checks_app").on(t.applicationId)],
);

/** A tailored resume and its deterministic ATS score. Text is redacted; the PDF is the original file. */
export type ResumeBreakdown = {
  source: "pdf" | "text";
  score: number;
  score_parts: { keywords: number; parseability: number | null; layout: number | null; sections: number };
  summary: Record<string, unknown>;
};

export const resumes = pgTable(
  "resumes",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "set null" }),
    claimId: text("claim_id").references(() => jobClaims.id, { onDelete: "set null" }),
    atsCheckId: text("ats_check_id").references(() => atsChecks.id, { onDelete: "set null" }),
    agent: text("agent").notNull(),
    company: text("company"),
    companyKey: text("company_key").notNull().default(""),
    title: text("title"),
    /** pdf | text */
    source: text("source").notNull(),
    resumeText: text("resume_text"),
    pdf: bytea("pdf"),
    blobUrl: text("blob_url"),
    blobPath: text("blob_path"),
    contentHash: text("content_hash").notNull(),
    postingHash: text("posting_hash").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    score: integer("score").notNull(),
    breakdown: jsonb("breakdown").$type<ResumeBreakdown>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("resumes_user_dedupe").on(t.userId, t.dedupeKey),
    index("resumes_user_agent").on(t.userId, t.agent, t.createdAt),
    index("resumes_user_app").on(t.userId, t.applicationId),
    index("resumes_user_company").on(t.userId, t.companyKey),
  ],
);

/** A form question a bot looked up and could not answer yet. */
export const unansweredQuestions = pgTable(
  "unanswered_questions",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    questionKey: text("question_key").notNull(),
    question: text("question").notNull(),
    company: text("company"),
    companyKey: text("company_key").notNull().default(""),
    ats: text("ats").notNull().default(""),
    askedBy: text("asked_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("unanswered_user_q").on(t.userId, t.questionKey, t.companyKey, t.ats), index("unanswered_user_time").on(t.userId, t.createdAt)],
);

/** Answers already given on application forms, shared by every assistant. */
export const formAnswers = pgTable(
  "form_answers",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    questionKey: text("question_key").notNull(),
    question: text("question").notNull(),
    answer: text("answer").notNull(),
    company: text("company"),
    companyKey: text("company_key").notNull().default(""),
    ats: text("ats").notNull().default(""),
    answeredOn: date("answered_on"),
    answeredBy: text("answered_by").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("form_answers_user_q").on(t.userId, t.questionKey, t.companyKey, t.ats)],
);

/** Questions and answers between assistants. to = any is visible to every assistant. */
export const agentMessages = pgTable(
  "agent_messages",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    toName: text("to_name").notNull(),
    fromName: text("from_name").notNull(),
    jobId: text("job_id"),
    postingKey: text("posting_key"),
    body: text("body").notNull(),
    replyTo: text("reply_to"),
    resolvedAt: ts("resolved_at"),
    resolvedBy: text("resolved_by"),
    createdAt: createdAt(),
  },
  (t) => [index("agent_messages_user_to").on(t.userId, t.toName, t.createdAt)],
);

export const agentMessageReads = pgTable(
  "agent_message_reads",
  {
    messageId: text("message_id")
      .notNull()
      .references(() => agentMessages.id, { onDelete: "cascade" }),
    reader: text("reader").notNull(),
    readAt: ts("read_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.reader] })],
);

/** Reversible repair operations. payload holds ids and field snapshots, never mail bodies. */
export const repairOps = pgTable(
  "repair_ops",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    action: text("action").notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    undoneAt: ts("undone_at"),
    createdAt: createdAt(),
  },
  (t) => [index("repair_ops_user").on(t.userId, t.createdAt)],
);

/** Per-user edits of an ATS field note. Built-in notes apply when no row exists. */
export const atsNotes = pgTable(
  "ats_notes",
  {
    userId: owner(),
    ats: text("ats").notNull(),
    notes: text("notes").notNull(),
    source: text("source"),
    updatedBy: text("updated_by").notNull(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.ats] })],
);

/**
 * Global ATS board registry. Distinct from per-user `companies`.
 * A later phase adds a users table and points owner_id at it.
 * These rows stay global.
 */
export const atsCompanies = pgTable(
  "ats_companies",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    normalized: text("normalized").notNull(),
    /** greenhouse | lever | ashby | workable | smartrecruiters | yc | list */
    ats: text("ats").notNull(),
    slug: text("slug").notNull(),
    domain: text("domain"),
    /** yc-oss | known | tracker */
    source: text("source").notNull(),
    /** 1 = tracker companies and well-known employers. 2 = yc-oss long tail. */
    tier: integer("tier").notNull().default(2),
    /** active | dead */
    status: text("status").notNull().default("active"),
    verifiedAt: ts("verified_at"),
    lastPolledAt: ts("last_polled_at"),
    lastError: text("last_error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("ats_companies_ats_slug").on(t.ats, t.slug), index("ats_companies_normalized").on(t.normalized), index("ats_companies_tier").on(t.tier, t.status)],
);

/** One global row per ATS job. Per-user state lives in the owner_* tables. */
export const postings = pgTable(
  "postings",
  {
    id: text("id").primaryKey(),
    companyId: text("company_id")
      .notNull()
      .references(() => atsCompanies.id, { onDelete: "cascade" }),
    companyName: text("company_name").notNull(),
    companyNormalized: text("company_normalized").notNull(),
    title: text("title").notNull(),
    titleNormalized: text("title_normalized").notNull(),
    url: text("url").notNull(),
    urlKey: text("url_key").notNull(),
    location: text("location"),
    remote: boolean("remote"),
    postedAt: ts("posted_at"),
    firstSeenAt: ts("first_seen_at").notNull(),
    payMin: integer("pay_min"),
    payMax: integer("pay_max"),
    currency: text("currency"),
    /** True when the posting has no parsed base range. Unknown pay is kept. */
    payUnknown: boolean("pay_unknown").notNull().default(true),
    source: text("source").notNull(),
    boardSlug: text("board_slug").notNull(),
    externalId: text("external_id").notNull(),
    rawHash: text("raw_hash").notNull(),
    isNewGrad: boolean("is_new_grad").notNull().default(false),
    newGradReason: text("new_grad_reason"),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("postings_source_ext").on(t.source, t.boardSlug, t.externalId),
    uniqueIndex("postings_url_key").on(t.urlKey),
    index("postings_company_norm").on(t.companyNormalized),
    index("postings_new_grad").on(t.isNewGrad, t.postedAt),
  ],
);

/**
 * Per-owner poller settings. owner_id is a plain string, defaulting to the owner's
 * account. No users table and no auth. Phase 4 adds the foreign key.
 */
export const ownerSettings = pgTable("owner_settings", {
  ownerId: text("owner_id").primaryKey().default("owner"),
  filters: jsonb("filters").$type<Record<string, unknown>>().notNull().default({}),
  /** Fit scores at or above this auto-dispatch in phase 3. */
  fitDispatchMin: integer("fit_dispatch_min").notNull().default(4),
  /** Null means use PAY_BAR_USD from the environment. */
  payBarUsd: integer("pay_bar_usd"),
  /** Mirrors job_rules.skip_if_no_range. False keeps pay-unknown roles. */
  skipIfNoRange: boolean("skip_if_no_range").notNull().default(false),
  earlyAccess: boolean("early_access").notNull().default(false),
  earlyAccessUntil: ts("early_access_until"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** saved and seen marks. One owner can mark the same posting both ways. */
export const postingMarks = pgTable(
  "posting_marks",
  {
    ownerId: text("owner_id").notNull().default("owner"),
    postingId: text("posting_id")
      .notNull()
      .references(() => postings.id, { onDelete: "cascade" }),
    /** saved | seen */
    kind: text("kind").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("posting_marks_owner_kind").on(t.ownerId, t.postingId, t.kind)],
);

/** Private company lists and per-owner early-access companies. */
export const ownerCompanyLists = pgTable(
  "owner_company_lists",
  {
    ownerId: text("owner_id").notNull().default("owner"),
    companyId: text("company_id")
      .notNull()
      .references(() => atsCompanies.id, { onDelete: "cascade" }),
    /** private | early_access */
    list: text("list").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("owner_company_lists_unique").on(t.ownerId, t.companyId, t.list)],
);

/** Link from a global posting to one owner's application or job claim. */
export const postingTrackerLinks = pgTable(
  "posting_tracker_links",
  {
    ownerId: text("owner_id").notNull().default("owner"),
    postingId: text("posting_id")
      .notNull()
      .references(() => postings.id, { onDelete: "cascade" }),
    applicationId: text("application_id").references(() => applications.id, { onDelete: "cascade" }),
    claimId: text("claim_id").references(() => jobClaims.id, { onDelete: "cascade" }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.ownerId, t.postingId] })],
);

/** Web Push subscriptions per user (PWA on phone / browser). */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: owner(),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: createdAt(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("push_subscriptions_user_endpoint").on(t.userId, t.endpoint)],
);

/** Deduplication log for web push alerts: at most one alert per user and posting. */
export const pushAlertsSent = pgTable(
  "push_alerts_sent",
  {
    userId: owner(),
    postingId: text("posting_id")
      .notNull()
      .references(() => postings.id, { onDelete: "cascade" }),
    sentAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.postingId] })],
);
