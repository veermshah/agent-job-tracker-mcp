import type { UsVerdict } from "@/lib/us-location";
import type { PayStatus } from "./pay";

export type RouteDecision = "drop" | "digest" | "dispatch" | "hold";

/**
 * Phase 3 calls this. The poller does not dispatch.
 * fit >= fitDispatchMin goes straight to the appliers.
 * The score just below that is a digest. Unscored survivors wait.
 */
export function routePosting(input: {
  isNewGrad: boolean;
  payStatus: PayStatus;
  fit: number | null;
  fitDispatchMin: number;
  /** The default filter keeps US roles only. Omitted means unknown, which is kept. */
  country?: UsVerdict;
}): RouteDecision {
  if (!input.isNewGrad) return "drop";
  if (input.country === "non_us") return "drop";
  if (input.payStatus === "reject_below_bar") return "drop";
  if (input.fit == null) return "hold";
  if (input.fit >= input.fitDispatchMin) return "dispatch";
  if (input.fit >= input.fitDispatchMin - 1) return "digest";
  return "drop";
}
