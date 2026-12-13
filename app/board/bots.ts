import { agentFamily, agentLabel, familyLabel } from "@/lib/agents";

/** CSS class for a bot's color. Claude, Muse and Grok have their own; anything else shares one. */
export function botClass(agent: string): "claude" | "muse" | "grok" | "other" | "none" {
  const family = agentFamily(agent);
  if (family === "claude" || family === "muse" || family === "grok") return family;
  if (family === "unassigned") return "none";
  return "other";
}

const GROK_SHADES = ["var(--bot-grok)", "color-mix(in srgb, var(--bot-grok) 70%, var(--ink))", "color-mix(in srgb, var(--bot-grok) 65%, var(--base))"];

/** Fill color for charts. Grok instances get shades of the Grok color so they still read as one family. */
export function botColor(agent: string): string {
  const cls = botClass(agent);
  if (cls === "grok") {
    const n = Number(agent.match(/-(\d+)$/)?.[1] ?? 1);
    return GROK_SHADES[(n - 1) % GROK_SHADES.length]!;
  }
  return cls === "none" ? "var(--bot-none)" : `var(--bot-${cls})`;
}

export { agentLabel, familyLabel };

export function scoreTone(score: number): "good" | "mid" | "low" {
  if (score >= 80) return "good";
  if (score >= 60) return "mid";
  return "low";
}
