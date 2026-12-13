import { fetchAmazon } from "./amazon";
import { fetchApple } from "./apple";
import { fetchAshby } from "./ashby";
import { fetchEightfold } from "./eightfold";
import { fetchOracle } from "./oracle";
import { fetchTiktok } from "./tiktok";
import { fetchGreenhouse } from "./greenhouse";
import { fetchIcims } from "./icims";
import { fetchJobvite } from "./jobvite";
import { fetchLever } from "./lever";
import { fetchRecruitee } from "./recruitee";
import { fetchSmartRecruiters } from "./smartrecruiters";
import { fetchWorkable } from "./workable";
import { fetchWorkday } from "./workday";
import { fetchYc } from "./yc";
import type { PoliteFetcher } from "../http";
import type { Ats, FetchedJob } from "../types";

export async function fetchBoard(ats: Ats, slug: string, http: PoliteFetcher, opts: { details: boolean }): Promise<{ companyName: string | null; jobs: FetchedJob[] }> {
  if (ats === "greenhouse") return fetchGreenhouse(slug, http, { content: opts.details });
  if (ats === "lever") return fetchLever(slug, http);
  if (ats === "ashby") return fetchAshby(slug, http);
  if (ats === "workable") return fetchWorkable(slug, http, opts);
  if (ats === "icims") return fetchIcims(slug, http);
  if (ats === "jobvite") return fetchJobvite(slug, http, opts);
  if (ats === "recruitee") return fetchRecruitee(slug, http);
  if (ats === "yc") return fetchYc(slug, http);
  if (ats === "workday") return fetchWorkday(slug, http);
  if (ats === "amazon") return fetchAmazon(slug, http);
  if (ats === "apple") return fetchApple(slug, http);
  if (ats === "tiktok") return fetchTiktok(slug, http);
  if (ats === "eightfold") return fetchEightfold(slug, http);
  if (ats === "oracle") return fetchOracle(slug, http);
  return fetchSmartRecruiters(slug, http, opts);
}
