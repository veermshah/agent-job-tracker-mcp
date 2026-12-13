import type { Stage } from "./stages";

// Board constants and types with no server imports, so the client component can use them.

/** Columns shown open on the board, in pipeline order. */
export const BOARD_STAGES = ["saved", "applied", "screening", "assessment", "interviewing", "offer", "accepted"] as const satisfies readonly Stage[];
/** Closed outcomes, collapsed behind a toggle so they don't swamp the board. */
export const CLOSED_STAGES = ["rejected", "withdrawn"] as const satisfies readonly Stage[];

export const STAGE_LABELS: Record<Stage, string> = {
  saved: "Saved",
  applied: "Applied",
  screening: "Screening",
  assessment: "Assessment",
  interviewing: "Interviewing",
  offer: "Offer",
  accepted: "Accepted",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

export type BoardDue = { kind: "interview" | "screen" | "deadline" | "follow_up"; label: string; at: string; when: string; overdue: boolean };
export type BoardEvent = { id: string; kind: string; at: string; when: string; summary: string | null; by: string | null };
export type BoardCard = {
  id: string;
  company: string;
  title: string;
  stage: Stage;
  priority: number;
  daysSinceActivity: number;
  jobUrl: string | null;
  location: string | null;
  next: BoardDue | null;
  timeline: BoardEvent[];
  resume: { id: string; score: number } | null;
};
export type BoardColumn = { stage: Stage; label: string; closed: boolean; count: number; cards: BoardCard[] };
export type Board = { columns: BoardColumn[]; openCount: number; closedCount: number; timezone: string };
