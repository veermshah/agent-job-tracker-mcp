import { describe, expect, it } from "vitest";
import { isSamePosting, safeJobUrl } from "../../poller/src/dedupe";
import { distinctCompanies } from "../../poller/src/import-tracker";
import { namesMatch } from "../../poller/src/names";
import { slugCandidates } from "../../poller/src/slugs";

describe("dedupe", () => {
  it("matches a normalized URL or the tracker's same-title verdict, and keeps distinct roles distinct", () => {
    expect(safeJobUrl("https://Stripe.com/jobs/123/?utm_source=x")).toBe("https://stripe.com/jobs/123");
    expect(
      isSamePosting(
        { company: "Stripe, Inc.", title: "Software Engineer, New Grad", url: "https://stripe.com/jobs/1?utm_source=li", externalId: "1" },
        { company: "stripe", title: "Something else", url: "https://stripe.com/jobs/1", externalId: "1" },
      ),
    ).toBe(true);
    expect(
      isSamePosting(
        { company: "Stripe", title: "Software Engineer, New Grad", url: "https://stripe.com/jobs/1", externalId: "1" },
        { company: "Stripe", title: "New Grad Software Engineer", url: "https://stripe.com/jobs/2", externalId: "2" },
      ),
    ).toBe(false);
    expect(
      isSamePosting(
        { company: "Stripe", title: "Software Engineer, New Grad", url: "https://stripe.com/jobs/1" },
        { company: "Stripe", title: "New Grad Software Engineer", url: "https://stripe.com/jobs/2" },
      ),
    ).toBe(true);
    expect(
      isSamePosting(
        { company: "Stripe", title: "Software Engineer", url: "https://stripe.com/jobs/1" },
        { company: "Stripe", title: "Product Designer", url: "https://stripe.com/jobs/2" },
      ),
    ).toBe(false);
  });

  it("rejects a slug that belongs to a different company with the same first name", () => {
    expect(namesMatch("Palantir", "Palantir Technologies")).toBe(true);
    expect(namesMatch("Apollo GraphQL", "Apollo GraphQL")).toBe(true);
    expect(namesMatch("Apollo GraphQL", "Apollo.io")).toBe(false);
  });

  it("builds a short slug list and distinct company names", () => {
    expect(slugCandidates({ name: "Hugging Face", ycSlug: "huggingface", website: "https://huggingface.co" })).toContain("huggingface");
    expect(distinctCompanies([{ name: "Stripe, Inc.", domain: "stripe.com" }, { name: "stripe", domain: null }, { name: "Globex", domain: null }])).toEqual([
      { name: "Stripe, Inc.", domain: "stripe.com" },
      { name: "Globex", domain: null },
    ]);
  });
});
