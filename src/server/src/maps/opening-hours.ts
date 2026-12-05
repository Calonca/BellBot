/**
 * The common subset of OpenStreetMap's `opening_hours` syntax, enough for shops, pharmacies and cafés:
 * "24/7", "Mo-Fr 08:00-18:30; Sa 09:00-17:00; Su off", comma lists of days and times, and times past
 * midnight ("Fr 18:00-02:00"). Later rules replace earlier ones for the days they name, as in OSM.
 * Anything else (months, weeks, sunrise, "+", "||", comments) gives `undefined`: unknown, never a guess.
 * Public holidays ("PH") are ignored, so "Mo-Fr,PH 08:00-12:00" reads as Mo-Fr.
 */

/** Minutes since midnight, [start, end), per weekday, Monday first. */
export type Week = readonly (readonly [number, number])[][];

const DAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

const minutes = (hhmm: string): number | undefined => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return undefined;
  const value = Number(m[1]) * 60 + Number(m[2]);
  return value <= 24 * 60 ? value : undefined;
};

const daySet = (selector: string): number[] | undefined => {
  const days = new Set<number>();
  for (const part of selector.split(",")) {
    if (part === "PH" || part === "SH") continue;
    const range = /^([A-Z][a-z])(?:-([A-Z][a-z]))?$/.exec(part);
    if (!range) return undefined;
    const from = DAYS.indexOf(range[1]!), to = DAYS.indexOf(range[2] ?? range[1]!);
    if (from < 0 || to < 0) return undefined;
    for (let d = from; ; d = (d + 1) % 7) {
      days.add(d);
      if (d === to) break;
    }
  }
  return [...days];
};

export const parseOpeningHours = (spec: string | undefined): Week | undefined => {
  if (!spec) return undefined;
  const text = spec.trim();
  const week: [number, number][][] = DAYS.map(() => []);
  if (text === "24/7") return week.map(() => [[0, 24 * 60] as [number, number]]);
  if (/[|"+]|sunrise|sunset|dawn|dusk|week|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|easter/i.test(text)) return undefined;
  for (const raw of text.split(";")) {
    const rule = raw.trim();
    if (rule === "") continue;
    const m = /^((?:[A-Z][a-z](?:-[A-Z][a-z])?|PH|SH)(?:,(?:[A-Z][a-z](?:-[A-Z][a-z])?|PH|SH))*)?\s*(.*)$/.exec(rule);
    if (!m) return undefined;
    const days = m[1] ? daySet(m[1]) : [0, 1, 2, 3, 4, 5, 6];
    if (days === undefined) return undefined;
    // A rule that names only public or school holidays changes no weekday.
    if (m[1] && days.length === 0) continue;
    const times = m[2]!.trim();
    for (const d of days) week[d] = [];
    if (/^(off|closed)$/i.test(times)) continue;
    for (const span of times.split(",")) {
      const t = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(span.trim());
      if (!t) return undefined;
      const start = minutes(t[1]!), end = minutes(t[2]!);
      if (start === undefined || end === undefined) return undefined;
      for (const d of days) {
        if (end > start) week[d]!.push([start, end]);
        else {
          // Past midnight: the rest of this day and the start of the next.
          week[d]!.push([start, 24 * 60]);
          if (end > 0) week[(d + 1) % 7]!.push([0, end]);
        }
      }
    }
  }
  return week;
};

/** Weekday (Monday = 0) and minutes since midnight in the hotel's time zone. */
const hotelClock = (at: Date): { day: number; minute: number } => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Zurich", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at).map((p) => [p.type, p.value]));
  return { day: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday!), minute: Number(parts.hour) * 60 + Number(parts.minute) };
};

export const isOpenAt = (week: Week, at = new Date()): boolean => {
  const { day, minute } = hotelClock(at);
  return (week[day] ?? []).some(([start, end]) => minute >= start && minute < end);
};

const clock = (m: number): string => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/** One line per weekday, Monday first, the way the model reads today's hours. */
export const weekdayDescriptions = (week: Week): string[] =>
  week.map((spans, d) => {
    const name = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][d];
    if (spans.length === 0) return `${name}: closed`;
    if (spans.length === 1 && spans[0]![0] === 0 && spans[0]![1] === 24 * 60) return `${name}: open 24 hours`;
    return `${name}: ${spans.map(([s, e]) => `${clock(s)}–${clock(e)}`).join(", ")}`;
  });
