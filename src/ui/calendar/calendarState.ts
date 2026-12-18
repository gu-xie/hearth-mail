import type { Calendar, CalendarEvent, SpaceColorPreset } from "../../contracts";

export type CalendarViewMode = "day" | "3day" | "week" | "month" | "agenda";

export interface SecondaryTimezoneOption {
  id: string;
  label: string;
  shortLabel: string;
  iana: string;
}

export const DEFAULT_SECONDARY_TIMEZONES: SecondaryTimezoneOption[] = [
  { id: "pt", label: "San Francisco (PT)", shortLabel: "PT", iana: "America/Los_Angeles" },
  { id: "et", label: "New York (ET)", shortLabel: "ET", iana: "America/New_York" },
  { id: "lon", label: "London (GMT)", shortLabel: "LON", iana: "Europe/London" },
];

export const SECONDARY_TIMEZONE_CATALOG: SecondaryTimezoneOption[] = [
  ...DEFAULT_SECONDARY_TIMEZONES,
  { id: "America/Chicago", label: "Chicago (CT)", shortLabel: "CT", iana: "America/Chicago" },
  { id: "America/Denver", label: "Denver (MT)", shortLabel: "MT", iana: "America/Denver" },
  { id: "America/Phoenix", label: "Phoenix (MST)", shortLabel: "PHX", iana: "America/Phoenix" },
  { id: "America/Anchorage", label: "Anchorage (AKT)", shortLabel: "AKT", iana: "America/Anchorage" },
  { id: "Pacific/Honolulu", label: "Honolulu (HST)", shortLabel: "HST", iana: "Pacific/Honolulu" },
  { id: "America/Toronto", label: "Toronto (ET)", shortLabel: "TOR", iana: "America/Toronto" },
  { id: "America/Sao_Paulo", label: "São Paulo (BRT)", shortLabel: "SAO", iana: "America/Sao_Paulo" },
  { id: "UTC", label: "UTC", shortLabel: "UTC", iana: "UTC" },
  { id: "Europe/Paris", label: "Paris (CET)", shortLabel: "PAR", iana: "Europe/Paris" },
  { id: "Europe/Berlin", label: "Berlin (CET)", shortLabel: "BER", iana: "Europe/Berlin" },
  { id: "Europe/Zurich", label: "Zurich (CET)", shortLabel: "ZRH", iana: "Europe/Zurich" },
  { id: "Asia/Dubai", label: "Dubai (GST)", shortLabel: "DXB", iana: "Asia/Dubai" },
  { id: "Asia/Kolkata", label: "Mumbai (IST)", shortLabel: "IST", iana: "Asia/Kolkata" },
  { id: "Asia/Singapore", label: "Singapore (SGT)", shortLabel: "SGT", iana: "Asia/Singapore" },
  { id: "Asia/Hong_Kong", label: "Hong Kong (HKT)", shortLabel: "HKT", iana: "Asia/Hong_Kong" },
  { id: "Asia/Shanghai", label: "Shanghai (CST)", shortLabel: "SHA", iana: "Asia/Shanghai" },
  { id: "Asia/Tokyo", label: "Tokyo (JST)", shortLabel: "TYO", iana: "Asia/Tokyo" },
  { id: "Asia/Seoul", label: "Seoul (KST)", shortLabel: "SEL", iana: "Asia/Seoul" },
  { id: "Australia/Sydney", label: "Sydney (AET)", shortLabel: "SYD", iana: "Australia/Sydney" },
  { id: "Pacific/Auckland", label: "Auckland (NZT)", shortLabel: "AKL", iana: "Pacific/Auckland" },
];

export function resolveSecondaryTimezone(
  idOrIana: string,
  referenceDate: Date = new Date(),
): SecondaryTimezoneOption | null {
  const trimmed = idOrIana.trim();
  if (!trimmed) return null;
  const known = SECONDARY_TIMEZONE_CATALOG.find(
    (tz) => tz.id === trimmed || tz.iana === trimmed,
  );
  if (known) return known;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: trimmed,
      timeZoneName: "short",
    }).formatToParts(referenceDate);
    const abbr = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    const city = (trimmed.split("/").pop() ?? trimmed).replace(/_/g, " ");
    const cleanAbbr =
      abbr && !abbr.startsWith("GMT") && abbr.length <= 5
        ? abbr.toUpperCase()
        : city.slice(0, 3).toUpperCase();
    return {
      id: trimmed,
      label: abbr ? `${city} (${abbr})` : city,
      shortLabel: cleanAbbr,
      iana: trimmed,
    };
  } catch {
    return null;
  }
}

export function getAvailableIanaTimezones(): string[] {
  const intlWithValues = Intl as unknown as {
    supportedValuesOf?: (key: string) => string[];
  };
  if (typeof intlWithValues.supportedValuesOf === "function") {
    try {
      const supported = intlWithValues.supportedValuesOf("timeZone");
      if (Array.isArray(supported) && supported.length > 0) {
        return supported;
      }
    } catch {
      // Fall back to curated catalog below.
    }
  }
  return SECONDARY_TIMEZONE_CATALOG.map((tz) => tz.iana);
}

