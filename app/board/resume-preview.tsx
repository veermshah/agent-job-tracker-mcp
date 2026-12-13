import { agentLabel, botClass, scoreTone } from "./bots";

export type ResumePreviewData = {
  id: string;
  agent: string;
  score: number;
  company: string | null;
  title: string | null;
  at: string;
  application_id: string | null;
  text: string | null;
  has_pdf: boolean;
  source: "pdf" | "text";
  score_parts: { keywords: number; parseability: number | null; layout: number | null; sections: number };
  fixes: string[];
  missing: string[];
  ready_to_submit: boolean | null;
  min_score: number | null;
  ats: { name: string | null; note: string | null } | null;
};

function Part({ label, value }: { label: string; value: number | null }) {
  return (
    <div className="part">
      <div className="part-label">
        <span>{label}</span>
        <span className="num">{value == null ? "Not scored" : value}</span>
      </div>
      {value != null && (
        <div className="track" aria-hidden>
          <div className="fill" style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
        </div>
      )}
    </div>
  );
}

export function ResumePreview({ resume }: { resume: ResumePreviewData }) {
  const parts = resume.score_parts;
  return (
    <article className="preview">
      <section className="panel">
        <span className={`bot ${botClass(resume.agent)}`}>{agentLabel(resume.agent)}</span>
        <p className={`big-score ${scoreTone(resume.score)}`}>{resume.score}</p>
        <div style={{ fontWeight: 600 }}>{resume.title ?? "Resume"}</div>
        <div className="muted">
          {resume.company ?? "No company"}, stored {resume.at.slice(0, 10)}
        </div>
        {resume.ready_to_submit != null && (
          <p className={resume.ready_to_submit ? "chip ok" : "chip warn"} style={{ display: "inline-block", margin: "8px 0" }}>
            {resume.ready_to_submit ? `Clears the ${resume.min_score ?? 80}+ submit gate` : `Below the submit gate (${resume.source === "text" ? "text only, no PDF scored" : `needs ${resume.min_score ?? 80}+`})`}
          </p>
        )}
        {resume.ats?.name && (
          <p className="muted" style={{ margin: "4px 0 8px" }}>
            <strong style={{ textTransform: "capitalize" }}>{resume.ats.name}</strong>
            {resume.ats.note ? `: ${resume.ats.note}` : ""}
          </p>
        )}
        <Part label="Keywords" value={parts.keywords} />
        <Part label="Parseability" value={parts.parseability} />
        <Part label="Layout" value={parts.layout} />
        <Part label="Sections" value={parts.sections} />
        {resume.missing.length > 0 && (
          <>
            <h3 className="mini">Missing keywords</h3>
            <div className="inline">
              {resume.missing.slice(0, 10).map((k) => (
                <span className="chip warn" key={k}>
                  {k}
                </span>
              ))}
            </div>
          </>
        )}
        {resume.fixes.length > 0 && (
          <>
            <h3 className="mini">Fixes</h3>
            <ul className="fixes">
              {resume.fixes.map((fix) => (
                <li key={fix}>{fix}</li>
              ))}
            </ul>
          </>
        )}
        <div className="links">
          {resume.has_pdf && (
            <a className="btn" href={`/board/resumes/${resume.id}/file`} target="_blank" rel="noopener noreferrer">
              Open PDF
            </a>
          )}
          {resume.has_pdf && (
            <a className="btn" href={`/board/resumes/${resume.id}/file?download=1`}>
              Download PDF
            </a>
          )}
          {resume.application_id && (
            <a className="btn" href={`/board/applications/${resume.application_id}`}>
              Application
            </a>
          )}
        </div>
      </section>
      <section className="panel">
        {resume.has_pdf && <iframe className="pdf-frame" title="Resume PDF" src={`/board/resumes/${resume.id}/file`} />}
        {!resume.has_pdf && resume.text ? <pre className="resume-text">{resume.text}</pre> : null}
        {!resume.has_pdf && !resume.text ? <p className="empty">No extractable text on this resume.</p> : null}
        {resume.source === "text" && (
          <p className="faint" style={{ margin: "8px 0 0" }}>
            Scored from pasted text, so there is no PDF to show and parseability and layout were not checked. Bots now have to score the exact PDF they upload.
          </p>
        )}
      </section>
    </article>
  );
}
