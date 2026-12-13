const SAFE = /^[a-z0-9][a-z0-9._-]{0,78}[a-z0-9]$/;

export function cleanSlug(raw: string): string | null {
  const slug = raw
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9._-]+/g, "")
    .replace(/[._-]{2,}/g, (m) => m[0]!)
    .replace(/^[._-]+|[._-]+$/g, "");
  if (!slug || slug.length < 2 || !SAFE.test(slug) || slug.length > 80) return null;
  return slug;
}

/** A few slug guesses from a public company name, YC slug, and website host. */
export function slugCandidates(input: { name: string; ycSlug?: string | null; website?: string | null }): string[] {
  const out: string[] = [];
  const add = (raw: string | null | undefined) => {
    if (!raw) return;
    const slug = cleanSlug(raw);
    if (slug && !out.includes(slug)) out.push(slug);
  };
  add(input.ycSlug);
  add(input.name.replace(/[^a-zA-Z0-9]+/g, ""));
  add(input.name.replace(/[^a-zA-Z0-9]+/g, "-"));
  if (input.website) {
    const host = input.website.replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0] ?? "";
    add(host.split(".")[0]);
  }
  const stripped = input.name.replace(/\b(inc|incorporated|labs|technologies|technology|ai|io|hq|corp|co)\b/gi, " ");
  add(stripped.replace(/[^a-zA-Z0-9]+/g, ""));
  return out.slice(0, 4);
}
