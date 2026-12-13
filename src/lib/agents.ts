import { addDays, mondayOf } from "./velocity";

/**
 * One agent id for claimed_by, found_by, and source.
 * Blank is unassigned. Claude's aliases collapse. Every other value is kept, lowercased and trimmed.
 */
export function agentKey(raw: string | null | undefined): string {
  if (raw == null) return "unassigned";
  const s = raw.trim().toLowerCase();
  if (!s) return "unassigned";
  if (CLAUDE_ALIASES.has(s)) return "claude";
  return s;
}

const CLAUDE_ALIASES = new Set(["claude", "claude.ai", "claude.ai/manual", "claude duet", "claude-duet", "duet", "claude code"]);

/** Bots compete as families: every grok-job-applier-N is Grok. Unknown agents are their own family. */
export function agentFamily(agent: string): string {
  const key = agentKey(agent);
  if (key.startsWith("grok")) return "grok";
  return key;
}

const FAMILY_LABELS: Record<string, string> = { claude: "Claude Duet", muse: "Muse", grok: "Grok Bot", unassigned: "Unassigned" };

export function familyLabel(family: string): string {
  return FAMILY_LABELS[family] ?? family.charAt(0).toUpperCase() + family.slice(1);
}

/** Short display name for one agent instance, e.g. grok-job-applier-2 is Grok 2. */
export function agentLabel(agent: string): string {
  const key = agentKey(agent);
  const grok = key.match(/^grok(?:-job-applier)?(?:-(\d+))?$/);
  if (grok) return grok[1] ? `Grok ${grok[1]}` : "Grok";
  return familyLabel(key);
}

/** First non-blank of claimed_by, found_by, then source. */
export function agentFrom(input: { claimedBy?: string | null; foundBy?: string | null; source?: string | null }): string {
  for (const value of [input.claimedBy, input.foundBy, input.source]) {
    if (value && value.trim()) return agentKey(value);
  }
  return "unassigned";
}

/** SQL twin of agentKey, so a query and the dashboard use the same map. */
export function agentKeySql(expr: string): string {
  const normalized = `lower(btrim(coalesce(${expr}, '')))`;
  return `case when ${normalized} = '' then 'unassigned' when ${normalized} in ('claude', 'claude.ai', 'claude.ai/manual', 'claude duet', 'claude-duet', 'duet', 'claude code') then 'claude' else ${normalized} end`;
}

export function agentIdentitySql(claimed: string, found: string, source: string): string {
  const first = `coalesce(nullif(btrim(${claimed}), ''), nullif(btrim(${found}), ''), nullif(btrim(${source}), ''))`;
  return agentKeySql(first);
}

/** Monday through Sunday, America/Chicago calendar days, for the week that contains `today`. */
export function chicagoWeek(today: string): { start: string; end: string } {
  const start = mondayOf(today);
  return { start, end: addDays(start, 6) };
}

/** Percents with one decimal. Null when nothing was submitted. */
export function agentRates(submitted: number, responded: number, interviewed: number): { responseRate: number | null; interviewRate: number | null } {
  if (submitted <= 0) return { responseRate: null, interviewRate: null };
  const pct = (n: number) => Math.round((n / submitted) * 1000) / 10;
  return { responseRate: pct(responded), interviewRate: pct(interviewed) };
}

export type AgentSubmission = { agent: string; day: string; responded: boolean; interviewed: boolean };
export type AgentRow = {
  agent: string;
  today: number;
  week: number;
  allTime: number;
  responseRate: number | null;
  interviewRate: number | null;
  open: number;
  stale: number;
};

/** today and week are Chicago calendar windows. since/until, when set, limit which submitted rows count. */
export function agentLeaderboard(input: {
  submissions: AgentSubmission[];
  claims: Array<{ agent: string; open: boolean; stale: boolean }>;
  today: string;
  since?: string | null;
  until?: string | null;
}): AgentRow[] {
  const week = chicagoWeek(input.today);
  const since = input.since || null;
  const until = input.until || null;
  const inRange = (day: string) => (!since || day >= since) && (!until || day <= until);
  const byAgent = new Map<string, { today: number; week: number; allTime: number; responded: number; interviewed: number; open: number; stale: number }>();
  const bucket = (agent: string) => {
    const row = byAgent.get(agent) ?? { today: 0, week: 0, allTime: 0, responded: 0, interviewed: 0, open: 0, stale: 0 };
    byAgent.set(agent, row);
    return row;
  };
  for (const row of input.submissions) {
    if (!inRange(row.day)) continue;
    const acc = bucket(row.agent);
    acc.allTime += 1;
    if (row.day === input.today) acc.today += 1;
    if (row.day >= week.start && row.day <= week.end) acc.week += 1;
    if (row.responded) acc.responded += 1;
    if (row.interviewed) acc.interviewed += 1;
  }
  for (const claim of input.claims) {
    if (!claim.open) continue;
    const acc = bucket(claim.agent);
    acc.open += 1;
    if (claim.stale) acc.stale += 1;
  }
  return [...byAgent.entries()]
    .map(([agent, row]) => {
      const rates = agentRates(row.allTime, row.responded, row.interviewed);
      return { agent, today: row.today, week: row.week, allTime: row.allTime, responseRate: rates.responseRate, interviewRate: rates.interviewRate, open: row.open, stale: row.stale };
    })
    .sort((a, b) => b.allTime - a.allTime || b.week - a.week || a.agent.localeCompare(b.agent));
}
