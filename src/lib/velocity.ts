/** Application velocity. One submission per application, America/Chicago days, 7-day trailing average. */

export const VELOCITY_TZ = "America/Chicago";

export const APPLIERS = ["grok-job-applier", "grok-job-applier-2", "grok-job-applier-3", "muse", "claude.ai/manual", "manual/other"] as const;
export type Applier = (typeof APPLIERS)[number];

const RESPONSE_STAGES = new Set(["assessment", "interviewing", "rejected"]);

const ALIASES: Array<[string, Exclude<Applier, "manual/other">]> = [
  ["grok-job-applier-3", "grok-job-applier-3"],
  ["job applier 3", "grok-job-applier-3"],
  ["job-applier-3", "grok-job-applier-3"],
  ["grok-job-applier-2", "grok-job-applier-2"],
  ["job applier 2", "grok-job-applier-2"],
  ["job-applier-2", "grok-job-applier-2"],
  ["grok-job-applier", "grok-job-applier"],
  ["job applier", "grok-job-applier"],
  ["job-applier", "grok-job-applier"],
  ["grok bot", "grok-job-applier"],
  ["grok-bot", "grok-job-applier"],
  ["muse", "muse"],
  ["claude.ai/manual", "claude.ai/manual"],
  ["claude.ai", "claude.ai/manual"],
  ["claude", "claude.ai/manual"],
];

export function chicagoDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: VELOCITY_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function mondayOf(day: string): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const utc = new Date(Date.UTC(y, m - 1, d));
  return addDays(day, -((utc.getUTCDay() + 6) % 7));
}

export function eachDay(start: string, end: string): string[] {
  const days: string[] = [];
  for (let day = start; day <= end; day = addDays(day, 1)) days.push(day);
  return days;
}

/** SQL CASE for one identifier column. Null when it is not a known applier. */
export function applierMatchSql(expr: string): string {
  const normalized = `lower(btrim(regexp_replace(coalesce(${expr}, ''), '^key:', '', 'i')))`;
  const whens = ALIASES.map(([alias, applier]) => `when ${normalized} = '${alias}' then '${applier}'`).join(" ");
  return `case ${whens} else null end`;
}

/** Notes name an applier only when exactly one known assistant is mentioned. */
export function notesApplierSql(expr: string): string {
  const s = `lower(coalesce(${expr}, ''))`;
  const n3 = `(${s} ~ 'job applier 3|grok-job-applier-3|job-applier-3')`;
  const n2 = `(${s} ~ 'job applier 2|grok-job-applier-2|job-applier-2')`;
  const n1 = `(${s} ~ 'job applier(?![\\s-]*[23])|grok-job-applier(?![\\s-]*[23])')`;
  const muse = `(${s} ~ '\\mmuse\\M')`;
  const claude = `(${s} ~ 'claude')`;
  const hits = `(${n3}::int + ${n2}::int + ${n1}::int + ${muse}::int + ${claude}::int)`;
  return `case when ${hits} = 1 then case when ${n3} then 'grok-job-applier-3' when ${n2} then 'grok-job-applier-2' when ${n1} then 'grok-job-applier' when ${muse} then 'muse' else 'claude.ai/manual' end else null end`;
}

export function applierSql(claimed: string, source: string, notes: string, actor: string): string {
  return `coalesce(${applierMatchSql(claimed)}, ${applierMatchSql(source)}, ${notesApplierSql(notes)}, ${applierMatchSql(actor)}, 'manual/other')`;
}

export function bucketApplier(raw: string | null | undefined): Exclude<Applier, "manual/other"> | null {
  if (!raw) return null;
  let s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s.startsWith("key:")) s = s.slice(4).trim();
  return ALIASES.find(([alias]) => alias === s)?.[1] ?? null;
}

export function applierFromNotes(notes: string | null | undefined): Exclude<Applier, "manual/other"> | null {
  if (!notes) return null;
  const s = notes.toLowerCase();
  const hits = new Set<Exclude<Applier, "manual/other">>();
  if (/job applier 3|grok-job-applier-3|job-applier-3/.test(s)) hits.add("grok-job-applier-3");
  if (/job applier 2|grok-job-applier-2|job-applier-2/.test(s)) hits.add("grok-job-applier-2");
  if (/job applier(?![\s-]*[23])|grok-job-applier(?![\s-]*[23])|\bgrok bot\b/.test(s)) hits.add("grok-job-applier");
  if (/\bmuse\b/.test(s)) hits.add("muse");
  if (/claude/.test(s)) hits.add("claude.ai/manual");
  return hits.size === 1 ? [...hits][0]! : null;
}

/** @deprecated Identity lives in agentFrom. Kept so older call sites keep compiling. */
export function resolveApplier(input: { claimedBy?: string | null; foundBy?: string | null; source?: string | null }): string {
  const raw = [input.claimedBy, input.foundBy, input.source].find((value) => value && value.trim());
  if (!raw) return "unassigned";
  const s = raw.trim().toLowerCase();
  if (s === "claude" || s === "claude.ai" || s === "claude.ai/manual") return "claude";
  return s;
}

