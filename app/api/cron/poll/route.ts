import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { pollCronResponse } from "@/lib/poll-cron";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const GET = (req: Request) => pollCronResponse(getAppDb(), getEnv().CRON_SECRET, req, process.env);
