import { and, desc, eq } from "drizzle-orm";
import { companyCaps, profileFacts } from "@/db/schema";
import { newId } from "./ids";
import { logActivity } from "./claims";
import { normalizeCompany } from "./normalize";
import { ToolError, type Ctx } from "./tracker";

export const PROFILE_SECTIONS = [
  "contact_links",
  "education",
  "experience",
  "leadership",
  "projects",
  "hackathons_awards",
  "skills",
  "certifications",
  "job_rules",
  "standard_answers",
  "unconfirmed",
] as const;
export type ProfileSection = (typeof PROFILE_SECTIONS)[number];

const PHONE = /(?:\+?\d[\d().\-\s]{7,}\d)/g;
const STREET = /\b\d{1,6}\s+[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|way|place|pl)\b\.?/gi;

export function stripPrivate(value: unknown): { value: unknown; stripped: boolean } {
  if (typeof value === "string") {
    const next = value.replace(PHONE, "").replace(STREET, "").replace(/\s{2,}/g, " ").trim();
    return { value: next, stripped: next !== value.trim() };
  }
  if (Array.isArray(value)) {
    let stripped = false;
    const next = value
      .map((v) => {
        const r = stripPrivate(v);
        stripped = stripped || r.stripped;
        return r.value;
      })
      .filter((v) => v !== "" && v != null);
    return { value: next, stripped };
  }
  if (value && typeof value === "object") {
    let stripped = false;
    const next: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/phone|mobile|street|address/i.test(k)) {
        stripped = true;
        continue;
      }
      const r = stripPrivate(v);
      stripped = stripped || r.stripped;
      if (r.value !== "" && r.value != null) next[k] = r.value;
    }
    return { value: next, stripped };
  }
  return { value, stripped: false };
}

function cleanFact(value: unknown): { value: unknown; stripped: boolean } {
  const r = stripPrivate(value);
  const empty = r.value === "" || (Array.isArray(r.value) && r.value.length === 0) || (r.value && typeof r.value === "object" && !Array.isArray(r.value) && !Object.keys(r.value as object).length);
  if (empty) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  return r;
}

function isSection(s: string): s is ProfileSection {
  return (PROFILE_SECTIONS as readonly string[]).includes(s);
}

async function syncCaps(ctx: Ctx, value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isInteger(n) || n <= 0) continue;
    const companyKey = normalizeCompany(k) || k.trim().toLowerCase();
    await ctx.db
      .insert(companyCaps)
      .values({ userId: ctx.userId, companyKey, maxCount: n })
      .onConflictDoUpdate({ target: [companyCaps.userId, companyCaps.companyKey], set: { maxCount: n } });
  }
}

export async function upsertFact(ctx: Ctx, input: { section: string; key: string; value: unknown; source?: string | null; confirmed?: boolean; updatedBy: string }) {
  if (!isSection(input.section)) throw new ToolError("invalid_section", `section must be one of: ${PROFILE_SECTIONS.join(", ")}.`);
  const key = input.key.trim().slice(0, 80);
  const updatedBy = input.updatedBy.trim();
  if (!key || !updatedBy) throw new ToolError("invalid_fact", "key and claimed_by are required.");
  const cleaned = cleanFact(input.value);
  const now = ctx.now();
  await ctx.db
    .insert(profileFacts)
    .values({
      id: newId("pf"),
      userId: ctx.userId,
      section: input.section,
      factKey: key,
      value: cleaned.value,
      source: input.source ?? null,
      updatedBy,
      confirmed: input.confirmed ?? false,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [profileFacts.userId, profileFacts.section, profileFacts.factKey],
      set: { value: cleaned.value, source: input.source ?? null, updatedBy, confirmed: input.confirmed ?? false, updatedAt: now },
    });
  if (input.section === "job_rules" && key === "company_caps") await syncCaps(ctx, cleaned.value);
  await logActivity(ctx, "update_profile_fact", "upsert", `${input.section}:${key}`);
  return { section: input.section, key, stripped: cleaned.stripped, confirmed: input.confirmed ?? false };
}

export async function importProfile(ctx: Ctx, facts: Array<{ section: string; key: string; value: unknown; source?: string | null; confirmed?: boolean }>, updatedBy: string) {
  let written = 0;
  let stripped = 0;
  for (const f of facts) {
    const r = await upsertFact(ctx, { ...f, updatedBy });
    written += 1;
    if (r.stripped) stripped += 1;
  }
  return { written, stripped };
}

export async function getProfile(ctx: Ctx, section?: string) {
  if (!section || section === "summary") {
    const rows = await ctx.db.select({ section: profileFacts.section }).from(profileFacts).where(eq(profileFacts.userId, ctx.userId));
    const counts: Record<string, number> = {};
    for (const s of PROFILE_SECTIONS) counts[s] = 0;
    for (const r of rows) counts[r.section] = (counts[r.section] ?? 0) + 1;
    return { section: "summary", counts };
  }
  if (section === "all") {
    const rows = await ctx.db.select().from(profileFacts).where(eq(profileFacts.userId, ctx.userId)).orderBy(profileFacts.section, profileFacts.factKey);
    const sections: Record<string, unknown[]> = {};
    for (const r of rows) {
      sections[r.section] ??= [];
      sections[r.section]!.push({ key: r.factKey, value: r.value, source: r.source, updated_by: r.updatedBy, updated_at: r.updatedAt.toISOString(), confirmed: r.confirmed });
    }
    return { section: "all", sections };
  }
  if (section === "recent") {
    const rows = await ctx.db.select().from(profileFacts).where(eq(profileFacts.userId, ctx.userId)).orderBy(desc(profileFacts.updatedAt)).limit(10);
    return {
      section: "recent",
      facts: rows.map((r) => ({ section: r.section, key: r.factKey, updated_by: r.updatedBy, updated_at: r.updatedAt.toISOString(), confirmed: r.confirmed, source: r.source })),
    };
  }
  if (!isSection(section)) throw new ToolError("invalid_section", `section must be one of: ${PROFILE_SECTIONS.join(", ")}, all, summary, recent.`);
  const rows = await ctx.db.select().from(profileFacts).where(and(eq(profileFacts.userId, ctx.userId), eq(profileFacts.section, section))).orderBy(profileFacts.factKey);
  return {
    section,
    facts: rows.map((r) => ({ key: r.factKey, value: r.value, source: r.source, updated_by: r.updatedBy, updated_at: r.updatedAt.toISOString(), confirmed: r.confirmed })),
  };
}
