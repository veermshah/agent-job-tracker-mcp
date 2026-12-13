import { getAppDb, getMailDeps } from "@/deps";
import { getEnv } from "@/env";
import { cronResponse } from "@/lib/cron";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = (req: Request) => cronResponse(getAppDb(), getMailDeps(), getEnv().CRON_SECRET, req);
