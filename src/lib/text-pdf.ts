/**
 * A plain one-page letter as a PDF, with no dependencies: Helvetica (a standard font every reader has), Letter size,
 * real text (ATS parsers read it), wrapped by the font's own widths. Characters outside WinAnsi are mapped to ASCII.
 */

// Helvetica advance widths (1/1000 em) for ASCII 32..126, from the standard AFM.
const W = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611,
  778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833,
  556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];

function ascii(s: string): string {
  return s
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/[–—−]/g, "-")
    .replace(/…/g, "...")
    .replace(/[   ]/g, " ")
    .replace(/•/g, "-")
    .normalize("NFKD")
    .replace(/[^\x20-\x7E\n]/g, "");
}

function width(s: string, size: number): number {
  let w = 0;
  for (const ch of s) w += W[ch.charCodeAt(0) - 32] ?? 556;
  return (w * size) / 1000;
}

export function wrapLines(text: string, size: number, maxWidth: number): string[] {
  const out: string[] = [];
  for (const para of ascii(text).split("\n")) {
    if (!para.trim()) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of para.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (width(next, size) <= maxWidth || !line) line = next;
      else {
        out.push(line);
        line = word;
      }
    }
    out.push(line);
  }
  return out;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");

/** Renders text to a single-page PDF; shrinks the font (11pt down to 9pt) until it fits on one page. */
export function textPdf(text: string, opts: { title?: string } = {}): Uint8Array {
  const pageW = 612;
  const pageH = 792;
  const margin = 72;
  let size = 11;
  let lines = wrapLines(text, size, pageW - margin * 2);
  while (size > 9 && lines.length * size * 1.35 > pageH - margin * 2) {
    size -= 0.5;
    lines = wrapLines(text, size, pageW - margin * 2);
  }
  const lead = +(size * 1.35).toFixed(2);
  const content = [`BT /F1 ${size} Tf ${lead} TL ${margin} ${pageH - margin - size} Td`, ...lines.map((l) => `(${esc(l)}) Tj T*`), "ET"].join("\n");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    `<< /Title (${esc(ascii(opts.title ?? "Cover letter"))}) /Producer (job-tracker-mcp) >>`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info ${objs.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(pdf, "latin1"));
}
