import { createHmac, timingSafeEqual } from "node:crypto";

/** How long a resume download link works. Long enough to fill one application form. */
export const RESUME_LINK_TTL_MS = 2 * 60 * 60 * 1000;

const b64url = (buf: Buffer | string) => Buffer.from(buf).toString("base64url");

function keyFor(secret: string): Buffer {
  // Domain-separated so this key never signs anything Better Auth signs.
  return createHmac("sha256", secret).update("resume-link:v1").digest();
}

function sign(secret: string, payload: string): string {
  return createHmac("sha256", keyFor(secret)).update(payload).digest("base64url");
}

/** A short-lived capability token for one stored resume PDF. It names the user, so the route stays user-scoped. */
export function signResumeLink(secret: string, input: { userId: string; resumeId: string; expiresAt: Date }): string {
  const payload = b64url(JSON.stringify({ u: input.userId, r: input.resumeId, e: input.expiresAt.getTime() }));
  return `${payload}.${sign(secret, payload)}`;
}

export function verifyResumeLink(secret: string, token: string, now = new Date()): { userId: string; resumeId: string } | null {
  if (typeof token !== "string" || token.length > 600) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const want = Buffer.from(sign(secret, payload));
  if (given.length !== want.length || !timingSafeEqual(given, want)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { u?: unknown; r?: unknown; e?: unknown };
    if (typeof data.u !== "string" || typeof data.r !== "string" || typeof data.e !== "number") return null;
    if (data.e <= now.getTime()) return null;
    return { userId: data.u, resumeId: data.r };
  } catch {
    return null;
  }
}

export function resumeFileUrl(baseUrl: string, secret: string, input: { userId: string; resumeId: string; now: Date }): { url: string; expires_at: string } {
  const expiresAt = new Date(input.now.getTime() + RESUME_LINK_TTL_MS);
  const token = signResumeLink(secret, { userId: input.userId, resumeId: input.resumeId, expiresAt });
  return { url: `${baseUrl.replace(/\/$/, "")}/api/resume-file/${token}`, expires_at: expiresAt.toISOString() };
}
