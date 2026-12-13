import type { Metadata } from "next";
import { headers } from "next/headers";
import { getBoardAccess } from "@/board-access";
import { getAppDb } from "@/deps";
import { getEnv } from "@/env";
import { filtersToQuery, parseFilters } from "@/lib/dashboard";
import { getDashboard } from "@/lib/dashboard-query";
import { getAuth } from "@/server-auth";
import { Pipeline } from "./dashboard";
import { Frame, Gate } from "./frame";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Pipeline", robots: { index: false, follow: false } };

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Owner-only pipeline. Nothing is loaded until the session and allowlist check pass. */
export default async function BoardPage({ searchParams }: Props) {
  const params = await searchParams;
  const access = await getBoardAccess(getAuth(), await headers(), getEnv().ALLOWED_EMAILS);
  if (!access.ok) return <Gate reason={access.reason} signInFailed={params.error !== undefined} />;
  const env = getEnv();
  const filters = parseFilters(params);
  const data = await getDashboard({ db: getAppDb(), userId: access.userId, now: () => new Date() }, filters, { payBarUsd: env.PAY_BAR_USD, envCaps: env.COMPANY_CAPS, staleMs: env.JOB_CLAIM_STALE_HOURS * 3_600_000 });
  const q = (patch: Parameters<typeof filtersToQuery>[1]) => `/board${filtersToQuery(filters, patch)}`;
  return (
    <Frame
      title="Pipeline"
      current="pipeline"
      email={access.email}
      actions={
        <>
          <form className="search" action="/board" method="get" role="search">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3 3" strokeLinecap="round" />
            </svg>
            {filters.view === "table" ? <input type="hidden" name="view" value="table" /> : null}
            {filters.stage ? <input type="hidden" name="stage" value={filters.stage} /> : null}
            {filters.applier ? <input type="hidden" name="applier" value={filters.applier} /> : null}
            <input className="field" data-search type="search" name="q" defaultValue={filters.q} placeholder="Search" aria-label="Search company or role" />
            <kbd className="hide-mobile">/</kbd>
          </form>
          <div className="seg" role="group" aria-label="Layout">
            <a href={q({ view: "board", page: 1 })} aria-current={filters.view === "board" ? "true" : undefined}>
              Board
            </a>
            <a href={q({ view: "table", page: 1 })} aria-current={filters.view === "table" ? "true" : undefined}>
              Table
            </a>
          </div>
          <a className="btn ghost hide-mobile" href={`/board/export${filtersToQuery(filters, { page: 1, id: "" })}`}>
            Export CSV
          </a>
        </>
      }
    >
      <Pipeline data={data} />
    </Frame>
  );
}
