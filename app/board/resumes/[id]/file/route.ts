import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { readResumePdf } from "@/lib/resumes";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";

/** Owner-only PDF. The id is scoped to the signed-in user. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return new Response("Sign in required", { status: 401 });
  const pdf = await readResumePdf({ db: getAppDb(), userId: access.userId, now: () => new Date() }, id);
  if (!pdf?.length) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(pdf), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `${new URL(req.url).searchParams.has("download") ? "attachment" : "inline"}; filename="resume.pdf"`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}
