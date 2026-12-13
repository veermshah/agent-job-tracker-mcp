/**
 * Whether a posting's location is in the United States. The owner applies to US roles only.
 *
 * "us" when any listed place is in the US (a role open in "New York or London" is still a US role).
 * "non_us" when every place we can read is outside it. "unknown" when there is no location or only
 * a bare "Remote", so the role is kept for an applier to check rather than dropped silently.
 */
export type UsVerdict = "us" | "non_us" | "unknown";

const STATES: Record<string, string> = {
  AL: "alabama", AK: "alaska", AZ: "arizona", AR: "arkansas", CA: "california", CO: "colorado", CT: "connecticut",
  DE: "delaware", FL: "florida", GA: "georgia", HI: "hawaii", ID: "idaho", IL: "illinois", IN: "indiana", IA: "iowa",
  KS: "kansas", KY: "kentucky", LA: "louisiana", ME: "maine", MD: "maryland", MA: "massachusetts", MI: "michigan",
  MN: "minnesota", MS: "mississippi", MO: "missouri", MT: "montana", NE: "nebraska", NV: "nevada", NH: "new hampshire",
  NJ: "new jersey", NM: "new mexico", NY: "new york", NC: "north carolina", ND: "north dakota", OH: "ohio",
  OK: "oklahoma", OR: "oregon", PA: "pennsylvania", RI: "rhode island", SC: "south carolina", SD: "south dakota",
  TN: "tennessee", TX: "texas", UT: "utah", VT: "vermont", VA: "virginia", WA: "washington", WV: "west virginia",
  WI: "wisconsin", WY: "wyoming", DC: "district of columbia",
};

// Two-letter codes that are also words or country and province codes (CA is also Canada, IN India, WA Western
// Australia). These lose to a named foreign place; the rest win ("Austin, TX").
const AMBIGUOUS_CODES = new Set(["CA", "IN", "OR", "ME", "OK", "HI", "DE", "LA", "MA", "PA", "CO", "ID", "AL", "GA", "MO", "NE", "SC", "WA", "VA"]);

const US_CITIES = [
  "san francisco", "sf bay area", "bay area", "silicon valley", "palo alto", "menlo park", "mountain view", "sunnyvale",
  "san jose", "santa clara", "cupertino", "redwood city", "san mateo", "foster city", "south san francisco", "oakland",
  "berkeley", "emeryville", "los angeles", "santa monica", "irvine", "san diego", "seattle", "bellevue", "redmond",
  "kirkland", "portland", "new york city", "nyc", "manhattan", "brooklyn", "jersey city", "hoboken", "boston",
  "cambridge, ma", "somerville", "austin", "dallas", "houston", "plano", "san antonio",
  "chicago", "denver", "boulder", "atlanta", "miami", "raleigh", "durham", "research triangle", "pittsburgh",
  "philadelphia", "washington dc", "washington, d.c.", "arlington", "mclean", "reston", "baltimore", "salt lake city",
  "lehi", "phoenix", "scottsdale", "tempe", "minneapolis", "detroit", "ann arbor", "columbus", "nashville",
  "charlotte", "madison", "las vegas", "honolulu", "hawthorne", "el segundo", "culver city", "playa vista",
];

const US_WORDS = /\b(united states|u\.s\.a?\.?|usa|us|america|stateside|us[- ]based|us[- ]remote|remote[- ]us|amer)\b/i;

