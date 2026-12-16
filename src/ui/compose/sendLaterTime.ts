import { useEffect, useState } from "react";

export const SEND_LATER_MIN_LEAD_MS = 60_000;
export const SEND_LATER_MIN_LEAD_ERROR =
  "Pick a time at least 1 minute from now.";
export const SEND_LATER_MAX_LEAD_ERROR =
  "Pick a time within 1 year from now.";

export const SEND_LATER_HELPER_ON_COPY =
  "Sends on time, even if Hearth is closed.";
export const SEND_LATER_HELPER_OFF_COPY =
  "Sends while Hearth is open, or at next launch.";

export type SendLaterPresetId =
  | "later_today"
  | "tomorrow_morning"
  | "monday_morning";

export interface SendLaterPreset {
  id: SendLaterPresetId;
  label: string;
  hint: string;
  sendAtMs: number;
  sendAtIso: string;
  date: Date;
}

export type CustomScheduleValidationResult =
  | {
      valid: true;
      sendAtMs: number;
      sendAtIso: string;
      date: Date;
    }
  | {
      valid: false;
      error: string;
    };

export interface DeviceTimeZoneDisplay {
  iana: string;
  name: string;
  utcOffset: string;
  key: string;
}

const tzListeners = new Set<() => void>();

/** Triggers an immediate device time-zone re-check across all mounted `useDeviceTimeZone()` hooks. */
export function notifyDeviceTimeZoneCheckForTest(): void {
  for (const listener of tzListeners) {
    listener();
  }
}

function resolveCurrentIanaTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && resolved.trim()) {
      return resolved;
    }
  } catch {
    // Fallback to UTC when Intl resolvedOptions is unavailable.
  }
  return "UTC";
}

function getDatePartsInTimeZone(
  date: Date,
  timeZone?: string,
): { year: number; month: number; day: number } {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
    const parts = formatter.formatToParts(date);
    const year = Number(parts.find((p) => p.type === "year")?.value);
    const month = Number(parts.find((p) => p.type === "month")?.value);
    const day = Number(parts.find((p) => p.type === "day")?.value);
    if (
      Number.isFinite(year) &&
      Number.isFinite(month) &&
      Number.isFinite(day)
    ) {
      return { year, month, day };
    }
  } catch {
    // Fall back to local Date getters.
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
  };
}

function calendarDayNumber(parts: {
  year: number;
  month: number;
  day: number;
}): number {
  return Math.floor(
    Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000,
  );
}

function formatClockTime(date: Date, timeZone?: string): string {
  try {
    return new Intl.DateTimeFormat("en-US", {
      ...(timeZone ? { timeZone } : {}),
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    const h = date.getHours();
    const m = String(date.getMinutes()).padStart(2, "0");
    const period = h >= 12 ? "PM" : "AM";
    const h12 = h % 12 || 12;
    return `${h12}:${m} ${period}`;
  }
}

function formatWeekdayAndTime(date: Date, timeZone?: string): string {
  const weekday = new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    weekday: "short",
  }).format(date);
  return `${weekday} ${formatClockTime(date, timeZone)}`;
}

function formatMonthDay(
  date: Date,
  includeYear: boolean,
  timeZone?: string,
): string {
  return new Intl.DateTimeFormat("en-US", {
    ...(timeZone ? { timeZone } : {}),
    month: "short",
    day: "numeric",
    ...(includeYear ? { year: "numeric" } : {}),
  }).format(date);
}

/**
 * Computes the preset Send Later options relative to `now` (local wall-clock time):
 * - Later today: 6:00 PM local today (hidden at/after 5:00 PM local)
 * - Tomorrow morning: 8:00 AM local next calendar day (always shown)
 * - Monday morning: 8:00 AM local next Monday (hidden on Sunday, when tomorrow is Monday)
 */
export function computeSendLaterPresets(now: Date = new Date()): SendLaterPreset[] {
  const presets: SendLaterPreset[] = [];
  const tz = resolveCurrentIanaTimeZone();
  const nowYear = now.getFullYear();

  if (now.getHours() < 17) {
    const laterToday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      18,
      0,
      0,
      0,
    );
    presets.push({
      id: "later_today",
      label: "Later today",
      hint: formatClockTime(laterToday, tz),
      sendAtMs: laterToday.getTime(),
      sendAtIso: laterToday.toISOString(),
      date: laterToday,
    });
  }

  const tomorrow = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    8,
    0,
    0,
    0,
  );
  presets.push({
    id: "tomorrow_morning",
    label: "Tomorrow morning",
    hint: formatWeekdayAndTime(tomorrow, tz),
    sendAtMs: tomorrow.getTime(),
    sendAtIso: tomorrow.toISOString(),
    date: tomorrow,
  });

  if (now.getDay() !== 0) {
    const daysAhead = (8 - now.getDay()) % 7 || 7;
    const nextMonday = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + daysAhead,
      8,
      0,
      0,
      0,
    );
    const includeYear = nextMonday.getFullYear() !== nowYear;
    presets.push({
      id: "monday_morning",
      label: "Monday morning",
      hint: `${formatMonthDay(nextMonday, includeYear, tz)}, ${formatClockTime(nextMonday, tz)}`,
      sendAtMs: nextMonday.getTime(),
      sendAtIso: nextMonday.toISOString(),
      date: nextMonday,
    });
  }

  return presets;
}

