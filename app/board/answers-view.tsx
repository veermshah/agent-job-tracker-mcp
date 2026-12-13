import { agentLabel, botClass } from "./bots";

export type AnswerCard = {
  id: string;
  question: string;
  answer: string;
  company: string | null;
  ats: string | null;
  answered_by: string;
  updated_at: string;
};

export type OpenQuestion = {
  id: string;
  question: string;
  company: string | null;
  ats: string | null;
  asked_by: string;
  at: string;
};

type Action = (formData: FormData) => void | Promise<void>;

const ATS_OPTIONS = ["workday", "greenhouse", "ashby", "lever", "icims", "eightfold"];

function AnswerFields({ item }: { item?: AnswerCard }) {
  return (
    <>
      <input className="field" name="question" required maxLength={500} defaultValue={item?.question} placeholder="Question, as the form asks it" aria-label="Question" />
      <textarea className="field" name="answer" required maxLength={4000} rows={3} defaultValue={item?.answer} placeholder="Your answer" aria-label="Answer" />
      <div className="inline">
        <input className="field" name="company" maxLength={200} defaultValue={item?.company ?? ""} placeholder="Company (optional)" aria-label="Company" />
        <select className="field" name="ats" defaultValue={item?.ats ?? ""} aria-label="ATS">
          <option value="">Any ATS</option>
          {ATS_OPTIONS.map((a) => (
            <option key={a} value={a}>
              {a.charAt(0).toUpperCase() + a.slice(1)}
            </option>
          ))}
          {item?.ats && !ATS_OPTIONS.includes(item.ats) ? <option value={item.ats}>{item.ats}</option> : null}
        </select>
      </div>
    </>
  );
}

export function AnswersView({
  answers,
  unanswered,
  query,
  notice,
  saveAction,
  deleteAction,
  dismissAction,
}: {
  answers: AnswerCard[];
  unanswered: OpenQuestion[];
  query: string;
  notice: string | null;
  saveAction: Action;
  deleteAction: Action;
  dismissAction: Action;
}) {
  return (
    <>
      {notice && <p className="notice" role="status">{notice}</p>}
      <div className="grid-2" style={{ alignItems: "start" }}>
        <section className="section" aria-labelledby="open-q">
          <div className="section-head">
            <h2 id="open-q">Waiting on you</h2>
            <span className="hint">{unanswered.length ? `${unanswered.length} ${unanswered.length === 1 ? "question" : "questions"} a bot couldn't answer` : ""}</span>
          </div>
          <div className="panel flush">
            {unanswered.length === 0 ? (
              <p className="empty">
                <strong>Nothing waiting</strong>
                When a bot asks about a form question you haven't answered, it shows up here.
              </p>
            ) : (
              <ul className="rows">
                {unanswered.map((item) => (
                  <li className="row" key={item.id}>
                    <div className="row-main">
                      <span className="row-title" style={{ whiteSpace: "normal" }}>{item.question}</span>
                      <span className="row-sub">
                        <span className={`bot ${botClass(item.asked_by)}`}>{agentLabel(item.asked_by)}</span>
                        {item.company ? ` asked for ${item.company}` : ""}
                        {item.ats ? ` on ${item.ats}` : ""}
                      </span>
                    </div>
                    <form action={dismissAction}>
                      <input type="hidden" name="id" value={item.id} />
                      <button className="btn ghost" type="submit">
                        Dismiss
                      </button>
                    </form>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
        <section className="section" aria-labelledby="add-a">
          <div className="section-head">
            <h2 id="add-a">Add an answer</h2>
          </div>
          <form className="panel stack" action={saveAction}>
            <AnswerFields />
            <div>
              <button className="btn primary" type="submit">
                Save answer
              </button>
            </div>
          </form>
        </section>
      </div>

      <section className="section" aria-labelledby="saved-a">
        <div className="section-head">
          <h2 id="saved-a">Saved answers</h2>
          <span className="hint">{answers.length}</span>
          <form className="right" method="get" action="/board/answers">
            <div className="search">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
                <circle cx="7" cy="7" r="4.5" />
                <path d="m10.5 10.5 3 3" strokeLinecap="round" />
              </svg>
              <input className="field" data-search name="q" defaultValue={query} placeholder="Search answers" aria-label="Search answers" />
              <kbd>/</kbd>
            </div>
          </form>
        </div>
        <div className="panel flush">
          {answers.length === 0 ? (
            <p className="empty">{query ? "No answers match that search." : "No saved answers yet."}</p>
          ) : (
            answers.map((item) => (
              <article className="answer" key={item.id}>
                <div className="answer-q">{item.question}</div>
                <div className="answer-a">{item.answer}</div>
                <div className="answer-meta">
                  <span className={`bot ${botClass(item.answered_by)}`}>{agentLabel(item.answered_by)}</span>
                  {item.company && <span className="chip">{item.company}</span>}
                  {item.ats && <span className="chip">{item.ats}</span>}
                  <time dateTime={item.updated_at}>{item.updated_at.slice(0, 10)}</time>
                </div>
                <details>
                  <summary>Edit or delete</summary>
                  <form action={saveAction}>
                    <input type="hidden" name="id" value={item.id} />
                    <input type="hidden" name="answered_by" value={item.answered_by} />
                    <AnswerFields item={item} />
                    <div className="inline">
                      <button className="btn primary" type="submit">
                        Save edit
                      </button>
                    </div>
                  </form>
                  <form action={deleteAction} style={{ marginTop: 8 }}>
                    <input type="hidden" name="id" value={item.id} />
                    <button className="btn danger" type="submit">
                      Delete answer
                    </button>
                  </form>
                </details>
              </article>
            ))
          )}
        </div>
      </section>
    </>
  );
}
