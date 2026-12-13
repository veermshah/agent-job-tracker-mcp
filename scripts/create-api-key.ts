// Mints a personal access token for an agent that can only send a bearer header (API-only agents, scripts, CLIs).
// Usage: DATABASE_URL=... npx tsx scripts/create-api-key.ts you@example.com my-agent [read|write]
// A read key only sees read tools, which is the safe choice for scheduled check-ins.
// The key is printed once; only its SHA-256 hash is stored. The user must have signed in once already.
import { neon } from "@neondatabase/serverless";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/neon-http";
import type { Db } from "../src/db/client";
import * as schema from "../src/db/schema";
import { createApiKey } from "../src/lib/apikeys";

const [email, name = "agent", scopeArg = "write"] = process.argv.slice(2);
const scope = scopeArg === "read" ? "read" : "write";
if (!email || !process.env.DATABASE_URL) {
  console.error("usage: DATABASE_URL=... npx tsx scripts/create-api-key.ts <email> [name] [read|write]");
  process.exit(1);
}
const db = drizzle(neon(process.env.DATABASE_URL), { schema }) as unknown as Db;
const [u] = await db.select({ id: schema.user.id }).from(schema.user).where(eq(schema.user.email, email.toLowerCase()));
if (!u) {
  console.error("No such user. Sign in once through Claude first.");
  process.exit(1);
}
const { id, key } = await createApiKey(db, u.id, name, scope);
console.log(`key id: ${id} (${scope})\n${key}\nStore it now; it cannot be shown again.`);
