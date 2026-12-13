import { z } from "zod";
import { DEFAULT_ALLOWED_REDIRECT_URIS, DEFAULT_CLIENT_HOSTS } from "@/auth";

const bool = z
  .enum(["true", "false", "1", "0"])
  .optional()
  .transform((v) => v === "true" || v === "1");

const optionalNonEmpty = z.preprocess(
  (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
  z.string().min(1).optional(),
);

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.url(),
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  /**
   * Who may sign in, and who may open /board. Comma-separated, required, no default.
   * OPEN_SIGNUP=true lets anyone create an account, but /board still only opens for these addresses.
   */
  ALLOWED_EMAILS: z
    .string({ error: "required (comma-separated emails)" })
    .transform((v) => v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))
    .refine((v) => v.length > 0, "must list at least one email"),
  OPEN_SIGNUP: bool,
  /**
   * OAuth clients allowed via Client ID Metadata Documents, by host. Unset means claude.ai and claude.com.
   * Add another assistant's metadata host here (for example cursor.com).
   */
  ALLOWED_CLIENT_HOSTS: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? [...DEFAULT_CLIENT_HOSTS] : v.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))),
  /**
   * Exact redirect URIs for dynamic client registration. Unset uses Claude's callback and the localhost callbacks.
   * A set value replaces that list. Entries are not lowercased.
   */
  ALLOWED_REDIRECT_URIS: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? [...DEFAULT_ALLOWED_REDIRECT_URIS] : v.split(",").map((s) => s.trim()).filter(Boolean))),
  /** Extra redirect URIs for the public PKCE client "job-tracker-public" (comma-separated, exact). */
  PUBLIC_CLIENT_REDIRECT_URIS: z
    .string()
    .optional()
    .transform((v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
  /** Hours before another assistant may reclaim a claim left in claimed or in_progress. 0 disables reclaim. */
  JOB_CLAIM_STALE_HOURS: z.preprocess((v) => (v === undefined || v === "" ? 12 : v), z.coerce.number().int().nonnegative().max(24 * 30)),
  /**
   * A posting meets the pay bar when its USD base (max, else min) is above this.
   * Unset or 0 means no pay bar: posted pay never fails a role.
   */
  PAY_BAR_USD: z.preprocess((v) => (v === undefined || v === "" ? 0 : v), z.coerce.number().int().nonnegative().max(10_000_000)),
  /** Per-company caps, "acme:2,globex:1". Profile job_rules.company_caps overrides a key. */
  COMPANY_CAPS: z
    .string()
    .optional()
    .transform((v) => {
      const out: Record<string, number> = {};
      for (const part of (v ?? "").split(",")) {
        const [name, raw] = part.split(":").map((s) => s.trim().toLowerCase());
        const n = Number(raw);
        if (name && Number.isInteger(n) && n > 0) out[name] = n;
      }
      return out;
    }),
  /** Turns on server-side Gmail sync (read-only). Off: agents pass mail with ingest_mail. */
  GMAIL_SYNC_ENABLED: bool,
  TOKEN_ENCRYPTION_KEY: z
    .string()
    .optional()
    .refine((v) => !v || Buffer.from(v, "base64").length === 32, "must be base64 of exactly 32 bytes"),
  TOKEN_KEY_VERSION: z.coerce.number().int().positive().default(1),
  CRON_SECRET: z.string().min(16),
  PUBLIC_BASE_URL: z.url(),
  /** Optional VAPID keys for PWA web push alerts on matching new postings. */
  VAPID_PUBLIC_KEY: optionalNonEmpty,
  VAPID_PRIVATE_KEY: optionalNonEmpty,
  VAPID_SUBJECT: optionalNonEmpty,
});

export type Env = z.infer<typeof schema>;

/** Parses env vars. Errors name the offending keys only, never their values. */
export function parseEnv(raw: Record<string, string | undefined>): Env {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const problems = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`Invalid environment: ${problems.join("; ")}`);
  }
  if (result.data.GMAIL_SYNC_ENABLED && !result.data.TOKEN_ENCRYPTION_KEY) {
    throw new Error("Invalid environment: TOKEN_ENCRYPTION_KEY: required when GMAIL_SYNC_ENABLED=true");
  }
  return result.data;
}

let cached: Env | undefined;

/** Lazily parsed process env, so importing modules in tests never requires real secrets. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}
