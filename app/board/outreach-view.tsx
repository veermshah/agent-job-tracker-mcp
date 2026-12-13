import type { OutreachView as Note } from "@/lib/network";
import { agentLabel, botClass } from "./bots";

type Action = (formData: FormData) => void | Promise<void>;

const CHANNEL: Record<string, string> = { connection_request: "Connection note", inmail: "InMail", linkedin_message: "LinkedIn message", email: "Email" };
const LIMIT: Record<string, number> = { connection_request: 300, inmail: 1900, linkedin_message: 1500, email: 2500 };

function Person({ n }: { n: Note }) {
  const p = n.person;
  const tie = [p.degree === 1 ? "1st" : p.degree === 2 ? "2nd" : p.degree === 3 ? "3rd" : null, p.school ? `${p.school} alum` : null].filter(Boolean).join(", ");
  return (
    <div className="row-main">
      <span className="row-title" style={{ whiteSpace: "normal" }}>
        {p.linkedin_url ? (
          <a href={p.linkedin_url} target="_blank" rel="noreferrer noopener">
            {p.name ?? "Unnamed"}
          </a>
        ) : (
          (p.name ?? p.email ?? "Unnamed")
        )}
        {tie ? <span className="chip" style={{ marginLeft: 8 }}>{tie}</span> : null}
      </span>
      <span className="row-sub">
        {[p.position, p.company].filter(Boolean).join(" at ")}
        {n.application ? (
          <>
            {" · for "}
            <a href={`/board/applications/${n.application.id}`}>{n.application.title}</a>
          </>
        ) : null}
        {" · "}
        {CHANNEL[n.channel] ?? n.channel}, {n.purpose.replace("_", " ")}
        {n.drafted_by ? (
          <>
            {" · "}
            <span className={`bot ${botClass(n.drafted_by)}`}>{agentLabel(n.drafted_by)}</span>
          </>
        ) : null}
      </span>
    </div>
  );
}

function Empty({ title, body }: { title: string; body: string }) {
  return (
    <p className="empty">
      <strong>{title}</strong>
      {body}
    </p>
  );
}

export function OutreachView({ review, approved, live, done, notice, action }: { review: Note[]; approved: Note[]; live: Note[]; done: Note[]; notice: string | null; action: Action }) {
  return (
    <>
      {notice && <p className="notice" role="status">{notice}</p>}
      <section className="section" aria-labelledby="o-review">
        <div className="section-head">
          <h2 id="o-review">Review before anything is sent</h2>
          <span className="hint">{review.length ? `${review.length} waiting` : ""}</span>
        </div>
        <div className="panel flush">
          {review.length === 0 ? (
            <Empty title="Nothing to review" body="When a bot drafts a referral or intro note, it waits here for you. Nothing goes out until you approve it." />
          ) : (
            review.map((n) => (
              <form className="answer stack" key={n.id} action={action}>
                <input type="hidden" name="id" value={n.id} />
                <Person n={n} />
                {n.channel === "inmail" || n.channel === "email" ? <input className="field" name="subject" maxLength={200} defaultValue={n.subject ?? ""} aria-label="Subject" /> : null}
                <textarea className="field" name="body" rows={n.channel === "connection_request" ? 4 : 8} maxLength={LIMIT[n.channel] ?? 2500} defaultValue={n.body} aria-label="Message" />
                <span className="hint">
                  {n.body.length} / {LIMIT[n.channel] ?? 2500} characters. Edits are saved when you approve.
                </span>
                <input className="field" name="feedback" maxLength={1000} placeholder="If sending back: what to change" aria-label="Feedback" />
                <div className="inline">
                  <button className="btn primary" type="submit" name="status" value="approved">
                    Approve
                  </button>
                  <button className="btn" type="submit" name="status" value="sent">
                    I sent it myself
                  </button>
                  <button className="btn ghost" type="submit" name="status" value="rejected">
                    Send back
                  </button>
                  <button className="btn ghost danger" type="submit" name="status" value="cancelled">
                    Drop
                  </button>
                </div>
              </form>
            ))
          )}
        </div>
      </section>

      <section className="section" aria-labelledby="o-approved">
        <div className="section-head">
          <h2 id="o-approved">Approved, waiting to send</h2>
          <span className="hint">A bot sends these exactly as approved from your LinkedIn in Chrome, or you can.</span>
        </div>
        <div className="panel flush">
          {approved.length === 0 ? (
            <Empty title="None" body="Approved notes show here until they're sent." />
          ) : (
            <ul className="rows">
              {approved.map((n) => (
                <li className="row" key={n.id}>
                  <Person n={n} />
                  <form action={action} className="inline">
                    <input type="hidden" name="id" value={n.id} />
                    <button className="btn" type="submit" name="status" value="sent">
                      Mark sent
                    </button>
                    <button className="btn ghost" type="submit" name="status" value="rejected">
                      Unapprove
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="section" aria-labelledby="o-live">
        <div className="section-head">
          <h2 id="o-live">Sent, no answer yet</h2>
          <span className="hint">{live.length ? `${live.length}` : ""}</span>
        </div>
        <div className="panel flush">
          {live.length === 0 ? (
            <Empty title="None" body="Sent notes wait here. After a week, a bot drafts one short follow-up for you to review." />
          ) : (
            <ul className="rows">
              {live.map((n) => (
                <li className="row" key={n.id}>
                  <Person n={n} />
                  <form action={action} className="inline">
                    <input type="hidden" name="id" value={n.id} />
                    {n.channel === "connection_request" && n.status === "sent" ? (
                      <button className="btn ghost" type="submit" name="status" value="accepted">
                        Accepted
                      </button>
                    ) : null}
                    <button className="btn ghost" type="submit" name="status" value="replied">
                      Replied
                    </button>
                    <button className="btn primary" type="submit" name="status" value="referred">
                      Referred me
                    </button>
                    <button className="btn ghost" type="submit" name="status" value="declined">
                      Said no
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      {done.length ? (
        <section className="section" aria-labelledby="o-done">
          <div className="section-head">
            <h2 id="o-done">Recent results</h2>
          </div>
          <div className="panel flush">
            <ul className="rows">
              {done.map((n) => (
                <li className="row" key={n.id}>
                  <Person n={n} />
                  <span className={`chip ${n.status === "referred" ? "ok" : n.status === "declined" || n.status === "rejected" ? "bad" : ""}`}>{n.status.replace("_", " ")}</span>
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}
    </>
  );
}
