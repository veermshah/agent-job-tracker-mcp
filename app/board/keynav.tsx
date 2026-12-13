"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

function typing(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/**
 * Linear-style shortcuts: g then a letter jumps to a section, / focuses search, ? shows the list.
 * Esc closes the detail drawer by following its close link.
 */
export function KeyNav({ routes }: { routes: Record<string, string> }) {
  const router = useRouter();
  const [help, setHelp] = useState(false);
  useEffect(() => {
    let pendingG = 0;
    function onKey(e: KeyboardEvent) {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Escape") {
        if (help) return setHelp(false);
        const close = document.querySelector<HTMLAnchorElement>("[data-close-drawer]");
        if (close) {
          e.preventDefault();
          close.click();
        }
        return;
      }
      if (typing(e.target)) return;
      if (e.key === "?") {
        e.preventDefault();
        setHelp((v) => !v);
        return;
      }
      if (e.key === "/") {
        const search = document.querySelector<HTMLInputElement>("[data-search]");
        if (search) {
          e.preventDefault();
          search.focus();
          search.select();
        }
        return;
      }
      if (e.key === "g") {
        pendingG = Date.now();
        return;
      }
      if (pendingG && Date.now() - pendingG < 1200 && routes[e.key]) {
        e.preventDefault();
        pendingG = 0;
        router.push(routes[e.key]!);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [routes, router, help]);

  if (!help) return null;
  return (
    <div className="keyhelp" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={() => setHelp(false)}>
      <div className="keyhelp-card" onClick={(e) => e.stopPropagation()}>
        <h2>Keyboard shortcuts</h2>
        <dl>
          <dt><kbd>g</kbd><kbd>f</kbd></dt>
          <dd>Fresh postings</dd>
          <dt><kbd>g</kbd><kbd>t</kbd></dt>
          <dd>Applied today</dd>
          <dt><kbd>g</kbd><kbd>p</kbd></dt>
          <dd>Pipeline</dd>
          <dt><kbd>g</kbd><kbd>r</kbd></dt>
          <dd>Resume race</dd>
          <dt><kbd>g</kbd><kbd>i</kbd></dt>
          <dd>Insights</dd>
          <dt><kbd>g</kbd><kbd>a</kbd></dt>
          <dd>Answer bank</dd>
          <dt><kbd>/</kbd></dt>
          <dd>Search</dd>
          <dt><kbd>Esc</kbd></dt>
          <dd>Close a panel</dd>
        </dl>
      </div>
    </div>
  );
}

const THEMES = ["system", "dark", "light"] as const;

export function ThemeToggle() {
  const [theme, setTheme] = useState<(typeof THEMES)[number]>("system");
  useEffect(() => {
    try {
      const stored = localStorage.getItem("board-theme");
      if (stored === "light" || stored === "dark") setTheme(stored);
    } catch {
      /* private mode */
    }
  }, []);
  function cycle() {
    const next = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length]!;
    setTheme(next);
    if (next === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try {
      if (next === "system") localStorage.removeItem("board-theme");
      else localStorage.setItem("board-theme", next);
    } catch {
      /* private mode */
    }
  }
  return (
    <button type="button" className="btn ghost" onClick={cycle} aria-label={`Theme: ${theme}. Change theme`} title={`Theme: ${theme}`}>
      {theme === "light" ? "Light" : theme === "dark" ? "Dark" : "Auto"}
    </button>
  );
}

/** "4m ago" that keeps counting while the page is open. Fresh roles under an hour are highlighted. */
export function Age({ at, hotMinutes = 60 }: { at: string; hotMinutes?: number }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  const then = new Date(at).getTime();
  const minutes = now == null ? null : Math.max(0, Math.round((now - then) / 60_000));
  const text = minutes == null ? "" : minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : minutes < 48 * 60 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
  return (
    <time className={`age ${minutes != null && minutes < hotMinutes ? "hot" : ""}`} dateTime={at} title={new Date(at).toLocaleString()}>
      {text}
    </time>
  );
}
