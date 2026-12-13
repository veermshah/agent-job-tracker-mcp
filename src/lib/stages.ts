export const STAGES = ["saved", "applied", "screening", "assessment", "interviewing", "offer", "accepted", "rejected", "withdrawn"] as const;
export type Stage = (typeof STAGES)[number];

export const OPEN_STAGES: Stage[] = ["saved", "applied", "screening", "assessment", "interviewing", "offer"];
export const TERMINAL_STAGES: Stage[] = ["accepted", "rejected", "withdrawn"];

const RANK: Record<Stage, number> = {
  saved: 0,
  applied: 1,
  screening: 2,
  assessment: 3,
  interviewing: 4,
  offer: 5,
  accepted: 6,
  rejected: 7,
  withdrawn: 7,
};

export const EVENT_KINDS = [
  "saved",
  "applied",
  "application_received",
  "recruiter_reachout",
  "screen_scheduled",
  "assessment_invite",
  "assessment_completed",
  "interview_invite",
  "interview_scheduled",
  "interview_completed",
  "offer",
  "offer_accepted",
  "offer_declined",
  "rejection",
  "withdrawn",
  "follow_up_drafted",
  "follow_up_sent",
  "reply_received",
  "note",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

/** The stage an event implies, if any. */
export const EVENT_STAGE: Partial<Record<EventKind, Stage>> = {
  saved: "saved",
  applied: "applied",
  application_received: "applied",
  recruiter_reachout: "screening",
  screen_scheduled: "screening",
  assessment_invite: "assessment",
  assessment_completed: "assessment",
  interview_invite: "interviewing",
  interview_scheduled: "interviewing",
  interview_completed: "interviewing",
  offer: "offer",
  offer_accepted: "accepted",
  offer_declined: "withdrawn",
  rejection: "rejected",
  withdrawn: "withdrawn",
};

/** Events that mean the company contacted the user. */
export const INBOUND_KINDS = new Set<EventKind>([
  "application_received",
  "recruiter_reachout",
  "screen_scheduled",
  "assessment_invite",
  "interview_invite",
  "interview_scheduled",
  "offer",
  "rejection",
  "reply_received",
]);
export const OUTBOUND_KINDS = new Set<EventKind>(["applied", "follow_up_sent", "assessment_completed", "interview_completed"]);

/**
 * Next stage after an event. Stages only move forward, so a late "application received" email never drags an
 * interviewing application back to applied. Terminal outcomes (rejection, offer accepted, withdrawn) always win,
 * except that a closed application only reopens on a later, stronger signal (e.g. an interview after an auto-reject).
 */
export function nextStage(current: Stage, kind: EventKind): Stage {
  const implied = EVENT_STAGE[kind];
  if (!implied) return current;
  if (implied === "rejected" || implied === "withdrawn" || implied === "accepted") return implied;
  if (TERMINAL_STAGES.includes(current)) {
    return current === "rejected" && RANK[implied] >= RANK.screening ? implied : current;
  }
  return RANK[implied] > RANK[current] ? implied : current;
}

export const isStage = (s: string): s is Stage => (STAGES as readonly string[]).includes(s);
