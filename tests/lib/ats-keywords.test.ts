import { describe, expect, it } from "vitest";
import { analyzeResumeText, companyWords } from "@/lib/ats";

const posting =
  "AgentDynamics builds AI agents for dealerships. Forward deployed engineers ship features to customers, " +
  "own customer launches and integration, and work in the San Francisco Bay Area. Customers, customers, " +
  "integration, integration, launches, agents, agents, dealerships, AgentDynamics, AgentDynamics, area, area.";

describe("ATS fallback keywords", () => {
  it("never asks for the company name or location words", () => {
    const res = analyzeResumeText("Education Experience Projects Skills. Built AI agents.", posting, "AgentDynamics");
    const missing = res.keywords.missing_required;
    expect(missing).not.toContain("agentdynamics");
    expect(missing).not.toContain("area");
    expect(missing).not.toContain("francisco");
  });

  it("counts a singular or plural form as a match", () => {
    const res = analyzeResumeText("Education Experience Projects Skills. Owned a customer launch and an integration.", posting, "AgentDynamics");
    expect(res.keywords.missing_required).not.toContain("customers");
    expect(res.keywords.missing_required).not.toContain("launches");
    expect(res.keywords.missing_required).not.toContain("integration");
  });

  it("splits company names into words", () => {
    expect([...companyWords("Scout AI")]).toEqual(expect.arrayContaining(["scout", "ai", "scoutai"]));
    expect(companyWords(null).size).toBe(0);
  });
});
