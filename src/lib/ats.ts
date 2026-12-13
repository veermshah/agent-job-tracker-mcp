import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { extractTextItems, getDocumentProxy, inspectPages, renderPageAsImage } from "unpdf";
import { atsChecks } from "@/db/schema";
import { agentKey } from "./agents";
import { newId } from "./ids";
import { logActivity } from "./claims";
import { putResumePdf } from "./resume-blob";
import { extractSkills, analyzeJob } from "./keywords";
import { cleanPosting } from "./posting-text";
import { detectAts } from "./forms";
import { scoreParts } from "./resume-score";
import { factCheck, type FactCheck } from "./fact-check";
import { findStoredResume, insertResume, loadResumeTarget, redactResumeText, resumeDedupeKey, sha256, updateResumeScore } from "./resumes";
import { fetchPublicHttps } from "./safe-fetch";
import { ToolError, type Ctx } from "./tracker";

const STOP = new Set("a an the and or of to for in on with at by from as is are be this that you your our we they their will can may not a".split(" "));

export type AtsSummary = {
  pages: number;
  page_count_ok: boolean;
  extraction: "clean" | "weak" | "image";
  reading_order: "single" | "multi";
  text_in_images: boolean;
  tables: boolean;
  headers_footers: boolean;
  columns: 1 | 2;
  sections: { education: boolean; experience: boolean; projects: boolean; skills: boolean };
  contact: { name: boolean; email: boolean; phone: boolean; links: boolean };
  /** What an ATS resume parser needs to fill a profile: name, email, profile links, dated roles and real (not ligature or cid) glyphs. */
  parsing: { dates: boolean; clean_glyphs: boolean; fields_found: number; fields_total: number };
  /** The applicant tracking system behind the posting, when the claim URL shows it. */
  ats: { name: string | null; note: string | null };
  keywords: { score: number; missing_required: string[]; missing_nice: string[] };
  layout: {
    blank_pct: number;
    bottom_gap_in: number;
    margins_in: { left: number; right: number; top: number; bottom: number };
    line_spacing: number;
    leading_pt: number;
    checks: {
      page_count: { pass: boolean; rule: string };
      blank_pct: { pass: boolean; rule: string };
      bottom_gap_in: { pass: boolean; rule: string };
      margins: { pass: boolean; rule: string };
      line_spacing: { pass: boolean; rule: string };
      columns: { pass: boolean; rule: string };
      text: { pass: boolean; rule: string };
    };
    pass: boolean;
  };
  fixes: string[];
  preview_url: string | null;
  check_id: string;
  score: number;
  score_parts: { keywords: number; parseability: number | null; layout: number | null; sections: number };
  resume_id: string;
  stored: "pdf" | "text";
  /** Scorer version. Stored checks from an older scorer are rescored. */
  scorer: number;
  /** The owner's gate: never submit an application below this score. */
  min_score: number;
  /** Score, PDF and page checks pass (before the fact check). */
  score_ready?: boolean;
  /** Verified-fact check against the profile. A fail blocks ready_to_submit. */
  fact_check?: FactCheck;
  ready_to_submit: boolean;
};

export const SCORER_VERSION = 2;
/** Lowest ATS score a bot may submit with. */
export const MIN_SUBMIT_SCORE = 80;

type AtsAnalysis = Omit<AtsSummary, "check_id" | "preview_url" | "score" | "score_parts" | "resume_id" | "stored" | "scorer" | "min_score" | "ready_to_submit" | "ats" | "score_ready" | "fact_check">;

const MONTH_DATE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(?:19|20)\d{2}\b|\b(?:0?[1-9]|1[0-2])\/(?:19|20)\d{2}\b/gi;

