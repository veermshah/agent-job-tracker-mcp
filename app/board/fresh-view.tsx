import type { FreshPosting, RoleCategory } from "@/lib/fresh-postings";
import { ROLE_LABELS, SOURCE_LABELS } from "@/lib/fresh-postings";
import { agentLabel, botClass } from "./bots";
import { Frame } from "./frame";
import { Age } from "./keynav";

export const WINDOWS = [
  { hours: 6, label: "6h" },
  { hours: 24, label: "24h" },
  { hours: 72, label: "3d" },
  { hours: 168, label: "7d" },
];
export const CATS: Array<RoleCategory | "all"> = ["all", "ai", "ml", "swe", "data"];
/** Minimum posted base, in thousands of dollars. */
export const PAY_STEPS = [127, 150, 175, 200];

export type FreshFilters = {
  hours: number;
  cat: RoleCategory | "all";
  /** Unclaimed only. */
  open: boolean;
  /** Hide pay below the bar. */
  bar: boolean;
  /** Fits the job rules. */
  fit: boolean;
  /** One source key, or "" for all. */
  src: string;
  /** Minimum posted base in $k, 0 for any. */
  pay: number;
  listed: boolean;
  remote: boolean;
  q: string;
};

function query(f: FreshFilters): Record<string, string> {
  return {
    h: String(f.hours),
    cat: f.cat,
    open: f.open ? "1" : "0",
    bar: f.bar ? "1" : "0",
    fit: f.fit ? "1" : "0",
    ...(f.src ? { src: f.src } : {}),
    ...(f.pay ? { pay: String(f.pay) } : {}),
    ...(f.listed ? { listed: "1" } : {}),
    ...(f.remote ? { remote: "1" } : {}),
    ...(f.q ? { q: f.q } : {}),
  };
}

function money(n: number | null, currency: string | null) {
  if (n == null) return null;
  return new Intl.NumberFormat("en-US", { style: "currency", currency: currency ?? "USD", maximumFractionDigits: 0, notation: n >= 100_000 ? "compact" : "standard" }).format(n);
}

