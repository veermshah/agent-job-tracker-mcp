import { describe, expect, it } from "vitest";
import { resolveFilterConfig } from "../../poller/src/config";
import { decidePay, mergePay, parsePay, payFromAshby } from "../../poller/src/pay";
import { routePosting } from "../../poller/src/routing";

describe("pay parsing and the bar", () => {
  it("parses dollar ranges, k-suffixes, and hourly rates", () => {
    expect(parsePay("Base salary $140,000 - $180,000 per year")).toEqual({ min: 140000, max: 180000, currency: "USD" });
    expect(parsePay("Compensation $120k–$160k")).toEqual({ min: 120000, max: 160000, currency: "USD" });
    expect(parsePay("The range is $70/hr to $80/hr")).toMatchObject({ min: 70 * 2080, max: 80 * 2080 });
  });

  it("prefers Ashby salary components over equity and the description", () => {
    const structured = payFromAshby({
      summaryComponents: [
        { compensationType: "Salary", interval: "1 YEAR", currencyCode: "USD", minValue: 160000, maxValue: 190000 },
        { compensationType: "EquityCashValue", interval: "1 YEAR", currencyCode: "USD", minValue: null, maxValue: null },
      ],
    });
    expect(mergePay(structured, "Equity $10,000 - $20,000")).toEqual({ min: 160000, max: 190000, currency: "USD" });
    expect(payFromAshby({ summaryComponents: [{ compensationType: "Salary", interval: "1 HOUR", currencyCode: "USD", minValue: 70, maxValue: 80 }] })).toEqual({
      min: 70 * 2080,
      max: 80 * 2080,
      currency: "USD",
    });
  });

  it("keeps unknown pay and rejects only when pay_max is at or below the bar", () => {
    const cfg = { payBarUsd: 125000, skipIfNoRange: false };
    expect(decidePay({ payMin: null, payMax: null, currency: null }, cfg)).toEqual({ status: "pay_unknown", reason: "no_range" });
    expect(decidePay({ payMin: 100000, payMax: 125000, currency: "USD" }, cfg).status).toBe("reject_below_bar");
    expect(decidePay({ payMin: 120000, payMax: 125001, currency: "USD" }, cfg).status).toBe("pass");
    expect(decidePay({ payMin: null, payMax: null, currency: null }, { ...cfg, skipIfNoRange: true }).status).toBe("reject_below_bar");
    expect(decidePay({ payMin: 100000, payMax: 110000, currency: "EUR" }, cfg).status).toBe("pass");
  });

  it("reads the bar and the fit threshold from env, then from owner settings", () => {
    expect(resolveFilterConfig({}).payBarUsd).toBe(0);
    expect(resolveFilterConfig({}).fitDispatchMin).toBe(4);
    expect(resolveFilterConfig({}).skipIfNoRange).toBe(false);
    expect(resolveFilterConfig({ PAY_BAR_USD: "140000", FIT_DISPATCH_MIN: "5" }, { payBarUsd: 150000, fitDispatchMin: 3 }).payBarUsd).toBe(150000);
    expect(resolveFilterConfig({}, { fitDispatchMin: 3 }).fitDispatchMin).toBe(3);
  });
});

describe("routing", () => {
  const base = { isNewGrad: true, payStatus: "pass" as const, fitDispatchMin: 4 };

  it("dispatches fit 4+ and does not dispatch unscored or below-bar roles", () => {
    expect(routePosting({ ...base, fit: 4 })).toBe("dispatch");
    expect(routePosting({ ...base, fit: 5 })).toBe("dispatch");
    expect(routePosting({ ...base, fit: 3 })).toBe("digest");
    expect(routePosting({ ...base, fit: 2 })).toBe("drop");
    expect(routePosting({ ...base, fit: null })).toBe("hold");
    expect(routePosting({ ...base, fit: 5, payStatus: "pay_unknown" })).toBe("dispatch");
    expect(routePosting({ ...base, fit: 5, payStatus: "reject_below_bar" })).toBe("drop");
    expect(routePosting({ ...base, fit: 5, isNewGrad: false })).toBe("drop");
    expect(routePosting({ ...base, fit: 5, fitDispatchMin: 5 })).toBe("dispatch");
    expect(routePosting({ ...base, fit: 4, fitDispatchMin: 5 })).toBe("digest");
  });
});
