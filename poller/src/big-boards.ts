import type { Board } from "./types";

/**
 * Big employers with their own careers systems, polled every run alongside the ATS boards. Tier 2 keeps only their
 * new-grad roles, which matters here: Amazon alone lists tens of thousands of jobs.
 */
export const BIG_BOARDS: Board[] = [
  { name: "Amazon", ats: "amazon", slug: "amazon", domain: "amazon.com", source: "known", tier: 2 },
  { name: "Apple", ats: "apple", slug: "apple", domain: "apple.com", source: "known", tier: 2 },
  { name: "TikTok", ats: "tiktok", slug: "tiktok", domain: "tiktok.com", source: "known", tier: 2 },
  { name: "Microsoft", ats: "eightfold", slug: "apply.careers.microsoft.com|microsoft.com", domain: "microsoft.com", source: "known", tier: 2 },
];
