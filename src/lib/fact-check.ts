import { and, eq, ne } from "drizzle-orm";
import { companies, profileFacts } from "@/db/schema";
import { extractSkills } from "./keywords";
import { normalizeCompany } from "./normalize";
import type { Ctx } from "./tracker";

/**
 * Verified-fact check for a resume, run inside ats_check. A resume may only say what the owner's profile (the verified
 * project bank, experience, skills, awards) already says. Three checks:
 *  - banned claims: phrases in job_rules banned_claims (titles never held, internships never done, inflated counts);
 *  - unverified skills: a skill the resume names that appears nowhere in the profile;
 *  - wrong company: a file name or resume text naming a different tracked company (a resume reused from another job).
 * Any hit blocks ready_to_submit. With no profile on file the check is skipped, not passed.
 */
export type FactCheck = {
  status: "pass" | "fail" | "no_profile";
  banned_claims: string[];
  unverified_skills: string[];
  other_company: string[];
  fixes: string[];
};

/** Practices any CS graduate can name; not worth blocking on. Concrete tools and languages must be in the profile. */
const GENERIC = new Set(["git", "testing", "agile", "data structures & algorithms", "object-oriented design", "system design", "security"]);

const BANNED_KEYS = new Set(["banned_claims", "never_claim", "banned_titles"]);

function asList(v: unknown): string[] {
  if (Array.isArray(v)) return v.flatMap(asList);
  if (typeof v === "string") return v.split(/\n|;/).map((s) => s.trim()).filter(Boolean);
  if (v && typeof v === "object" && "claims" in v) return asList((v as { claims: unknown }).claims);
  return [];
}

function flatten(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map(flatten).join("\n");
  if (typeof v === "object") return Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k} ${flatten(x)}`).join("\n");
  return "";
}

const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}+#]+/gu, " ").trim();

export async function factCheck(ctx: Ctx, input: { text: string; company?: string | null; fileName?: string | null }): Promise<FactCheck> {
  const facts = await ctx.db.select({ section: profileFacts.section, key: profileFacts.factKey, value: profileFacts.value }).from(profileFacts).where(eq(profileFacts.userId, ctx.userId));
  const empty: FactCheck = { status: "no_profile", banned_claims: [], unverified_skills: [], other_company: [], fixes: [] };
  const verified = facts.filter((f) => f.section !== "job_rules" && f.section !== "standard_answers" && f.section !== "unconfirmed");
  if (!verified.length) return empty;

  const text = squash(input.text);
  const banned = facts
    .filter((f) => f.section === "job_rules" && BANNED_KEYS.has(f.key))
    .flatMap((f) => asList(f.value))
    .filter((claim) => {
      const c = squash(claim);
      return c.length >= 2 && ` ${text} `.includes(` ${c} `);
    });

  const profileSkills = new Set(extractSkills(verified.map((f) => `${f.key} ${flatten(f.value)}`).join("\n")));
  const unverified = extractSkills(input.text).filter((s) => !profileSkills.has(s) && !GENERIC.has(s));

  const target = input.company ? normalizeCompany(input.company) : null;
  const others = await ctx.db
    .select({ name: companies.name, normalized: companies.normalized })
    .from(companies)
    .where(and(eq(companies.userId, ctx.userId), target ? ne(companies.normalized, target) : undefined));
  const file = input.fileName ? ` ${squash(input.fileName.replace(/\.pdf$/i, ""))} ` : null;
  // The resume body names employers and hackathon sponsors legitimately, so only distinctive names (5+ letters) in the
  // file name count, plus "at <Company>" style objective lines in the text.
  const otherCompany = others
    .filter((c) => c.normalized.length >= 5 && !(target && (target.includes(c.normalized) || c.normalized.includes(target))))
    .filter((c) => (file && file.includes(` ${c.normalized} `)) || new RegExp(`\\b(?:join|joining|role at|position at|work at|working at)\\s+${c.normalized.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(text))
    .map((c) => c.name)
    .slice(0, 5);

  const fixes: string[] = [];
  if (banned.length) fixes.push(`Remove claims the owner's profile rules out: ${banned.join(", ")}.`);
  if (unverified.length) fixes.push(`Remove skills not in the verified profile (or ask the owner and add them with update_profile_fact): ${unverified.join(", ")}.`);
  if (otherCompany.length) fixes.push(`This resume names another company (${otherCompany.join(", ")}); rebuild it for this job.`);
  return { status: fixes.length ? "fail" : "pass", banned_claims: banned, unverified_skills: unverified, other_company: otherCompany, fixes };
}
