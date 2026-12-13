import { createHash } from "node:crypto";

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = stable((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export function rawHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

export function stablePollerId(prefix: "bd" | "po", seed: string): string {
  const bytes = createHash("sha256").update(seed).digest().subarray(0, 12);
  let out = "";
  for (const b of bytes) out += ALPHABET[b % 36]!;
  return `${prefix}_${out}`;
}
