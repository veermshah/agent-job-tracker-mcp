export const ATS = ["greenhouse", "lever", "ashby", "workable", "smartrecruiters", "icims", "jobvite", "recruitee", "yc", "workday", "amazon", "apple", "tiktok", "eightfold", "oracle"] as const;
export type Ats = (typeof ATS)[number];

export type ExperienceHint = "entry" | "intern" | "senior" | null;

/** What an adapter returns. Description text is used for pay and classification, then dropped. */
export type FetchedJob = {
  company: string;
  title: string;
  url: string;
  location: string | null;
  remote: boolean | null;
  postedAt: string | number | null;
  externalId: string;
  descriptionText: string;
  payMin: number | null;
  payMax: number | null;
  currency: string | null;
  experience: ExperienceHint;
};

export type Board = {
  name: string;
  ats: Ats;
  slug: string;
  domain?: string | null;
  source: string;
  tier: number;
};

export type NormalizedPosting = {
  company: string;
  companyNormalized: string;
  title: string;
  titleNormalized: string;
  url: string;
  urlKey: string;
  location: string | null;
  remote: boolean | null;
  postedAt: Date | null;
  payMin: number | null;
  payMax: number | null;
  currency: string | null;
  payUnknown: boolean;
  source: Ats | "list" | "wellfound";
  boardSlug: string;
  externalId: string;
  rawHash: string;
  isNewGrad: boolean;
  newGradReason: string;
};
