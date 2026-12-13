/**
 * One label per lead or application source, so stats group "Greenhouse" with "greenhouse" and every
 * timestamped "hourly sweep 2026-12-08 0544" with the others. Unrecognized values are lowercased and kept.
 */
const ATS = ["greenhouse", "ashby", "lever", "workday", "icims", "rippling", "gem", "smartrecruiters", "workable", "jobvite", "taleo", "successfactors"];

export function sourceKey(raw: string | null | undefined): string {
  if (raw == null) return "unknown";
  let s = raw.trim().toLowerCase();
  if (!s || s === "unknown" || s === "none" || s === "n/a") return "unknown";
  if (/\bmyworkdayjobs\b/.test(s)) s = "workday";
  for (const ats of ATS) if (s === ats || s.startsWith(`${ats} `) || s.startsWith(`${ats}.`) || s.includes(`${ats}.io`) || s.includes(`${ats}.com`) || s.includes(`${ats}hq`)) return ats;
  if (/\bsweep\b/.test(s)) return "sweep";
  if (/^jobs fresh feed$|^fresh feed$|^poller$|^job watcher$/.test(s)) return s === "job watcher" ? "job watcher" : "poller";
  if (/\bsimplify(jobs)?\b/.test(s)) return "simplifyjobs";
  if (/\bgmail\b|^email$|^mail$/.test(s)) return "gmail";
  if (/^job applier\b/.test(s)) return "job applier";
  if (/^web\b/.test(s)) return "web";
  // Mail senders such as mail.amazon.jobs, email.apple.com and noreply.mechanize.work keep the company's domain.
  const domain = s.match(/^(?:[a-z0-9-]+\.)*?(?:mail|email|e|noreply|no-reply|careers|jobs|talent|notifications?)\.([a-z0-9-]+\.[a-z.]+)$/);
  if (domain) return domain[1]!;
  return s;
}