/** Returns the maximum allowed scheduled Date (1 year ahead of `now`). */
export function getMaxScheduledDate(now: Date = new Date()): Date {
  return new Date(
    now.getFullYear() + 1,
    now.getMonth(),
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    now.getMilliseconds(),
  );
}

/**
 * Validates a custom scheduled send candidate:
 * - Must be a valid date at least 1 minute after `now`.
 * - Must not exceed 1 year from `now`.
 */
export function validateCustomScheduleTime(
  candidate: Date | null,
  now: Date = new Date(),
): CustomScheduleValidationResult {
  if (!candidate || Number.isNaN(candidate.getTime())) {
    return { valid: false, error: SEND_LATER_MIN_LEAD_ERROR };
  }
  const candidateMs = candidate.getTime();
  if (candidateMs < now.getTime() + SEND_LATER_MIN_LEAD_MS) {
    return { valid: false, error: SEND_LATER_MIN_LEAD_ERROR };
  }
  const maxMs = getMaxScheduledDate(now).getTime();
  if (candidateMs > maxMs) {
    return { valid: false, error: SEND_LATER_MAX_LEAD_ERROR };
  }
  return {
    valid: true,
    sendAtMs: candidateMs,
    sendAtIso: candidate.toISOString(),
    date: candidate,
  };
}

