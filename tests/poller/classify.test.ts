import { describe, expect, it } from "vitest";
import { classifyNewGrad } from "../../poller/src/classify";

describe("new-grad classifier", () => {
  it("rejects seniority, numbered levels, and internships", () => {
    expect(classifyNewGrad("Senior").match).toBe(false);
    expect(classifyNewGrad("Senior Software Engineer").match).toBe(false);
    expect(classifyNewGrad("Staff").match).toBe(false);
    expect(classifyNewGrad("Staff Software Engineer").match).toBe(false);
    expect(classifyNewGrad("II").match).toBe(false);
    expect(classifyNewGrad("III").match).toBe(false);
    expect(classifyNewGrad("Software Engineer II").match).toBe(false);
    expect(classifyNewGrad("Software Engineer III").match).toBe(false);
    expect(classifyNewGrad("Intern").match).toBe(false);
    expect(classifyNewGrad("Software Engineer Intern").match).toBe(false);
    expect(classifyNewGrad("New Grad Intern").match).toBe(false);
  });

  it("accepts new-grad, early-career, level I, and grad-year titles", () => {
    expect(classifyNewGrad("New College Grad").match).toBe(true);
    expect(classifyNewGrad("New College Grad, Software Engineer").reason).toBe("new_college_grad");
    expect(classifyNewGrad("University Grad").match).toBe(true);
    expect(classifyNewGrad("University Grad Software Engineer").reason).toBe("university_grad");
    expect(classifyNewGrad("Early Career").match).toBe(true);
    expect(classifyNewGrad("Early Career Software Engineer").reason).toBe("early_career");
    expect(classifyNewGrad("2027").match).toBe(true);
    expect(classifyNewGrad("Software Engineer, 2027").reason).toBe("grad_year");
    expect(classifyNewGrad("Software Engineer I").reason).toBe("level_1");
    expect(classifyNewGrad("Machine Learning Engineer I").match).toBe(true);
  });

  it("lets an explicit new-grad phrase override a seniority word, but not a bare year", () => {
    expect(classifyNewGrad("Software Engineer (New Grad to Principal)").match).toBe(true);
    expect(classifyNewGrad("Senior Software Engineer 2027").match).toBe(false);
  });

  it("reads 0-2 years from the description and ignores a generic title", () => {
    expect(classifyNewGrad("Software Engineer", "We want 0-2 years of experience.").match).toBe(true);
    expect(classifyNewGrad("Software Engineer", "Requires 5+ years of experience.").match).toBe(false);
    expect(classifyNewGrad("Software Engineer").match).toBe(false);
  });

  it("uses a SmartRecruiters experience hint", () => {
    expect(classifyNewGrad("Software Engineer", "", "entry").match).toBe(true);
    expect(classifyNewGrad("Software Engineer", "", "intern").match).toBe(false);
    expect(classifyNewGrad("Software Engineer", "", "senior").match).toBe(false);
  });
});
