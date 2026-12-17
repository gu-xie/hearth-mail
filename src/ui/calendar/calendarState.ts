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
  weekStartsOn: "monday" | "sunday" = "monday",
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
  weekStartsOn: "monday" | "sunday" = "monday",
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
  weekStartsOn: "monday" | "sunday" = "monday",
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
  const normalized = ((hour24 % 24) + 24) % 24;
  const suffix = normalized >= 12 ? "p" : "a";
  const h12 = normalized % 12 === 0 ? 12 : normalized % 12;
  return `${h12}${suffix}`;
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
  let calendarId = calendars.find((c) => c.is_primary)?.id ?? calendars[0]?.id ?? "cal-local-personal";
  if (calTagMatch) {
    const slug = calTagMatch[1].toLowerCase();
    const matchedCal = calendars.find(
      (c) =>
        c.name.toLowerCase().includes(slug) ||
        (slug === "local" && c.is_local_only),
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