/** Field checks shared by the common parsers (Workday, Greenhouse, Lever, Ashby, iCIMS). */
function parsing(text: string, contact: { name: boolean; email: boolean; links: boolean }): AtsSummary["parsing"] {
  const dates = (text.match(MONTH_DATE) ?? []).length >= 2;
  // Unmapped glyphs come out as ligature code points, U+FFFD or (cid:N). Parsers then miss words like "fine-tuning".
  const glued = (text.match(/[A-Za-z]{28,}/g) ?? []).length;
  const cleanGlyphs = !/[\ufb00-\ufb06\ufffd]|\(cid:\d+\)/.test(text) && glued < 3;
  const fields = [contact.name, contact.email, contact.links, dates, cleanGlyphs];
  return { dates, clean_glyphs: cleanGlyphs, fields_found: fields.filter(Boolean).length, fields_total: fields.length };
}

const ATS_NOTES: Record<string, string> = {
  workday: "Workday parses the PDF to prefill Work Experience and Education, then recruiters filter on knockout questions and keyword search. Each role needs a clear company, title and Mon YYYY dates.",
  greenhouse: "Greenhouse keeps the resume as searchable text for recruiters. Exact skill names from the posting and plain, extractable text matter most.",
  lever: "Lever parses contact details and keeps the resume text searchable. Recruiters search by skill names, so use the posting's exact terms.",
  ashby: "Ashby parses the resume for autofill and recruiters review it against the posting. Exact skill names from the posting and clean text matter most.",
  icims: "iCIMS parses the resume into profile fields. Standard headings, Mon YYYY dates and a single column parse best.",
  eightfold: "Eightfold matches the parsed resume to the role with its own model. Skills and titles that echo the posting score best.",
};

export function atsInfo(url: string | null | undefined): AtsSummary["ats"] {
  const name = detectAts(url);
  return { name, note: name ? (ATS_NOTES[name] ?? null) : null };
}

function headings(text: string) {
  const has = (re: RegExp) => re.test(text);
  return {
    education: has(/\beducation\b/i),
    experience: has(/\b(experience|work history|employment)\b/i),
    projects: has(/\bprojects?\b/i),
    skills: has(/\bskills?\b/i),
  };
}

// Words a resume should never need: places, work setup and generic posting filler.
const NOISE = new Set(
  (
    "area bay san francisco york city remote hybrid onsite on-site office based relocate relocation travel " +
    "united states usa role roles team teams company companies join looking hiring years year experience experiences work working week weeks " +
    "must have about what will also more other them into than their there these those which while full time " +
    "requirements required requirement qualifications qualification preferred responsibilities responsibility nice bonus pluses plus " +
    "grad grads graduate graduates graduating new early career entry level university college degree students student intern internship " +
    "engineer engineers engineering software position positions opportunity opportunities apply applicant applicants candidate candidates " +
    "salary compensation benefits equity insurance medical dental vision 401k pto holidays perks range base bonus annual " +
    "equal employer gender race religion disability veteran status national origin sexual orientation identity protected law " +
    "help make build building built drive driving want need able ability strong great best world real every each well most some such " +
    "being through across within including include includes like using used ideal ideally someone people impact mission culture " +
    "you'll we're you're it's what's day days first next today fast growing grow growth love passionate excited exciting " +
    "site sites live santa clara jose mateo palo alto mountain view seattle austin boston chicago angeles los diego denver atlanta dallas " +
    "should would could just only very really well best start started starting date dates location locations paid please submit"
  ).split(" "),
);