export function FreshView({
  email,
  page,
  lag,
  filters,
  payBarUsd,
  now,
}: {
  email: string;
  page: { total: number; postings: FreshPosting[]; counts: Record<RoleCategory, number>; fitCount: number; sourceCounts: Record<string, number> };
  lag: { medianMinutes: number | null; sample: number };
  filters: FreshFilters;
  payBarUsd: number;
  now: number;
}) {
  const { hours, cat, open, bar, fit } = filters;
  const env = { PAY_BAR_USD: payBarUsd };
  const href = (patch: Partial<FreshFilters>) => `/board/fresh?${new URLSearchParams(query({ ...filters, ...patch }))}`;
  const hidden = query(filters);
  const sources = Object.entries(page.sourceCounts)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]);
  const extras = [filters.src, filters.pay, filters.listed, filters.remote, filters.q].filter(Boolean).length;
  const lastHour = page.postings.filter((p) => now - new Date(p.firstSeenAt).getTime() < 3_600_000).length;

  return (
    <Frame
      title="Fresh postings"
      current="fresh"
      email={email}
      freshCount={lastHour}
      actions={
        <div className="seg" role="group" aria-label="Window">
          {WINDOWS.map((w) => (
            <a key={w.hours} href={href({ hours: w.hours })} aria-current={hours === w.hours ? "true" : undefined}>
              {w.label}
            </a>
          ))}
        </div>
      }
    >
      <div className="stats">
        <div className="stat">
          <span className="v">{page.total}</span>
          <span className="k">
            {fit ? "Roles that fit your rules" : "New-grad tech roles"} in {WINDOWS.find((w) => w.hours === hours)?.label ?? `${hours}h`}
          </span>
          {fit ? null : <span className="d">{page.fitCount} fit your rules</span>}
        </div>
        <div className="stat">
          <span className="v">{lastHour}</span>
          <span className="k">Found in the last hour</span>
        </div>
        <div className="stat">
          <span className="v">{lag.medianMinutes == null ? "–" : lag.medianMinutes < 90 ? `${lag.medianMinutes}m` : `${Math.round(lag.medianMinutes / 60)}h`}</span>
          <span className="k">Median time to detect</span>
          <span className="d">{lag.sample ? `From the board's posted time, ${lag.sample} roles` : "Needs postings with a posted time"}</span>
        </div>
        <div className="stat">
          <span className="v">
            {page.counts.ai + page.counts.ml}
            <span className="faint" style={{ fontSize: 14, fontWeight: 500 }}> / {page.counts.swe}</span>
          </span>
          <span className="k">AI + ML / SWE</span>
        </div>
      </div>

      <div className="filterbar">
        <a
          className={`btn${fit ? " primary" : ""}`}
          href={href({ fit: !fit })}
          aria-pressed={fit}
          title="US, new grad, SWE / ML / AI engineering, not senior or intern, pay above the bar or not listed"
        >
          {fit ? "✓ " : ""}Fits my rules
        </a>
        <div className="seg" role="group" aria-label="Role">
          {CATS.map((c) => (
            <a key={c} href={href({ cat: c })} aria-current={cat === c ? "true" : undefined}>
              {c === "all" ? "All tech" : ROLE_LABELS[c]}
            </a>
          ))}
        </div>
        <a className="btn" href={href({ open: !open })} aria-pressed={open}>
          Unclaimed only
        </a>
        {env.PAY_BAR_USD > 0 ? (
          <a className="btn" href={href({ bar: !bar })} aria-pressed={bar}>
            Hide below ${Math.round(env.PAY_BAR_USD / 1000)}k
          </a>
        ) : null}
        <a className="btn" href={href({ listed: !filters.listed })} aria-pressed={filters.listed}>
          Pay listed
        </a>
        <a className="btn" href={href({ remote: !filters.remote })} aria-pressed={filters.remote}>
          Remote
        </a>
      </div>

      <details className="filtermore" open={extras > 0}>
        <summary>More filters{extras ? ` (${extras} on)` : ""}</summary>
        <div className="filterbar">
          <div className="seg" role="group" aria-label="Source">
            <a href={href({ src: "" })} aria-current={!filters.src ? "true" : undefined}>
              All sources
            </a>
            {sources.map(([key, n]) => (
              <a key={key} href={href({ src: key })} aria-current={filters.src === key ? "true" : undefined}>
                {SOURCE_LABELS[key] ?? key} <span className="faint">&nbsp;{n}</span>
              </a>
            ))}
          </div>
          <form method="get" action="/board/fresh" className="filterform">
            {Object.entries(hidden)
              .filter(([k]) => k !== "pay" && k !== "q")
              .map(([k, v]) => (
                <input key={k} type="hidden" name={k} value={v} />
              ))}
            <label>
              Min base
              <select className="field" name="pay" defaultValue={String(filters.pay || "")}>
                <option value="">Any</option>
                {PAY_STEPS.map((k) => (
                  <option key={k} value={k}>
                    ${k}k+
                  </option>
                ))}
              </select>
            </label>
            <input className="field" type="search" name="q" defaultValue={filters.q} placeholder="Company, title or city" aria-label="Search" />
            <button className="btn" type="submit">
              Apply
            </button>
            {extras ? (
              <a className="btn ghost" href={href({ src: "", pay: 0, listed: false, remote: false, q: "" })}>
                Clear
              </a>
            ) : null}
          </form>
        </div>
      </details>

      <section className="panel flush" aria-label="Postings">
        {page.postings.length === 0 ? (
          <p className="empty">
            <strong>Nothing in this window matches</strong>
            {fit || extras ? "Try a longer window, or turn off a filter." : "Try a longer window. The poller checks the boards every 15 minutes."}
          </p>
        ) : (
          <ul className="rows">
            {page.postings.map((p) => (
              <li className="row" key={p.id}>
                <div className="row-main">
                  <a className="row-title" href={p.url} target="_blank" rel="noopener noreferrer">
                    {p.title}
                  </a>
                  <span className="row-sub fresh-sub">
                    <strong>{p.company}</strong>
                    {p.location ? <span>{p.location}</span> : null}
                    {p.source === "list" ? <span className="faint">via GitHub list</span> : <span className="faint">{SOURCE_LABELS[p.source] ?? p.source}</span>}
                    {!fit && p.misfits.length ? <span className="faint">· {p.misfits.join(", ")}</span> : null}
                  </span>
                </div>
                <div className="row-side">
                  <span className={`chip cat-${p.category}`}>{ROLE_LABELS[p.category]}</span>
                  {p.payUnknown ? (
                    <span className="chip hide-mobile">Pay not listed</span>
                  ) : (
                    <span className={`chip ${p.belowBar ? "bad" : "ok"} hide-mobile`}>
                      {money(p.payMin, p.currency)}
                      {p.payMax && p.payMax !== p.payMin ? `–${money(p.payMax, p.currency)}` : ""}
                    </span>
                  )}
                  {p.claim ? (
                    <span className={`bot ${botClass(p.claim.by ?? "")}`} title={p.claim.status}>
                      {agentLabel(p.claim.by ?? "")}
                    </span>
                  ) : p.seen ? (
                    <span className="chip">Skipped</span>
                  ) : null}
                  <Age at={p.firstSeenAt} />
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
      <p className="faint" style={{ margin: 0 }}>
        Times are when the poller first saw the role. Bots get this list from list_jobs with view fresh.
      </p>
    </Frame>
  );
}