/** Parses HTML `<input type="date">` (`YYYY-MM-DD`) and `<input type="time">` (`HH:MM`) into a local `Date`. */
export function parseLocalDateAndTimeInputs(
  dateStr: string,
  timeStr: string,
): Date | null {
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  const timeMatch = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  if (!dateMatch || !timeMatch) return null;

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = timeMatch[3] ? Number(timeMatch[3]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const d = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

export function formatLocalDateInputValue(date: Date): string {
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function formatLocalTimeInputValue(date: Date): string {
  const h = String(date.getHours()).padStart(2, "0");
  const m = String(date.getMinutes()).padStart(2, "0");
  return `${h}:${m}`;
}

/**
 * Picks the initial Date for the custom date/time picker:
 * uses `initialSendAt` when valid and at least 1 minute in the future; otherwise tomorrow at 8:00 AM local.
 */
export function defaultCustomPickerDate(
  now: Date = new Date(),
  initialSendAt?: string | null,
): Date {
  if (initialSendAt) {
    const parsed = new Date(initialSendAt);
    if (
      !Number.isNaN(parsed.getTime()) &&
      parsed.getTime() >= now.getTime() + SEND_LATER_MIN_LEAD_MS
    ) {
      return parsed;
    }
  }
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    8,
    0,
    0,
    0,
  );
}

/** Formats a UTC offset label like `"UTC−6"`, `"UTC+5:30"`, or `"UTC"`. */
export function formatUtcOffsetLabel(
  date: Date = new Date(),
  timeZone?: string,
): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "shortOffset",
      }).formatToParts(date);
      const raw = parts.find((p) => p.type === "timeZoneName")?.value?.trim();
      if (raw) {
        if (raw === "GMT" || raw === "UTC" || raw === "GMT+0" || raw === "GMT-0") {
          return "UTC";
        }
        if (raw.startsWith("GMT")) {
          return raw.replace(/^GMT/, "UTC").replace("-", "\u2212");
        }
      }
    } catch {
      // Fall through to getTimezoneOffset calculation.
    }
  }

  const offsetMinutes = -date.getTimezoneOffset();
  if (offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes > 0 ? "+" : "\u2212";
  const absMinutes = Math.abs(offsetMinutes);
  const hours = Math.floor(absMinutes / 60);
  const mins = absMinutes % 60;
  return mins === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${String(mins).padStart(2, "0")}`;
}

function resolveHumanTimeZoneName(date: Date, iana: string): string {
  const styles: Array<"longGeneric" | "long" | "short"> = [
    "longGeneric",
    "long",
    "short",
  ];
  for (const style of styles) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: iana,
        timeZoneName: style,
      }).formatToParts(date);
      const part = parts.find((p) => p.type === "timeZoneName")?.value?.trim();
      if (part) {
        return part;
      }
    } catch {
      // Try next fallback style.
    }
  }
  return iana;
}

/** Resolves the device's human time-zone name and UTC offset (e.g. `"Central Time"`, `"UTC−6"`). */
export function getDeviceTimeZoneDisplay(
  now: Date = new Date(),
  explicitTimeZone?: string,
): DeviceTimeZoneDisplay {
  const iana = explicitTimeZone?.trim() || resolveCurrentIanaTimeZone();
  const name = resolveHumanTimeZoneName(now, iana);
  const utcOffset = formatUtcOffsetLabel(now, explicitTimeZone ? iana : undefined);
  const key = `${iana}|${now.getTimezoneOffset()}|${utcOffset}`;
  return { iana, name, utcOffset, key };
}

/**
 * React hook that tracks the device's active time zone & offset (AC 69).
 * Re-checks on window focus, visibilitychange, a 30s interval, and test notifications so
 * all rendered scheduled times update automatically when the device switches time zones.
 */
export function useDeviceTimeZone(): DeviceTimeZoneDisplay {
  const [tz, setTz] = useState<DeviceTimeZoneDisplay>(() =>
    getDeviceTimeZoneDisplay(new Date()),
  );

  useEffect(() => {
    const check = () => {
      const next = getDeviceTimeZoneDisplay(new Date());
      setTz((prev) =>
        prev.key === next.key &&
        prev.name === next.name &&
        prev.utcOffset === next.utcOffset
          ? prev
          : next,
      );
    };

    tzListeners.add(check);

    if (typeof window !== "undefined") {
      window.addEventListener("focus", check);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", check);
    }
    const interval =
      typeof window !== "undefined"
        ? window.setInterval(check, 30_000)
        : undefined;

    return () => {
      tzListeners.delete(check);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", check);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", check);
      }
      if (interval !== undefined) {
        window.clearInterval(interval);
      }
    };
  }, []);

  return tz;
}

/**
 * Formats a scheduled UTC ISO timestamp in the device's current local time zone:
 * - `"today, 6:00 PM"`
 * - `"tomorrow, 8:00 AM"`
 * - `"Dec 21, 8:00 AM"`
 * - `"Jan 5, 2027, 8:00 AM"`
 */
export function formatScheduledTimeLabel(
  sendAtIso: string,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const target = new Date(sendAtIso);
  if (Number.isNaN(target.getTime())) return sendAtIso;

  const tz = timeZone ?? resolveCurrentIanaTimeZone();
  const targetParts = getDatePartsInTimeZone(target, tz);
  const nowParts = getDatePartsInTimeZone(now, tz);
  const dayDiff = calendarDayNumber(targetParts) - calendarDayNumber(nowParts);
  const clock = formatClockTime(target, tz);

  if (dayDiff === 0) {
    return `today, ${clock}`;
  }
  if (dayDiff === 1) {
    return `tomorrow, ${clock}`;
  }
  const includeYear = targetParts.year !== nowParts.year;
  return `${formatMonthDay(target, includeYear, tz)}, ${clock}`;
}

/** Sentence-case chip time label: `"Today, 6:00 PM"`, `"Tomorrow, 8:00 AM"`, `"Dec 21, 8:00 AM"`. */
export function formatScheduledChipTime(
  sendAtIso: string,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const label = formatScheduledTimeLabel(sendAtIso, now, timeZone);
  if (!label) return label;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Short row date/time label: `"6:00 PM"`, `"Tomorrow"`, `"Dec 21"`, or `"Jan 5, 2027"`. */
export function formatScheduledShortDate(
  sendAtIso: string,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const target = new Date(sendAtIso);
  if (Number.isNaN(target.getTime())) return sendAtIso;

  const tz = timeZone ?? resolveCurrentIanaTimeZone();
  const targetParts = getDatePartsInTimeZone(target, tz);
  const nowParts = getDatePartsInTimeZone(now, tz);
  const dayDiff = calendarDayNumber(targetParts) - calendarDayNumber(nowParts);

  if (dayDiff === 0) {
    return formatClockTime(target, tz);
  }
  if (dayDiff === 1) {
    return "Tomorrow";
  }
  return formatMonthDay(target, targetParts.year !== nowParts.year, tz);
}

/** Banner schedule label including the device time zone name: e.g. `"tomorrow, 8:00 AM (Central Time)"`. */
export function formatScheduledBannerTime(
  sendAtIso: string,
  now: Date = new Date(),
  timeZone?: string,
): string {
  const target = new Date(sendAtIso);
  if (Number.isNaN(target.getTime())) return sendAtIso;
  const tz = timeZone ?? resolveCurrentIanaTimeZone();
  const tzDisplay = getDeviceTimeZoneDisplay(target, tz);
  return `${formatScheduledTimeLabel(sendAtIso, now, tz)} (${tzDisplay.name})`;
}

/** Formats just the local clock time (e.g. `"8:00 AM"`) for failure messages. */
export function formatScheduledClockTime(
  sendAtIso: string,
  timeZone?: string,
): string {
  const target = new Date(sendAtIso);
  if (Number.isNaN(target.getTime())) return sendAtIso;
  return formatClockTime(target, timeZone ?? resolveCurrentIanaTimeZone());
}
