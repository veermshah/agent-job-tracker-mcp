import type { AgentRow } from "./agents";
import type { Board } from "./board-shared";
import { compareTitles, normalizeCompany } from "./normalize";
import type { VelocityReport } from "./velocity";

/** Recruiting funnel. A later step counts in every earlier step. Conversion is each step divided by the one before it. */
export type FunnelReach = { response?: boolean; assessment?: boolean; interview?: boolean; offer?: boolean };

export type Funnel = {
  applied: number;
  response: number;
  assessment: number;
  interview: number;
  offer: number;
  conversion: { response: number | null; assessment: number | null; interview: number | null; offer: number | null };
};

function imply(row: FunnelReach) {
  const offer = !!row.offer;
  const interview = !!row.interview || offer;
  const assessment = !!row.assessment || interview;
  const response = !!row.response || assessment;
  return { response, assessment, interview, offer };
}

function pct(num: number, den: number): number | null {
  if (!den) return null;
  return Math.round((num / den) * 1000) / 10;
}

export function funnel(rows: FunnelReach[]): Funnel {
  const steps = rows.map(imply);
  const applied = rows.length;
  const response = steps.filter((s) => s.response).length;
  const assessment = steps.filter((s) => s.assessment).length;
  const interview = steps.filter((s) => s.interview).length;
  const offer = steps.filter((s) => s.offer).length;
  return {
    applied,
    response,
    assessment,
    interview,
    offer,
    conversion: {
      response: pct(response, applied),
      assessment: pct(assessment, response),
      interview: pct(interview, assessment),
      offer: pct(offer, interview),
    },
  };
}

const NUDGE_STAGES = new Set(["applied", "screening", "assessment", "interviewing", "offer"]);

/**
 * Same quiet-application rule as get_briefing: ghosted when nothing has come back for ghostAfterDays,
 * otherwise a check-in once the follow-up window has passed. An open follow-up already covers it.
 */
export function idleClass(input: {
  stage: string;
  idleDays: number;
  ghostAfterDays: number;
  followUpAfterDays: number;
  replied: boolean;
  hasContact: boolean;
  priority: number;
  hasOpenFollowUp: boolean;
}): "ghosted" | "check_in" | null {
  if (input.hasOpenFollowUp || !NUDGE_STAGES.has(input.stage)) return null;
  if (input.idleDays >= input.ghostAfterDays && !input.replied) return "ghosted";
  const threshold = input.stage === "applied" ? Math.max(input.followUpAfterDays, 10) : input.followUpAfterDays;
  const worthNudging = input.stage !== "applied" || input.hasContact || input.priority === 1;
  if (input.idleDays >= threshold && worthNudging) return "check_in";
  return null;
}

export type DupeRow = { id: string; company: string; title: string; urlKey: string | null };

export type DupeWarning = {
  a: { id: string; company: string; title: string };
  b: { id: string; company: string; title: string };
  reason: "same_title" | "same_url";
};

/** Likely duplicates only. Distinct roles at the same company stay separate. Nothing is merged. */
export function duplicateWarnings(rows: DupeRow[]): DupeWarning[] {
  const out: DupeWarning[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const left = rows[i]!;
      const right = rows[j]!;
      const sameUrl = !!left.urlKey && left.urlKey === right.urlKey;
      const titles = compareTitles(left.title, right.title);
      const sameRole = normalizeCompany(left.company) === normalizeCompany(right.company) && normalizeCompany(left.company) !== "" && titles.verdict === "same";
      if (!sameUrl && !sameRole) continue;
      out.push({
        a: { id: left.id, company: left.company, title: left.title },
        b: { id: right.id, company: right.company, title: right.title },
        reason: sameUrl ? "same_url" : "same_title",
      });
    }
  }
  return out;
}

export type DashFilters = {
  q: string;
  stage: string;
  applier: string;
  source: string;
  from: string;
  to: string;
  view: "board" | "table";
  sort: "applied" | "company" | "title" | "stage" | "idle" | "applier";
  dir: "asc" | "desc";
  page: number;
  id: string;
};

const SORTS = new Set(["applied", "company", "title", "stage", "idle", "applier"]);

function one(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value[0] : value;
  return (raw ?? "").trim();
}

export function parseFilters(sp: Record<string, string | string[] | undefined>): DashFilters {
  const sort = one(sp.sort);
  const dir = one(sp.dir);
  const page = Number(one(sp.page) || "1");
  const from = one(sp.from);
  const to = one(sp.to);
  return {
    q: one(sp.q).slice(0, 80),
    stage: one(sp.stage),
    applier: one(sp.applier),
    source: one(sp.source).slice(0, 80),
    from: /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : "",
    to: /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : "",
    view: one(sp.view) === "table" ? "table" : "board",
    sort: SORTS.has(sort) ? (sort as DashFilters["sort"]) : "applied",
    dir: dir === "asc" ? "asc" : "desc",
    page: Number.isInteger(page) && page > 0 ? page : 1,
    id: one(sp.id).slice(0, 64),
  };
}

export const PAGE_SIZE = 25;

export type DashRow = {
  id: string;
  company: string;
  title: string;
  stage: string;
  appliedOn: string | null;
  applier: string;
  source: string | null;
  url: string | null;
  location: string | null;
  priority: number;
  idleDays: number;
  closesAt: string | null;
  resumeUrl: string | null;
  answersUrl: string | null;
  meetsBar: boolean | null;
};

export type UpcomingItem = {
  applicationId: string;
  company: string;
  title: string;
  kind: "closes" | "assessment" | "interview" | "screen";
  at: string;
  day: string;
  label: string;
  overdue: boolean;
};

export type StaleItem = { id: string; company: string; title: string; stage: string; idleDays: number; kind: "ghosted" | "check_in" };

export type CapItem = { companyKey: string; used: number; limit: number };

export type DashDetail = {
  id: string;
  company: string;
  title: string;
  stage: string;
  notes: string | null;
  appliedOn: string | null;
  source: string | null;
  applier: string;
  url: string | null;
  resumeUrl: string | null;
  answersUrl: string | null;
  timeline: Array<{ id: string; kind: string; at: string; summary: string | null; by: string | null }>;
  outcomes: Array<{ kind: string; on: string | null; notes: string | null }>;
  ats: { pages: number | null; keywordScore: number | null; score: number | null; layoutPass: boolean | null; fixes: string[]; previewUrl: string | null } | null;
};

export type DashboardData = {
  filters: DashFilters;
  total: number;
  rows: DashRow[];
  board: Board | null;
  velocity: VelocityReport;
  funnel: Funnel;
  upcoming: UpcomingItem[];
  stale: StaleItem[];
  caps: CapItem[];
  dupes: DupeWarning[];
  detail: DashDetail | null;
  payBarUsd: number;
  sources: string[];
  agents: AgentRow[];
};

export function filtersToQuery(filters: DashFilters, patch: Partial<DashFilters> = {}): string {
  const next = { ...filters, ...patch };
  const p = new URLSearchParams();
  if (next.q) p.set("q", next.q);
  if (next.stage) p.set("stage", next.stage);
  if (next.applier) p.set("applier", next.applier);
  if (next.source) p.set("source", next.source);
  if (next.from) p.set("from", next.from);
  if (next.to) p.set("to", next.to);
  if (next.view === "table") p.set("view", "table");
  if (next.sort !== "applied") p.set("sort", next.sort);
  if (next.dir !== "desc") p.set("dir", next.dir);
  if (next.page > 1) p.set("page", String(next.page));
  if (next.id) p.set("id", next.id);
  const s = p.toString();
  return s ? `?${s}` : "";
}
