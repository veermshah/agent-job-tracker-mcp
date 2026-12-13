import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { coverLetterPdf } from "@/lib/cover-letters";
import { verifyResumeLink } from "@/lib/resume-link";

export const dynamic = "force-dynamic";

// Same capability-URL model as /api/resume-file: the signed token is the credential, so a page script on the job
// site can fetch the PDF and put it in the form's cover letter file input. No cookies are read or sent.
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-max-age": "600" };

export function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS });
}

/** Short-lived link to one saved cover letter, rendered as a one-page PDF. */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  const link = verifyResumeLink(getEnv().BETTER_AUTH_SECRET, token);
  if (!link || !link.resumeId.startsWith("cl_")) return new Response("not found", { status: 404, headers: CORS });
  const pdf = await coverLetterPdf({ db: getAppDb(), userId: link.userId, now: () => new Date() }, link.resumeId);
  if (!pdf) return new Response("not found", { status: 404, headers: CORS });
  return new Response(new Uint8Array(pdf), {
    headers: {
      ...CORS,
      "content-type": "application/pdf",
      "content-disposition": 'inline; filename="cover-letter.pdf"',
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}
