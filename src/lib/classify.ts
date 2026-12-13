import { domainOf, parseAddress, prettyCompany } from "./normalize";
import { findMeetingTime } from "./when";

export const EMAIL_KINDS = [
  "application_received",
  "rejection",
  "assessment_invite",
  "assessment_completed",
  "interview_invite",
  "interview_scheduled",
  "interview_canceled",
  "offer",
  "recruiter_reachout",
  "job_alert",
  "not_job",
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

export type EmailInput = {
  messageId: string;
  threadId?: string | null;
  from: string;
  subject: string;
  date: string | Date;
  /** Plain-text body or snippet. Only used in memory; never stored beyond a short snippet. */
  text?: string | null;
};

export type Classification = {
  kind: EmailKind;
  confidence: number;
  ats: string | null;
  company: string | null;
  role: string | null;
  reqId: string | null;
  deadlineAt: Date | null;
  /** For interview_scheduled: when it happens. */
  scheduledAt: Date | null;
  /** For interview_scheduled: screen (recruiter or phone screen) or interview. */
  round: "screen" | "interview" | null;
  evidence: string[];
};

const ATS_DOMAINS: Array<[RegExp, string]> = [
  [/(^|\.)greenhouse(-mail)?\.io$/, "greenhouse"],
  [/(^|\.)lever\.co$/, "lever"],
  [/(^|\.)myworkday(jobs)?\.com$|(^|\.)workday\.com$/, "workday"],
  [/(^|\.)ashbyhq\.com$/, "ashby"],
  [/(^|\.)icims\.com$/, "icims"],
  [/(^|\.)smartrecruiters\.com$/, "smartrecruiters"],
  [/(^|\.)jobvite\.com$/, "jobvite"],
  [/(^|\.)workable(mail)?\.com$/, "workable"],
  [/(^|\.)taleo\.net$/, "taleo"],
  [/(^|\.)successfactors\.(com|eu)$/, "successfactors"],
  [/(^|\.)bamboohr\.com$/, "bamboohr"],
  [/(^|\.)breezy\.hr$/, "breezy"],
  [/(^|\.)applytojob\.com$/, "jazzhr"],
  [/(^|\.)rippling(-mail)?\.com$/, "rippling"],
  [/(^|\.)dover\.(com|io)$/, "dover"],
  [/(^|\.)joinhandshake\.com$/, "handshake"],
  [/(^|\.)gem\.com$/, "gem"],
];
const ASSESSMENT_DOMAINS = /(^|\.)(hackerrank|codesignal|codility|hirevue|testgorilla|mettl|byteboard|imocha|coderbyte|qualified|vervoe|pymetrics|harver|criteriacorp)\.(com|io|ai|net)$/;
const SCHEDULING_DOMAINS = /(^|\.)(goodtime\.io|calendly\.com|modernloop\.io|prelude\.co|paradox\.ai|yello\.co)$/;
const FREEMAIL = /^(gmail|googlemail|yahoo|outlook|hotmail|live|icloud|me|aol|proton|protonmail)\.(com|me|net)$/;
const BOARD_ALERTS = /(^|\.)(linkedin|indeed|glassdoor|ziprecruiter|monster|dice|wellfound|angel|simplify|jobright|builtin|levels)\.(com|co|jobs|fyi)$/;

type Rule = { re: RegExp; weight: number; label: string };

const R = (re: RegExp, weight: number, label: string): Rule => ({ re, weight, label });

const RULES: Record<Exclude<EmailKind, "job_alert" | "not_job" | "interview_scheduled" | "interview_canceled">, Rule[]> = {
  offer: [
    R(/\b(pleased|delighted|excited|happy) to (formally )?(offer|extend)\b/, 0.6, "offer phrase"),
    R(/\boffer letter\b/, 0.45, "offer letter"),
    R(/\bextend (you )?(an|a formal|the) offer\b/, 0.55, "extend an offer"),
    R(/\boffer of employment\b/, 0.55, "offer of employment"),
    R(/\byour offer (from|with|at)\b/, 0.45, "your offer"),
    R(/\bcongratulations\b[^.]{0,80}\boffer\b/, 0.45, "congratulations + offer"),
  ],
  rejection: [
    R(/\bregret to inform\b/, 0.6, "regret to inform"),
    R(/\b(not|won't|will not) (be )?(moving|move|proceeding|proceed|progressing|advancing) (forward|further|ahead)?\b/, 0.55, "not moving forward"),
    R(/\b(decided|chosen|elected) to (move forward|proceed|continue|pursue|go) (with )?(other|another|a different)\b/, 0.6, "chose other candidates"),
    R(/\bpursue other (candidates|applicants)\b/, 0.55, "pursue other candidates"),
    R(/\bno longer (being )?considered\b/, 0.5, "no longer considered"),
    R(/\b(position|role|req(uisition)?) has (now )?been (filled|closed)\b/, 0.5, "position filled"),
    R(/\b(were|have been|was) not selected\b/, 0.5, "not selected"),
    R(/\bwe have decided not to\b/, 0.5, "decided not to"),
    R(/\bmore closely (match|align)\b/, 0.35, "others more closely match"),
    R(/\bunfortunately\b/, 0.25, "unfortunately"),
  ],
  interview_invite: [
    R(/\b(invite|invitation|invited) (you )?to (an? |the )?(interview|phone screen|virtual onsite|onsite|superday|final round|technical)/, 0.55, "interview invitation"),
    R(/\binterview (invitation|invite|request|confirmation|scheduled|details)\b/, 0.5, "interview invite"),
    R(/\bschedule (an? |your |the |a time for (an? |your )?)?(interview|phone screen|screen|call|chat|conversation|technical)/, 0.4, "schedule interview"),
    R(/\b(phone|technical|virtual|video|onsite|on-site|final|first|second|hiring manager) (screen|interview|round)\b/, 0.3, "interview round"),
    R(/\b(your|share your|provide your) availability\b|\bavailable times\b|\bpick a time\b|\bselect a time\b/, 0.3, "availability ask"),
    R(/\bsuperday\b/, 0.5, "superday"),
    R(/\b(would like|like to|happy to|excited to) (move|moving) (you )?forward\b/, 0.35, "moving you forward"),
    R(/\bnext steps?\b/, 0.15, "next steps"),
  ],
  assessment_invite: [
    R(/\bonline assessment\b|\bcoding (challenge|assessment|test|exercise)\b|\btechnical assessment\b|\bskills? assessment\b/, 0.5, "assessment"),
    R(/\b(take[- ]home|game[- ]based assessment|hirevue|hackerrank|codesignal|codility|codesignal general coding)\b/, 0.4, "assessment vendor"),
    R(/\bcomplete (the|your|an|this) (assessment|challenge|test)\b/, 0.4, "complete the assessment"),
    R(/\b(assessment|challenge) (invitation|invite|link)\b/, 0.45, "assessment invite"),
  ],
  assessment_completed: [
    R(/\bthank(s| you) for (completing|taking|submitting) (the|your|our)? ?(assessment|challenge|test|interview)\b/, 0.6, "assessment completed"),
    R(/\b(we('ve| have)? )?received your (assessment|submission|test results)\b/, 0.45, "submission received"),
  ],
  recruiter_reachout: [
    R(/\bcame across your (profile|background|resume)\b/, 0.5, "came across your profile"),
    R(/\b(are|would) you (be )?(open|interested) (to|in)\b/, 0.3, "are you open to"),
    R(/\b(reaching|reach) out (to you )?(about|regarding|because)\b/, 0.3, "reaching out"),
    R(/\b(quick|brief|short) (chat|call|conversation)\b/, 0.25, "quick chat"),
    R(/\bI('m| am) a (technical )?recruiter\b|\btalent (partner|acquisition)\b/, 0.3, "recruiter intro"),
  ],
  application_received: [
    R(/\bthank(s| you) for (applying|your application|submitting your application|your interest in)\b/, 0.5, "thanks for applying"),
    R(/\b(we('ve| have)? )?(successfully )?received your (job )?application\b/, 0.55, "application received"),
    R(/\bapplication (has been |was )?(received|submitted|complete)\b/, 0.45, "application submitted"),
    R(/\byour application was sent to\b/, 0.6, "LinkedIn: application sent"),
    R(/\bindeed application:/, 0.6, "Indeed application"),
    R(/\b(will|we'll) (carefully )?review your (application|qualifications|resume|background)\b/, 0.3, "will review"),
  ],
};

const ALERT_RULES: Rule[] = [
  R(/\bjob alert\b|\bjobs? for you\b|\bnew jobs?\b|\brecommended jobs?\b|\bjobs you may be interested in\b|\bis hiring\b|\bjobs matching\b|\btop job picks\b|\bdaily digest\b/, 0.6, "job alert"),
  R(/\byour application was viewed\b|\bapplication was viewed\b/, 0.5, "viewed notice"),
];

/** A phrase that sits inside a conditional ("if we decide not to move forward") is weak evidence. */
const HEDGE = /\b(if|should|whether|in the event|may|might|once|when|until)\b[^.!?]{0,60}$/;

function scoreRules(text: string, rules: Rule[], evidence: string[]): number {
  let score = 0;
  for (const rule of rules) {
    const m = rule.re.exec(text);
    if (!m) continue;
    const before = text.slice(Math.max(0, m.index - 70), m.index);
    const w = HEDGE.test(before) ? rule.weight * 0.3 : rule.weight;
    score += w;
    evidence.push(rule.label);
  }
  return score;
}

const STRIP_SENDER =
  /\b(recruiting|recruitment|talent acquisition|talent|careers?|hiring( team)?|jobs|team|hr|people( ops)?|university( recruiting)?|campus( recruiting)?|no[- ]?reply|notifications?|via greenhouse|via lever|via workday|@ ?greenhouse|@ ?lever)\b/gi;

function cleanCompany(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw
    .replace(/["'’]s\b/g, "")
    .replace(STRIP_SENDER, " ")
    .replace(/[|:\-–—,!]+\s*$/g, "")
    .replace(/^\s*[|:\-–—,]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || s.length > 60 || /^(the|a|an|your|our|us|you)$/i.test(s)) return null;
  return s;
}

const COMPANY_PATTERNS: RegExp[] = [
  /\byour application was sent to ([^.!\n]+?)(?:\s*$|[.!\n])/i,
  /\b(?:applying|application|applied) (?:to|at|with) (?!the\b|a\b|an\b|our\b|this\b)([A-Z][\w&.'’ -]{1,50}?)(?:[!.,\n]|\s+-\s|\s+for\b|\s+has\b|\s+is\b|$)/,
  /\b(?:position|role|opening|opportunity|internship) (?:at|with) ([A-Z][\w&.'’ -]{1,50}?)(?:[!.,\n]|\s+-\s|\s+and\b|\s+has\b|$)/,
  /\binterest in (?:joining |working at |a career (?:at|with) )?(?!the\b|our\b|this\b)([A-Z][\w&.'’ -]{1,50}?)(?:[!.,\n]|\s+-\s|\s+and\b|$)/,
  /\b(?:[Oo]ffer|[Ii]nterview|[Nn]ext [Ss]teps|[Uu]pdate|[Ii]nvitation|[Cc]hat|[Cc]all) (?:from|with) ([A-Z][\w&.'’ -]{1,50}?)(?:[!.,\n]|\s+-\s|\s+for\b|$)/,
];
const SUBJECT_COMPANY_EXTRA = /^([A-Z][\w&.'’ ]{1,40}?)\s*(?:<>|\||-|–|:)\s*(?:[A-Z][\w ]+ )?(?:technical|phone|recruiter|final|onsite|virtual|coding|behavioral|hiring manager)?\s*(?:interview|screen|chat|call)\b/;
const SUBJECT_COMPANY = /^([A-Z][\w&.'’ -]{1,40}?) (?:application (?:update|status|received)|interview|online assessment|recruiting)\b/;

const ROLE_PATTERNS: RegExp[] = [
  /\bindeed application: ([^\n]+?)\s*$/im,
  /\b(?:for|to) (?:the|our) ((?:[A-Z0-9][\w/&+,.()'’-]*\s?){1,8}?)\s*(?:position|role|opening|job|internship)\b/,
  /\bapplication for (?:the )?((?:[A-Z0-9][\w/&+,.()'’-]*\s?){1,8}?)(?:\s+(?:position|role|opening)\b|\s+at\b|\s*[-–(,.!]|\s*$)/m,
  /\bapplying for (?:the )?((?:[A-Z0-9][\w/&+,.()'’-]*\s?){1,8}?)(?:\s+(?:position|role|opening)\b|\s+at\b|\s*[-–(,.!]|\s*$)/m,
  /\bposition of ((?:[A-Z0-9][\w/&+,.()'’-]*\s?){1,8}?)(?:\s+at\b|[.,!]|$)/m,
];

const REQ_PATTERNS = [/\b(?:job|req(?:uisition)?|posting)\s*(?:id|#|number|no\.?)\s*[:#]?\s*([A-Z]{0,4}[-_]?\d{3,})\b/i, /\b((?:JR|R|REQ)[-_]?\d{4,})\b/];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function parseDeadline(text: string, received: Date): Date | null {
  const rel = text.match(/\bwithin (\d{1,2}|one|two|three|five|seven) (business )?(days?|hours?)\b/i);
  if (rel) {
    const words: Record<string, number> = { one: 1, two: 2, three: 3, five: 5, seven: 7 };
    const n = Number(rel[1]) || words[rel[1]!.toLowerCase()] || 0;
    const ms = /hour/i.test(rel[3]!) ? n * 3_600_000 : n * 86_400_000;
    if (n) return new Date(received.getTime() + ms);
  }
  const abs = text.match(
    /\b(?:by|before|expires?(?: on)?|deadline(?: is|:)?|due(?: by| on)?|no later than)\s+(?:\w+day,?\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?/i,
  );
  if (abs) {
    const month = MONTHS.indexOf(abs[1]!.slice(0, 3).toLowerCase());
    const day = Number(abs[2]);
    let year = abs[3] ? Number(abs[3]) : received.getUTCFullYear();
    let d = new Date(Date.UTC(year, month, day, 23, 59));
    if (!abs[3] && d.getTime() < received.getTime() - 86_400_000) d = new Date(Date.UTC(++year, month, day, 23, 59));
    return d;
  }
  return null;
}

function firstMatch(patterns: RegExp[], ...texts: string[]): string | null {
  for (const t of texts) {
    for (const re of patterns) {
      const m = re.exec(t);
      if (m?.[1]) return m[1].trim();
    }
  }
  return null;
}

function cleanRole(raw: string | null): string | null {
  if (!raw) return null;
  const s = raw
    .replace(/\s+at\s+.*$/i, "")
    .replace(/\s*[-–(,]\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length >= 3 && s.length <= 90 ? s : null;
}

export function detectAts(fromAddress: string | null): string | null {
  const d = domainOf(fromAddress);
  if (!d) return null;
  for (const [re, name] of ATS_DOMAINS) if (re.test(d)) return name;
  return null;
}

/**
 * Rules-based classifier for job-search emails. Cheap, deterministic and explainable: every result carries the
 * phrases that drove it. Low-confidence results go to the review queue for an agent (or the user) to judge.
 */
export function classifyEmail(email: EmailInput, opts: { timezone?: string } = {}): Classification {
  const { name: fromName, address } = parseAddress(email.from);
  const domain = domainOf(address);
  const subject = email.subject ?? "";
  const body = (email.text ?? "").slice(0, 20_000);
  const hay = `${subject}\n${body}`.toLowerCase();
  const received = new Date(email.date);
  const ats = detectAts(address);
  const isAssessmentVendor = !!domain && ASSESSMENT_DOMAINS.test(domain);
  const isScheduler = !!domain && SCHEDULING_DOMAINS.test(domain);
  const isBoard = !!domain && BOARD_ALERTS.test(domain);

  const evidence: Record<string, string[]> = {};
  const scores: Partial<Record<EmailKind, number>> = {};
  for (const kind of Object.keys(RULES) as Array<keyof typeof RULES>) {
    evidence[kind] = [];
    scores[kind] = scoreRules(hay, RULES[kind], evidence[kind]!);
  }
  if (ats) {
    for (const k of ["application_received", "rejection", "interview_invite", "offer", "assessment_invite"] as const) {
      if ((scores[k] ?? 0) > 0) scores[k]! += 0.2;
    }
  }
  if (isAssessmentVendor) {
    scores.assessment_invite = (scores.assessment_invite ?? 0) + 0.45;
    evidence.assessment_invite!.push("sent by an assessment platform");
  }
  if (isScheduler) {
    scores.interview_invite = (scores.interview_invite ?? 0) + 0.35;
    evidence.interview_invite!.push("sent by a scheduling tool");
  }
  // A "thanks for applying" email often says "if selected, we will reach out to schedule an interview".
  if ((scores.application_received ?? 0) >= 0.5 && (scores.interview_invite ?? 0) < 0.5) scores.interview_invite = 0;
  // Recruiter outreach comes from a person, not an ATS robot.
  if (ats && ats !== "gem") scores.recruiter_reachout = (scores.recruiter_reachout ?? 0) * 0.4;
  // Completing an assessment beats being invited to one when both appear.
  if ((scores.assessment_completed ?? 0) >= 0.45) scores.assessment_invite = (scores.assessment_invite ?? 0) * 0.3;

  // Calendar invites and confirmations carry a time: an interview that is booked, not just requested.
  const invitePrefix = /^(?:updated )?invitation:|^invitation updated|^new event:|^accepted:/i.test(subject.trim());
  const canceled = /^(?:canceled|cancelled) (?:event|invitation)?:?|\binterview (?:has been )?cancel+ed\b/i.test(subject) || /\b(?:has been|was) cancel+ed\b/.test(hay.slice(0, 400));
  const meetingWords = /\b(interview|screen|screening|phone call|intro call|chat|superday|onsite|on-site|technical|coding|recruiter call|hiring manager|final round|panel)\b/;
  const confirmWords = /\b(interview|call|screen|meeting) (?:is |has been )?(?:confirmed|scheduled|booked)\b|\bconfirmation\b|\byou(?:'re| are) (?:all )?(?:set|confirmed|scheduled)\b|\bsee you (?:on|then)\b/;
  if ((invitePrefix || canceled || confirmWords.test(hay) || isScheduler) && meetingWords.test(hay)) {
    const when = findMeetingTime(`${subject}\n${body}`, received, opts.timezone ?? "America/Chicago");
    if (canceled) {
      const company = extractCompany({ subject: subject.replace(/^(?:canceled|cancelled) (?:event|invitation)?:?\s*/i, ""), body, fromName, address, domain, ats, isAssessmentVendor, isScheduler, isBoard });
      return { kind: "interview_canceled", confidence: 0.75, ats, company, role: null, reqId: null, deadlineAt: null, scheduledAt: when, round: null, evidence: ["cancellation notice"] };
    }
    if (when) {
      const screen = /\b(recruiter|phone screen|intro(?:ductory)? call|initial (?:call|chat|screen)|screening call|hr screen)\b/.test(hay);
      const inviteTitle = subject.replace(/^(?:updated )?invitation:\s*/i, "").replace(/\s+@\s+.*$/, "");
      const company = extractCompany({ subject: inviteTitle, body, fromName, address, domain, ats, isAssessmentVendor, isScheduler, isBoard });
      return {
        kind: "interview_scheduled",
        confidence: invitePrefix || confirmWords.test(hay) ? 0.85 : 0.7,
        ats,
        company,
        role: cleanRole(firstMatch(ROLE_PATTERNS, subject, body)),
        reqId: null,
        deadlineAt: null,
        scheduledAt: when,
        round: screen ? "screen" : "interview",
        evidence: [invitePrefix ? "calendar invite" : "interview confirmation", "meeting time found"],
      };
    }
  }

  const alertEvidence: string[] = [];
  const alertScore = scoreRules(hay, ALERT_RULES, alertEvidence) + (isBoard ? 0.2 : 0);

  // Precedence when signals are close: offer > rejection > interview > assessment > others.
  const order: EmailKind[] = ["offer", "rejection", "interview_invite", "assessment_completed", "assessment_invite", "recruiter_reachout", "application_received"];
  let best: EmailKind = "not_job";
  let bestScore = 0;
  for (const k of order) {
    const s = scores[k] ?? 0;
    if (s > bestScore + 0.1 || (bestScore === 0 && s > 0)) {
      best = k;
      bestScore = s;
    }
  }
  // A real application update beats an alert; an alert with no other signal is ignored.
  const appSent = (evidence.application_received ?? []).some((e) => e.startsWith("LinkedIn") || e.startsWith("Indeed"));
  if (alertScore >= 0.6 && !appSent && bestScore < 0.6) {
    return { kind: "job_alert", confidence: Math.min(0.95, 0.5 + alertScore / 2), ats, company: null, role: null, reqId: null, deadlineAt: null, scheduledAt: null, round: null, evidence: alertEvidence };
  }
  if (best === "not_job") {
    return { kind: "not_job", confidence: ats ? 0.4 : 0.85, ats, company: null, role: null, reqId: null, deadlineAt: null, scheduledAt: null, round: null, evidence: [] };
  }

  const company = extractCompany({ subject, body, fromName, address, domain, ats, isAssessmentVendor, isScheduler, isBoard });
  const role = cleanRole(firstMatch(ROLE_PATTERNS, subject, body));
  const reqId = firstMatch(REQ_PATTERNS, subject, body);
  const deadlineAt = best === "assessment_invite" || best === "offer" ? parseDeadline(body || subject, received) : null;
  const confidence = Math.round(Math.min(0.98, 0.35 + bestScore * 0.75) * 100) / 100;
  return { kind: best, confidence, ats, company, role, reqId, deadlineAt, scheduledAt: null, round: null, evidence: evidence[best] ?? [] };
}

function extractCompany(x: {
  subject: string;
  body: string;
  fromName: string | null;
  address: string | null;
  domain: string | null;
  ats: string | null;
  isAssessmentVendor: boolean;
  isScheduler: boolean;
  isBoard: boolean;
}): string | null {
  const fromText = cleanCompany(firstMatch(COMPANY_PATTERNS, x.subject, x.body) ?? firstMatch([SUBJECT_COMPANY, SUBJECT_COMPANY_EXTRA], x.subject));
  if (fromText) return fromText;
  const robotSender = x.ats || x.isAssessmentVendor || x.isScheduler || x.isBoard;
  if (x.ats === "workday" && x.address) {
    const tenant = x.address.split("@")[0]!;
    if (!/^(no-?reply|donotreply|notifications?)$/i.test(tenant)) return prettyCompany(tenant);
  }
  if (robotSender && x.fromName) return cleanCompany(x.fromName);
  if (!robotSender && x.domain && !FREEMAIL.test(x.domain)) {
    const parts = x.domain.split(".");
    const label = parts.length >= 2 ? parts[parts.length - 2]! : parts[0]!;
    if (label && !/^(mail|email|e|careers|jobs|talent)$/.test(label)) return prettyCompany(label);
  }
  return null;
}

export const EMAIL_EVENT: Partial<Record<EmailKind, string>> = {
  application_received: "application_received",
  rejection: "rejection",
  assessment_invite: "assessment_invite",
  assessment_completed: "assessment_completed",
  interview_invite: "interview_invite",
  interview_scheduled: "interview_scheduled",
  interview_canceled: "note",
  offer: "offer",
  recruiter_reachout: "recruiter_reachout",
};
