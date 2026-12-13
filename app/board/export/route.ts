import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { parseFilters } from "@/lib/dashboard";
import { dashboardCsv } from "@/lib/dashboard-query";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";

/** CSV of the current filtered applications. The board session is checked again here. */
export async function GET(req: Request) {
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return new Response("Sign in to export.", { status: access.reason === "forbidden" ? 403 : 401 });
  const filters = parseFilters(Object.fromEntries(new URL(req.url).searchParams));
  const csv = await dashboardCsv({ db: getAppDb(), userId: access.userId, now: () => new Date() }, filters);
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": "attachment; filename=\"applications.csv\"",
      "x-content-type-options": "nosniff",
    },
  });
}
