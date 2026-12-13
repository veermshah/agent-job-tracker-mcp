import { z } from "zod";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { getPushStatus, isAllowedPushEndpoint, removePushSubscription, savePushSubscription, setPushAlertsEnabled } from "@/lib/push-alerts";
import { getAuth } from "@/server-auth";

export const dynamic = "force-dynamic";

const postSchema = z.object({
  enabled: z.boolean().optional(),
  subscription: z
    .object({
      endpoint: z.url().refine(isAllowedPushEndpoint, "must be a supported HTTPS browser push endpoint"),
      keys: z.object({
        p256dh: z.string().min(1),
        auth: z.string().min(1),
      }),
    })
    .optional(),
});

const deleteSchema = z.object({
  endpoint: z.url().optional(),
});

async function ownerCtx(req: Request) {
  const access = await getBoardAccess(getAuth(), req.headers, getEnv().ALLOWED_EMAILS);
  if (!access.ok) return null;
  return { db: getAppDb(), userId: access.userId, now: () => new Date() };
}

export async function GET(req: Request) {
  const ctx = await ownerCtx(req);
  if (!ctx) return Response.json({ error: "unauthorized" }, { status: 401 });
  return Response.json(await getPushStatus(ctx, process.env));
}

export async function POST(req: Request) {
  const ctx = await ownerCtx(req);
  if (!ctx) return Response.json({ error: "unauthorized" }, { status: 401 });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "invalid_json" }, { status: 400 });
  }
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) return Response.json({ error: "invalid_body" }, { status: 400 });

  if (parsed.data.subscription) {
    await savePushSubscription(ctx, parsed.data.subscription);
  }
  if (typeof parsed.data.enabled === "boolean") {
    await setPushAlertsEnabled(ctx, parsed.data.enabled);
  }
  return Response.json(await getPushStatus(ctx, process.env));
}

export async function DELETE(req: Request) {
  const ctx = await ownerCtx(req);
  if (!ctx) return Response.json({ error: "unauthorized" }, { status: 401 });
  let endpoint: string | undefined;
  try {
    const body = await req.json();
    const parsed = deleteSchema.safeParse(body);
    if (parsed.success) endpoint = parsed.data.endpoint;
  } catch {
    // Empty body removes all subscriptions for this user.
  }
  await removePushSubscription(ctx, endpoint);
  return Response.json(await getPushStatus(ctx, process.env));
}