/**
 * Computes the live hour delta between an IANA timezone and the user's local timezone
 * at `referenceDate` using `Intl.DateTimeFormat` (works accurately in any locale/DST).
 */
export function getTimezoneDeltaHours(ianaZone: string, referenceDate: Date = new Date()): number {
  try {
    const asUtcParts = (tz?: string) => {
      const fmt = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const parts = Object.fromEntries(fmt.formatToParts(referenceDate).map((p) => [p.type, p.value]));
      const h = Number(parts.hour) % 24;
      return Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        h,
        Number(parts.minute),
      );
    };
    const targetMs = asUtcParts(ianaZone);
    const localMs = asUtcParts(undefined);
    return Math.round(((targetMs - localMs) / 3_600_000) * 2) / 2;
  } catch {
    return 0;
  }
}

/** Formats an ISO timestamp's UTC YYYY-MM-DD key for timezone-independent all-day events. */
export function formatUtcDateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/**
 * Returns the local midnight `Date` representing an event's calendar day.
 * All-day events use UTC Y/M/D so `YYYY-MM-DDT00:00:00Z` timestamps never shift
 * backward by one day in UTC-negative timezones.
 */
export function eventStartLocalDay(startAt: Date | string, isAllDay: boolean): Date {
  const d = typeof startAt === "string" ? new Date(startAt) : startAt;
  if (Number.isNaN(d.getTime())) return startOfLocalDay(new Date());
  if (isAllDay) {
    return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
  }
  return startOfLocalDay(d);
}

/**
 * Returns true if an all-day or timed event occurs on the given local calendar `day`.
 * All-day events compare UTC calendar dates (`[start, end)`) so RFC 5545 `VALUE=DATE`
 * imports never shift off by one day west of UTC.
 */
export function eventOccursOnLocalDay(ev: CalendarEvent, day: Date): boolean {
  if (ev.is_all_day) {
    const dayKey = formatLocalDateKey(day);
    const startKey = formatUtcDateKey(ev.start_at);
    const endKey = formatUtcDateKey(ev.end_at);
    if (!startKey) return false;
    if (endKey && endKey > startKey) {
      return dayKey >= startKey && dayKey < endKey;
    }
    return dayKey === startKey;
  }
  return isSameLocalDay(new Date(ev.start_at), day);
}

const DAY_MS = 86_400_000;
const MAX_RRULE_OCCURRENCES = 2000;
const MAX_RRULE_SCAN_DAYS = 4000;
const WEEKDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const ZONED_FMT_CACHE = new Map<string, Intl.DateTimeFormat | null>();

function getZonedDateParts(date: Date, timeZone: string): ZonedDateParts | null {
  try {
    let fmt = ZONED_FMT_CACHE.get(timeZone);
    if (fmt === undefined) {
      try {
        fmt = new Intl.DateTimeFormat("en-US", {
          timeZone,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
          hour12: false,
        });
      } catch {
        fmt = null;
      }
      if (ZONED_FMT_CACHE.size >= 64) {
        const firstKey = ZONED_FMT_CACHE.keys().next().value;
        if (firstKey !== undefined) ZONED_FMT_CACHE.delete(firstKey);
      }
      ZONED_FMT_CACHE.set(timeZone, fmt);
    }
    if (!fmt) return null;
    const parts = fmt.formatToParts(date);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? NaN);
    const year = get("year");
    const month = get("month");
    const day = get("day");
    const rawHour = get("hour");
    const hour = rawHour === 24 ? 0 : rawHour;
    const minute = get("minute");
    const second = get("second");
    if ([year, month, day, hour, minute, second].some(Number.isNaN)) return null;
    return { year, month, day, hour, minute, second };
  } catch {
    return null;
  }
}

function zonedPartsToUtcMs(p: ZonedDateParts, timeZone: string | null): number {
  if (!timeZone) {
    return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second).getTime();
  }
  const targetUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  let guess = targetUtc;
  for (let i = 0; i < 2; i++) {
    const cur = getZonedDateParts(new Date(guess), timeZone);
    if (!cur) {
      return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second).getTime();
    }
    const curUtc = Date.UTC(cur.year, cur.month - 1, cur.day, cur.hour, cur.minute, cur.second);
    const diff = targetUtc - curUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

