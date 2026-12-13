"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { STAGE_LABELS } from "@/lib/board-shared";
import { filtersToQuery, type DashboardData, type DashFilters } from "@/lib/dashboard";
import type { Stage } from "@/lib/stages";
import { draftFollowUpFromBoard, mergeFromBoard, moveApplication } from "./actions";
import { BoardView } from "./board-view";
import { agentLabel, botClass } from "./bots";
import styles from "./board.module.css";

const STAGES = Object.keys(STAGE_LABELS) as Stage[];
const AGENT_OPTIONS = ["claude", "muse", "grok-job-applier", "grok-job-applier-2", "grok-job-applier-3", "unassigned"];

function short(day: string) {
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" }).format(new Date(`${day}T00:00:00Z`));
}

/** Pipeline: search and filters, then the kanban or the table, with the detail drawer on top. */
export function Pipeline({ data }: { data: DashboardData }) {
  const filters = data.filters;
  const href = (patch: Partial<DashFilters>) => `/board${filtersToQuery(filters, patch)}`;
  const active = [filters.stage, filters.applier, filters.source, filters.from, filters.to].filter(Boolean).length;
  const open = data.board?.openCount ?? data.rows.filter((r) => !["rejected", "withdrawn", "accepted"].includes(r.stage)).length;
  const sent = data.funnel.applied;
  const replied = data.funnel.response;
  const interviewing = data.funnel.interview;
  return (
    <>
      <div className="stats">
        <div className="stat">
          <span className="v">{open}</span>
          <span className="k">Open applications</span>
        </div>
        <div className="stat">
          <span className="v">{sent}</span>
          <span className="k">Applied{filters.from || filters.to ? " in range" : ""}</span>
        </div>
        <div className="stat">
          <span className="v">{sent ? `${Math.round((replied / sent) * 100)}%` : "–"}</span>
          <span className="k">Heard back</span>
          <span className="d">{replied} responses</span>
        </div>
        <div className="stat">
          <span className="v">{interviewing}</span>
          <span className="k">Reached interviews</span>
        </div>
      </div>

      <details className={styles.filterDrawer} open={active > 0}>
        <summary>
          Filters{active ? <span className="chip" style={{ marginLeft: 6 }}>{active}</span> : null}
        </summary>
        <form className="filterbar" action="/board" method="get" style={{ marginTop: 10 }}>
          <input type="hidden" name="view" value={filters.view} />
          <input type="hidden" name="q" value={filters.q} />
          <select className="field" name="stage" defaultValue={filters.stage} aria-label="Stage">
            <option value="">Any stage</option>
            {STAGES.map((stage) => (
              <option key={stage} value={stage}>
                {STAGE_LABELS[stage]}
              </option>
            ))}
          </select>
          <select className="field" name="applier" defaultValue={filters.applier} aria-label="Applied by">
            <option value="">Anyone</option>
            {[...new Set([...AGENT_OPTIONS, ...data.agents.map((row) => row.agent)])].map((a) => (
              <option key={a} value={a}>
                {a === "unassigned" ? "Unassigned" : agentLabel(a)}
              </option>
            ))}
          </select>
          <input className="field" name="source" list="sources" defaultValue={filters.source} placeholder="Source" aria-label="Source" />
          <datalist id="sources">
            {data.sources.map((source) => (
              <option key={source} value={source} />
            ))}
          </datalist>
          <label>
            From <input className="field" type="date" name="from" defaultValue={filters.from} />
          </label>
          <label>
            To <input className="field" type="date" name="to" defaultValue={filters.to} />
          </label>
          <button className="btn primary" type="submit">
            Apply filters
          </button>
          {active ? (
            <a className="btn ghost" href={href({ stage: "", applier: "", source: "", from: "", to: "", page: 1 })}>
              Clear
            </a>
          ) : null}
        </form>
      </details>

      {filters.view === "table" ? <Table data={data} href={href} /> : data.board ? <BoardView board={data.board} email="" embedded detailHref={(id) => href({ id })} /> : null}
      {data.detail ? <Drawer detail={data.detail} closeHref={href({ id: "" })} /> : null}
    </>
  );
}

