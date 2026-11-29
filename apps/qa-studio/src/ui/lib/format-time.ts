/**
 * Dates and numbers as the UI writes them: fixed English and 24-hour whatever
 * the browser's language, in the workspace's time zone, never the browser's.
 */

const PARTS = new Map<string, Intl.DateTimeFormat>();

function partsOf(date: Date, timeZone: string): Record<string, string> {
  let format = PARTS.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    PARTS.set(timeZone, format);
  }
  return Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
}

type When = string | number | Date;

function yearSuffix(at: Record<string, string>, now: Date, timeZone: string): string {
  return at.year === partsOf(now, timeZone).year ? "" : `, ${at.year}`;
}

/**
 * "Oct 12, 09:42": no leading zero on the day, midnight as 00. A date in
 * another year than `now` gets it: "Sep 28, 2025, 14:02".
 */
export function formatDateTime(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): string {
  const at = partsOf(new Date(value), timeZone);
  return `${at.month} ${at.day}${yearSuffix(at, now, timeZone)}, ${at.hour}:${at.minute}`;
}

/** A tooltip's exact time with its zone: "Oct 12, 09:42 (Asia/Taipei)". */
export function formatZoned(value: When, clock: { timeZone: string; now?: Date }): string {
  return `${formatDateTime(value, clock)} (${clock.timeZone})`;
}

/** "Oct 12", or "Sep 28, 2025" in another year than `now`. */
export function formatDate(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): string {
  const at = partsOf(new Date(value), timeZone);
  return `${at.month} ${at.day}${yearSuffix(at, now, timeZone)}`;
}

/** "Mon, Oct 12", or "Mon, Sep 28, 2025" in another year than `now`. */
export function formatDay(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): string {
  const at = partsOf(new Date(value), timeZone);
  return `${at.weekday}, ${at.month} ${at.day}${yearSuffix(at, now, timeZone)}`;
}

/** "09:42", and "00:05" just after midnight. */
export function formatTime(value: When, { timeZone }: { timeZone: string }): string {
  const at = partsOf(new Date(value), timeZone);
  return `${at.hour}:${at.minute}`;
}

/** Today's time of day, else the date and time: "16:05", "Oct 11, 16:05". */
export function formatTimeOrDateTime(value: When, clock: { timeZone: string; now?: Date }): string {
  return isToday(value, clock) ? formatTime(value, clock) : formatDateTime(value, clock);
}

/** Whether `value` falls on the same day as `now` in the zone. */
export function isToday(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): boolean {
  const at = partsOf(new Date(value), timeZone);
  const today = partsOf(now, timeZone);
  return at.year === today.year && at.month === today.month && at.day === today.day;
}

const AGO_DAYS = 30;

/** How long ago `value` was: under a minute, a count of one unit, or past 30 days its date. */
type Ago =
  | { kind: "now" }
  | { kind: "count"; count: number; unit: "m" | "h" | "d" }
  | { kind: "date"; then: Date };

function agoOf(value: When, now: Date): Ago | null {
  const then = new Date(value);
  if (Number.isNaN(then.getTime())) return null;
  const seconds = Math.max(0, Math.round((now.getTime() - then.getTime()) / 1000));
  if (seconds < 60) return { kind: "now" };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { kind: "count", count: minutes, unit: "m" };
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return { kind: "count", count: hours, unit: "h" };
  const days = Math.floor(hours / 24);
  if (days < AGO_DAYS) return { kind: "count", count: days, unit: "d" };
  return { kind: "date", then };
}

/**
 * "just now", "3m ago", "2h ago", "1d ago"; from 30 days on, the date in the
 * workspace's zone ("Sep 12"). An unreadable value gives "".
 */
export function formatAgo(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): string {
  const ago = agoOf(value, now);
  if (!ago) return "";
  if (ago.kind === "now") return "just now";
  if (ago.kind === "date") return formatDate(ago.then, { timeZone, now });
  return `${ago.count}${ago.unit} ago`;
}

/**
 * A phone row's age, without "ago": "now", "3m", "2h", "1d"; from 30 days
 * on, the date as `formatAgo` gives it ("Sep 12").
 */
export function formatShortAgo(
  value: When,
  { timeZone, now = new Date() }: { timeZone: string; now?: Date }
): string {
  const ago = agoOf(value, now);
  if (!ago) return "";
  if (ago.kind === "now") return "now";
  if (ago.kind === "date") return formatDate(ago.then, { timeZone, now });
  return `${ago.count}${ago.unit}`;
}

const NUMBER = new Intl.NumberFormat("en-US");

/** "1,240", whatever the browser's language. */
export function formatNumber(value: number): string {
  return NUMBER.format(value);
}

/** "Fri 18:30": a weekday and a time, for a moment within the last week or so. */
export function formatWeekdayTime(value: When, { timeZone }: { timeZone: string }): string {
  const at = partsOf(new Date(value), timeZone);
  return `${at.weekday} ${at.hour}:${at.minute}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The zone's offset from UTC at `at`, in ms ("Asia/Taipei" → +8 h). */
function offsetAt(at: number, timeZone: string): number {
  const p = partsOf(new Date(at), timeZone);
  const month = MONTHS.indexOf(p.month!);
  const wall = Date.UTC(Number(p.year), month, Number(p.day), Number(p.hour), Number(p.minute));
  return wall - Math.floor(at / 60_000) * 60_000;
}

/** `hour`:00 on the day after `now`'s in the zone: "09:00 tomorrow". */
export function tomorrowAt(now: Date, hour: number, timeZone: string): Date {
  const p = partsOf(now, timeZone);
  const month = MONTHS.indexOf(p.month!);
  const wall = Date.UTC(Number(p.year), month, Number(p.day) + 1, hour, 0);
  // The offset at the guess, then again at the answer, for a change of
  // daylight saving in between.
  const guess = wall - offsetAt(wall, timeZone);
  return new Date(wall - offsetAt(guess, timeZone));
}
