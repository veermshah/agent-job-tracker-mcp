import { describe, expect, it } from "vitest";
import { RESUME_LINK_TTL_MS, resumeFileUrl, signResumeLink, verifyResumeLink } from "@/lib/resume-link";

const secret = "s".repeat(40);
const now = new Date("2026-12-10T12:00:00Z");

describe("resume links", () => {
  it("round-trips the user and resume until it expires", () => {
    const token = signResumeLink(secret, { userId: "u1", resumeId: "rs_abc", expiresAt: new Date(now.getTime() + 1000) });
    expect(verifyResumeLink(secret, token, now)).toEqual({ userId: "u1", resumeId: "rs_abc" });
    expect(verifyResumeLink(secret, token, new Date(now.getTime() + 1000))).toBeNull();
  });

  it("rejects a tampered payload, a wrong secret and junk", () => {
    const token = signResumeLink(secret, { userId: "u1", resumeId: "rs_abc", expiresAt: new Date(now.getTime() + 60_000) });
    const [, sig] = token.split(".");
    const forged = `${Buffer.from(JSON.stringify({ u: "u2", r: "rs_abc", e: now.getTime() + 60_000 })).toString("base64url")}.${sig}`;
    expect(verifyResumeLink(secret, forged, now)).toBeNull();
    expect(verifyResumeLink("t".repeat(40), token, now)).toBeNull();
    expect(verifyResumeLink(secret, "nope", now)).toBeNull();
    expect(verifyResumeLink(secret, `${token}x`, now)).toBeNull();
  });

  it("builds a URL under the base that lasts the TTL", () => {
    const link = resumeFileUrl("https://x.test/", secret, { userId: "u1", resumeId: "rs_abc", now });
    expect(link.url.startsWith("https://x.test/api/resume-file/")).toBe(true);
    expect(link.expires_at).toBe(new Date(now.getTime() + RESUME_LINK_TTL_MS).toISOString());
    const token = link.url.split("/").pop()!;
    expect(verifyResumeLink(secret, token, now)).toEqual({ userId: "u1", resumeId: "rs_abc" });
  });
});
