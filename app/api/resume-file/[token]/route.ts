import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { verifyResumeLink } from "@/lib/resume-link";
import { readResumePdf } from "@/lib/resumes";

export const dynamic = "force-dynamic";

// The token is the credential, so any origin may read the PDF: an agent's page script fetches it and puts it in a
// job form's file input. No cookies are read or sent (no Allow-Credentials).
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-max-age": "600" };

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** Short-lived capability URL for one stored resume PDF, minted by ats_check. */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const link = verifyResumeLink(getEnv().BETTER_AUTH_SECRET, token);
  if (!link) return new Response("not found", { status: 404, headers: CORS });
  const pdf = await readResumePdf({ db: getAppDb(), userId: link.userId, now: () => new Date() }, link.resumeId);
  if (!pdf?.length) return new Response("not found", { status: 404, headers: CORS });
  return new Response(new Uint8Array(pdf), {
    headers: {
      ...CORS,
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="resume.pdf"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
