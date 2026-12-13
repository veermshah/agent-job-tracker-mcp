import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { detectionLag, listFreshPostings, SOURCE_LABELS, type RoleCategory } from "@/lib/fresh-postings";
import { getAuth } from "@/server-auth";
import { CATS, FreshView, PAY_STEPS, type FreshFilters } from "../fresh-view";
import { Gate } from "../frame";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Fresh postings", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";


export default async function FreshPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined} />;
  const env = getEnv();
  const ctx = { db: getAppDb(), userId: access.userId, now: () => new Date() };
  const hours = Number(one(params.h)) || 24;
  const cat = (CATS as string[]).includes(one(params.cat)) ? (one(params.cat) as RoleCategory | "all") : "all";
  const filters: FreshFilters = {
    hours,
    cat,
    open: one(params.open) !== "0",
    bar: one(params.bar) === "1",
    // On by default: the feed is for roles the owner would apply to.
    fit: one(params.fit) !== "0",
    src: Object.keys(SOURCE_LABELS).includes(one(params.src)) ? one(params.src) : "",
    pay: PAY_STEPS.includes(Number(one(params.pay))) ? Number(one(params.pay)) : 0,
    listed: one(params.listed) === "1",
    remote: one(params.remote) === "1",
    q: one(params.q).slice(0, 80),
  };
  const [page, lag] = await Promise.all([
    listFreshPostings(
      ctx,
      {
        hours,
        categories: cat === "all" ? undefined : [cat],
        hideClaimed: filters.open,
        hideBelowBar: filters.bar,
        fitOnly: filters.fit,
        sources: filters.src ? [filters.src] : undefined,
        minPayUsd: filters.pay ? filters.pay * 1000 : undefined,
        listedPayOnly: filters.listed,
        remoteOnly: filters.remote,
        search: filters.q || undefined,
        limit: 200,
      },
      { payBarUsd: env.PAY_BAR_USD },
    ),
    detectionLag(ctx, Math.max(hours, 24)),
  ]);
  return <FreshView email={access.email} page={page} lag={lag} filters={filters} payBarUsd={env.PAY_BAR_USD} now={Date.now()} />;
}
