import { eq } from "drizzle-orm";
import { getAppDb } from "@/deps";
import { atsChecks } from "@/db/schema";

export const dynamic = "force-dynamic";

/** Capability URL for an ATS page preview. The token is unguessable; the body is only the PNG. */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
  const { token } = await ctx.params;
  if (!token || token.length < 16) return new Response("not found", { status: 404 });
  const [row] = await getAppDb().select({ preview: atsChecks.preview }).from(atsChecks).where(eq(atsChecks.previewToken, token));
  if (!row?.preview?.length) return new Response("not found", { status: 404 });
  return new Response(new Uint8Array(row.preview), { headers: { "content-type": "image/png", "cache-control": "private, max-age=86400", "x-content-type-options": "nosniff" } });
}