function formatYmdCompact(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}${String(month).padStart(2, "0")}${String(day).padStart(2, "0")}`;
}

function parseRruleUntilMs(raw: string): number | null {
  const s = raw.trim().toUpperCase();
  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(s);
  if (dtMatch) {
    const [, y, m, d, hh, mm, ss, z] = dtMatch;
    return z
      ? Date.UTC(+y, +m - 1, +d, +hh, +mm, +ss)
      : new Date(+y, +m - 1, +d, +hh, +mm, +ss).getTime();
  }
  const dMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (dMatch) {
    const [, y, m, d] = dMatch;
    return Date.UTC(+y, +m - 1, +d, 23, 59, 59, 999);
  }
  return null;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function utcWeekday(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

interface ParsedByDay {
  weekday: number;
  ordinal: number | null;
}

function parseByDay(raw: string): ParsedByDay[] {
  const out: ParsedByDay[] = [];
  for (const token of raw.split(",")) {
    const m = /^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(token.trim());
    if (!m) continue;
    const weekday = WEEKDAY_MAP[m[2].toUpperCase()];
    const ordinal = m[1] ? Number(m[1]) : null;
    if (ordinal !== null && (Number.isNaN(ordinal) || ordinal === 0)) continue;
    out.push({ weekday, ordinal });
  }
  return out;
}

/**
 * Expands RFC 5545 recurring events (`ev.rrule`) into concrete occurrence copies
 * falling within `[rangeStart, rangeEnd]`. Non-recurring events are passed through
 * unchanged. Expanded copies keep the master's `id` so selecting/editing opens the
 * underlying record cleanly; callers should key rendered nodes by `id + start_at`.
 */
export function expandEventsForRange(
  events: readonly CalendarEvent[],
  rangeStart: Date,
  rangeEnd: Date,
): CalendarEvent[] {
  const rangeStartMs = rangeStart.getTime();
  const rangeEndMs = rangeEnd.getTime();
  if (Number.isNaN(rangeStartMs) || Number.isNaN(rangeEndMs) || rangeEndMs < rangeStartMs) {
    return [];
  }

  // Index non-recurring exception rows by (calendar_id, uid) so modified instances
  // suppress their original slot when expanding the master series.
  const exceptionsBySeries = new Map<string, CalendarEvent[]>();
  for (const ev of events) {
    if (!ev.rrule && ev.uid) {
      const key = `${ev.calendar_id}\0${ev.uid}`;
      const list = exceptionsBySeries.get(key);
      if (list) list.push(ev);
      else exceptionsBySeries.set(key, [ev]);
    }
  }

  const result: CalendarEvent[] = [];
  for (const ev of events) {
    const rawRrule = ev.rrule?.trim();
    if (!rawRrule || ev.status === "cancelled") {
      if (ev.status !== "cancelled") result.push(ev);
      continue;
    }

    const startDate = new Date(ev.start_at);
    const endDate = new Date(ev.end_at);
    const startMs = startDate.getTime();
    if (Number.isNaN(startMs)) continue;
    const rawDuration = endDate.getTime() - startMs;
    const durationMs =
      !Number.isNaN(rawDuration) && rawDuration > 0
        ? rawDuration
        : ev.is_all_day
          ? DAY_MS
          : 30 * 60_000;

    if (startMs > rangeEndMs) continue;

    const cleaned = rawRrule.replace(/^RRULE:/i, "");
    const ruleMap = new Map<string, string>();
    for (const part of cleaned.split(";")) {
      const eq = part.indexOf("=");
      if (eq <= 0) continue;
      ruleMap.set(part.slice(0, eq).trim().toUpperCase(), part.slice(eq + 1).trim());
    }

    const freq = ruleMap.get("FREQ")?.toUpperCase();
    if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") {
      result.push(ev);
      continue;
    }

    const intervalRaw = Number(ruleMap.get("INTERVAL") ?? "1");
    const interval = Number.isFinite(intervalRaw) && intervalRaw >= 1 ? Math.floor(intervalRaw) : 1;
    const countRaw = ruleMap.has("COUNT") ? Number(ruleMap.get("COUNT")) : null;
    if (countRaw !== null && Number.isFinite(countRaw) && countRaw <= 0) continue;
    const count =
      countRaw !== null && Number.isFinite(countRaw) && countRaw >= 1
        ? Math.min(Math.floor(countRaw), MAX_RRULE_OCCURRENCES)
        : null;
    const untilMs = ruleMap.has("UNTIL") ? parseRruleUntilMs(ruleMap.get("UNTIL")!) : null;
    if (untilMs !== null && untilMs + durationMs < rangeStartMs) continue;

    const byDay = ruleMap.has("BYDAY") ? parseByDay(ruleMap.get("BYDAY")!) : [];
    const byMonthDay = ruleMap.has("BYMONTHDAY")
      ? ruleMap
          .get("BYMONTHDAY")!
          .split(",")
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n !== 0)
      : [];

    const validTz =
      !ev.is_all_day && ev.timezone?.trim() && getZonedDateParts(startDate, ev.timezone.trim())
        ? ev.timezone.trim()
        : null;
    const baseParts: ZonedDateParts = ev.is_all_day
      ? {
          year: startDate.getUTCFullYear(),
          month: startDate.getUTCMonth() + 1,
          day: startDate.getUTCDate(),
          hour: 0,
          minute: 0,
          second: 0,
        }
      : validTz
        ? getZonedDateParts(startDate, validTz)!
        : {
            year: startDate.getFullYear(),
            month: startDate.getMonth() + 1,
            day: startDate.getDate(),
            hour: startDate.getHours(),
            minute: startDate.getMinutes(),
            second: startDate.getSeconds(),
          };

    // Build set of suppressed original dates (YYYYMMDD in the event's base timezone).
    const suppressedDates = new Set<string>();
    const seriesExceptions = exceptionsBySeries.get(`${ev.calendar_id}\0${ev.uid}`);
    if (seriesExceptions) {
      for (const exc of seriesExceptions) {
        const excPid = exc.provider_event_id ?? "";
        const mPid = ev.provider_event_id ?? "";
        const suffixMatch =
          mPid && excPid.startsWith(`${mPid}_`)
            ? /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?/.exec(excPid.slice(mPid.length + 1))
            : null;
        if (suffixMatch) {
          const [, y, m, d, hh, mm, ss] = suffixMatch;
          if (hh && mm && ss && !ev.is_all_day) {
            const origDate = new Date(Date.UTC(+y, +m - 1, +d, +hh, +mm, +ss));
            const zp = validTz ? getZonedDateParts(origDate, validTz) : null;
            if (zp) {
              suppressedDates.add(formatYmdCompact(zp.year, zp.month, zp.day));
            } else {
              suppressedDates.add(
                formatYmdCompact(origDate.getFullYear(), origDate.getMonth() + 1, origDate.getDate()),
              );
            }
          } else {
            suppressedDates.add(`${y}${m}${d}`);
          }
        } else {
          const excStart = new Date(exc.start_at);
          if (!Number.isNaN(excStart.getTime())) {
            const zp = ev.is_all_day
              ? {
                  year: excStart.getUTCFullYear(),
                  month: excStart.getUTCMonth() + 1,
                  day: excStart.getUTCDate(),
                }
              : validTz
                ? getZonedDateParts(excStart, validTz)
                : {
                    year: excStart.getFullYear(),
                    month: excStart.getMonth() + 1,
                    day: excStart.getDate(),
                  };
            if (zp) suppressedDates.add(formatYmdCompact(zp.year, zp.month, zp.day));
          }
        }
      }
    }

    const effectiveEndMs = untilMs !== null ? Math.min(rangeEndMs, untilMs) : rangeEndMs;
    const startDayIndex = Math.floor(
      Date.UTC(baseParts.year, baseParts.month - 1, baseParts.day) / DAY_MS,
    );
    const rangeStartDayIndex = Math.floor((rangeStartMs - durationMs - DAY_MS) / DAY_MS);
    const rangeEndDayIndex = Math.ceil((effectiveEndMs + DAY_MS) / DAY_MS);
    let emittedCount = 0;

    const startSecMs = Math.floor(startMs / 1000) * 1000;
    const pushIfInWindow = (year: number, month: number, day: number): boolean => {
      const occStartMs = ev.is_all_day
        ? Date.UTC(year, month - 1, day, 0, 0, 0)
        : zonedPartsToUtcMs(
            { year, month, day, hour: baseParts.hour, minute: baseParts.minute, second: baseParts.second },
            validTz,
          );
      if (occStartMs < startSecMs) return true;
      if (untilMs !== null && occStartMs > untilMs) return false;
      emittedCount += 1;
      if (count !== null && emittedCount > count) return false;
      if (occStartMs > rangeEndMs) return false;
      if (occStartMs + durationMs >= rangeStartMs) {
        const ymd = formatYmdCompact(year, month, day);
        if (!suppressedDates.has(ymd)) {
          if (occStartMs === startSecMs) {
            result.push(ev);
          } else {
            result.push({
              ...ev,
              start_at: new Date(occStartMs).toISOString(),
              end_at: new Date(occStartMs + durationMs).toISOString(),
            });
          }
        }
      }
      return count === null || emittedCount < count;
    };

    if (freq === "DAILY") {
      let step = 0;
      if (count === null && rangeStartDayIndex > startDayIndex) {
        step = Math.floor((rangeStartDayIndex - startDayIndex) / interval);
      }
      const allowedWeekdays = byDay.length > 0 ? new Set(byDay.map((b) => b.weekday)) : null;
      for (let i = 0; i < MAX_RRULE_SCAN_DAYS; i++) {
        const dIdx = startDayIndex + (step + i) * interval;
        if (dIdx > rangeEndDayIndex) break;
        const d = new Date(dIdx * DAY_MS);
        if (allowedWeekdays && !allowedWeekdays.has(d.getUTCDay())) continue;
        if (!pushIfInWindow(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())) break;
      }
    } else if (freq === "WEEKLY") {
      const wkst = WEEKDAY_MAP[ruleMap.get("WKST")?.toUpperCase() ?? "MO"] ?? 1;
      const startDow = utcWeekday(baseParts.year, baseParts.month, baseParts.day);
      const offsetToWkst = (startDow - wkst + 7) % 7;
      const baseWeekStartIdx = startDayIndex - offsetToWkst;
      const weekdays =
        byDay.length > 0
          ? Array.from(new Set(byDay.map((b) => b.weekday))).sort(
              (a, b) => ((a - wkst + 7) % 7) - ((b - wkst + 7) % 7),
            )
          : [startDow];

      let weekStep = 0;
      if (count === null && rangeStartDayIndex > baseWeekStartIdx + 7) {
        weekStep = Math.floor((rangeStartDayIndex - baseWeekStartIdx - 7) / (interval * 7));
      }
      let keepGoing = true;
      for (let w = 0; w < 600 && keepGoing; w++) {
        const weekStartIdx = baseWeekStartIdx + (weekStep + w) * interval * 7;
        if (weekStartIdx > rangeEndDayIndex) break;
        for (const wd of weekdays) {
          const dIdx = weekStartIdx + ((wd - wkst + 7) % 7);
          if (dIdx > rangeEndDayIndex) {
            keepGoing = false;
            break;
          }
          const d = new Date(dIdx * DAY_MS);
          if (!pushIfInWindow(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate())) {
            keepGoing = false;
            break;
          }
        }
      }
    } else if (freq === "MONTHLY") {
      const rangeStartDate = new Date(rangeStartDayIndex * DAY_MS);
      const rsYear = rangeStartDate.getUTCFullYear();
      const rsMonth = rangeStartDate.getUTCMonth() + 1;
      let monthStep = 0;
      const totalMonthDiff = (rsYear - baseParts.year) * 12 + (rsMonth - baseParts.month);
      if (count === null && totalMonthDiff > 1) {
        monthStep = Math.floor((totalMonthDiff - 1) / interval);
      }
      let keepGoing = true;
      for (let m = 0; m < 240 && keepGoing; m++) {
        const total = baseParts.year * 12 + (baseParts.month - 1) + (monthStep + m) * interval;
        const year = Math.floor(total / 12);
        const month = (total % 12) + 1;
        const dim = daysInMonth(year, month);
        const days = new Set<number>();
        if (byMonthDay.length > 0) {
          for (const md of byMonthDay) {
            const resolved = md > 0 ? md : dim + 1 + md;
            if (resolved >= 1 && resolved <= dim) days.add(resolved);
          }
        } else if (byDay.length > 0) {
          for (const bd of byDay) {
            const matching: number[] = [];
            for (let day = 1; day <= dim; day++) {
              if (utcWeekday(year, month, day) === bd.weekday) matching.push(day);
            }
            if (bd.ordinal === null) {
              for (const day of matching) days.add(day);
            } else {
              const idx = bd.ordinal > 0 ? bd.ordinal - 1 : matching.length + bd.ordinal;
              if (idx >= 0 && idx < matching.length) days.add(matching[idx]);
            }
          }
        } else if (baseParts.day <= dim) {
          days.add(baseParts.day);
        }
        const sortedDays = Array.from(days).sort((a, b) => a - b);
        for (const day of sortedDays) {
          if (!pushIfInWindow(year, month, day)) {
            keepGoing = false;
            break;
          }
        }
        if (Math.floor(Date.UTC(year, month - 1, dim) / DAY_MS) > rangeEndDayIndex) break;
      }
    } else if (freq === "YEARLY") {
      const rsYear = new Date(rangeStartDayIndex * DAY_MS).getUTCFullYear();
      let yearStep = 0;
      if (count === null && rsYear - baseParts.year > 1) {
        yearStep = Math.floor((rsYear - baseParts.year - 1) / interval);
      }
      for (let y = 0; y < 100; y++) {
        const year = baseParts.year + (yearStep + y) * interval;
        const dim = daysInMonth(year, baseParts.month);
        if (baseParts.day > dim) continue;
        if (!pushIfInWindow(year, baseParts.month, baseParts.day)) break;
        if (Math.floor(Date.UTC(year, baseParts.month - 1, baseParts.day) / DAY_MS) > rangeEndDayIndex) {
          break;
        }
      }
    }
  }
  return result;
}

export interface ShareTimeSlot {
  id: string;
  startIso: string;
  endIso: string;
}

export interface ParsedNaturalEvent {
  title: string;
  startAt: Date;
  endAt: Date;
  location: string | null;
  calendarId: string;
  hasConflict: boolean;
  conflictTitle: string | null;
}

export interface PositionedDayEvent {
  event: CalendarEvent;
  startHour: number;
  durationHours: number;
  colIndex: number;
  colCount: number;
}

export const GRID_START_HOUR = 7;
export const GRID_END_HOUR = 22;

export function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), 0, 0, 0, 0);
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setDate(next.getDate() + days);
  return next;
}

export function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function formatLocalDateKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Returns Monday of the week containing `date`. */
export function startOfWeekMonday(date: Date): Date {
  const day = startOfLocalDay(date);
  const dow = day.getDay();
  const diff = dow === 0 ? -6 : 1 - dow;
  return addDays(day, diff);
}

/** Returns start of the week containing `date` using Monday or Sunday as the first day. */
export function startOfWeek(
  date: Date,
  weekStartsOn: "monday" | "sunday" = "sunday",
): Date {
  if (weekStartsOn === "sunday") {
    const day = startOfLocalDay(date);
    return addDays(day, -day.getDay());
  }
  return startOfWeekMonday(date);
}

/** Computes ISO 8601 week number (1..53). */
export function getIsoWeekNumber(date: Date): number {
  const target = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil(((target.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** Builds a 42-cell (6-week) matrix for a month respecting `weekStartsOn`. */
export function buildMonthMatrix(
  anchor: Date,
  weekStartsOn: "monday" | "sunday" = "sunday",
): Array<{ date: Date; inMonth: boolean }> {
  const firstOfMonth = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const gridStart = startOfWeek(firstOfMonth, weekStartsOn);
  const cells: Array<{ date: Date; inMonth: boolean }> = [];
  for (let i = 0; i < 42; i++) {
    const d = addDays(gridStart, i);
    cells.push({ date: d, inMonth: d.getMonth() === anchor.getMonth() });
  }
  return cells;
}

/** Computes the visible days for Day, 3-Day, Week, or custom N-day views. */
export function getVisibleDays(
  anchor: Date,
  view: CalendarViewMode,
  customDayCount: number | null,
  weekStartsOn: "monday" | "sunday" = "sunday",
): Date[] {
  const base = startOfLocalDay(anchor);
  if (customDayCount && customDayCount >= 1 && customDayCount <= 7) {
    const start = customDayCount === 7 ? startOfWeek(base, weekStartsOn) : base;
    return Array.from({ length: customDayCount }, (_, i) => addDays(start, i));
  }
  if (view === "day") return [base];
  if (view === "3day") return [addDays(base, -1), base, addDays(base, 1)];
  const weekStart = startOfWeek(base, weekStartsOn);
  return Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
}

export function formatHourShort(hour24: number): string {
  const totalMinutes = Math.round(hour24 * 60);
  const normalizedMinutes = ((totalMinutes % 1440) + 1440) % 1440;
  const h = Math.floor(normalizedMinutes / 60);
  const m = normalizedMinutes % 60;
  const suffix = h >= 12 ? "p" : "a";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12}${suffix}` : `${h12}:${String(m).padStart(2, "0")}${suffix}`;
}

