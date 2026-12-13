import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { getDb } from "@/db/client";
import { log } from "@/lib/log";
import { compareLists, renderComparison } from "./compare";
import { resolveFilterConfig } from "./config";
import { USER_AGENT } from "./http";
import { importTrackerCompanies } from "./import-tracker";
import { KNOWN_EMPLOYERS } from "./known";
import { LIST_SOURCES, parseListings } from "./lists";
import { phase1Markdown } from "./report";
import { runPoll } from "./run";
import { probeTargets, targetsFromYc, type YcCompany } from "./probe";
import { readRegistry, writeRegistry } from "./registry";
import type { NormalizedPosting } from "./types";

const SEED = resolve("poller/seed/registry.json");
const YC_URL = "https://yc-oss.github.io/api/companies/hiring.json";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
function has(name: string): boolean {
  return process.argv.includes(name);
}

async function readJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "application/json" } });
  if (!res.ok) throw new Error(`fetch_${res.status}`);
  return res.json();
}

async function readText(url: string): Promise<string | null> {
  const res = await fetch(url, { headers: { "user-agent": USER_AGENT, accept: "text/plain" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`fetch_${res.status}`);
  return res.text();
}

async function probe() {
  const yc = (await readJson(option("--yc") ?? YC_URL)) as YcCompany[];
  const companies = await probeTargets(targetsFromYc(yc, KNOWN_EMPLOYERS), fetch, {
    target: Number(option("--target") ?? 150),
    maxTries: Number(option("--max-tries") ?? 420),
    concurrency: 4,
  });
  const out = option("--out") ?? SEED;
  await mkdir(dirname(out), { recursive: true });
  await writeRegistry(out, companies);
  log.info("probe.done", { companies: companies.length });
}

async function poll() {
  if (!has("--once") && process.env.POLLER_ENABLED !== "true") {
    log.info("poll.disabled");
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  const useDb = !has("--no-db") && Boolean(databaseUrl);
  const limit = option("--limit");
  const { postings } = await runPoll({
    seed: await readRegistry(option("--seed") ?? SEED),
    env: process.env,
    db: useDb && databaseUrl ? getDb(databaseUrl) : undefined,
    fetchImpl: fetch,
    includeLists: !has("--no-lists"),
    includeYc: has("--no-yc") ? false : undefined,
    limit: limit ? Number(limit) : undefined,
    budgetMs: Number(process.env.POLL_BUDGET_MS) || 10 * 60_000,
  });
  const out = option("--out");
  if (out) {
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, `${JSON.stringify(postings)}\n`);
  }
}

async function importTracker() {
  if (!process.env.DATABASE_URL) {
    log.info("import_tracker.skipped", { reason: "no_database_url" });
    return;
  }
  const config = resolveFilterConfig(process.env);
  const stats = await importTrackerCompanies(getDb(process.env.DATABASE_URL), config.ownerId, fetch, new Date());
  log.info("import_tracker.done", stats);
}

async function compare() {
  const seed = await readRegistry(option("--seed") ?? SEED);
  const raw = JSON.parse(await readFile(option("--postings") ?? resolve("poller/out/postings.json"), "utf8")) as Array<NormalizedPosting & { postedAt: string | null }>;
  const postings = raw.map((posting) => ({ ...posting, postedAt: posting.postedAt ? new Date(posting.postedAt) : null }));
  const now = new Date();
  const listings = [];
  for (const list of LIST_SOURCES) {
    const text = await readText(list.url);
    if (text == null) {
      log.error("compare.list_missing", { status: 404 });
      continue;
    }
    listings.push(...parseListings(text, list.source, now));
  }
  const report = compareLists(postings, listings, seed.companies.map((company) => company.name));
  const out = option("--out") ?? resolve("poller/out/poller-report.md");
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, phase1Markdown({ companies: seed.companies, comparison: renderComparison(report) }));
  log.info("compare.done", { overlap: report.overlap, only_ours: report.onlyOurs, only_theirs: report.onlyTheirs, new_grad: report.ourNewGrad, postings: report.ourPostings });
}

/**
 * Live check of every adapter: polls the big-company boards plus a sample of discovered boards per system, with no
 * database, and prints per-system counts, error codes, whether rows come newest first, and a few new-grad titles.
 * Run by hand or from CI: `npm run poll:check -- --per-ats 6`.
 */
async function checkAdapters() {
  const { BIG_BOARDS } = await import("./big-boards");
  const { fetchSimplifyBoards } = await import("./simplify-source");
  const { fetchBoard } = await import("./adapters");
  const { PoliteFetcher } = await import("./http");
  const { toNormalized } = await import("./normalize-posting");
  const perAts = Number(option("--per-ats") ?? 5);
  const only = option("--ats")?.split(",");
  const discovered = await fetchSimplifyBoards(fetch, new Date(), USER_AGENT);
  const byAts = new Map<string, typeof discovered>();
  for (const b of discovered.filter((x) => x.tier === 2)) byAts.set(b.ats, [...(byAts.get(b.ats) ?? []), b]);
  const unique = new Map<string, (typeof BIG_BOARDS)[number]>();
  for (const b of [...BIG_BOARDS, ...[...byAts.values()].flatMap((list) => list.slice(0, perAts))]) unique.set(`${b.ats}|${b.slug.toLowerCase()}`, b);
  const boards = [...unique.values()].filter((b) => !only || only.includes(b.ats));
  const http = new PoliteFetcher(fetch);
  const summary: Record<string, { boards: number; ok: number; errors: Record<string, number>; jobs: number; newGrad: number; newestFirst: number; dated: number }> = {};
  await Promise.all(
    boards.map(async (b) => {
      const s = (summary[b.ats] ??= { boards: 0, ok: 0, errors: {}, jobs: 0, newGrad: 0, newestFirst: 0, dated: 0 });
      s.boards += 1;
      try {
        const { jobs } = await fetchBoard(b.ats, b.slug, http, { details: false });
        s.ok += 1;
        s.jobs += jobs.length;
        const normalized = jobs.map((j) => toNormalized(j, b.ats, b.slug, b.name)).filter((p) => p != null);
        const grads = normalized.filter((p) => p.isNewGrad);
        s.newGrad += grads.length;
        const dates = normalized.map((p) => p.postedAt?.getTime()).filter((t): t is number => t != null);
        if (dates.length) s.dated += 1;
        if (dates.length > 1 && dates.every((t, i) => i === 0 || t <= dates[i - 1]! + 86_400_000)) s.newestFirst += 1;
        console.log(`${b.ats} ok jobs=${jobs.length} grads=${grads.length} dated=${dates.length} first=${normalized[0]?.postedAt?.toISOString() ?? "-"} last=${normalized.at(-1)?.postedAt?.toISOString() ?? "-"} sample=${JSON.stringify(grads.slice(0, 2).map((p) => [p.title, p.location, p.url]))}`);
      } catch (error) {
        const code = error instanceof Error ? error.message : "error";
        s.errors[code] = (s.errors[code] ?? 0) + 1;
        console.log(`${b.ats} error ${code} ${b.slug}`);
      }
    }),
  );
  console.log(JSON.stringify(summary, null, 2));
}

const command = process.argv[2];
if (command === "probe") await probe();
else if (command === "poll") await poll();
else if (command === "import-tracker") await importTracker();
else if (command === "compare") await compare();
else if (command === "check") await checkAdapters();
else {
  log.error("cli.unknown_command");
  process.exitCode = 1;
}
// A board cut off by its timeout can leave a request open. The work is done, so exit
// instead of letting an idle socket hold the Actions job until its time limit.
process.exit(process.exitCode ?? 0);