/** applied_on wins when both it and an applied event exist, so a same-day backfill is not counted twice. */
export function submissionOf(input: { id: string; appliedAt: Date | null; appliedEventAt: Date | null }): { id: string; day: string } | null {
  const at = input.appliedAt ?? input.appliedEventAt;
  if (!at) return null;
  return { id: input.id, day: chicagoDay(at) };
}

export function isResponseEvent(event: { kind: string; stageAfter: string | null }): boolean {
  if (event.stageAfter && RESPONSE_STAGES.has(event.stageAfter)) return true;
  return event.kind === "rejection" && (event.stageAfter == null || event.stageAfter === "rejected");
}

export function rollingAverage(dailyTotals: number[], window = 7): number[] {
  return dailyTotals.map((_, i) => {
    const slice = dailyTotals.slice(Math.max(0, i - window + 1), i + 1);
    return slice.reduce((n, v) => n + v, 0) / slice.length;
  });
}

export type VelocityPoint = {
  key: string;
  applications: number;
  responses: number;
  rollingAverage: number;
  byApplier: Record<string, number>;
};

export function emptyAppliers(): Record<string, number> {
  return {};
}

export type VelocitySubmission = { id: string; appliedAt: Date | null; appliedEventAt: Date | null; applier: string };

export type VelocityReport = {
  today: string;
  applications: Array<{ day: string; applier: string; count: number }>;
  responses: Array<{ day: string; count: number }>;
};

export function submissionsFromCounts(rows: VelocityReport["applications"]): VelocitySubmission[] {
  return rows.flatMap((row) =>
    Array.from({ length: row.count }, (_, i) => ({
      id: `${row.day}:${row.applier}:${i}`,
      appliedAt: new Date(`${row.day}T18:00:00Z`),
      appliedEventAt: null,
      applier: row.applier,
    })),
  );
}

export function buildVelocity(input: {
  today: string;
  submissions: VelocitySubmission[];
  responses: Array<{ day: string; count: number }>;
  grain: "day" | "week";
}): { points: VelocityPoint[] } {
  const counted = input.submissions.flatMap((s) => {
    const sub = submissionOf(s);
    return sub ? [{ day: sub.day, applier: s.applier }] : [];
  });
  if (counted.length === 0 && !input.responses.some((r) => r.count !== 0)) return { points: [] };
  const byDay = new Map<string, Record<string, number>>();
  for (const s of counted) {
    const row = byDay.get(s.day) ?? {};
    row[s.applier] = (row[s.applier] ?? 0) + 1;
    byDay.set(s.day, row);
  }
  const resp = new Map<string, number>();
  for (const r of input.responses) resp.set(r.day, (resp.get(r.day) ?? 0) + r.count);
  const present = [...byDay.keys(), ...[...resp.entries()].filter(([, n]) => n !== 0).map(([day]) => day)];
  const start = present.reduce((a, b) => (a < b ? a : b));
  const end = [input.today, ...present].reduce((a, b) => (a > b ? a : b));
  const days = eachDay(start, end);
  const totals = days.map((day) => Object.values(byDay.get(day) ?? {}).reduce((n, v) => n + v, 0));
  const averages = rollingAverage(totals);
  const daily: VelocityPoint[] = days.map((day, i) => ({
    key: day,
    applications: totals[i] ?? 0,
    responses: resp.get(day) ?? 0,
    rollingAverage: averages[i] ?? 0,
    byApplier: byDay.get(day) ?? emptyAppliers(),
  }));
  if (input.grain === "day") return { points: daily };
  const weeks = new Map<string, VelocityPoint>();
  for (const point of daily) {
    const key = mondayOf(point.key);
    const cur = weeks.get(key) ?? { key, applications: 0, responses: 0, rollingAverage: 0, byApplier: emptyAppliers() };
    cur.applications += point.applications;
    cur.responses += point.responses;
    for (const [applier, count] of Object.entries(point.byApplier)) cur.byApplier[applier] = (cur.byApplier[applier] ?? 0) + count;
    cur.rollingAverage = point.rollingAverage;
    weeks.set(key, cur);
  }
  return { points: [...weeks.values()] };
}

export function weekOverWeek(days: Array<{ day: string; applications: number; responses: number }>, today: string) {
  const thisMonday = mondayOf(today);
  const lastMonday = addDays(thisMonday, -7);
  const lastSunday = addDays(thisMonday, -1);
  const sum = { thisApps: 0, lastApps: 0, thisResp: 0, lastResp: 0 };
  for (const row of days) {
    if (row.day >= thisMonday && row.day <= today) {
      sum.thisApps += row.applications;
      sum.thisResp += row.responses;
    } else if (row.day >= lastMonday && row.day <= lastSunday) {
      sum.lastApps += row.applications;
      sum.lastResp += row.responses;
    }
  }
  return {
    applications: { thisWeek: sum.thisApps, lastWeek: sum.lastApps, delta: sum.thisApps - sum.lastApps },
    responses: { thisWeek: sum.thisResp, lastWeek: sum.lastResp, delta: sum.thisResp - sum.lastResp },
  };
}
