/**
 * Turns a job posting (plain text, a page's HTML, or HTML with escaped JSON in it) into readable text.
 * Scoring raw HTML made CSS and script words ("webkit", "flex", "nbsp") count as missing keywords.
 */

const NAMED: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", mdash: "-", ndash: "-", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"', bull: "•", hellip: "...", middot: "·" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
    }
    return NAMED[code.toLowerCase()] ?? m;
  });
}

function decodeJsEscapes(s: string): string {
  return s.replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function looksLikeHtml(s: string): boolean {
  return /<\/?(?:html|body|div|p|li|ul|br|span|script|style|h[1-6]|meta|section|a)\b[^>]*>/i.test(s);
}

/** The JobPosting description from schema.org JSON-LD, when the page has one. */
function jsonLdDescription(html: string): string | null {
  for (const m of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data: unknown;
    try {
      data = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    const stack: unknown[] = [data];
    while (stack.length) {
      const node = stack.pop();
      if (Array.isArray(node)) stack.push(...node);
      else if (node && typeof node === "object") {
        const o = node as Record<string, unknown>;
        const type = o["@type"];
        const isJob = type === "JobPosting" || (Array.isArray(type) && type.includes("JobPosting"));
        if (isJob && typeof o.description === "string" && o.description.length > 200) {
          const title = typeof o.title === "string" ? `${o.title}\n` : "";
          return title + o.description;
        }
        if (o["@graph"]) stack.push(o["@graph"]);
      }
    }
  }
  return null;
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|head|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<(?:br|hr)\s*\/?>/gi, "\n")
      .replace(/<\/?(?:p|div|li|ul|ol|h[1-6]|tr|section|article|header|footer|table|dd|dt|blockquote)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  );
}

export function cleanPosting(raw: string): string {
  let s = raw;
  if (/\\u00[0-9a-f]{2}/i.test(s)) s = decodeJsEscapes(s);
  if (looksLikeHtml(s)) {
    const ld = jsonLdDescription(s);
    // The JSON-LD description is itself HTML (often entity-encoded), so clean it the same way.
    s = ld ? htmlToText(decodeEntities(ld)) : htmlToText(s);
  } else {
    s = decodeEntities(s);
  }
  return s
    .replace(/\r/g, "")
    .replace(/[ \t ]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
