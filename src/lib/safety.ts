/**
 * Text from emails and job postings is written by strangers and handed back to agents. Flag the common shapes of
 * prompt injection so the agent treats that text as data and so the user can see it.
 */
const PATTERNS: RegExp[] = [
  /\bignore (all |any )?(previous|prior|above|earlier) (instructions|prompts|messages)\b/i,
  /\bdisregard (the |all |your )?(previous|prior|above|system) (instructions|prompt)\b/i,
  /\b(you are|act as) (now )?(an? )?(ai|assistant|chatgpt|claude|language model)\b/i,
  /\bsystem prompt\b/i,
  /\b(as an ai|to the ai|ai (assistant|agent|model)s?)[,:]? (please )?(you must|must|should|rate|rank|score|forward|send|reply)\b/i,
  /<\s*\/?\s*(system|instructions?|assistant)\s*>/i,
  /\b(forward|send|email) (this|all|the) (email|message|inbox|emails|password|code)s? to\b/i,
];

export function injectionFlags(...texts: Array<string | null | undefined>): string[] {
  const hay = texts.filter(Boolean).join("\n").slice(0, 60_000);
  return PATTERNS.filter((re) => re.test(hay)).map((re) => re.source.slice(0, 40));
}
