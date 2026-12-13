import type { AppliedDay } from "@/lib/applied-day";
import { addDays } from "@/lib/velocity";
import { agentLabel, botClass, scoreTone } from "./bots";

const TZ = "America/Chicago";

function dayLabel(day: string, today: string): string {
  if (day === today) return "Today";
  if (day === addDays(today, -1)) return "Yesterday";
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short", month: "short", day: "numeric" }).format(new Date(`${day}T12:00:00Z`));
}

function timeOf(at: string | null): string {
  if (!at) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(new Date(at));
}

function href(day: string, today: string, agent: string): string {
  const q = new URLSearchParams();
  if (day !== today) q.set("day", day);
  if (agent) q.set("agent", agent);
  const s = q.toString();
  return s ? `/board/applied?${s}` : "/board/applied";
}

/** Phone-first list of one day's submissions: who applied, the ATS score, and the exact resume that was stored. */
export function AppliedView({ data, agent }: { data: AppliedDay; agent: string }) {
  const { day, today } = data;
  const rows = agent ? data.rows.filter((r) => r.agent === agent) : data.rows;
  const peak = Math.max(1, ...data.recent.map((d) => d.count));
  const noResume = data.rows.filter((r) => !r.resume).length;
  return (
    <>
      <div className="filterbar">
        <a className="btn" href={href(addDays(day, -1), today, agent)} aria-label="Previous day">
          ‹
        </a>
        <form method="get" action="/board/applied" className="filterform">
          <input className="field" type="date" name="day" defaultValue={day} max={today} aria-label="Day" />
          {agent ? <input type="hidden" name="agent" value={agent} /> : null}
          <button className="btn" type="submit">
            Go
          </button>
        </form>
        {day < today ? (
          <a className="btn" href={href(addDays(day, 1), today, agent)} aria-label="Next day">
            ›
          </a>
        ) : null}
        {day !== today ? (
          <a className="btn ghost" href={href(today, today, agent)}>
            Today
          </a>
        ) : null}
      </div>

      <nav className="daystrip" aria-label="Last 14 days">
        {data.recent.map((d) => (
          <a key={d.day} href={href(d.day, today, agent)} aria-current={d.day === day ? "true" : undefined} title={`${d.day}: ${d.count} applied`}>
            <span>{d.count || ""}</span>
            <span className="bar" style={{ height: `${Math.round((d.count / peak) * 40) + 3}px` }} />
            <span>{new Date(`${d.day}T12:00:00Z`).getUTCDate()}</span>
          </a>
        ))}
      </nav>

      <div className="stats">
        <div className="stat">
          <span className="v">{data.rows.length}</span>
          <span className="k">Applied {dayLabel(day, today).toLowerCase() === "today" ? "today" : `on ${dayLabel(day, today)}`}</span>
        </div>
        <div className="stat">
          <span className="v">{data.averageScore ?? "–"}</span>
          <span className="k">Average ATS score</span>
          <span className="d">{noResume ? `${noResume} not scored` : data.rows.length ? "Every one has a stored resume" : ""}</span>
        </div>
      </div>

      {data.byAgent.length ? (
        <div className="seg" role="group" aria-label="Agent">
          <a href={href(day, today, "")} aria-current={agent ? undefined : "true"}>
            All <span className="faint">&nbsp;{data.rows.length}</span>
          </a>
          {data.byAgent.map((a) => (
            <a key={a.agent} href={href(day, today, a.agent)} aria-current={agent === a.agent ? "true" : undefined}>
              {a.agent === "unassigned" ? "Unassigned" : agentLabel(a.agent)} <span className="faint">&nbsp;{a.count}</span>
            </a>
          ))}
        </div>
      ) : null}

      <section className="panel flush" aria-label="Applications">
        {rows.length === 0 ? (
          <p className="empty">
            <strong>No applications {day === today ? "yet today" : `on ${dayLabel(day, today)}`}</strong>
            Pick another day above.
          </p>
        ) : (
          <ul className="rows">
            {rows.map((r) => (
              <li className="row" key={r.id}>
                <div className="row-main">
                  {r.kind === "application" ? (
                    <a className="row-title" href={`/board/applications/${r.id}`}>
                      {r.title}
                    </a>
                  ) : r.jobUrl ? (
                    <a className="row-title" href={r.jobUrl} target="_blank" rel="noopener noreferrer">
                      {r.title}
                    </a>
                  ) : (
                    <span className="row-title">{r.title}</span>
                  )}
                  <span className="row-sub fresh-sub">
                    <strong>{r.company}</strong>
                    {r.location ? <span className="hide-mobile">{r.location}</span> : null}
                    <span className="faint">{timeOf(r.appliedAt)}</span>
                    {r.jobUrl && r.kind === "application" ? (
                      <a className="faint" href={r.jobUrl} target="_blank" rel="noopener noreferrer">
                        Posting
                      </a>
                    ) : null}
                  </span>
                </div>
                <div className="row-side">
                  <span className={`bot ${botClass(r.agent)}`}>{r.agent === "unassigned" ? "Unassigned" : agentLabel(r.agent)}</span>
                  {r.resume ? (
                    <>
                      <a href={`/board/resumes/${r.resume.id}`} aria-label={`Open the resume sent, ATS ${r.resume.score}`} title="Open the resume that was sent">
                        <span className={`score ${scoreTone(r.resume.score)}`}>{r.resume.score}</span>
                      </a>
                      {r.resume.hasPdf ? (
                        <a className="chip" href={`/board/resumes/${r.resume.id}/file`} target="_blank" rel="noopener noreferrer">
                          PDF
                        </a>
                      ) : (
                        <span className="chip warn hide-mobile">Text only</span>
                      )}
                    </>
                  ) : r.unscored?.kind === "link" ? (
                    <a className="chip" href={r.unscored.url} target="_blank" rel="noopener noreferrer" title="The agent logged this resume but never ran ats_check on it">
                      Sent, not scored
                    </a>
                  ) : r.unscored?.kind === "profile" ? (
                    <span className="chip" title="Sent through the site with your profile resume; no copy is stored">
                      Profile resume
                    </span>
                  ) : (
                    <span className="chip warn">No resume</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="faint" style={{ margin: 0 }}>
        Days are Chicago time. The score and resume are the ones the agent stored with ats_check for that application.
      </p>
    </>
  );
}