/** Insights: pace, bots, funnel, and the lists that need attention. */
export function Insights({ data, velocity }: { data: DashboardData; velocity: React.ReactNode }) {
  const href = (patch: Partial<DashFilters>) => `/board${filtersToQuery(data.filters, { view: "board", ...patch })}`;
  const maxFunnel = Math.max(1, data.funnel.applied);
  const steps = [
    ["applied", "Applied"],
    ["response", "Heard back"],
    ["assessment", "Assessment"],
    ["interview", "Interview"],
    ["offer", "Offer"],
  ] as const;
  return (
    <>
      {velocity}
      <section className="section" aria-labelledby="bots-h">
        <div className="section-head">
          <h2 id="bots-h">Bots</h2>
          <span className="hint">Applications each bot submitted. Heard back means an assessment, interview, offer, or rejection.</span>
        </div>
        <div className="panel flush">
          {data.agents.length === 0 ? (
            <p className="empty">No submitted applications yet.</p>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Bot</th>
                    <th className="r">Today</th>
                    <th className="r">This week</th>
                    <th className="r">All time</th>
                    <th className="r">Heard back</th>
                    <th className="r">Interview</th>
                    <th className="r">Working on</th>
                    <th className="r">Stale claims</th>
                  </tr>
                </thead>
                <tbody>
                  {data.agents.map((row) => (
                    <tr key={row.agent}>
                      <td>
                        <a className={`bot ${botClass(row.agent)}`} href={href({ applier: row.agent })} style={{ textDecoration: "none" }}>
                          {row.agent === "unassigned" ? "Unassigned" : agentLabel(row.agent)}
                        </a>
                      </td>
                      <td className="r">{row.today}</td>
                      <td className="r">{row.week}</td>
                      <td className="r">{row.allTime}</td>
                      <td className="r">{row.responseRate == null ? "–" : `${row.responseRate}%`}</td>
                      <td className="r">{row.interviewRate == null ? "–" : `${row.interviewRate}%`}</td>
                      <td className="r">{row.open}</td>
                      <td className={`r ${row.stale ? "" : "faint"}`} style={row.stale ? { color: "var(--mid)" } : undefined}>
                        {row.stale}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      <div className="grid-3">
        <section className="panel" aria-labelledby="funnel-h">
          <div className="section-head">
            <h2 id="funnel-h">Funnel</h2>
          </div>
          <div className={styles.funnel}>
            {steps.map(([key, label], index) => {
              const count = data.funnel[key];
              const conversion = index === 0 ? null : data.funnel.conversion[key as keyof typeof data.funnel.conversion];
              return (
                <div className={styles.funnelRow} key={key}>
                  <span>{label}</span>
                  <span className={styles.barTrack}>
                    <span className={styles.barFill} style={{ width: `${(count / maxFunnel) * 100}%` }} />
                  </span>
                  <span className="num">
                    {count}
                    {conversion == null ? "" : <span className="faint"> {conversion}%</span>}
                  </span>
                </div>
              );
            })}
          </div>
          <p className="faint" style={{ margin: "10px 0 0", fontSize: 12 }}>
            Percent is each step over the one before it.
          </p>
        </section>
        <section className="panel flush" aria-labelledby="up-h">
          <div className="section-head" style={{ padding: "14px 16px 6px" }}>
            <h2 id="up-h">Coming up</h2>
          </div>
          {data.upcoming.length === 0 ? (
            <p className="empty">Nothing scheduled.</p>
          ) : (
            <ul className="rows">
              {data.upcoming.map((item) => (
                <li className="row" key={`${item.applicationId}-${item.at}-${item.kind}`}>
                  <div className="row-main">
                    <a className="row-title" href={href({ id: item.applicationId })}>
                      {item.company}
                    </a>
                    <span className="row-sub">
                      {item.label}, {item.title}
                    </span>
                  </div>
                  <time className="row-side" dateTime={item.at} style={item.overdue ? { color: "var(--low)" } : undefined}>
                    {short(item.day)}
                  </time>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel flush" aria-labelledby="caps-h">
          <div className="section-head" style={{ padding: "14px 16px 6px" }}>
            <h2 id="caps-h">Company caps</h2>
          </div>
          {data.caps.length === 0 ? (
            <p className="empty">No company caps set.</p>
          ) : (
            <ul className="rows">
              {data.caps.map((cap) => (
                <li className="row" key={cap.companyKey}>
                  <span className="row-title">{cap.companyKey}</span>
                  <span className="row-side num" style={cap.used >= cap.limit ? { color: "var(--mid)" } : undefined}>
                    {cap.used} of {cap.limit} open
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <div className="grid-2">
        <section className="panel flush" aria-labelledby="stale-h">
          <div className="section-head" style={{ padding: "14px 16px 6px" }}>
            <h2 id="stale-h">Gone quiet</h2>
            <span className="hint">{data.stale.length ? `${data.stale.length} applications` : ""}</span>
          </div>
          {data.stale.length === 0 ? (
            <p className="empty">Nothing is sitting quiet.</p>
          ) : (
            <ul className="rows">
              {data.stale.map((item) => (
                <li className="row" key={item.id} style={{ alignItems: "start" }}>
                  <div className="row-main">
                    <a className="row-title" href={href({ id: item.id })}>
                      {item.company}
                    </a>
                    <span className="row-sub">
                      {item.kind === "ghosted" ? "Likely ghosted" : "Worth a check-in"}, {item.idleDays} days, {item.title}
                    </span>
                  </div>
                  <DraftButton applicationId={item.id} compact />
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="panel flush" aria-labelledby="dupe-h">
          <div className="section-head" style={{ padding: "14px 16px 6px" }}>
            <h2 id="dupe-h">Possible duplicates</h2>
          </div>
          {data.dupes.length === 0 ? (
            <p className="empty">No likely duplicates.</p>
          ) : (
            <ul className="rows">
              {data.dupes.map((dupe) => (
                <li className="row" key={`${dupe.a.id}-${dupe.b.id}`} style={{ alignItems: "start" }}>
                  <div className="row-main">
                    <span className="row-title">
                      <a href={href({ id: dupe.a.id })}>{dupe.a.title}</a>
                      <span className="faint"> and </span>
                      <a href={href({ id: dupe.b.id })}>{dupe.b.title}</a>
                    </span>
                    <span className="row-sub">
                      {dupe.a.company}, {dupe.reason === "same_url" ? "same posting URL" : "same role"}
                    </span>
                  </div>
                  <MergeButton keep={dupe.a.id} drop={dupe.b.id} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function Table({ data, href }: { data: DashboardData; href: (patch: Partial<DashFilters>) => string }) {
  const filters = data.filters;
  const pages = Math.max(1, Math.ceil(data.total / 25));
  function sortHref(sort: DashFilters["sort"]) {
    const dir = filters.sort === sort && filters.dir === "desc" ? "asc" : "desc";
    return href({ sort, dir, page: 1 });
  }
  const arrow = (sort: DashFilters["sort"]) => (filters.sort === sort ? (filters.dir === "desc" ? " ↓" : " ↑") : "");
  return (
    <section className="section">
      <div className="panel flush">
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>
                  <a href={sortHref("company")}>Company{arrow("company")}</a>
                </th>
                <th>
                  <a href={sortHref("title")}>Role{arrow("title")}</a>
                </th>
                <th>
                  <a href={sortHref("stage")}>Stage{arrow("stage")}</a>
                </th>
                <th>
                  <a href={sortHref("applier")}>Applied by{arrow("applier")}</a>
                </th>
                <th>
                  <a href={sortHref("applied")}>Applied{arrow("applied")}</a>
                </th>
                <th className="r">
                  <a href={sortHref("idle")}>Quiet{arrow("idle")}</a>
                </th>
                <th>Source</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted" style={{ textAlign: "center", padding: 24 }}>
                    No applications match these filters.
                  </td>
                </tr>
              ) : (
                data.rows.map((row) => (
                  <tr key={row.id}>
                    <td>
                      <a href={href({ id: row.id })} style={{ fontWeight: 500 }}>
                        {row.company}
                      </a>
                    </td>
                    <td className="wrap muted">{row.title}</td>
                    <td>
                      <StageSelect id={row.id} stage={row.stage} />
                    </td>
                    <td>
                      <span className={`bot ${botClass(row.applier)}`}>{row.applier === "unassigned" ? "Unassigned" : agentLabel(row.applier)}</span>
                      {row.meetsBar === false ? <span className="chip bad" style={{ marginLeft: 6 }}>Below bar</span> : null}
                    </td>
                    <td className="muted">{row.appliedOn ?? "–"}</td>
                    <td className="r muted">{row.idleDays}d</td>
                    <td className="muted">{row.source ?? "–"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
      <div className="inline muted" style={{ justifyContent: "flex-end" }}>
        <span>{data.total} applications</span>
        {filters.page > 1 ? (
          <a className="btn" href={href({ page: filters.page - 1 })}>
            Previous
          </a>
        ) : null}
        <span className="num">
          Page {filters.page} of {pages}
        </span>
        {filters.page < pages ? (
          <a className="btn" href={href({ page: filters.page + 1 })}>
            Next
          </a>
        ) : null}
      </div>
    </section>
  );
}

function StageSelect({ id, stage }: { id: string; stage: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [value, setValue] = useState(stage);
  return (
    <select
      className="field"
      style={{ height: 26 }}
      aria-label="Stage"
      value={value}
      disabled={pending}
      onChange={(e) => {
        const next = e.target.value;
        setValue(next);
        startTransition(async () => {
          const result = await moveApplication(id, next);
          if (!result.ok) setValue(stage);
          else router.refresh();
        });
      }}
    >
      {STAGES.map((item) => (
        <option key={item} value={item}>
          {STAGE_LABELS[item]}
        </option>
      ))}
    </select>
  );
}

function DraftButton({ applicationId, compact = false }: { applicationId: string; compact?: boolean }) {
  const [draft, setDraft] = useState<{ subject: string; body: string; to: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <div className="stack" style={{ justifyItems: compact ? "end" : "start" }}>
      <button
        type="button"
        className="btn"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const result = await draftFollowUpFromBoard(applicationId);
            if (!result.ok) setError(result.message);
            else setDraft({ subject: result.subject, body: result.body, to: result.to });
          })
        }
      >
        {pending ? "Drafting" : "Draft follow-up"}
      </button>
      {error ? <span className="faint">{error}</span> : null}
      {draft ? (
        <div className="stack" style={{ width: "100%", minWidth: 260 }}>
          <span className="faint">Draft only, nothing was sent. {draft.to ? `To ${draft.to}.` : "No address on file."}</span>
          <strong>{draft.subject}</strong>
          <textarea className="field" rows={6} defaultValue={draft.body} aria-label="Follow-up draft" />
        </div>
      ) : null}
    </div>
  );
}

function MergeButton({ keep, drop }: { keep: string; drop: string }) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  if (!confirming)
    return (
      <button type="button" className="btn" onClick={() => setConfirming(true)}>
        Review merge
      </button>
    );
  return (
    <div className="stack" style={{ justifyItems: "end", maxWidth: 220 }}>
      <span className="faint" style={{ textAlign: "right" }}>
        Folds the second into the first.
      </span>
      <div className="inline">
        <button type="button" className="btn ghost" onClick={() => setConfirming(false)}>
          Cancel
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              const result = await mergeFromBoard(keep, drop);
              setMessage(result.ok ? "Merged." : result.message);
              if (result.ok) router.refresh();
            })
          }
        >
          Merge
        </button>
      </div>
      {message ? <span className="faint">{message}</span> : null}
    </div>
  );
}

function Drawer({ detail, closeHref }: { detail: NonNullable<DashboardData["detail"]>; closeHref: string }) {
  return (
    <>
      <a className={styles.scrim} href={closeHref} aria-label="Close details" tabIndex={-1} />
      <aside className={styles.drawer} aria-label={`${detail.company} details`}>
        <div className={styles.drawerHead}>
          <div style={{ minWidth: 0 }}>
            <div className={styles.drawerTitle}>{detail.company}</div>
            <div className="muted">{detail.title}</div>
          </div>
          <a className="btn ghost" href={closeHref} data-close-drawer aria-label="Close">
            <kbd>Esc</kbd>
          </a>
        </div>
        <div className="inline" style={{ marginTop: 10 }}>
          <StageSelect id={detail.id} stage={detail.stage} />
          <span className={`bot ${botClass(detail.applier)}`}>{detail.applier === "unassigned" ? "Unassigned" : agentLabel(detail.applier)}</span>
          {detail.appliedOn ? <span className="faint">Applied {detail.appliedOn}</span> : null}
          {detail.source ? <span className="faint">via {detail.source}</span> : null}
        </div>
        <div className="links">
          {detail.url ? (
            <a className="btn" href={detail.url} target="_blank" rel="noreferrer">
              Posting
            </a>
          ) : null}
          <a className="btn" href={`/board/applications/${detail.id}`}>
            Resumes sent
          </a>
          {detail.resumeUrl ? (
            <a className="btn" href={detail.resumeUrl} target="_blank" rel="noreferrer">
              Resume link
            </a>
          ) : null}
          {detail.answersUrl ? (
            <a className="btn" href={detail.answersUrl} target="_blank" rel="noreferrer">
              Answers
            </a>
          ) : null}
        </div>

        <h3 className="mini">ATS check</h3>
        {detail.ats ? (
          <div className="stack">
            <div className="inline">
              {detail.ats.score != null ? <span className="score good">{detail.ats.score}</span> : null}
              {detail.ats.keywordScore != null ? <span className="faint">Keywords {detail.ats.keywordScore}</span> : null}
              {detail.ats.pages != null ? <span className="faint">{detail.ats.pages} page{detail.ats.pages === 1 ? "" : "s"}</span> : null}
              {detail.ats.layoutPass != null ? <span className={`chip ${detail.ats.layoutPass ? "ok" : "warn"}`}>{detail.ats.layoutPass ? "Layout passed" : "Layout needs work"}</span> : null}
            </div>
            {detail.ats.fixes.length ? (
              <ul className="fixes">
                {detail.ats.fixes.map((fix) => (
                  <li key={fix}>{fix}</li>
                ))}
              </ul>
            ) : null}
            {detail.ats.previewUrl ? <img src={detail.ats.previewUrl} alt="First page of the resume" className={styles.previewImg} /> : null}
          </div>
        ) : (
          <p className="faint" style={{ margin: 0 }}>
            No ATS check yet.
          </p>
        )}

        <h3 className="mini">Notes</h3>
        <p style={{ margin: 0, whiteSpace: "pre-wrap" }} className={detail.notes ? undefined : "faint"}>
          {detail.notes || "No notes."}
        </p>

        {detail.outcomes.length ? (
          <>
            <h3 className="mini">Outcomes</h3>
            <ul className={styles.timeline}>
              {detail.outcomes.map((o) => (
                <li key={`${o.kind}-${o.on}`}>
                  <time>{o.on ?? ""}</time>
                  <span className={styles.eventKind}>{o.kind}</span>
                  {o.notes ? <span className={styles.eventSummary}>{o.notes}</span> : null}
                </li>
              ))}
            </ul>
          </>
        ) : null}

        <h3 className="mini">Timeline</h3>
        {detail.timeline.length === 0 ? (
          <p className="faint" style={{ margin: 0 }}>
            No events.
          </p>
        ) : (
          <ol className={styles.timeline}>
            {detail.timeline.map((event) => (
              <li key={event.id}>
                <time dateTime={event.at}>{event.at.slice(0, 10)}</time>
                <span className={styles.eventKind}>{event.kind.replace(/_/g, " ")}</span>
                {event.summary ? <span className={styles.eventSummary}>{event.summary}</span> : null}
                {event.by ? <span className={styles.eventBy}>by {agentLabel(event.by)}</span> : null}
              </li>
            ))}
          </ol>
        )}
        <div style={{ marginTop: 16 }}>
          <DraftButton applicationId={detail.id} />
        </div>
      </aside>
    </>
  );
}
