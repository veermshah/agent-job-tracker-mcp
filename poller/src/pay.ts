import { payFlags } from "@/lib/claims";
import { stripHtml } from "./text";

export type PayRange = { min: number | null; max: number | null; currency: string | null };

export type PayStatus = "pay_unknown" | "pass" | "reject_below_bar";

const HOURS_PER_YEAR = 2080;

const AMOUNT = String.raw`(\d{1,3}(?:,\d{3})+|\d{2,3}(?:\.\d+)?\s*[kK]|\d{2,3}(?:\.\d+)?)`;
const CURRENCY = String.raw`(USD|EUR|GBP|CAD|AUD|\$|€|£)`;
const UNIT = String.raw`(?:\s*/\s*(?:hr|hour|yr|year))?`;
const RANGE = new RegExp(`${CURRENCY}?\\s*\\$?\\s*${AMOUNT}${UNIT}\\s*(?:-|–|—|\\bto\\b)\\s*${CURRENCY}?\\s*\\$?\\s*${AMOUNT}${UNIT}`, "gi");
/** Amazon's and others' wording: "ranges from $129,300/year in our lowest geographic market up to $223,600/year". */
const FROM_UP_TO = new RegExp(`\\bfrom\\s+${CURRENCY}\\s*\\$?\\s*${AMOUNT}${UNIT}[^$€£]{0,120}?\\bup to\\s+${CURRENCY}\\s*\\$?\\s*${AMOUNT}${UNIT}`, "gi");
const SINGLE = new RegExp(`${CURRENCY}\\s*\\$?\\s*${AMOUNT}\\b`, "gi");
const HAS_MONEY = /[$€£]|[kK]|\b(?:USD|EUR|GBP|CAD|AUD)\b|,/;

function currencyOf(token: string | undefined): string | null {
  if (!token) return null;
  const t = token.toUpperCase();
  if (t === "$" || t === "USD") return "USD";
  if (t === "€" || t === "EUR") return "EUR";
  if (t === "£" || t === "GBP") return "GBP";
  if (t === "CAD" || t === "AUD") return t;
  return null;
}

function amount(raw: string): number {
  const k = /k/i.test(raw);
  const n = Number(raw.replace(/[kK,\s]/g, ""));
  if (!Number.isFinite(n)) return NaN;
  return Math.round(k ? n * 1000 : n);
}

function annualize(n: number, hourly: boolean): number {
  if (!Number.isFinite(n)) return n;
  if (hourly || n < 1_000) return Math.round(n * HOURS_PER_YEAR);
  return Math.round(n);
}

function nearby(text: string, index: number): string {
  return text.slice(Math.max(0, index - 60), index + 80).toLowerCase();
}

function hourlyContext(text: string, index: number): boolean {
  return /\b(hour|hr|hourly)\b/.test(nearby(text, index));
}

function equityContext(text: string, index: number): boolean {
  const window = nearby(text, index);
  return /\bequity\b|\brsu\b|\bstock\b/.test(window) && !/\b(base|salary|compensation)\b/.test(window);
}

/** Pull a base-pay range out of description text. Hourly rates are annualized at 2080 hours. */
export function parsePay(text: string): PayRange {
  const plain = stripHtml(text);
  let fallback: PayRange | null = null;
  for (const match of plain.matchAll(RANGE)) {
    if (!HAS_MONEY.test(match[0] ?? "")) continue;
    if (equityContext(plain, match.index ?? 0)) continue;
    const hourly = hourlyContext(plain, match.index ?? 0);
    const min = annualize(amount(match[2] ?? ""), hourly);
    const max = annualize(amount(match[4] ?? ""), hourly);
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < 10_000 || max > 2_000_000) continue;
    const range = { min: Math.min(min, max), max: Math.max(min, max), currency: currencyOf(match[1]) ?? currencyOf(match[3]) ?? "USD" };
    const window = nearby(plain, match.index ?? 0);
    if (/\b(base|salary|compensation|pay)\b/.test(window)) return range;
    fallback ??= range;
  }
  if (fallback) return fallback;
  for (const match of plain.matchAll(FROM_UP_TO)) {
    if (equityContext(plain, match.index ?? 0)) continue;
    const hourly = hourlyContext(plain, match.index ?? 0);
    const min = annualize(amount(match[2] ?? ""), hourly);
    const max = annualize(amount(match[4] ?? ""), hourly);
    if (!Number.isFinite(min) || !Number.isFinite(max) || max < 10_000 || max > 2_000_000) continue;
    return { min: Math.min(min, max), max: Math.max(min, max), currency: currencyOf(match[1]) ?? currencyOf(match[3]) ?? "USD" };
  }
  for (const match of plain.matchAll(SINGLE)) {
    if (equityContext(plain, match.index ?? 0)) continue;
    const hourly = hourlyContext(plain, match.index ?? 0);
    const n = annualize(amount(match[2] ?? ""), hourly);
    if (!Number.isFinite(n) || n < 10_000 || n > 2_000_000) continue;
    return { min: n, max: n, currency: currencyOf(match[1]) ?? "USD" };
  }
  return { min: null, max: null, currency: null };
}

type AshbyComponent = {
  compensationType?: string;
  interval?: string;
  currencyCode?: string;
  minValue?: number | null;
  maxValue?: number | null;
};

function intervalFactor(interval: string | undefined, value: number): number {
  const label = (interval ?? "").toLowerCase();
  if (label.includes("hour")) return HOURS_PER_YEAR;
  if (label.includes("week")) return 52;
  if (label.includes("month")) return 12;
  if (label.includes("year") || label.includes("annual")) return 1;
  return value < 1_000 ? HOURS_PER_YEAR : 1;
}

function scale(value: number | null | undefined, factor: number): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * factor);
}

/** Ashby `compensation.summaryComponents` salary rows. Equity components are ignored. */
export function payFromAshby(compensation: { summaryComponents?: AshbyComponent[] } | null | undefined): PayRange {
  const rows = compensation?.summaryComponents ?? [];
  const salary = rows.find((row) => /salary|base/i.test(row.compensationType ?? "") && !/equity/i.test(row.compensationType ?? ""));
  if (!salary || (salary.minValue == null && salary.maxValue == null)) return { min: null, max: null, currency: null };
  const sample = salary.maxValue ?? salary.minValue ?? 0;
  const factor = intervalFactor(salary.interval, sample);
  return {
    min: scale(salary.minValue, factor),
    max: scale(salary.maxValue, factor),
    currency: salary.currencyCode ?? null,
  };
}

export function mergePay(structured: PayRange, text: string): PayRange {
  if (structured.min != null || structured.max != null) return structured;
  return parsePay(text);
}

/**
 * Uses the tracker's payFlags. Unknown pay passes (skip_if_no_range=false).
 * A role is rejected only when the posted base max is at or below the bar.
 */
export function decidePay(
  pay: { payMin: number | null; payMax: number | null; currency: string | null },
  cfg: { payBarUsd: number; skipIfNoRange: boolean },
): { status: PayStatus; reason: string } {
  const flags = payFlags(pay.payMin, pay.payMax, pay.currency, cfg.payBarUsd);
  if (flags.includes("unknown_pay")) {
    if (cfg.skipIfNoRange) return { status: "reject_below_bar", reason: "no_range" };
    return { status: "pay_unknown", reason: "no_range" };
  }
  if (flags.includes("below_bar")) return { status: "reject_below_bar", reason: "pay_max_at_or_below_bar" };
  return { status: "pass", reason: "above_bar" };
}
