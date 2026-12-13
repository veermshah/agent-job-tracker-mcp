import { createHash, randomBytes } from "node:crypto";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Short, readable, prefixed ids like app_k3x9q2m1z8wd, so agents can tell entity types apart at a glance. */
export function newId(prefix: "app" | "co" | "ct" | "ev" | "em" | "fu" | "mc" | "key" | "jc" | "sn" | "oc" | "al" | "pf" | "ats" | "fa" | "msg" | "rp" | "rs" | "uq" | "ps" | "or" | "cl"): string {
  const bytes = randomBytes(12);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % 36];
  return `${prefix}_${out}`;
}

/** Same shape as newId, but derived from a seed, so a repair that is retried creates the same row instead of a second one. */
export function stableId(prefix: "app", seed: string): string {
  const bytes = createHash("sha256").update(seed).digest().subarray(0, 12);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % 36];
  return `${prefix}_${out}`;
}