const NON_US = [
  "canada", "toronto", "vancouver", "montreal", "ottawa", "waterloo", "calgary", "ontario", "quebec", "british columbia",
  "united kingdom", "uk", "england", "london", "manchester", "edinburgh", "scotland", "ireland", "dublin", "cork",
  "germany", "berlin", "munich", "hamburg", "frankfurt", "france", "paris", "netherlands", "amsterdam", "rotterdam",
  "belgium", "brussels", "switzerland", "zurich", "geneva", "austria", "vienna", "spain", "madrid", "barcelona",
  "portugal", "lisbon", "italy", "milan", "rome", "poland", "warsaw", "krakow", "czech", "prague", "romania",
  "bucharest", "hungary", "budapest", "sweden", "stockholm", "norway", "oslo", "denmark", "copenhagen", "finland",
  "helsinki", "estonia", "tallinn", "lithuania", "latvia", "greece", "athens", "ukraine", "kyiv", "serbia",
  "belgrade", "croatia", "bulgaria", "sofia", "turkey", "istanbul", "israel", "tel aviv", "dubai", "uae",
  "united arab emirates", "abu dhabi", "saudi", "riyadh", "qatar", "doha", "egypt", "cairo", "nigeria", "lagos",
  "kenya", "nairobi", "south africa", "cape town", "johannesburg", "india", "bangalore", "bengaluru", "hyderabad",
  "pune", "mumbai", "chennai", "gurgaon", "gurugram", "noida", "delhi", "pakistan", "karachi", "lahore",
  "bangladesh", "dhaka", "sri lanka", "singapore", "malaysia", "kuala lumpur", "indonesia", "jakarta", "thailand",
  "bangkok", "vietnam", "ho chi minh", "hanoi", "philippines", "manila", "china", "beijing", "shanghai", "shenzhen",
  "hangzhou", "hong kong", "taiwan", "taipei", "japan", "tokyo", "osaka", "korea", "seoul", "australia", "sydney",
  "melbourne", "brisbane", "perth", "new zealand", "auckland", "mexico", "mexico city", "guadalajara", "brazil",
  "são paulo", "sao paulo", "rio de janeiro", "argentina", "buenos aires", "chile", "santiago", "colombia", "bogota",
  "bogotá", "medellin", "peru", "lima", "uruguay", "montevideo", "costa rica", "emea", "apac", "latam", "europe",
  "asia", "eu",
];

function escape(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const US_CITY_RE = new RegExp(`\\b(${US_CITIES.map(escape).join("|")})\\b`, "i");
const NON_US_RE = new RegExp(`(^|[^a-z])(${NON_US.map(escape).join("|")})($|[^a-z])`, "i");
const STATE_NAME_RE = new RegExp(`\\b(${Object.values(STATES).map(escape).join("|")})\\b`, "i");
const CODES = Object.keys(STATES);
const STRICT_CODE_RE = new RegExp(`\\b(${CODES.filter((c) => !AMBIGUOUS_CODES.has(c)).join("|")})\\b`);
const COMMA_CODE_RE = new RegExp(`,\\s*(${CODES.join("|")})\\b`);

function partVerdict(part: string): UsVerdict {
  const p = part.trim();
  if (!p) return "unknown";
  const lower = p.toLowerCase();
  if (US_WORDS.test(p)) return "us";
  // "City, Region, CC" ends in an ISO country code (YC's format). Anything but US is foreign,
  // even when the region looks like a state code ("Barcelona, CT, ES", "Toronto, ON, CA").
  const iso = p.match(/,[^,]+,\s*([A-Z]{2})$/);
  if (iso && iso[1] !== "US") return "non_us";
  // A state name or a well-known US city is strong evidence. "New Mexico" is a state, not Mexico.
  const withoutStates = lower.replace(STATE_NAME_RE, " ");
  const nonUs = NON_US_RE.test(withoutStates);
  if (STATE_NAME_RE.test(p) && !nonUs) return "us";
  if (US_CITY_RE.test(p)) return "us";
  // "Austin, TX" is US. "Hyderabad, IN" and "Perth, WA" are not, so a named foreign place beats an ambiguous code.
  const comma = COMMA_CODE_RE.exec(p);
  if (comma && !AMBIGUOUS_CODES.has(comma[1]!)) return "us";
  if (nonUs) return "non_us";
  if (comma || STRICT_CODE_RE.test(p)) return "us";
  return "unknown";
}

export function usVerdict(location: string | null | undefined): UsVerdict {
  if (!location || !location.trim()) return "unknown";
  const parts = location.split(/\s*(?:;|\||\/|\n|\bor\b|\band\b|·|•)\s*/i).filter(Boolean);
  const verdicts = parts.map(partVerdict);
  if (verdicts.includes("us")) return "us";
  if (verdicts.includes("non_us")) return "non_us";
  return "unknown";
}

/** True unless the location is clearly outside the US. Unknown locations stay in for an applier to check. */
export function allowsUs(location: string | null | undefined): boolean {
  return usVerdict(location) !== "non_us";
}
