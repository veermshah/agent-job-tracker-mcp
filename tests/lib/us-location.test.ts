import { describe, expect, it } from "vitest";
import { allowsUs, usVerdict } from "@/lib/us-location";
import { routePosting } from "../../poller/src/routing";

describe("usVerdict", () => {
  it.each([
    ["San Francisco, CA", "us"],
    ["New York, NY", "us"],
    ["Austin, TX", "us"],
    ["Remote - US", "us"],
    ["United States", "us"],
    ["Seattle", "us"],
    ["Fresno, CA", "us"],
    ["Santa Fe, New Mexico", "us"],
    ["Washington, DC", "us"],
    ["London or New York", "us"],
    ["Toronto, ON; Remote (US)", "us"],
    ["Toronto, CA", "non_us"],
    ["London, United Kingdom", "non_us"],
    ["Bengaluru, India", "non_us"],
    ["Hyderabad, IN", "non_us"],
    ["Perth, WA", "non_us"],
    ["Mexico City", "non_us"],
    ["Remote - Canada", "non_us"],
    ["Berlin", "non_us"],
    ["Remote (EMEA)", "non_us"],
    ["Singapore", "non_us"],
    ["San Francisco, CA, US / Remote (US)", "us"],
    ["Barcelona, CT, ES / Barcelona, Catalonia, ES", "non_us"],
    ["Toronto, ON, CA", "non_us"],
    ["Lviv, Lviv Oblast, UA / San Francisco, CA, US", "us"],
    ["Remote", "unknown"],
    ["", "unknown"],
    [null, "unknown"],
  ] as const)("%s is %s", (loc, want) => {
    expect(usVerdict(loc)).toBe(want);
  });

  it("only rejects clearly foreign places", () => {
    expect(allowsUs("Remote")).toBe(true);
    expect(allowsUs("Dublin, Ireland")).toBe(false);
  });

  it("drops non-US postings before dispatch", () => {
    const base = { isNewGrad: true, payStatus: "pay_unknown" as const, fit: 5, fitDispatchMin: 4 };
    expect(routePosting({ ...base, country: "non_us" })).toBe("drop");
    expect(routePosting({ ...base, country: "unknown" })).toBe("dispatch");
    expect(routePosting({ ...base, country: "us" })).toBe("dispatch");
  });
});
