/**
 * Deterministic skill extraction for job descriptions and resumes (no model calls, so it is free and explainable).
 * Each entry is a canonical skill and the patterns that mean it.
 */
const SKILLS: Array<[string, RegExp]> = [
  // Languages
  ["python", /\bpython\b/],
  ["java", /\bjava\b(?!script)/],
  ["javascript", /\bjavascript\b|\bjs\b|\becmascript\b/],
  ["typescript", /\btypescript\b|\bts\b(?=[\s,/])/],
  ["c++", /\bc\+\+|\bcpp\b/],
  ["c#", /\bc#|\.net\b|\bdotnet\b/],
  ["c", /\bc\b(?=[\s,/]+(?:and|or|\/|c\+\+|programming|language))/],
  ["go", /\bgolang\b|\bgo\b(?=[\s,/]+(?:and|or|\/|language|programming|services|microservices))/],
  ["rust", /\brust\b/],
  ["kotlin", /\bkotlin\b/],
  ["swift", /\bswift\b(?!\s+code)/],
  ["scala", /\bscala\b/],
  ["ruby", /\bruby\b/],
  ["php", /\bphp\b/],
  ["sql", /\bsql\b/],
  ["r", /\br\b(?=[\s,/]+(?:and|or|\/|programming|language|studio))/],
  ["bash", /\bbash\b|\bshell scripting\b/],
  // Web and mobile
  ["react", /\breact(?:\.js|js)?\b(?!\s+native)/],
  ["react native", /\breact native\b/],
  ["next.js", /\bnext\.?js\b/],
  ["node.js", /\bnode(?:\.js|js)?\b/],
  ["vue", /\bvue(?:\.js)?\b/],
  ["angular", /\bangular\b/],
  ["graphql", /\bgraphql\b/],
  ["rest apis", /\brest(?:ful)?\b(?:\s+apis?)?|\bapi design\b/],
  ["html/css", /\bhtml\b|\bcss\b|\btailwind\b/],
  ["ios", /\bios\b/],
  ["android", /\bandroid\b/],
  // Data and ML
  ["machine learning", /\bmachine learning\b|\bml\b/],
  ["deep learning", /\bdeep learning\b|\bneural networks?\b/],
  ["llms", /\bllms?\b|\blarge language models?\b|\bgenerative ai\b|\bgenai\b/],
  ["nlp", /\bnlp\b|\bnatural language processing\b/],
  ["computer vision", /\bcomputer vision\b/],
  ["pytorch", /\bpytorch\b/],
  ["tensorflow", /\btensorflow\b|\bkeras\b/],
  ["pandas", /\bpandas\b|\bnumpy\b/],
  ["spark", /\bspark\b|\bpyspark\b/],
  ["data pipelines", /\b(?:data|etl|elt) pipelines?\b|\betl\b|\bairflow\b|\bdbt\b/],
  ["statistics", /\bstatistic(?:s|al)\b/],
  // Infra
  ["aws", /\baws\b|\bamazon web services\b|\bec2\b|\blambda\b|\bs3\b/],
  ["gcp", /\bgcp\b|\bgoogle cloud\b/],
  ["azure", /\bazure\b/],
  ["docker", /\bdocker\b|\bcontainers?\b/],
  ["kubernetes", /\bkubernetes\b|\bk8s\b/],
  ["terraform", /\bterraform\b|\binfrastructure as code\b/],
  ["ci/cd", /\bci\/cd\b|\bcontinuous (?:integration|delivery|deployment)\b|\bgithub actions\b|\bjenkins\b/],
  ["linux", /\blinux\b|\bunix\b/],
  ["postgres", /\bpostgres(?:ql)?\b/],
  ["mysql", /\bmysql\b/],
  ["mongodb", /\bmongo(?:db)?\b/],
  ["redis", /\bredis\b/],
  ["kafka", /\bkafka\b/],
  ["distributed systems", /\bdistributed systems?\b/],
  ["microservices", /\bmicroservices?\b/],
  ["system design", /\bsystem design\b|\bscalab(?:le|ility)\b/],
  ["git", /\bgit\b|\bgithub\b|\bversion control\b/],
  ["testing", /\bunit test(?:s|ing)?\b|\btest[- ]driven\b|\bautomated testing\b/],
  ["security", /\bsecurity\b|\bcryptograph(?:y|ic)\b/],
  ["blockchain", /\bblockchain\b|\bsolidity\b|\bweb3\b|\bsolana\b|\bethereum\b/],
  ["embedded", /\bembedded\b|\bfirmware\b|\bmicrocontrollers?\b/],
  // Practices
  ["agile", /\bagile\b|\bscrum\b/],
  ["data structures & algorithms", /\bdata structures\b|\balgorithms\b/],
  ["object-oriented design", /\bobject[- ]oriented\b|\boop\b/],
];

const norm = (t: string) => t.toLowerCase().replace(/\s+/g, " ");

export function extractSkills(text: string): string[] {
  const t = norm(text);
  return SKILLS.filter(([, re]) => re.test(t)).map(([name]) => name);
}

export type JobFacts = {
  skills: string[];
  required_skills: string[];
  preferred_skills: string[];
  min_years: number | null;
  flags: string[];
};

/** Splits a JD into required vs preferred sections and pulls out years, sponsorship, clearance and location flags. */
export function analyzeJob(description: string): JobFacts {
  const text = description.slice(0, 20_000);
  const lower = norm(text);
  const prefIdx = lower.search(/\b(preferred|nice to have|bonus points|pluses|desired) (qualifications|skills|experience)?/);
  const required = prefIdx > 0 ? text.slice(0, prefIdx) : text;
  const preferred = prefIdx > 0 ? text.slice(prefIdx) : "";
  const req = extractSkills(required);
  const pref = extractSkills(preferred).filter((s) => !req.includes(s));
  const years = [...lower.matchAll(/(\d{1,2})\s*\+?\s*(?:or more\s*)?years?(?: of)?(?: professional| relevant| industry)? (?:experience|exp)/g)].map((m) => Number(m[1]));
  const flags: string[] = [];
  if (/\b(us|u\.s\.) citizen(ship)?\b|\bcitizenship (is )?required\b/.test(lower)) flags.push("us_citizenship_required");
  if (/\b(security|secret|ts\/sci|top secret) clearance\b/.test(lower)) flags.push("security_clearance");
  if (/\b(not|unable to|cannot|will not) (provide |offer )?(visa )?sponsor(ship)?\b|\bwithout (the need for )?sponsorship\b/.test(lower)) flags.push("no_visa_sponsorship");
  if (/\bnew grad(uate)?s?\b|\buniversity grad(uate)?\b|\bentry[- ]level\b|\bearly career\b|\b(class|graduating) of 202\d\b/.test(lower)) flags.push("new_grad_friendly");
  if (/\b(fully )?remote\b/.test(lower)) flags.push("remote_mentioned");
  if (/\bhybrid\b/.test(lower)) flags.push("hybrid");
  if (/\b(in[- ]office|on[- ]site|onsite) (\d|five|four|three) days\b|\b5 days (a|per) week in (the )?office\b/.test(lower)) flags.push("in_office_days");
  return { skills: [...req, ...pref], required_skills: req, preferred_skills: pref, min_years: years.length ? Math.min(...years) : null, flags };
}

/** Resume-to-JD fit: which required and preferred skills the resume shows, which are missing, and a 0-100 score. */
export function matchResume(description: string, resume: string) {
  const job = analyzeJob(description);
  const have = new Set(extractSkills(resume));
  const reqHit = job.required_skills.filter((s) => have.has(s));
  const prefHit = job.preferred_skills.filter((s) => have.has(s));
  const reqMiss = job.required_skills.filter((s) => !have.has(s));
  const prefMiss = job.preferred_skills.filter((s) => !have.has(s));
  const denom = job.required_skills.length * 2 + job.preferred_skills.length;
  const score = denom ? Math.round(((reqHit.length * 2 + prefHit.length) / denom) * 100) : null;
  return {
    score,
    matched_required: reqHit,
    missing_required: reqMiss,
    matched_preferred: prefHit,
    missing_preferred: prefMiss,
    min_years: job.min_years,
    flags: job.flags,
    note: "Keyword overlap only. Missing skills that the user really has should be added to the resume in their own words; never invent experience.",
  };
}
