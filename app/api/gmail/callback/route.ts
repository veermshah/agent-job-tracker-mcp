import { getAppDb, getMailDeps } from "@/deps";
import { connectCallback } from "@/lib/gmail";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const mail = getMailDeps();
  if (!mail) return new Response("Gmail sync is not enabled on this server.", { status: 404 });
  return connectCallback(getAppDb(), mail, req);
}
