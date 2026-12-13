import { beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { atsChecks } from "@/db/schema";
import { analyzeResume, keywordMatch, latestAts, runAtsCheck } from "@/lib/ats";
import { cleanPosting } from "@/lib/posting-text";
import { claimJob } from "@/lib/claims";
import { fetchPublicHttps, isPublicAddress } from "@/lib/safe-fetch";
import { createTestDb } from "../helpers/db";
import { ctxFor, seedUser } from "../helpers/fixtures";

function pdf(pages: string[]): Buffer {
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");
  const objects: string[] = [`1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`, `2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pages.length} >> endobj`];
  pages.forEach((content, i) => {
    const pageId = 3 + i * 2;
    const streamId = pageId + 1;
    objects.push(`${pageId} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${streamId} 0 R /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> >> endobj`);
    objects.push(`${streamId} 0 obj << /Length ${content.length} >> stream\n${content}\nendstream endobj`);
  });
  const fontId = 3 + pages.length * 2;
  objects.push(`${fontId} 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`);
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj + "\n";
  }
  const xref = body.length;
  let xrefBody = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xrefBody += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `${xrefBody}trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(body);
}

const line = (x: number, y: number, s: string) => `BT /F1 11 Tf 1 0 0 1 ${x} ${y} Tm (${s}) Tj ET`;

const clean = pdf([
  [
    line(72, 740, "Alex Example"),
    line(72, 724, "alex@example.com https://linkedin.com/in/example"),
    line(72, 690, "Education"),
    line(72, 674, "BS Computer Science"),
    line(72, 640, "Experience"),
    line(72, 624, "Software Engineer using TypeScript and React"),
    line(72, 590, "Projects"),
    line(72, 574, "Job tracker"),
    line(72, 540, "Skills"),
    line(72, 524, "TypeScript React Python"),
  ].join("\n"),
]);

const twoCol = pdf([
  [line(72, 700, "Education"), line(72, 680, "Experience"), line(72, 660, "Projects"), line(360, 700, "Skills"), line(360, 680, "TypeScript"), line(360, 660, "React")].join("\n"),
]);

const imageHeavy = pdf([line(72, 400, "x")]);

const posting = "Requirements\nTypeScript\nReact\n\nPreferred\nGraphQL\n";

let db: Db;
beforeEach(async () => {
  db = await createTestDb();
  await seedUser(db);
});

describe("ats_check", () => {
  it("scores a clean single-column resume and returns a preview URL, not image bytes", async () => {
    const summary = await runAtsCheck(ctxFor(db), { resume: clean, posting, publicBaseUrl: "https://jobs.example.com" });
    expect(summary.extraction).toBe("clean");
    expect(summary.reading_order).toBe("single");
    expect(summary.text_in_images).toBe(false);
    expect(summary.tables).toBe(false);
    expect(summary.headers_footers).toBe(false);
    expect(summary.columns).toBe(1);
    expect(summary.page_count_ok).toBe(true);
    expect(summary.layout.checks.page_count).toEqual({ pass: true, rule: "exactly 1 page" });
    expect(summary.layout.margins_in).toEqual(expect.objectContaining({ left: expect.any(Number), right: expect.any(Number), top: expect.any(Number), bottom: expect.any(Number) }));
    expect(summary.layout.leading_pt).toEqual(expect.any(Number));
    expect(summary.sections).toMatchObject({ education: true, experience: true, projects: true, skills: true });
    expect(summary.contact.email).toBe(true);
    expect(summary.contact.phone).toBe(false);
    // Both required skills present; the missing nice-to-have (GraphQL) costs a little.
    expect(summary.keywords.score).toBe(80);
    expect(summary.keywords.missing_nice).toContain("graphql");
    expect(summary.scorer).toBe(2);
    expect(summary.min_score).toBe(80);
    expect(summary.preview_url).toMatch(/^https:\/\/jobs\.example\.com\/api\/ats-preview\//);
    const encoded = JSON.stringify(summary);
    expect(encoded).not.toMatch(/iVBOR|base64/);
    expect(encoded.length).toBeLessThan(2500);
    const [row] = await db.select().from(atsChecks);
    expect(row?.preview?.subarray(0, 4).toString("hex")).toBe("89504e47");
  });

  it("flags a two-column resume and an image-heavy page", async () => {
    const cols = await analyzeResume(twoCol, posting, null);
    expect(cols.columns).toBe(2);
    expect(cols.reading_order).toBe("multi");
    expect(cols.extraction).toBe("weak");
    expect(cols.fixes.join(" ")).toMatch(/single column/i);
    const scan = await analyzeResume(imageHeavy, posting, null);
    expect(scan.extraction).toBe("image");
    expect(scan.text_in_images).toBe(true);
    expect(scan.fixes.join(" ")).toMatch(/images/i);
  });

  it("flags a table and a footer, and check_job can read the stored result", async () => {
    const table = pdf([
      [
        line(72, 640, "Skill"),
        line(220, 640, "Years"),
        line(360, 640, "Level"),
        line(72, 620, "TypeScript"),
        line(220, 620, "4"),
        line(360, 620, "strong"),
        line(72, 24, "Confidential footer"),
      ].join("\n"),
    ]);
    const flagged = await analyzeResume(table, posting, null);
    expect(flagged.tables).toBe(true);
    expect(flagged.headers_footers).toBe(true);
    expect(flagged.fixes.join(" ")).toMatch(/tables/i);
    const ctx = ctxFor(db);
    const claimed = await claimJob(ctx, { company: "Globex", role: "SWE", url: "https://example.com/jobs/1", claimedBy: "grok" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 });
    const claimId = (claimed.job as { id: string }).id;
    const saved = await runAtsCheck(ctx, { resume: clean, posting, claimId, publicBaseUrl: "https://jobs.example.com" });
    const stored = await latestAts(ctx, { claimId });
    expect(stored).toMatchObject({ check_id: saved.check_id, keywords: { score: 80, missing_required: [] } });
    expect(JSON.stringify(stored)).not.toMatch(/iVBOR|base64/);
  });
});

describe("keyword scoring", () => {
  const resume = "Alex Example\nEducation\nExperience\nBuilt RAG pipelines in Python and PyTorch, deployed on AWS with Docker.\nProjects\nSkills\nPython, TypeScript, React, PyTorch, AWS, Docker, SQL";

  it("ignores page CSS, scripts and entities in an HTML posting", () => {
    const html = `<html><head><style>.a{display:flex;-webkit-box-align:center;color:red;flex-wrap:wrap}</style><script>window.x={"a":true,"b":false,"c":null}</script></head>
      <body><div class="x">Software Engineer&nbsp;(New Grad)</div><h2>Requirements</h2><ul><li>Python and SQL</li><li>Experience with AWS &amp; Docker</li><li>Python services at scale</li></ul>
      <h2>Preferred qualifications</h2><ul><li>PyTorch</li></ul></body></html>`;
    const clean = cleanPosting(html);
    expect(clean).not.toMatch(/webkit|flex|nbsp|false|null/);
    expect(clean).toContain("AWS & Docker");
    const kw = keywordMatch(resume, clean, "Acme");
    expect(kw.missingReq).not.toEqual(expect.arrayContaining(["webkit", "flex", "nbsp", "false"]));
    expect(kw.score).toBe(100);
  });

  it("prefers the JSON-LD JobPosting description and decodes escaped HTML", () => {
    const ld = JSON.stringify({ "@context": "https://schema.org", "@type": "JobPosting", title: "ML Engineer", description: "&lt;p&gt;We need Kubernetes and Python experience.&lt;/p&gt;".repeat(8) });
    const page = `<html><head><script type="application/ld+json">${ld}</script><style>.b{display:flex}</style></head><body>\u003cdiv\u003eCookie banner\u003c/div\u003e</body></html>`;
    const clean = cleanPosting(page);
    expect(clean.startsWith("ML Engineer")).toBe(true);
    expect(clean).toContain("Kubernetes");
    expect(clean).not.toContain("Cookie");
  });

  it("skips generic posting words and flags real missing skills", () => {
    const posting = "About the role\nJoin our team in San Francisco as a new grad engineer building the future of the world.\nRequirements\nKubernetes and Go services\nPython\nKubernetes at scale\nBenefits: medical, dental, vision, 401k";
    const kw = keywordMatch(resume, posting, "Acme");
    expect(kw.missingReq).toContain("kubernetes");
    for (const noise of ["world", "francisco", "grad", "medical", "requirements"]) expect(kw.missingReq).not.toContain(noise);
    expect(kw.score).toBeLessThan(80);
  });
});

describe("submit gate", () => {
  it("never clears the gate on pasted text, even with a perfect keyword match", async () => {
    const text = "Alex Example\nalex@example.com github.com/alex\nEducation\nExperience\nTypeScript React GraphQL\nProjects\nSkills";
    const summary = await runAtsCheck(ctxFor(db), { resumeText: text, posting, publicBaseUrl: "https://jobs.example.com" });
    expect(summary.score).toBeGreaterThanOrEqual(80);
    expect(summary.ready_to_submit).toBe(false);
    expect(summary.fixes[0]).toMatch(/exact PDF/);
  });

  it("names the posting's ATS from the claim URL", async () => {
    const ctx = ctxFor(db);
    const claimed = await claimJob(ctx, { company: "Globex", role: "SWE", url: "https://job-boards.greenhouse.io/globex/jobs/123", claimedBy: "claude" }, { staleAfterMs: 0, caps: {}, payBarUsd: 125_000 });
    const claimId = (claimed.job as { id: string }).id;
    const summary = await runAtsCheck(ctx, { resume: clean, posting, claimId, publicBaseUrl: "https://jobs.example.com" });
    expect(summary.ats.name).toBe("greenhouse");
    expect(summary.ats.note).toMatch(/searchable/);
    expect(summary.parsing.fields_total).toBe(5);
  });
});

describe("one-page resume layout", () => {
  it("passes when every check passes and does not treat right-aligned dates as columns or tables", async () => {
    const rows: string[] = [];
    const add = (y: number, left: string, extras: Array<[number, string]> = []) => {
      rows.push(line(50, y, left));
      for (const [x, text] of extras) rows.push(line(x, y, text));
    };
    let y = 730;
    const entries: Array<[string, Array<[number, string]>]> = [
      ["Alex Example alex@example.com", []],
      ["Education", [[455, "May 2026"]]],
      ["BS Computer Science", [[220, "Austin, TX"], [340, "GPA: 3.92"], [455, "May 2026"]]],
      ["Experience", [[455, "Jan 2024 - May 2024"]]],
      ["Software Engineer, Acme", [[220, "Austin, TX"], [340, "GPA: 3.90"], [455, "Jun 2023 - Dec 2023"]]],
      ["Built TypeScript services and React apps", [[455, "2022 - 2023"]]],
      ["Projects", [[455, "Aug 2022"]]],
      ["Job tracker", [[455, "May 2022"]]],
      ["Skills", []],
      ["TypeScript React Python", []],
    ];
    for (const [left, extras] of entries) {
      add(y, left, extras);
      y -= 13;
    }
    while (y >= 50) {
      add(y, "Delivered features for the hiring platform using TypeScript", [[455, "Jan 2021 - May 2021"]]);
      y -= 13;
    }
    const dated = pdf([rows.join("\n")]);
    const summary = await analyzeResume(dated, posting, null);
    expect(summary.columns).toBe(1);
    expect(summary.tables).toBe(false);
    expect(summary.headers_footers).toBe(false);
    expect(summary.reading_order).toBe("single");
    expect(summary.page_count_ok).toBe(true);
    expect(Object.values(summary.layout.checks).every((check) => check.pass)).toBe(true);
    expect(summary.layout.pass).toBe(true);
    expect(summary.fixes.join(" ")).not.toMatch(/column|table|header|footer/i);
  });

  it("does not flag a top-edge line as a header or footer", async () => {
    const top = pdf([[line(72, 770, "Alex Example"), line(72, 400, "Experience")].join("\n")]);
    const summary = await analyzeResume(top, posting, null);
    expect(summary.headers_footers).toBe(false);
    expect(summary.fixes.join(" ")).not.toMatch(/Remove headers and footers/i);
  });
});

describe("fetch policy for resume URLs", () => {
  it("rejects private and loopback addresses", () => {
    expect(isPublicAddress("8.8.8.8")).toBe(true);
    expect(isPublicAddress("127.0.0.1")).toBe(false);
    expect(isPublicAddress("10.1.2.3")).toBe(false);
    expect(isPublicAddress("192.168.1.9")).toBe(false);
    expect(isPublicAddress("169.254.169.254")).toBe(false);
    expect(isPublicAddress("::1")).toBe(false);
  });

  it("refuses http and metadata addresses before fetching", async () => {
    await expect(fetchPublicHttps("http://example.com/resume.pdf", { maxBytes: 1000, timeoutMs: 1000 })).rejects.toThrow(/https/);
    await expect(fetchPublicHttps("https://169.254.169.254/latest/meta-data", { maxBytes: 1000, timeoutMs: 1000 })).rejects.toThrow(/not allowed/);
    await expect(fetchPublicHttps("https://127.0.0.1/resume.pdf", { maxBytes: 1000, timeoutMs: 1000 })).rejects.toThrow(/not allowed/);
  });
});
