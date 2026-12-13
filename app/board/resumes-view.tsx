import type { Competition, FamilyStanding } from "@/lib/competition";
import { agentLabel, botClass, scoreTone } from "./bots";

export { scoreTone };

export type ResumeCard = { id: string; agent: string; score: number; company: string | null; title: string | null; at: string };

function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <span className="faint">–</span>;
  const w = 110;
  const h = 22;
  const min = Math.min(...values, 40);
  const max = Math.max(...values, 100);
  const x = (i: number) => (i / (values.length - 1)) * (w - 4) + 2;
  const y = (v: number) => h - 2 - ((v - min) / Math.max(1, max - min)) * (h - 4);
  const d = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg className="spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" role="img" aria-label={`Last ${values.length} ATS scores`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      <circle cx={x(values.length - 1)} cy={y(values[values.length - 1]!)} r="2.2" fill="currentColor" />
    </svg>
  );
}

const rate = (v: number | null) => (v == null ? "–" : `${v}%`);

function Standing({ s, place }: { s: FamilyStanding; place: number }) {
  const cls = botClass(s.family);
  const record = s.wins + s.losses + s.ties > 0 ? `${s.wins}-${s.losses}${s.ties ? `-${s.ties}` : ""}` : "–";
  return (
    <article className={`standing ${cls === "none" ? "" : cls} ${place === 1 ? "first" : ""}`} aria-label={`${s.label}, place ${place}, rating ${s.rating}`}>
      <span className="place">{place}</span>
      <div className="who-block" style={{ minWidth: 0 }}>
        <div className="who-name">{s.label}</div>
        <div className="who-sub">
          {s.resumes} {s.resumes === 1 ? "resume" : "resumes"}
          {s.agents.length > 1 ? `, ${s.agents.map(agentLabel).join(", ")}` : ""}
        </div>
      </div>
      <div className="metrics-wrap">
        <div className="metric">
          <span className="v">{s.avgAts}</span>
          <span className="k">Avg ATS, best {s.bestAts}</span>
        </div>
        <div className="metric">
          <span className="v">{rate(s.responseRate)}</span>
          <span className="k">Response, {s.submitted} sent</span>
        </div>
        <div className="metric">
          <span className="v">{rate(s.interviewRate)}</span>
          <span className="k">Interview</span>
        </div>
        <div className="metric">
          <span className="v">{record}</span>
          <span className="k">Same-job record</span>
        </div>
      </div>
      <div className="rating">
        <div className="v">{s.rating}</div>
        <Spark values={s.trend} />
      </div>
    </article>
  );
}

function Matchup({ m }: { m: Competition["matchups"][number] }) {
  return (
    <li className="row versus">
      <div className="row-main">
        <span className="row-title">{m.company ?? "Unknown company"}</span>
        <span className="row-sub">{m.title ?? "Role"}</span>
      </div>
      <div className="versus-bars">
        {m.entries.map((e) => (
          <a key={e.resumeId} className={`vs-entry ${m.winner === e.family ? "win" : ""}`} href={`/board/resumes/${e.resumeId}`}>
            <span className={`bot ${botClass(e.family)}`}>{e.label}</span>
            <span className={`score ${scoreTone(e.score)}`}>{e.score}</span>
          </a>
        ))}
      </div>
    </li>
  );
}

export function ResumesView({
  competition,
  resumes,
  agents,
  filters,
}: {
  competition: Competition;
  resumes: ResumeCard[];
  agents: string[];
  filters: { agent: string; company: string; min: string; max: string };
}) {
  const { standings, matchups, field } = competition;
  return (
    <>
      <section className="section" aria-labelledby="race">
        <div className="section-head">
          <h2 id="race">Standings</h2>
          <span className="hint">
            Rating is half average ATS score, half outcome index (50 is the field average for replies and interviews).
            {competition.earlyOutcomes ? " Too few applications have outcomes yet, so ATS carries most of the weight." : ""}
          </span>
        </div>
        {standings.length === 0 ? (
          <div className="panel">
            <p className="empty">
              <strong>No resumes stored yet</strong>
              Each bot calls ats_check with the resume it sends. Its first one shows up here.
            </p>
          </div>
        ) : (
          <div className="standings">
            {standings.map((s, i) => (
              <Standing key={s.family} s={s} place={i + 1} />
            ))}
          </div>
        )}
        {field.resumes > 0 ? (
          <p className="faint" style={{ margin: 0 }}>
            Field: {field.resumes} resumes, average ATS {field.avgAts ?? "–"}, {field.submitted} sent, {rate(field.responseRate)} replied, {rate(field.interviewRate)} reached an interview.
          </p>
        ) : null}
      </section>

      <section className="section" aria-labelledby="h2h">
        <div className="section-head">
          <h2 id="h2h">Same job, different bots</h2>
          <span className="hint">Each bot's best resume for the job. A gap of 2 points or less is a tie.</span>
        </div>
        <div className="panel flush">
          {matchups.length === 0 ? (
            <p className="empty">
              <strong>No head-to-heads yet</strong>
              When two bots make a resume for the same job, it lands here.
            </p>
          ) : (
            <ul className="rows">
              {matchups.slice(0, 8).map((m) => (
                <Matchup key={m.matchKey} m={m} />
              ))}
            </ul>
          )}
          {matchups.length > 8 ? (
            <details className="more">
              <summary>Show {matchups.length - 8} more</summary>
              <ul className="rows">
                {matchups.slice(8).map((m) => (
                  <Matchup key={m.matchKey} m={m} />
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      </section>

      <section className="section" aria-labelledby="lib">
        <div className="section-head">
          <h2 id="lib">Library</h2>
        </div>
        <form className="filterbar" method="get" action="/board/resumes">
          <select className="field" name="agent" defaultValue={filters.agent} aria-label="Bot">
            <option value="">All bots</option>
            {agents.map((agent) => (
              <option key={agent} value={agent}>
                {agentLabel(agent)}
              </option>
            ))}
          </select>
          <input className="field" name="company" defaultValue={filters.company} placeholder="Company" aria-label="Company" />
          <input className="field" name="min" inputMode="numeric" defaultValue={filters.min} placeholder="Min score" aria-label="Min score" style={{ width: 96 }} />
          <input className="field" name="max" inputMode="numeric" defaultValue={filters.max} placeholder="Max score" aria-label="Max score" style={{ width: 96 }} />
          <button className="btn" type="submit">
            Filter
          </button>
          {filters.agent || filters.company || filters.min || filters.max ? (
            <a className="btn ghost" href="/board/resumes">
              Clear
            </a>
          ) : null}
        </form>
        <div className="panel flush">
          {resumes.length === 0 ? (
            <p className="empty">No resumes match this filter.</p>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Company</th>
                    <th>Role</th>
                    <th>Bot</th>
                    <th className="r">ATS</th>
                    <th className="r">Stored</th>
                  </tr>
                </thead>
                <tbody>
                  {resumes.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <a href={`/board/resumes/${r.id}`}>{r.company ?? "No company"}</a>
                      </td>
                      <td className="wrap muted">
                        <a href={`/board/resumes/${r.id}`}>{r.title ?? "Resume"}</a>
                      </td>
                      <td>
                        <span className={`bot ${botClass(r.agent)}`}>{agentLabel(r.agent)}</span>
                      </td>
                      <td className="r">
                        <a href={`/board/resumes/${r.id}`} aria-label={`Open resume, ATS ${r.score}`}>
                          <span className={`score ${scoreTone(r.score)}`}>{r.score}</span>
                        </a>
                      </td>
                      <td className="r muted">{r.at.slice(0, 10)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>
    </>
  );
}