export function formatTimeClock(date: Date): string {
  const h = date.getHours();
  const m = date.getMinutes();
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return m === 0 ? `${h12} ${suffix}` : `${h12}:${String(m).padStart(2, "0")} ${suffix}`;
}

export function formatEventTimeRange(startIso: string, endIso: string): string {
  const s = new Date(startIso);
  const e = new Date(endIso);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return "";
  return `${formatTimeClock(s)} – ${formatTimeClock(e)}`;
}

export function formatEventDuration(startIso: string, endIso: string): string {
  const mins = Math.max(
    1,
    Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 60_000),
  );
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem === 0 ? `${h}h` : `${h}h ${rem}m`;
}

export function formatMonthHeading(anchor: Date): string {
  return anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

export function formatMonthHeadingShort(anchor: Date): string {
  return anchor.toLocaleDateString(undefined, { month: "short", year: "numeric" });
}

export function formatDayShortHeader(date: Date): string {
  return date.toLocaleDateString(undefined, { weekday: "short" });
}

export function formatFullDateLabel(date: Date): string {
  return date.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function getLocalTimezoneShort(): string {
  try {
    const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(
      new Date(),
    );
    const tz = parts.find((p) => p.type === "timeZoneName")?.value;
    if (tz) return tz;
  } catch {
    // Fallback below
  }
  return "Local";
}

export function getLocalTimezoneIana(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function calendarColorClass(preset: SpaceColorPreset): string {
  return `space-preset-${preset}`;
}

/**
 * Splits overlapping non-all-day events on a single day into clean side-by-side columns
 * so titles and timestamps never collide visually.
 */
export function layoutDayEvents(dayEvents: CalendarEvent[]): PositionedDayEvent[] {
  const timed = dayEvents
    .filter((ev) => !ev.is_all_day)
    .map((ev) => {
      const s = new Date(ev.start_at);
      const e = new Date(ev.end_at);
      const startHour = s.getHours() + s.getMinutes() / 60;
      const rawDur = (e.getTime() - s.getTime()) / 3_600_000;
      const durationHours = Math.max(0.35, Math.min(24 - startHour, rawDur));
      return { event: ev, startHour, durationHours };
    })
    .sort((a, b) => a.startHour - b.startHour || b.durationHours - a.durationHours);

  const positioned: PositionedDayEvent[] = [];
  let cluster: Array<{
    event: CalendarEvent;
    startHour: number;
    durationHours: number;
    colIndex: number;
  }> = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const maxCol = cluster.reduce((m, item) => Math.max(m, item.colIndex), 0) + 1;
    for (const item of cluster) {
      positioned.push({
        event: item.event,
        startHour: item.startHour,
        durationHours: item.durationHours,
        colIndex: item.colIndex,
        colCount: maxCol,
      });
    }
    cluster = [];
    clusterEnd = -1;
  };

  for (const item of timed) {
    if (cluster.length > 0 && item.startHour >= clusterEnd) {
      flushCluster();
    }
    const occupiedCols = new Set<number>();
    for (const placed of cluster) {
      if (placed.startHour + placed.durationHours > item.startHour) {
        occupiedCols.add(placed.colIndex);
      }
    }
    let col = 0;
    while (occupiedCols.has(col)) col++;
    cluster.push({ ...item, colIndex: col });
    clusterEnd = Math.max(clusterEnd, item.startHour + item.durationHours);
  }
  flushCluster();
  return positioned;
}

/** Checks if a time window overlaps any non-declined, non-all-day event. */
export function findConflictingEvent(
  events: readonly CalendarEvent[],
  startAt: Date,
  endAt: Date,
  ignoreEventId?: string,
): CalendarEvent | null {
  const sMs = startAt.getTime();
  const eMs = endAt.getTime();
  for (const ev of events) {
    if (ev.id === ignoreEventId) continue;
    if (ev.is_all_day || ev.self_rsvp === "declined" || ev.status === "cancelled") continue;
    const evS = new Date(ev.start_at).getTime();
    const evE = new Date(ev.end_at).getTime();
    if (evS < eMs && evE > sMs) {
      return ev;
    }
  }
  return null;
}

export function resolveDefaultCalendar(
  calendars: readonly Calendar[],
  defaultCalendarId?: string | null,
  options?: { visibleOnly?: ReadonlySet<string> },
): Calendar | null {
  const writable = calendars.filter(
    (c) =>
      !c.is_read_only &&
      !c.is_local_only &&
      c.provider !== "local" &&
      (!options?.visibleOnly || options.visibleOnly.has(c.id)),
  );
  if (writable.length === 0) return null;
  if (defaultCalendarId) {
    const chosen = writable.find((c) => c.id === defaultCalendarId);
    if (chosen) return chosen;
  }
  return writable.find((c) => c.is_primary) ?? writable[0];
}

/**
 * Deterministic, 100% on-device natural-language event parser (zero network calls).
 * Supports phrases like:
 *   "Coffee with Sam tomorrow 10:30-11:15am @ Blue Bottle /personal"
 *   "Design Review thu 2pm 45m /work"
 */
export function parseNaturalEventInput(
  raw: string,
  referenceDate: Date,
  calendars: readonly Calendar[],
  existingEvents: readonly CalendarEvent[],
  defaultCalendarId?: string | null,
): ParsedNaturalEvent {
  const input = raw.trim();
  const baseDay = startOfLocalDay(referenceDate);
  let targetDay = baseDay;

  const weekdayMap: Record<string, number> = {
    sun: 0,
    sunday: 0,
    mon: 1,
    monday: 1,
    tue: 2,
    tues: 2,
    tuesday: 2,
    wed: 3,
    wednesday: 3,
    thu: 4,
    thur: 4,
    thurs: 4,
    thursday: 4,
    fri: 5,
    friday: 5,
    sat: 6,
    saturday: 6,
  };

  if (/\btomorrow\b/i.test(input)) {
    targetDay = addDays(baseDay, 1);
  } else if (/\btoday\b/i.test(input)) {
    targetDay = baseDay;
  } else {
    const dayMatch = input.match(
      /\b(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i,
    );
    if (dayMatch) {
      const wanted = weekdayMap[dayMatch[1].toLowerCase()];
      const current = baseDay.getDay();
      let delta = (wanted - current + 7) % 7;
      if (delta === 0) delta = 7;
      targetDay = addDays(baseDay, delta);
    }
  }

  let startHour = 10;
  let startMin = 0;
  let durationMins = 45;

  const timeRangeRegex =
    /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:[-–]|to)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;
  const singleTimeRegex = /\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i;
  const durRegex = /\b(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/i;

  const rangeMatch = input.match(timeRangeRegex);
  if (rangeMatch) {
    let h1 = parseInt(rangeMatch[1], 10);
    const m1 = rangeMatch[2] ? parseInt(rangeMatch[2], 10) : 0;
    let h2 = parseInt(rangeMatch[4], 10);
    const m2 = rangeMatch[5] ? parseInt(rangeMatch[5], 10) : 0;
    const ap2 = (rangeMatch[6] || rangeMatch[3] || (h2 < 8 ? "pm" : "am")).toLowerCase();
    const ap1 = (
      rangeMatch[3] || (h1 !== 12 && h1 > h2 && ap2 === "pm" ? "am" : ap2)
    ).toLowerCase();
    if (ap1 === "pm" && h1 < 12) h1 += 12;
    if (ap1 === "am" && h1 === 12) h1 = 0;
    if (ap2 === "pm" && h2 < 12) h2 += 12;
    if (ap2 === "am" && h2 === 12) h2 = 0;
    startHour = Math.max(0, Math.min(23, h1));
    startMin = Math.max(0, Math.min(59, m1));
    const endTotal = h2 * 60 + m2;
    const startTotal = startHour * 60 + startMin;
    durationMins = endTotal > startTotal ? endTotal - startTotal : 45;
  } else {
    const singleMatch = input.match(singleTimeRegex);
    if (singleMatch) {
      let h1 = parseInt(singleMatch[1], 10);
      const m1 = singleMatch[2] ? parseInt(singleMatch[2], 10) : 0;
      const ap = singleMatch[3].toLowerCase();
      if (ap === "pm" && h1 < 12) h1 += 12;
      if (ap === "am" && h1 === 12) h1 = 0;
      startHour = Math.max(0, Math.min(23, h1));
      startMin = Math.max(0, Math.min(59, m1));
    }
    const durMatch = input.match(durRegex);
    if (durMatch) {
      const val = parseFloat(durMatch[1]);
      const unit = durMatch[2].toLowerCase();
      if (Number.isFinite(val) && val > 0) {
        durationMins = unit.startsWith("h") ? Math.round(val * 60) : Math.round(val);
      }
    }
  }

  const locationMatch = input.match(/(?:@\s*|(?:\bat\s+))([^/]+?)(?=\s+\/\w|$)/i);
  const location = locationMatch ? locationMatch[1].trim() : null;

  const calTagMatch = input.match(/\/([a-z0-9_-]+)/i);
  const syncedWritable = calendars.filter(
    (c) => !c.is_read_only && !c.is_local_only && c.provider !== "local",
  );
  let calendarId =
    resolveDefaultCalendar(calendars, defaultCalendarId)?.id ?? "";
  if (calTagMatch) {
    const slug = calTagMatch[1].toLowerCase();
    const matchedCal = syncedWritable.find((c) =>
      c.name.toLowerCase().includes(slug),
    );
    if (matchedCal) calendarId = matchedCal.id;
  }

  const cleanedTitle = input
    .replace(/(?:@\s*|(?:\bat\s+))([^/]+?)(?=\s+\/\w|$)/i, " ")
    .replace(/\/[a-z0-9_-]+/gi, " ")
    .replace(timeRangeRegex, " ")
    .replace(singleTimeRegex, " ")
    .replace(durRegex, " ")
    .replace(
      /\b(today|tomorrow|sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/gi,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();

  const startAt = new Date(
    targetDay.getFullYear(),
    targetDay.getMonth(),
    targetDay.getDate(),
    startHour,
    startMin,
    0,
    0,
  );
  const endAt = new Date(startAt.getTime() + Math.max(15, durationMins) * 60_000);
  const conflict = findConflictingEvent(existingEvents, startAt, endAt);

  return {
    title: cleanedTitle || "New Event",
    startAt,
    endAt,
    location,
    calendarId,
    hasConflict: Boolean(conflict),
    conflictTitle: conflict?.title ?? null,
  };
}

/** Formats Share Times painted slots into crisp, copy-ready availability text. */
export function formatSharedSlotsText(
  slots: readonly ShareTimeSlot[],
  tzLabel: string,
): string {
  if (slots.length === 0) return "";
  const sorted = [...slots].sort(
    (a, b) => new Date(a.startIso).getTime() - new Date(b.startIso).getTime(),
  );
  const lines = sorted.map((slot) => {
    const start = new Date(slot.startIso);
    const dayLabel = start.toLocaleDateString(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    });
    return `• ${dayLabel} · ${formatEventTimeRange(slot.startIso, slot.endIso)}`;
  });
  return `Here are a few times that work for me (${tzLabel}):\n${lines.join("\n")}`;
}

/** Finds an active or upcoming (<= 15m) event for the cross-mode Up-Next pill. */
export function findUpNextEvent(
  events: readonly CalendarEvent[],
  nowMs: number,
): { event: CalendarEvent; minutesUntil: number; isLive: boolean } | null {
  if (!Array.isArray(events)) return null;
  let best: { event: CalendarEvent; minutesUntil: number; isLive: boolean } | null = null;
  for (const ev of events) {
    if (ev.is_all_day || ev.self_rsvp === "declined" || ev.status === "cancelled") continue;
    const startMs = new Date(ev.start_at).getTime();
    const endMs = new Date(ev.end_at).getTime();
    if (endMs <= nowMs) continue;
    const minsUntil = Math.ceil((startMs - nowMs) / 60_000);
    if (minsUntil <= 15) {
      const isLive = startMs <= nowMs && endMs > nowMs;
      if (!best || minsUntil < best.minutesUntil) {
        best = { event: ev, minutesUntil: Math.max(0, minsUntil), isLive };
      }
    }
  }
  return best;
}
