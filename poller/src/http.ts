export const USER_AGENT = "agent-job-tracker-poller/0.1 (personal job search)";

export type RobotsRules = { disallow: string[]; allow: string[]; crawlDelaySec: number | null };

type Group = RobotsRules & { agents: string[] };

export function parseRobots(text: string): RobotsRules {
  const groups: Group[] = [];
  let agents: string[] = [];
  let rules: RobotsRules = { disallow: [], allow: [], crawlDelaySec: null };
  let started = false;
  const flush = () => {
    if (started && agents.length) groups.push({ agents, ...rules });
    agents = [];
    rules = { disallow: [], allow: [], crawlDelaySec: null };
    started = false;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const split = line.indexOf(":");
    if (split < 0) continue;
    const key = line.slice(0, split).trim().toLowerCase();
    const value = line.slice(split + 1).trim();
    if (key === "user-agent") {
      if (started && (rules.disallow.length || rules.allow.length || rules.crawlDelaySec != null)) flush();
      agents.push(value.toLowerCase());
      started = true;
      continue;
    }
    if (!started) continue;
    if (key === "disallow" && value) rules.disallow.push(value);
    else if (key === "allow" && value) rules.allow.push(value);
    else if (key === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) rules.crawlDelaySec = n;
    }
  }
  flush();
  const specific = groups.find((g) => g.agents.some((a) => a !== "*" && USER_AGENT.toLowerCase().includes(a)));
  const star = groups.find((g) => g.agents.includes("*"));
  return specific ?? star ?? { disallow: [], allow: [], crawlDelaySec: null };
}

export function pathAllowed(rules: RobotsRules, path: string): boolean {
  const ruleset = [...rules.allow.map((p) => ({ p, allow: true })), ...rules.disallow.map((p) => ({ p, allow: false }))];
  let best: { len: number; allow: boolean } | null = null;
  for (const rule of ruleset) {
    if (!rule.p) continue;
    if (path.startsWith(rule.p) && (!best || rule.p.length >= best.len)) best = { len: rule.p.length, allow: rule.allow };
  }
  return best ? best.allow : true;
}

export class RobotsDenied extends Error {
  constructor(readonly host: string) {
    super("robots_disallow");
    this.name = "RobotsDenied";
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Public job-board APIs served from a CDN take a few requests a second without trouble, so they get a shorter gap
 * than career sites. Workday tenants each have their own host, so the default gap already applies per company.
 */
export const HOST_INTERVAL_MS: Record<string, number> = {
  "boards-api.greenhouse.io": 250,
  "api.lever.co": 250,
  "api.ashbyhq.com": 250,
  "api.smartrecruiters.com": 400,
};

export class PoliteFetcher {
  private nextAt = new Map<string, number>();
  private robots = new Map<string, RobotsRules>();
  constructor(
    private fetchImpl: FetchLike,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private now: () => number = () => Date.now(),
    readonly minIntervalMs = 1000,
  ) {}

  seedRobots(host: string, rules: RobotsRules) {
    this.robots.set(host, rules);
  }

  async get(url: string, init?: RequestInit): Promise<Response> {
    return this.send(url, init);
  }

  /** Any method, with the caller's headers (a POST that needs an extra header, say). Same pacing and robots rules. */
  async request(url: string, init: RequestInit): Promise<Response> {
    return this.send(url, init);
  }

  async post(url: string, body: unknown): Promise<Response> {
    return this.send(url, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
  }

  /** Reads at most maxBytes, then cancels. Used for titles and existence checks. */
  async peek(url: string, maxBytes = 12_000): Promise<{ status: number; ok: boolean; text: string }> {
    const res = await this.get(url);
    if (!res.body) return { status: res.status, ok: res.ok, text: await res.text() };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (text.length < maxBytes) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    return { status: res.status, ok: res.ok, text };
  }

  private async send(url: string, init?: RequestInit, attempt = 0): Promise<Response> {
    const u = new URL(url);
    await this.ensureRobots(u);
    const rules = this.robots.get(u.host);
    if (rules && !pathAllowed(rules, u.pathname)) throw new RobotsDenied(u.host);
    await this.pace(u.host, rules?.crawlDelaySec ?? null);
    const headers = new Headers(init?.headers);
    headers.set("accept", headers.get("accept") ?? "application/json");
    headers.set("user-agent", USER_AGENT);
    const res = await this.fetchImpl(url, { ...init, headers, signal: AbortSignal.timeout(25_000) });
    if (res.status === 429 && attempt < 3) {
      const retry = Number(res.headers.get("retry-after"));
      const wait = Number.isFinite(retry) && retry > 0 ? retry * 1000 : this.minIntervalMs * 2 ** attempt;
      this.nextAt.set(u.host, this.now() + wait);
      await this.sleep(wait);
      return this.send(url, init, attempt + 1);
    }
    return res;
  }

  private async pace(host: string, crawlDelaySec: number | null) {
    const base = Math.min(this.minIntervalMs, HOST_INTERVAL_MS[host] ?? this.minIntervalMs);
    const interval = Math.max(base, crawlDelaySec != null ? crawlDelaySec * 1000 : 0);
    const wait = (this.nextAt.get(host) ?? 0) - this.now();
    this.nextAt.set(host, Math.max(this.now(), this.nextAt.get(host) ?? 0) + interval);
    if (wait > 0) await this.sleep(wait);
  }

  private robotsLoading = new Map<string, Promise<void>>();

  /** Boards are polled in parallel, so concurrent requests to one host share a single robots.txt fetch. */
  private async ensureRobots(u: URL) {
    if (this.robots.has(u.host) || u.pathname === "/robots.txt") return;
    let loading = this.robotsLoading.get(u.host);
    if (!loading) {
      loading = this.loadRobots(u).finally(() => this.robotsLoading.delete(u.host));
      this.robotsLoading.set(u.host, loading);
    }
    await loading;
  }

  private async loadRobots(u: URL) {
    try {
      await this.pace(u.host, null);
      const res = await this.fetchImpl(`${u.origin}/robots.txt`, {
        headers: { accept: "text/plain", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(8_000),
      });
      this.robots.set(u.host, res.ok ? parseRobots(await res.text()) : { disallow: [], allow: [], crawlDelaySec: null });
    } catch {
      // A missing robots.txt does not block the public JSON the careers page itself calls.
      this.robots.set(u.host, { disallow: [], allow: [], crawlDelaySec: null });
    }
  }
}
