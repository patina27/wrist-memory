const DEFAULT_TIMEZONE = "America/Los_Angeles";

export function getConfiguredTimezone(tz?: string): string {
  const candidate = (tz || DEFAULT_TIMEZONE).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/**
 * Formats an Instant/Date into YYYY-MM-DD in the given IANA timezone.
 */
export function formatLocalDate(
  date: Date = new Date(),
  timeZone: string = DEFAULT_TIMEZONE
): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

/**
 * Returns local hour (0-23) in the given IANA timezone.
 */
export function getLocalHour(
  date: Date = new Date(),
  timeZone: string = DEFAULT_TIMEZONE
): number {
  const hourStr = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return Number(hourStr);
}

/**
 * Computes the UTC offset in milliseconds for a given UTC instant in `timeZone`.
 * Example: for America/Los_Angeles PST (-08:00), returns -8 * 3600 * 1000.
 */
function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(utcMs));

  const get = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second")
  );
  return localAsUtc - utcMs;
}

/**
 * Converts a local calendar timestamp (YYYY, MM 1-12, DD, HH, mm, ss, ms) in
 * `timeZone` to an exact UTC ISO string, accurately handling DST transitions.
 */
function localDateTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string
): number {
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second, ms);
  const offset1 = getTimeZoneOffsetMs(naiveUtc, timeZone);
  const estimate = naiveUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(estimate, timeZone);
  return naiveUtc - offset2;
}

/**
 * Returns exact UTC ISO bounds [startIso, endIso] covering the full local calendar
 * day `YYYY-MM-DD` in `timeZone` (e.g. America/Los_Angeles).
 */
export function getLocalDayUtcBounds(
  dateStr: string,
  timeZone: string = DEFAULT_TIMEZONE
): { startIso: string; endIso: string } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) {
    throw new Error(`Invalid YYYY-MM-DD date: ${dateStr}`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);

  const startMs = localDateTimeToUtcMs(year, month, day, 0, 0, 0, 0, timeZone);
  // Next calendar day 00:00:00.000 minus 1 ms handles 23h/25h DST days cleanly
  const nextDayDate = new Date(Date.UTC(year, month - 1, day + 1));
  const nextStartMs = localDateTimeToUtcMs(
    nextDayDate.getUTCFullYear(),
    nextDayDate.getUTCMonth() + 1,
    nextDayDate.getUTCDate(),
    0,
    0,
    0,
    0,
    timeZone
  );

  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(nextStartMs - 1).toISOString(),
  };
}

/**
 * Converts a date-only bound (YYYY-MM-DD) into a timezone-aware UTC ISO string,
 * while passing full ISO timestamps through untouched.
 */
export function resolveDateBoundToUtc(
  input: string,
  bound: "start" | "end",
  timeZone: string = DEFAULT_TIMEZONE
): string {
  const trimmed = input.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const bounds = getLocalDayUtcBounds(trimmed, timeZone);
    return bound === "start" ? bounds.startIso : bounds.endIso;
  }
  return trimmed;
}

/**
 * Formats an ISO timestamp into a human-friendly local date + weekday + time
 * for LLM prompts (so relative due dates like "tomorrow" resolve accurately).
 */
export function formatLocalDateContext(
  isoTimestamp: string,
  timeZone: string = DEFAULT_TIMEZONE
): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;
  const formatted = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "long",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(date);
  return `${formatLocalDate(date, timeZone)} (${formatted})`;
}

/**
 * Shifts a YYYY-MM-DD calendar date by `deltaDays` (e.g., -1 for yesterday).
 */
export function shiftDateStr(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const shifted = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yyyy = shifted.getUTCFullYear();
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(shifted.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}
