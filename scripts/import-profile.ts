/**
 * Import a profile seed JSON into the signed-in user's row.
 * The JSON is not committed. Shape: { "facts": [{ "section", "key", "value", "source?", "confirmed?" }] }
 *
 *   DATABASE_URL=... npx tsx scripts/import-profile.ts owner@example.com ./seed.json
 */
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { getDb } from "../src/db/client";
import { user } from "../src/db/schema";
import { importProfile } from "../src/lib/profile";

const email = process.argv[2];
const file = process.argv[3];
if (!email || !file || !process.env.DATABASE_URL) {
  console.error("usage: DATABASE_URL=... npx tsx scripts/import-profile.ts <email> <seed.json>");
  process.exit(1);
}
const db = getDb(process.env.DATABASE_URL);
const [owner] = await db.select().from(user).where(sql`lower(${user.email}) = ${email.toLowerCase()}`);
if (!owner) {
  console.error("no user with that email");
  process.exit(1);
}
const body = JSON.parse(readFileSync(file, "utf8")) as { facts: Array<{ section: string; key: string; value: unknown; source?: string; confirmed?: boolean }> };
const result = await importProfile({ db, userId: owner.id, now: () => new Date(), actor: "import-profile" }, body.facts ?? [], "seed");
console.log(JSON.stringify({ user: owner.id, ...result }));
