import type { ReactNode } from "react";
import { KeyNav, ThemeToggle } from "./keynav";
import { PushAlertsToggle } from "./push-toggle";
import "./ui.css";

export type Section = "fresh" | "applied" | "pipeline" | "resumes" | "insights" | "answers" | "outreach";

const ICONS: Record<Section, ReactNode> = {
  fresh: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <path d="M8.5 1.5 3 9h4.5L7 14.5 13 7H8.5l0-5.5Z" strokeLinejoin="round" />
    </svg>
  ),
  applied: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <rect x="2" y="2.75" width="12" height="11" rx="1.5" />
      <path d="M2 6h12M5 1.5v2.5M11 1.5v2.5M5.5 9.75l1.75 1.75L10.75 8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  pipeline: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <rect x="1.75" y="2.25" width="3.5" height="11.5" rx="1" />
      <rect x="6.25" y="2.25" width="3.5" height="8" rx="1" />
      <rect x="10.75" y="2.25" width="3.5" height="5" rx="1" />
    </svg>
  ),
  resumes: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <path d="M4 1.75h5.5L12.5 4.8v9.45H4z" strokeLinejoin="round" />
      <path d="M6 8h4.5M6 10.5h4.5M6 5.5h2" strokeLinecap="round" />
    </svg>
  ),
  insights: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <path d="M2 13.5h12M4 11V7.5M7 11V4M10 11V6M13 11V2.5" strokeLinecap="round" />
    </svg>
  ),
  outreach: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <circle cx="5.5" cy="5.5" r="2.25" />
      <path d="M1.75 13.5c.4-2.3 1.9-3.5 3.75-3.5s3.35 1.2 3.75 3.5M10.5 3.5h4M12.5 1.5v4" strokeLinecap="round" />
    </svg>
  ),
  answers: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
      <path d="M2.25 3.25h11.5v7.5H7L4 13.25v-2.5H2.25z" strokeLinejoin="round" />
    </svg>
  ),
};

const NAV: Array<{ key: Section; href: string; label: string; short: string; hotkey: string }> = [
  { key: "fresh", href: "/board/fresh", label: "Fresh postings", short: "Fresh", hotkey: "f" },
  { key: "applied", href: "/board/applied", label: "Applied today", short: "Applied", hotkey: "t" },
  { key: "pipeline", href: "/board", label: "Pipeline", short: "Pipeline", hotkey: "p" },
  { key: "resumes", href: "/board/resumes", label: "Resume race", short: "Resumes", hotkey: "r" },
  { key: "insights", href: "/board/insights", label: "Insights", short: "Insights", hotkey: "i" },
  { key: "answers", href: "/board/answers", label: "Answer bank", short: "Answers", hotkey: "a" },
  { key: "outreach", href: "/board/outreach", label: "Outreach", short: "Outreach", hotkey: "o" },
];

export function Frame({
  title,
  crumb,
  current,
  email,
  actions,
  freshCount,
  children,
}: {
  title: ReactNode;
  crumb?: { href: string; label: string };
  current: Section | "application";
  email: string;
  actions?: ReactNode;
  freshCount?: number;
  children: ReactNode;
}) {
  const active = current === "application" ? "pipeline" : current;
  return (
    <div className="app">
      <aside className="side" aria-label="Sections">
        <a className="brand" href="/board">
          <span className="brand-mark" aria-hidden />
          Job hunt
        </a>
        <nav>
          {NAV.map((item) => (
            <a key={item.key} className="nav-link" href={item.href} aria-current={active === item.key ? "page" : undefined} title={`${item.label} (g then ${item.hotkey})`}>
              {ICONS[item.key]}
              {item.label}
              {item.key === "fresh" && freshCount ? <span className="nav-count hot">{freshCount}</span> : null}
            </a>
          ))}
        </nav>
        <div className="side-foot">
          <div className="side-tools">
            <ThemeToggle />
            <span className="faint">
              <kbd>?</kbd> shortcuts
            </span>
          </div>
          <span className="who" title={email}>
            {email}
          </span>
        </div>
      </aside>
      <div className="main">
        <header className="topbar">
          {crumb ? (
            <>
              <a className="crumb" href={crumb.href}>
                {crumb.label}
              </a>
              <span className="faint" aria-hidden>
                /
              </span>
            </>
          ) : null}
          <h1>{title}</h1>
          <div className="topbar-actions">
            <PushAlertsToggle />
            {actions}
          </div>
        </header>
        <main className="content">{children}</main>
      </div>
      <nav className="tabbar" aria-label="Sections">
        {NAV.map((item) => (
          <a key={item.key} href={item.href} aria-current={active === item.key ? "page" : undefined}>
            {ICONS[item.key]}
            {item.short}
          </a>
        ))}
      </nav>
      <KeyNav routes={Object.fromEntries(NAV.map((n) => [n.hotkey, n.href]))} />
    </div>
  );
}

export function Gate({ reason, signInFailed }: { reason: "signed_out" | "forbidden"; signInFailed: boolean }) {
  const forbidden = reason === "forbidden";
  return (
    <main className="gate">
      <div className="gate-card">
        <span className="brand-mark" aria-hidden />
        <h1>{forbidden ? "This board is private" : "Sign in to your job hunt"}</h1>
        <p>
          {forbidden
            ? "The account you signed in with doesn't have access. Sign in with the owner's Google account."
            : signInFailed
              ? "Sign-in didn't complete. Only the owner's Google account can use this board."
              : "Fresh postings, your pipeline, and how each bot's resumes are doing."}
        </p>
        <a className="btn primary" href="/api/auth-flow/board-login" style={{ justifyContent: "center", height: 34 }}>
          {forbidden ? "Switch Google account" : "Sign in with Google"}
        </a>
      </div>
    </main>
  );
}
