import { describe, expect, it } from "vitest";
import { classifyEmail } from "@/lib/classify";
import { normalizeCompany, normalizeTitle, titleSimilarity } from "@/lib/normalize";

const at = "2026-11-20T15:00:00Z";
const c = (from: string, subject: string, text: string) => classifyEmail({ messageId: "x", from, subject, date: at, text });

describe("classifyEmail", () => {
  it("Greenhouse confirmation: applied, company and role", () => {
    const r = c("Stripe <no-reply@us.greenhouse-mail.io>", "Thank you for applying to Stripe", "Hi Alex,\nThanks for applying to the Software Engineer, New Grad role at Stripe. If your experience is a match, we will reach out to schedule an interview.");
    expect(r.kind).toBe("application_received");
    expect(r.ats).toBe("greenhouse");
    expect(r.company).toBe("Stripe");
    expect(r.role).toBe("Software Engineer, New Grad");
    expect(r.confidence).toBeGreaterThanOrEqual(0.6);
  });

  it("rejection with a neutral subject is read from the body", () => {
    const r = c("Datadog Recruiting <no-reply@greenhouse.io>", "Update on your application", "Thank you for your interest in Datadog. After careful consideration, we have decided to move forward with other candidates whose experience more closely matches our needs.");
    expect(r.kind).toBe("rejection");
    expect(r.company).toBe("Datadog");
    expect(r.evidence).toContain("chose other candidates");
  });

  it("a hedged rejection phrase inside a confirmation stays a confirmation", () => {
    const r = c("Lever <no-reply@hire.lever.co>", "Thank you for your application", "Thank you for applying to Globex. If we decide not to move forward, we will let you know by email. We have received your application.");
    expect(r.kind).toBe("application_received");
  });

  it("CodeSignal invite from the vendor is an assessment with a deadline", () => {
    const r = c("CodeSignal <noreply@codesignal.com>", "Initech has invited you to take an assessment", "Initech invited you to complete the General Coding Assessment for the position of Software Engineer. Please complete it within 7 days.");
    expect(r.kind).toBe("assessment_invite");
    expect(r.deadlineAt?.toISOString()).toBe("2026-11-27T15:00:00.000Z");
  });

  it("interview scheduling from a recruiter", () => {
    const r = c("Jane Smith <jane.smith@notion.so>", "Next steps with Notion", "Hi Alex, we'd like to move you forward to a technical interview. Could you share your availability for next week?");
    expect(r.kind).toBe("interview_invite");
    expect(r.company).toBe("Notion");
  });

  it("offer", () => {
    const r = c("Pat Lee <pat@figma.com>", "Your offer from Figma", "Congratulations! We are thrilled and pleased to offer you the position of Software Engineer. Your offer letter is attached; please respond by December 5.");
    expect(r.kind).toBe("offer");
    expect(r.company).toBe("Figma");
    expect(r.deadlineAt?.toISOString().slice(0, 10)).toBe("2026-12-05");
  });

  it("LinkedIn job alerts are ignored, but LinkedIn 'application sent' counts", () => {
    expect(c("LinkedIn Job Alerts <jobalerts-noreply@linkedin.com>", "30+ new jobs for Software Engineer", "Jobs you may be interested in").kind).toBe("job_alert");
    const sent = c("LinkedIn <jobs-noreply@linkedin.com>", "Alex, your application was sent to Scale AI", "Your application was sent to Scale AI.");
    expect(sent.kind).toBe("application_received");
    expect(sent.company).toBe("Scale AI");
  });

  it("Workday sender gives the company from the tenant", () => {
    const r = c("<nvidia@myworkday.com>", "Application received", "Thank you for your application. We have received your application for Senior Software Engineer (JR1999999).");
    expect(r.kind).toBe("application_received");
    expect(r.company).toBe("Nvidia");
    expect(r.reqId).toBe("JR1999999");
  });

  it("recruiter cold outreach", () => {
    const r = c("Sam Recruiter <sam@anthropic.com>", "Quick chat?", "Hi Alex, I came across your profile and wanted to reach out about an opening. Are you open to a quick chat this week?");
    expect(r.kind).toBe("recruiter_reachout");
  });

  it("unrelated mail is not_job", () => {
    expect(c("Mom <mom@example.org>", "Dinner Sunday?", "Are you coming home for dinner?").kind).toBe("not_job");
  });
});

describe("normalization", () => {
  it("company keys drop suffixes and punctuation", () => {
    expect(normalizeCompany("Initech Financial, Inc.")).toBe("initech financial");
    expect(normalizeCompany("Stripe, Inc")).toBe(normalizeCompany("stripe"));
  });
  it("title similarity handles abbreviations", () => {
    expect(normalizeTitle("SWE II")).toBe("software engineer 2");
    expect(titleSimilarity("Software Engineer, New Grad", "New Grad Software Engineer")).toBe(1);
    expect(titleSimilarity("Software Engineer", "Product Designer")).toBe(0);
  });
});
