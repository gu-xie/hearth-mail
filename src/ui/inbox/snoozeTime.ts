export interface SnoozePreset {
  id: string;
  label: string;
  shortcut: string;
  date: Date;
  hint: string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatClockTime(date: Date): string {
  const hours24 = date.getHours();
  const minutes = date.getMinutes();
  const period = hours24 >= 12 ? "PM" : "AM";
  const hours12 = hours24 % 12 === 0 ? 12 : hours24 % 12;
  return `${hours12}:${String(minutes).padStart(2, "0")} ${period}`;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function isTomorrowLocalDay(target: Date, now: Date): boolean {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return isSameLocalDay(target, tomorrow);
}

/**
 * Formats a snooze wake-up timestamp cleanly for preset hints and thread badges.
 */
export function formatSnoozeTime(target: Date, now: Date = new Date()): string {
  const clock = formatClockTime(target);
  if (isSameLocalDay(target, now)) {
    return `Today, ${clock}`;
  }
  if (isTomorrowLocalDay(target, now)) {
    return `Tomorrow, ${clock}`;
  }
  const diffDays = Math.round(
    (new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime() -
      new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()) /
      (24 * 60 * 60 * 1000),
  );
  if (diffDays > 0 && diffDays < 7) {
    return `${WEEKDAYS[target.getDay()]}, ${clock}`;
  }
  return `${MONTHS[target.getMonth()]} ${target.getDate()}, ${clock}`;
}

export function formatSnoozeIso(iso: string, now: Date = new Date()): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return formatSnoozeTime(parsed, now);
}

/**
 * Computes keyboard-first Snooze presets strictly in the future relative to `now`.
 */
export function buildSnoozePresets(now: Date = new Date()): SnoozePreset[] {
  // 1. Later today: +3 hours rounded to next 30 min (or 6:00 PM if before 3 PM; if after 8 PM, +2 hours).
  const later = new Date(now.getTime());
  if (now.getHours() < 15) {
    later.setHours(18, 0, 0, 0);
  } else {
    later.setTime(now.getTime() + 3 * 60 * 60 * 1000);
    const mins = later.getMinutes();
    if (mins > 0 && mins <= 30) {
      later.setMinutes(30, 0, 0);
    } else if (mins > 30) {
      later.setHours(later.getHours() + 1, 0, 0, 0);
    } else {
      later.setSeconds(0, 0);
    }
  }

  // 2. Tomorrow morning: tomorrow 8:00 AM.
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 0, 0, 0);

  // 3. This weekend: upcoming Saturday 9:00 AM (if already Saturday >= 9 AM, next Saturday).
  const day = now.getDay(); // 0=Sun..6=Sat
  let daysToSat = (6 - day + 7) % 7;
  const weekend = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToSat, 9, 0, 0, 0);
  if (weekend.getTime() <= now.getTime()) {
    daysToSat += 7;
    weekend.setDate(now.getDate() + daysToSat);
  }

  // 4. Next week: upcoming Monday 8:00 AM.
  let daysToMon = (1 - day + 7) % 7;
  if (daysToMon === 0) daysToMon = 7;
  const nextWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToMon, 8, 0, 0, 0);

  const items: Array<{ id: string; label: string; shortcut: string; date: Date }> = [
    { id: "later-today", label: "Later today", shortcut: "1", date: later },
    { id: "tomorrow", label: "Tomorrow morning", shortcut: "2", date: tomorrow },
    { id: "weekend", label: "This weekend", shortcut: "3", date: weekend },
    { id: "next-week", label: "Next week", shortcut: "4", date: nextWeek },
  ];

  return items.map((item) => ({
    ...item,
    hint: formatSnoozeTime(item.date, now),
  }));
}

/**
 * Formats a Date into the `YYYY-MM-DDTHH:MM` value expected by `<input type="datetime-local">`.
 */
export function toDatetimeLocalValue(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d}T${hh}:${mm}`;
}
