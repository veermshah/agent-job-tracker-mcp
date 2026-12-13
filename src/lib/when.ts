const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const ABBREV_OFFSETS: Record<string, number> = {
  utc: 0, gmt: 0, est: -300, edt: -240, et: NaN, cst: -360, cdt: -300, ct: NaN, mst: -420, mdt: -360, mt: NaN, pst: -480, pdt: -420, pt: NaN,
};
const ABBREV_ZONES: Record<string, string> = { et: "America/New_York", ct: "America/Chicago", mt: "America/Denver", pt: "America/Los_Angeles" };

/** Offset in minutes of an IANA zone at a given UTC instant. */
export function zoneOffsetMinutes(tz: string, at: Date): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return Math.round((asUtc - at.getTime()) / 60_000);
}

/** Wall-clock time in a zone to a UTC Date. */
export function zonedToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = new Date(Date.UTC(y, mo, d, h, mi));
  const off = zoneOffsetMinutes(tz, guess);
  const first = new Date(guess.getTime() - off * 60_000);
  const off2 = zoneOffsetMinutes(tz, first);
  return off2 === off ? first : new Date(guess.getTime() - off2 * 60_000);
}

/**
 * Finds the first meeting time in invite text, such as "Wed Dec 3, 2026 2pm - 3pm (CST)" (Google Calendar),
 * "Wednesday, December 3, 2026 at 2:00 PM Central" or "Date: December 3 Time: 14:00 EST".
 * Times without a zone are read in fallbackTz. Dates without a year use the next such date after `reference`.
 */
export function findMeetingTime(text: string, reference: Date, fallbackTz: string): Date | null {
  const re =
    /\b(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*,?\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:[^\d\n]{0,25}?)(\d{1,2})(?::(\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?(?:[^a-z\n]{0,20}?\(?\b(utc|gmt|est|edt|et|cst|cdt|ct|mst|mdt|mt|pst|pdt|pt|eastern|central|mountain|pacific)\b)?/i;
  const m = re.exec(text);
  if (!m) return null;
  const month = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
  const day = Number(m[2]);
  let hour = Number(m[4]);
  const minute = m[5] ? Number(m[5]) : 0;
  const ampm = m[6]?.toLowerCase().replace(/\./g, "");
  if (!ampm && !m[5] && hour > 23) return null;
  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59 || day < 1 || day > 31) return null;
  let year = m[3] ? Number(m[3]) : reference.getUTCFullYear();
  const zoneWord = m[7]?.toLowerCase();
  const named: Record<string, string> = { eastern: "et", central: "ct", mountain: "mt", pacific: "pt" };
  const abbr = zoneWord ? (named[zoneWord] ?? zoneWord) : null;
  const build = (yy: number) => {
    if (abbr && Number.isFinite(ABBREV_OFFSETS[abbr])) return new Date(Date.UTC(yy, month, day, hour, minute) - ABBREV_OFFSETS[abbr]! * 60_000);
    return zonedToUtc(yy, month, day, hour, minute, abbr ? ABBREV_ZONES[abbr]! : fallbackTz);
  };
  let at = build(year);
  if (!m[3] && at.getTime() < reference.getTime() - 2 * 86_400_000) at = build(++year);
  return at;
}
