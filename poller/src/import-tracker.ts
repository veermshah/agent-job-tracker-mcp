import { eq, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { companies, jobClaims } from "@/db/schema";
import { normalizeCompany } from "@/lib/normalize";
import { log } from "@/lib/log";
import { PoliteFetcher, type FetchLike } from "./http";
import type { RegistryCompany } from "./registry";
import { resolveCompany, type ProbeTarget } from "./probe";
import { upsertCompany } from "./store";

export function distinctCompanies(rows: Array<{ name: string; domain?: string | null }>): Array<{ name: string; domain: string | null }> {
  const out = new Map<string, { name: string; domain: string | null }>();
  for (const row of rows) {
    const name = row.name?.trim();
    const key = name ? normalizeCompany(name) : "";
    if (!name || !key || out.has(key)) continue;
    out.set(key, { name, domain: row.domain ?? null });
  }
  return [...out.values()];
}

function asRows(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  if (result && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)) return (result as { rows: Array<Record<string, unknown>> }).rows;
  return [];
}

/** Distinct company names already in the tracker. Prefers a jobs table, then job_claims, then companies. */
export async function loadTrackerCompanies(db: Db, ownerId: string): Promise<Array<{ name: string; domain: string | null }>> {
  const tables = new Set(
    asRows(await db.execute(sql`select table_name from information_schema.tables where table_schema = 'public' and table_name in ('jobs', 'job_claims')`)).map((row) => String(row.table_name)),
  );
  if (tables.has("jobs")) {
    const columns = new Set(
      asRows(await db.execute(sql`select column_name from information_schema.columns where table_schema = 'public' and table_name = 'jobs'`)).map((row) => String(row.column_name)),
    );
    const nameCol = (["company_name", "company", "name"] as const).find((column) => columns.has(column));
    if (nameCol) {
      const domainSql = columns.has("domain") ? sql.raw("domain") : sql`null`;
      const ownerCol = columns.has("user_id") ? "user_id" : columns.has("owner_id") ? "owner_id" : null;
      const result = ownerCol
        ? await db.execute(sql`select distinct ${sql.raw(nameCol)} as name, ${domainSql} as domain from jobs where ${sql.raw(ownerCol)} = ${ownerId}`)
        : await db.execute(sql`select distinct ${sql.raw(nameCol)} as name, ${domainSql} as domain from jobs`);
      const fromJobs = distinctCompanies(asRows(result).map((row) => ({ name: String(row.name ?? ""), domain: row.domain == null ? null : String(row.domain) })));
      if (fromJobs.length) return fromJobs;
    }
  }
  if (tables.has("job_claims")) {
    const claims = await db.select({ name: jobClaims.company }).from(jobClaims).where(eq(jobClaims.userId, ownerId));
    const fromClaims = distinctCompanies(claims);
    if (fromClaims.length) return fromClaims;
  }
  const rows = await db.select({ name: companies.name, domain: companies.domain }).from(companies).where(eq(companies.userId, ownerId));
  return distinctCompanies(rows);
}

export async function importTrackerCompanies(db: Db, ownerId: string, fetchImpl: FetchLike, now: Date): Promise<{ considered: number; resolved: number; unresolved: number }> {
  const names = await loadTrackerCompanies(db, ownerId);
  const http = new PoliteFetcher(fetchImpl);
  let resolved = 0;
  for (const company of names) {
    const target: ProbeTarget = { name: company.name, website: company.domain, source: "tracker", tier: 1 };
    let row: RegistryCompany | null = null;
    try {
      row = await resolveCompany(target, http);
    } catch (error) {
      log.error("import_tracker.probe_failed", { status: error instanceof Error ? error.name : "error" });
    }
    if (!row) continue;
    row.source = "tracker";
    row.tier = 1;
    if (!row.domain && company.domain) row.domain = company.domain;
    await upsertCompany(db, row, now);
    resolved += 1;
  }
  return { considered: names.length, resolved, unresolved: names.length - resolved };
}
