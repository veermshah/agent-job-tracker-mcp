import type { Submission } from "@/db/schema";
import { agentLabel, botClass, scoreTone } from "./bots";

export type ApplicationResume = { id: string; agent: string; score: number; at: string; title: string | null };

/** What the agent says it sent, saved with update_job at submit. */
function SentRecord({ submission }: { submission: Submission | null }) {
  const fields = Object.entries(submission?.fields ?? {});
  const answers = submission?.answers ?? [];
  const empty = !submission || (!answers.length && !fields.length && !submission.note && !submission.cover_letter && !submission.confirmation);
  return (
    <section className="section" aria-labelledby="app-sent">
      <div className="section-head">
        <h2 id="app-sent">What was sent</h2>
        {submission?.submitted_at ? (
          <span className="faint">
            {submission.submitted_by ? `${agentLabel(submission.submitted_by)}, ` : ""}
            {new Date(submission.submitted_at).toLocaleString("en-US", { timeZone: "America/Chicago" })}
          </span>
        ) : null}
      </div>
      <div className="panel">
        {empty ? (
          <p className="empty" style={{ margin: 0 }}>
            <strong>No record of the form</strong>
            The agent didn't send a submission record with update_job when it applied.
          </p>
        ) : (
          <dl className="sent">
            {answers.map((a, i) => (
              <div key={`a${i}`}>
                <dt>{a.question}</dt>
                <dd>{a.answer}</dd>
              </div>
            ))}
            {fields.map(([k, v]) => (
              <div key={`f${k}`}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
            {submission?.note ? (
              <div>
                <dt>Note</dt>
                <dd>{submission.note}</dd>
              </div>
            ) : null}
            {submission?.cover_letter ? (
              <div>
                <dt>Cover letter</dt>
                <dd>{submission.cover_letter}</dd>
              </div>
            ) : null}
            {submission?.resume_id ? (
              <div>
                <dt>Resume</dt>
                <dd>
                  <a href={`/board/resumes/${submission.resume_id}`}>Open the resume sent</a>
                </dd>
              </div>
            ) : null}
            {submission?.confirmation ? (
              <div>
                <dt>Confirmation</dt>
                <dd>{submission.confirmation}</dd>
              </div>
            ) : null}
          </dl>
        )}
        {submission?.posting_text ? (
          <details style={{ marginTop: 12 }}>
            <summary className="faint">Posting as it read at submit</summary>
            <p className="wrap muted" style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>
              {submission.posting_text}
            </p>
          </details>
        ) : null}
      </div>
    </section>
  );
}

export function ApplicationView({
  application,
  resumes,
  submission,
}: {
  application: { id: string; company: string; title: string; stage: string; location: string | null };
  resumes: ApplicationResume[];
  submission?: Submission | null;
}) {
  return (
    <>
      <section className="panel">
        <div style={{ fontSize: 15, fontWeight: 600 }}>{application.title}</div>
        <div className="inline muted" style={{ marginTop: 4 }}>
          <span className="chip">{application.stage}</span>
          {application.location && <span>{application.location}</span>}
        </div>
        <div className="links">
          <a className="btn" href={`/board?id=${application.id}`}>
            Open in pipeline
          </a>
        </div>
      </section>
      <SentRecord submission={submission ?? null} />
      <section className="section" aria-labelledby="app-resumes">
        <div className="section-head">
          <h2 id="app-resumes">Resumes sent</h2>
        </div>
        <div className="panel flush">
          {resumes.length === 0 ? (
            <p className="empty">
              <strong>No resume stored</strong>
              The bot that applies should call ats_check with the resume it sends.
            </p>
          ) : (
            <ul className="rows">
              {resumes.map((r) => (
                <li className="row" key={r.id}>
                  <div className="row-main">
                    <a className="row-title" href={`/board/resumes/${r.id}`}>
                      {r.title ?? application.title}
                    </a>
                    <span className="row-sub">Stored {r.at.slice(0, 10)}</span>
                  </div>
                  <div className="row-side">
                    <span className={`bot ${botClass(r.agent)}`}>{agentLabel(r.agent)}</span>
                    <span className={`score ${scoreTone(r.score)}`}>{r.score}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </>
  );
}
