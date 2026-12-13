import { and, eq, inArray } from "drizzle-orm";
import { applications, companies, events, followUps } from "@/db/schema";
import type { Ctx } from "./tracker";

const fmt = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
const fold = (line: string) => (line.length <= 74 ? line : line.match(/.{1,74}/g)!.join("\r\n "));

/** iCalendar text of upcoming interviews, assessment and offer deadlines, and follow-ups, for any calendar app. */
export async function exportIcs(ctx: Ctx): Promise<{ events: number; ics: string }> {
  const now = ctx.now();
  const rows = await ctx.db
    .select({ a: applications, company: companies.name })
    .from(applications)
    .innerJoin(companies, eq(companies.id, applications.companyId))
    .where(and(eq(applications.userId, ctx.userId), eq(applications.archived, false)));
  const ids = rows.map((r) => r.a.id);
  const byId = new Map(rows.map((r) => [r.a.id, r]));
  const vevents: string[] = [];
  const add = (uid: string, start: Date, minutes: number, summary: string, description: string) => {
    const end = new Date(start.getTime() + minutes * 60_000);
    vevents.push(
      ["BEGIN:VEVENT", `UID:${uid}@job-tracker-mcp`, `DTSTAMP:${fmt(now)}`, `DTSTART:${fmt(start)}`, `DTEND:${fmt(end)}`, fold(`SUMMARY:${esc(summary)}`), fold(`DESCRIPTION:${esc(description)}`), "END:VEVENT"].join("\r\n"),
    );
  };
  if (ids.length) {
    const evs = await ctx.db.select().from(events).where(inArray(events.applicationId, ids));
    const canceled = new Set(evs.filter((e) => e.data?.canceled && e.data?.scheduled_at).map((e) => String(e.data.scheduled_at)));
    for (const e of evs) {
      const at = e.data?.scheduled_at ? new Date(String(e.data.scheduled_at)) : null;
      if (!at || at < now || canceled.has(String(e.data.scheduled_at)) || !["interview_scheduled", "screen_scheduled"].includes(e.kind)) continue;
      const r = byId.get(e.applicationId)!;
      add(e.id, at, 60, `${e.kind === "screen_scheduled" ? "Screen" : "Interview"}: ${r.company}`, `${r.a.title}${e.data?.round ? ` (${e.data.round})` : ""}`);
    }
  }
  for (const r of rows) {
    if (r.a.deadlineAt && r.a.deadlineAt > now && ["assessment", "offer"].includes(r.a.stage)) {
      add(`deadline-${r.a.id}`, new Date(r.a.deadlineAt.getTime() - 30 * 60_000), 30, `${r.a.stage === "offer" ? "Offer deadline" : "Assessment due"}: ${r.company}`, r.a.title);
    }
  }
  const fus = await ctx.db.select().from(followUps).where(and(eq(followUps.userId, ctx.userId), eq(followUps.status, "open")));
  for (const f of fus) {
    const r = byId.get(f.applicationId);
    if (!r) continue;
    add(`fu-${f.id}`, new Date(`${f.dueOn}T15:00:00Z`), 15, `Follow up: ${r.company} (${f.kind.replace(/_/g, " ")})`, f.reason ?? r.a.title);
  }
  const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//job-tracker-mcp//EN", "CALSCALE:GREGORIAN", ...vevents, "END:VCALENDAR"].join("\r\n");
  return { events: vevents.length, ics };
}