/** Lowercase name words for the company, so its own name never shows up as a missing keyword. */
export function companyWords(company: string | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const w of (company ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    out.add(w);
  }
  const joined = (company ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (joined) out.add(joined);
  return out;
}

/** True when the resume has the token or its singular/plural twin. */
function hasToken(hay: string, token: string): boolean {
  const t = token.toLowerCase();
  if (hay.includes(t)) return true;
  if (t.endsWith("es") && t.length > 5 && hay.includes(t.slice(0, -2))) return true;
  if (t.endsWith("s") && t.length > 4 && hay.includes(t.slice(0, -1))) return true;
  return hay.includes(`${t}s`);
}

/** Frequent, specific words in the posting. Generic posting filler, company and skill words are skipped. */
function postingTerms(posting: string, skip: Set<string>): string[] {
  const counts = new Map<string, number>();
  for (const raw of posting.toLowerCase().match(/[a-z][a-z0-9+#.'-]{3,}/g) ?? []) {
    const w = raw.replace(/[.'-]+$/, "");
    if (w.length < 4 || STOP.has(w) || NOISE.has(w) || skip.has(w)) continue;
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([w]) => w);
}

function round1(n: number) {
  return Math.round(n * 10) / 10;
}

/**
 * Keyword fit, 0-100. Mostly the posting's required skills (from the shared skill dictionary), then its
 * preferred skills, then frequent role-specific words. Weights renormalize when a part has nothing to check.
 */
export function keywordMatch(text: string, posting: string, company?: string | null) {
  const job = analyzeJob(posting);
  const have = new Set(extractSkills(text));
  const hay = text.toLowerCase();
  const skillWords = new Set(job.skills.flatMap((k) => k.split(/[^a-z0-9+#]+/)));
  const skip = new Set([...companyWords(company), ...skillWords]);
  const terms = postingTerms(posting, skip);
  const reqMiss = job.required_skills.filter((k) => !have.has(k));
  const prefMiss = job.preferred_skills.filter((k) => !have.has(k));
  const termMiss = terms.filter((t) => !hasToken(hay, t));
  const parts: Array<[weight: number, total: number, missing: number]> = [
    [0.6, job.required_skills.length, reqMiss.length],
    [0.15, job.preferred_skills.length, prefMiss.length],
    [0.25, terms.length, termMiss.length],
  ];
  let weight = 0;
  let got = 0;
  for (const [w, total, missing] of parts) {
    if (!total) continue;
    weight += w;
    got += w * ((total - missing) / total);
  }
  const score = weight ? Math.round((got / weight) * 100) : 0;
  return { score, missingReq: [...reqMiss, ...termMiss].slice(0, 12), missingNice: prefMiss.slice(0, 8) };
}

type Placed = { str: string; x: number; y: number };

/** A date or GPA sitting on the same line as the role. Not a second column and not a table cell. */
function isDateOrGpa(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 40) return false;
  if (/\bgpa\b/i.test(t)) return true;
  if (/\b(?:19|20)\d{2}\b/.test(t)) return true;
  return /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\b/i.test(t);
}

function isRightRail(it: Placed, pageWidth: number, items: Placed[]): boolean {
  if (!isDateOrGpa(it.str) || it.x < pageWidth * 0.45) return false;
  return items.some((other) => other !== it && other.x < pageWidth * 0.45 && Math.abs(other.y - it.y) <= 3);
}

export async function analyzeResume(pdf: Uint8Array, posting: string, previewUrl: string | null, company?: string | null): Promise<AtsAnalysis & { png: Uint8Array | null; text: string }> {
  const proxy = await getDocumentProxy(pdf);
  const inspection = await inspectPages(proxy);
  const extracted = await extractTextItems(proxy);
  const page = await proxy.getPage(1);
  const view = page.getViewport({ scale: 1 });
  const items = (extracted.items[0] ?? []).filter((it) => it.str.trim());
  const text = extracted.items.flat().map((it) => it.str).join("\n");
  const pages = inspection.totalPages;
  const pageInfo = inspection.pages[0];
  const imageHeavy = !!pageInfo && (pageInfo.textLength < 40 || (pageInfo.imageCoverage > 0.45 && pageInfo.textLength < 120));
  // Right-aligned dates and GPAs beside a role are one column, not two.
  const rails = new Set(items.filter((it) => isRightRail(it, view.width, items)));
  const columnItems = items.filter((it) => !rails.has(it));
  const xs = columnItems.map((it) => it.x);
  const leftCluster = xs.filter((x) => x < view.width * 0.45).length;
  const rightCluster = xs.filter((x) => x > view.width * 0.55).length;
  const columns: 1 | 2 = leftCluster >= 3 && rightCluster >= 3 ? 2 : 1;
  let jumps = 0;
  let prevY = Number.POSITIVE_INFINITY;
  for (const it of columnItems) {
    if (it.y > prevY + 8) jumps += 1;
    prevY = it.y;
  }
  const readingOrder: "single" | "multi" = columns === 2 || jumps >= 2 ? "multi" : "single";
  const byLine = new Map<number, typeof items>();
  for (const it of items) {
    const y = Math.round(it.y / 3) * 3;
    byLine.set(y, [...(byLine.get(y) ?? []), it]);
  }
  const tableRows = [...byLine.values()].filter((row) => {
    const cells = row.filter((it) => !rails.has(it));
    if (cells.length < 3) return false;
    const cellXs = cells.map((it) => it.x);
    return Math.max(...cellXs) - Math.min(...cellXs) > 80;
  });
  const tables = tableRows.length >= 2;
  // A footer sits in the bottom half-inch. The top line of a resume is the name, not a running header.
  const headersFooters = items.some((it) => it.str.trim().length > 1 && it.y < 36);
  const sections = headings(text);
  const email = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text);
  const phone = /(?:\+?\d[\d().\-\s]{7,}\d)/.test(text);
  const links = /https?:\/\/|linkedin\.com|github\.com/i.test(text);
  const first = items.find((it) => it.y > view.height * 0.75 && it.str.trim().length > 2)?.str.trim() ?? "";
  const name = /^[A-Z][a-z]+(?:\s+[A-Z][a-z]+){1,2}$/.test(first);
  const { score, missingReq, missingNice } = keywordMatch(text, posting, company);

  const minX = items.length ? Math.min(...items.map((it) => it.x)) : view.width;
  const maxX = items.length ? Math.max(...items.map((it) => it.x + it.width)) : 0;
  const minY = items.length ? Math.min(...items.map((it) => it.y)) : view.height;
  const maxY = items.length ? Math.max(...items.map((it) => it.y + it.height)) : 0;
  const margins = {
    left: minX / 72,
    right: Math.max(0, view.width - maxX) / 72,
    bottom: minY / 72,
    top: Math.max(0, view.height - maxY) / 72,
  };
  const contentW = Math.max(0, maxX - minX);
  const contentH = Math.max(0, maxY - minY);
  const blank = items.length ? Math.round((1 - (contentW * contentH) / (view.width * view.height)) * 100) : 100;
  const lines = new Map<number, number>();
  for (const it of items) {
    const y = Math.round(it.y);
    lines.set(y, it.fontSize || lines.get(y) || 11);
  }
  const ys = [...lines.keys()].sort((a, b) => b - a);
  const gaps: number[] = [];
  for (let i = 1; i < ys.length; i++) gaps.push(ys[i - 1]! - ys[i]!);
  const font = items.length ? items.reduce((s, it) => s + (it.fontSize || 11), 0) / items.length : 11;
  const medianGap = gaps.length ? gaps.sort((a, b) => a - b)[Math.floor(gaps.length / 2)]! : font;
  const leading = font ? Math.round((medianGap / font) * 100) / 100 : 1;
  const marginOk = [margins.left, margins.right, margins.top, margins.bottom].every((m) => m >= 0.4 && m <= 1);
  const fixes: string[] = [];
  if (pages !== 1) fixes.push(`Make the resume exactly 1 page (it is ${pages}).`);
  if (columns === 2 || readingOrder === "multi") fixes.push("Use a single column so the ATS reads left-to-right, top-to-bottom.");
  if (imageHeavy) fixes.push("Replace text baked into images with real text. This page has almost nothing an ATS can extract.");
  if (tables) fixes.push("Replace tables with plain lines. Parsers scramble cells.");
  if (headersFooters) fixes.push("Remove headers and footers. Repeated margin text breaks parsers.");
  if (!sections.education) fixes.push("Add an Education heading.");
  if (!sections.experience) fixes.push("Add an Experience heading.");
  if (!sections.projects) fixes.push("Add a Projects heading.");
  if (!sections.skills) fixes.push("Add a Skills heading.");
  if (!email) fixes.push("Put a plain-text email in the header.");
  if (!links) fixes.push("Add LinkedIn or GitHub as a real link, not an image.");
  const parsed = parsing(text, { name, email, links });
  if (!parsed.dates) fixes.push("Give each role and degree Mon YYYY dates so parsers can fill the work history.");
  if (!parsed.clean_glyphs) fixes.push("Some text extracts as ligatures or garbage glyphs. In LaTeX add \\pdfgentounicode=1 and \\input{glyphtounicode}.");
  if (missingReq.length) fixes.push(`Work in missing requirements: ${missingReq.slice(0, 5).join(", ")}.`);
  if (margins.bottom > 1.5) fixes.push("Pull content down. The gap under the last line is large.");
  if (blank > 45) fixes.push("Fill the page. Too much of it is empty.");
  if (!marginOk) fixes.push("Keep margins between about 0.5 and 0.85 inches.");
  let png: Uint8Array | null = null;
  try {
    png = await renderPageAsImage(proxy, 1, { canvasImport: () => import("@napi-rs/canvas"), scale: 1.25, toDataURL: false });
  } catch {
    fixes.push("Preview could not be rendered.");
  }
  const extraction: AtsSummary["extraction"] = imageHeavy ? "image" : columns === 2 || tables || headersFooters || readingOrder === "multi" ? "weak" : "clean";
  return {
    pages,
    page_count_ok: pages === 1,
    extraction,
    reading_order: readingOrder,
    text_in_images: imageHeavy,
    tables,
    headers_footers: headersFooters,
    columns,
    sections,
    contact: { name, email, phone, links },
    parsing: parsed,
    keywords: { score, missing_required: missingReq, missing_nice: missingNice },
    layout: {
      blank_pct: blank,
      bottom_gap_in: round1(margins.bottom),
      margins_in: { left: round1(margins.left), right: round1(margins.right), top: round1(margins.top), bottom: round1(margins.bottom) },
      line_spacing: leading,
      leading_pt: round1(medianGap),
      checks: {
        page_count: { pass: pages === 1, rule: "exactly 1 page" },
        blank_pct: { pass: blank <= 40, rule: "at most 40% of the page outside the text block" },
        bottom_gap_in: { pass: margins.bottom <= 1.25, rule: "at most 1.25 inches under the last line" },
        margins: { pass: marginOk, rule: "each margin between 0.4 and 1.0 inches" },
        line_spacing: { pass: leading >= 0.95 && leading <= 1.35, rule: "0.95 to 1.35 times the body font size" },
        columns: { pass: columns === 1, rule: "one column; a right-aligned date or GPA is not a second column" },
        text: { pass: !imageHeavy, rule: "body text is extractable, not a scan" },
      },
      // Pass means every reported check passes, so the summary never contradicts its own checks.
      pass: pages === 1 && blank <= 40 && margins.bottom <= 1.25 && marginOk && leading >= 0.95 && leading <= 1.35 && columns === 1 && !imageHeavy,
    },
    fixes: fixes.slice(0, 8),
    png,
    text,
  };
}

const emptyLayout = {
  blank_pct: 0,
  bottom_gap_in: 0,
  margins_in: { left: 0, right: 0, top: 0, bottom: 0 },
  line_spacing: 0,
  leading_pt: 0,
  checks: {
    page_count: { pass: false, rule: "exactly 1 page" },
    blank_pct: { pass: false, rule: "at most 40% of the page outside the text block" },
    bottom_gap_in: { pass: false, rule: "at most 1.25 inches under the last line" },
    margins: { pass: false, rule: "each margin between 0.4 and 1.0 inches" },
    line_spacing: { pass: false, rule: "0.95 to 1.35 times the body font size" },
    columns: { pass: false, rule: "one column; a right-aligned date or GPA is not a second column" },
    text: { pass: false, rule: "body text is extractable, not a scan" },
  },
  pass: false,
};

/** Keyword and section score for pasted text. PDF parseability is left unset. */
export function analyzeResumeText(text: string, posting: string, company?: string | null): AtsAnalysis & { text: string } {
  const sections = headings(text);
  const { score, missingReq, missingNice } = keywordMatch(text, posting, company);
  const email = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(text);
  const phone = /(?:\+?\d[\d().\-\s]{7,}\d)/.test(text);
  const links = /https?:\/\/|linkedin\.com|github\.com/i.test(text);
  const fixes: string[] = [];
  if (!sections.education) fixes.push("Add an Education heading.");
  if (!sections.experience) fixes.push("Add an Experience heading.");
  if (!sections.projects) fixes.push("Add a Projects heading.");
  if (!sections.skills) fixes.push("Add a Skills heading.");
  if (!email) fixes.push("Put a plain-text email in the header.");
  if (!links) fixes.push("Add LinkedIn or GitHub as a real link, not an image.");
  if (missingReq.length) fixes.push(`Work in missing requirements: ${missingReq.slice(0, 5).join(", ")}.`);
  fixes.unshift("Scored from pasted text, so parseability and layout were not checked and this can't clear the submit gate. Score the exact PDF you will upload.");
  return {
    pages: 0,
    page_count_ok: false,
    extraction: "weak",
    reading_order: "single",
    text_in_images: false,
    tables: false,
    headers_footers: false,
    columns: 1,
    sections,
    contact: { name: false, email, phone, links },
    parsing: parsing(text, { name: false, email, links }),
    keywords: { score, missing_required: missingReq, missing_nice: missingNice },
    layout: emptyLayout,
    fixes: fixes.slice(0, 8),
    text,
  };
}

function scoredSummary(analysis: AtsAnalysis, source: "pdf" | "text", ids: { checkId: string; resumeId: string; previewUrl: string | null; ats: AtsSummary["ats"] }): AtsSummary {
  const parts = scoreParts({
    source,
    extraction: analysis.extraction,
    columns: analysis.columns,
    checks: {
      page_count: analysis.layout.checks.page_count.pass,
      blank_pct: analysis.layout.checks.blank_pct.pass,
      bottom_gap_in: analysis.layout.checks.bottom_gap_in.pass,
      margins: analysis.layout.checks.margins.pass,
      line_spacing: analysis.layout.checks.line_spacing.pass,
    },
    sections: analysis.sections,
    keywords: analysis.keywords.score,
    parseFields: analysis.parsing.fields_found / analysis.parsing.fields_total,
  });
  const ready = source === "pdf" && parts.total >= MIN_SUBMIT_SCORE && analysis.extraction !== "image" && analysis.page_count_ok;
  return {
    ...analysis,
    preview_url: ids.previewUrl,
    check_id: ids.checkId,
    score: parts.total,
    score_parts: { keywords: parts.keywords, parseability: parts.parseability, layout: parts.layout, sections: parts.sections },
    resume_id: ids.resumeId,
    stored: source,
    scorer: SCORER_VERSION,
    min_score: MIN_SUBMIT_SCORE,
    score_ready: ready,
    ready_to_submit: ready,
    ats: ids.ats,
  };
}

/** Folds the fact check into the gate: a resume with a claim the profile doesn't back is never ready to submit. */
function withFacts(summary: AtsSummary, facts: FactCheck): AtsSummary {
  const scoreReady = summary.score_ready ?? summary.ready_to_submit;
  const fixes = facts.status === "fail" ? [...facts.fixes, ...summary.fixes.filter((f) => !facts.fixes.includes(f))].slice(0, 10) : summary.fixes;
  return { ...summary, fixes, score_ready: scoreReady, fact_check: facts, ready_to_submit: scoreReady && facts.status !== "fail" };
}

export async function runAtsCheck(
  ctx: Ctx,
  input: { resume?: Uint8Array | null; resumeText?: string | null; posting: string; claimId?: string | null; applicationId?: string | null; claimedBy?: string | null; publicBaseUrl: string; fileName?: string | null },
): Promise<AtsSummary> {
  const pdf = input.resume ?? null;
  const pasted = input.resumeText?.trim() ? input.resumeText.slice(0, 30_000) : null;
  if (!pdf && !pasted) throw new ToolError("invalid_resume", "Pass resume_base64, resume_url, or resume_text.");
  if (pdf && pdf.byteLength > 8_000_000) throw new ToolError("too_large", "Resume PDFs must be 8 MB or smaller.");
  if (!input.posting.trim()) throw new ToolError("invalid_job", "Pass the posting text or a URL.");
  const posting = cleanPosting(input.posting).slice(0, 20_000);
  if (!posting) throw new ToolError("invalid_job", "The posting has no readable text.");
  const target = await loadResumeTarget(ctx, { applicationId: input.applicationId, claimId: input.claimId });
  // The bot that holds the claim made the resume, unless the caller says otherwise.
  const agent = agentKey(input.claimedBy?.trim() || target.claimedBy || ctx.actor);
  const source: "pdf" | "text" = pdf ? "pdf" : "text";
  const redactedPaste = pasted ? redactResumeText(pasted) : "";
  if (!pdf && !redactedPaste) throw new ToolError("private_contact", "Phone numbers and street addresses are not stored.");
  const contentHash = pdf ? sha256(pdf) : sha256(redactedPaste);
  const postingHash = sha256(posting);
  const dedupeKey = resumeDedupeKey({
    userId: ctx.userId,
    applicationId: target.applicationId ?? "",
    claimId: target.claimId ?? "",
    agent,
    contentHash,
  });
  const existing = await findStoredResume(ctx, dedupeKey);
  const cached = existing?.breakdown.summary as AtsSummary | undefined;
  if (existing && existing.postingHash === postingHash && cached?.scorer === SCORER_VERSION) {
    // The profile can change after the score was cached (a new banned claim), so the fact check always runs again.
    const facts = await factCheck(ctx, { text: existing.resumeText ?? "", company: target.company, fileName: input.fileName });
    return withFacts(cached, facts);
  }

  const resumeId = existing?.id ?? newId("rs");
  const checkId = newId("ats");
  const token = randomBytes(24).toString("base64url");
  const previewUrl = `${input.publicBaseUrl.replace(/\/$/, "")}/api/ats-preview/${token}`;
  let png: Uint8Array | null = null;
  let extracted = "";
  let analysis: AtsAnalysis;
  if (pdf) {
    const analyzed = await analyzeResume(pdf, posting, previewUrl, target.company);
    png = analyzed.png;
    extracted = analyzed.text;
    const { png: _png, text: _text, ...rest } = analyzed;
    analysis = rest;
  } else {
    const analyzed = analyzeResumeText(pasted!, posting, target.company);
    extracted = analyzed.text;
    const { text: _text, ...rest } = analyzed;
    analysis = rest;
  }
  const facts = await factCheck(ctx, { text: extracted || pasted || "", company: target.company, fileName: input.fileName });
  const summary = withFacts(scoredSummary(analysis, source, { checkId, resumeId, previewUrl: png ? previewUrl : null, ats: atsInfo(target.url) }), facts);
  const storedText = redactResumeText(source === "pdf" && extracted.trim().length >= 40 ? extracted : (pasted ?? extracted));
  await ctx.db.insert(atsChecks).values({
    id: checkId,
    userId: ctx.userId,
    claimId: target.claimId,
    applicationId: target.applicationId,
    summary,
    preview: png ? Buffer.from(png) : null,
    previewToken: token,
    createdAt: ctx.now(),
  });
  const breakdown = { source, score: summary.score, score_parts: summary.score_parts, summary: summary as unknown as Record<string, unknown> };
  if (existing) {
    await updateResumeScore(ctx, resumeId, { score: summary.score, breakdown, postingHash, atsCheckId: checkId, resumeText: storedText || null });
  } else {
    let pdfBytes: Buffer | null = null;
    let blobUrl: string | null = null;
    let blobPath: string | null = null;
    if (pdf) {
      const blob = await putResumePdf(ctx.userId, resumeId, pdf);
      if (blob) {
        blobUrl = blob.url;
        blobPath = blob.pathname;
      } else pdfBytes = Buffer.from(pdf);
    }
    await insertResume(ctx, {
      id: resumeId,
      applicationId: target.applicationId,
      claimId: target.claimId,
      atsCheckId: checkId,
      agent,
      company: target.company,
      companyKey: target.companyKey,
      title: target.title,
      source,
      resumeText: storedText || null,
      pdf: pdfBytes,
      blobUrl,
      blobPath,
      contentHash,
      postingHash,
      dedupeKey,
      score: summary.score,
      breakdown,
    });
  }
  await logActivity(ctx, "ats_check", "scored", target.claimId ?? target.applicationId ?? resumeId);
  return summary;
}

/** Latest stored check for a claim or an application. The summary has no image bytes. */
export async function latestAts(ctx: Ctx, q: { claimId?: string | null; applicationId?: string | null }) {
  const where = q.claimId
    ? and(eq(atsChecks.userId, ctx.userId), eq(atsChecks.claimId, q.claimId))
    : q.applicationId
      ? and(eq(atsChecks.userId, ctx.userId), eq(atsChecks.applicationId, q.applicationId))
      : undefined;
  if (!where) return null;
  const [row] = await ctx.db.select({ summary: atsChecks.summary }).from(atsChecks).where(where).orderBy(desc(atsChecks.createdAt)).limit(1);
  return row?.summary ?? null;
}

export async function loadResume(input: { resumeBase64?: string; resumeUrl?: string }, fetchImpl?: typeof fetch): Promise<Uint8Array> {
  if (input.resumeBase64) {
    const buf = Buffer.from(input.resumeBase64, "base64");
    if (buf.length < 5 || buf.subarray(0, 4).toString() !== "%PDF") throw new ToolError("invalid_resume", "resume_base64 is not a PDF.");
    return buf;
  }
  if (input.resumeUrl) {
    const { body, contentType } = await fetchPublicHttps(input.resumeUrl, { maxBytes: 8_000_000, timeoutMs: 10_000, fetchImpl });
    if (body.subarray(0, 4).toString() !== "%PDF" && !contentType.includes("pdf")) throw new ToolError("invalid_resume", "That URL is not a PDF.");
    return body;
  }
  throw new ToolError("invalid_resume", "Pass resume_base64 or resume_url.");
}

export async function loadPosting(input: { postingText?: string; postingUrl?: string }, fetchImpl?: typeof fetch): Promise<string> {
  if (input.postingText?.trim()) return cleanPosting(input.postingText).slice(0, 20_000);
  if (input.postingUrl) {
    const { body } = await fetchPublicHttps(input.postingUrl, { maxBytes: 1_000_000, timeoutMs: 8_000, fetchImpl });
    return cleanPosting(body.toString("utf8")).slice(0, 20_000);
  }
  throw new ToolError("invalid_job", "Pass posting_text or posting_url.");
}
