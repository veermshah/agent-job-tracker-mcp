import { DEFAULT_OWNER_ID } from "./owner";

/** 0 means no pay bar: posted pay never rejects a role. Set PAY_BAR_USD to turn one on. */
export const DEFAULT_PAY_BAR_USD = 0;
export const DEFAULT_FIT_DISPATCH_MIN = 4;

export type FilterConfig = {
  payBarUsd: number;
  fitDispatchMin: number;
  skipIfNoRange: boolean;
  ownerId: string;
};

export type OwnerSettingsRow = {
  fitDispatchMin?: number | null;
  payBarUsd?: number | null;
  skipIfNoRange?: boolean | null;
};

function positive(value: string | undefined): number | null {
  if (value == null || value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Env supplies defaults. A stored owner_settings row overrides them for that owner. */
export function resolveFilterConfig(env: Record<string, string | undefined>, row?: OwnerSettingsRow | null): FilterConfig {
  const skipEnv = env.SKIP_IF_NO_RANGE;
  return {
    payBarUsd: row?.payBarUsd ?? positive(env.PAY_BAR_USD) ?? DEFAULT_PAY_BAR_USD,
    fitDispatchMin: row?.fitDispatchMin ?? positive(env.FIT_DISPATCH_MIN) ?? DEFAULT_FIT_DISPATCH_MIN,
    skipIfNoRange: row?.skipIfNoRange ?? (skipEnv === "true" || skipEnv === "1"),
    ownerId: env.POLLER_OWNER_ID?.trim() || DEFAULT_OWNER_ID,
  };
}
