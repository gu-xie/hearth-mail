import type { CalendarAttendee, CalendarEvent, Message } from "../../contracts";
import { findConflictingEvent } from "./calendarState";

export interface ExtractedThreadInvite {
  uid: string;
  title: string;
  startAt: Date;
  endAt: Date;
  isAllDay: boolean;
  location: string | null;
  videoUrl: string | null;
  organizerName: string | null;
  organizerEmail: string | null;
  description: string;
  attendees: CalendarAttendee[];
  rawIcs: string;
}

function unfoldIcs(raw: string): string[] {
  const lines = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && out.length > 0) {
      out[out.length - 1] += line.slice(1);
    } else {
      out.push(line);
    }
  }
  return out;
}

function unescapeIcsText(s: string): string {
  return s.replace(/\\([nN,;\\])/g, (_, ch: string) =>
    ch === "n" || ch === "N" ? "\n" : ch,
  );
}

/** Splits an RFC 5545 content line at the first `:` outside double quotes. */
function splitIcsLine(line: string): [string, string] | null {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === ":" && !inQuotes) {
      if (i === 0) return null;
      return [line.slice(0, i), line.slice(i + 1)];
    }
  }
  return null;
}

/** Parses RFC 5545 positive `DURATION` values (e.g. `PT1H30M`, `P1D`, `P1W`) into ms. */
function parseIcsDurationMs(val: string): number | null {
  const trimmed = val.trim().toUpperCase();
  const match = trimmed.match(
    /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/,
  );
  if (!match) return null;
  const weeks = Number(match[1] ?? 0);
  const days = Number(match[2] ?? 0);
  const hours = Number(match[3] ?? 0);
  const minutes = Number(match[4] ?? 0);
  const seconds = Number(match[5] ?? 0);
  const totalMs =
    ((((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
  return totalMs > 0 ? totalMs : null;
}

function parseIcsDate(val: string, headerUpper: string): { date: Date; allDay: boolean } | null {
  const trimmed = val.trim();
  const isValueDate = /(?:^|;)VALUE=DATE(?:;|$)/.test(headerUpper);
  if (isValueDate || /^\d{8}$/.test(trimmed)) {
    const m = trimmed.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    return {
      date: new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0)),
      allDay: true,
    };
  }
  const dtMatch = trimmed.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (dtMatch) {
    const [, y, mo, d, h, mi, s, z] = dtMatch;
    const date = z
      ? new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
      : new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    return { date, allDay: false };
  }
  const fallback = new Date(trimmed);
  if (!Number.isNaN(fallback.getTime())) {
    return { date: fallback, allDay: false };
  }
  return null;
}

function extractSafeHttpsVideoUrl(text: string): string | null {
  const re =
    /https:\/\/(?:meet\.google\.com\/|(?:\w+\.)?zoom\.us\/j\/|teams\.microsoft\.com\/l\/meetup-join\/|facetime\.apple\.com\/join|meet\.jit\.si\/|whereby\.com\/)[^\s"'<>)\]},]+/gi;
  const match = text.match(re);
  if (!match || !match[0]) return null;
  try {
    const parsed = new URL(match[0]);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Parses the first RFC 5545 `BEGIN:VEVENT`...`END:VEVENT` invite found in a raw string.
 */
export function parseFirstIcsInvite(raw: string): ExtractedThreadInvite | null {
  const startIdx = raw.search(/BEGIN:VEVENT/i);
  if (startIdx < 0) return null;
  const endMatch = raw.slice(startIdx).match(/END:VEVENT/i);
  if (!endMatch || endMatch.index === undefined) return null;

  const block = raw.slice(startIdx, startIdx + endMatch.index + endMatch[0].length);
  const lines = unfoldIcs(block);

  let uid = "";
  let title = "";
  let description = "";
  let location: string | null = null;
  let explicitUrl: string | null = null;
  let startAt: Date | null = null;
  let endAt: Date | null = null;
  let durationMs: number | null = null;
  let isAllDay = false;
  let organizerEmail: string | null = null;
  let organizerName: string | null = null;
  const attendees: CalendarAttendee[] = [];
  let alarmDepth = 0;

  for (const line of lines) {
    const split = splitIcsLine(line);
    if (!split) continue;
    const [header, value] = split;
    const headerUpper = header.toUpperCase();
    const prop = headerUpper.split(";")[0].trim();

    if (prop === "BEGIN" && value.trim().toUpperCase() === "VALARM") {
      alarmDepth += 1;
      continue;
    }
    if (prop === "END" && value.trim().toUpperCase() === "VALARM") {
      alarmDepth = Math.max(0, alarmDepth - 1);
      continue;
    }
    if (alarmDepth > 0) continue;

    if (prop === "UID") {
      uid = value.trim();
    } else if (prop === "SUMMARY") {
      title = unescapeIcsText(value).trim();
    } else if (prop === "DESCRIPTION") {
      description = unescapeIcsText(value).trim();
    } else if (prop === "LOCATION") {
      const loc = unescapeIcsText(value).trim();
      if (loc) location = loc;
    } else if (prop === "URL" || prop === "X-GOOGLE-CONFERENCE") {
      const candidate = value.trim();
      if (candidate.startsWith("https://")) explicitUrl = candidate;
    } else if (prop === "DTSTART") {
      const parsed = parseIcsDate(value, headerUpper);
      if (parsed) {
        startAt = parsed.date;
        isAllDay = parsed.allDay;
      }
    } else if (prop === "DTEND") {
      const parsed = parseIcsDate(value, headerUpper);
      if (parsed) endAt = parsed.date;
    } else if (prop === "DURATION") {
      const ms = parseIcsDurationMs(value);
      if (ms !== null) durationMs = ms;
    } else if (prop === "ORGANIZER") {
      const email = value.trim().replace(/^mailto:/i, "").trim();
      if (email) organizerEmail = email;
      const cn =
        header.match(/CN="([^"]+)"/i)?.[1]?.trim() ??
        header.match(/CN=([^;]+)/i)?.[1]?.trim();
      if (cn) organizerName = cn;
    } else if (prop === "ATTENDEE") {
      const email = value.trim().replace(/^mailto:/i, "").trim();
      if (email) {
        const cn =
          header.match(/CN="([^"]+)"/i)?.[1]?.trim() ??
          header.match(/CN=([^;]+)/i)?.[1]?.trim() ??
          null;
        const partstat = headerUpper.match(/PARTSTAT=([A-Z-]+)/)?.[1] ?? "";
        const rsvp_status =
          partstat === "ACCEPTED"
            ? "accepted"
            : partstat === "TENTATIVE"
              ? "tentative"
              : partstat === "DECLINED"
                ? "declined"
                : "needs_action";
        attendees.push({
          email,
          display_name: cn,
          rsvp_status,
          is_optional: headerUpper.includes("OPT-PARTICIPANT"),
          is_organizer: false,
        });
      }
    }
  }

  if (!startAt) return null;
  const finalEnd =
    endAt && endAt.getTime() > startAt.getTime()
      ? endAt
      : durationMs !== null
        ? new Date(startAt.getTime() + durationMs)
        : new Date(startAt.getTime() + (isAllDay ? 86_400_000 : 45 * 60_000));
  const videoUrl =
    (explicitUrl && extractSafeHttpsVideoUrl(explicitUrl)) ||
    (location && extractSafeHttpsVideoUrl(location)) ||
    extractSafeHttpsVideoUrl(description);

  return {
    uid: uid || `thread-invite-${startAt.getTime()}@hearth.local`,
    title: title || "Calendar Invite",
    startAt,
    endAt: finalEnd,
    isAllDay,
    location,
    videoUrl,
    organizerName,
    organizerEmail,
    description,
    attendees,
    rawIcs: `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${block}\r\nEND:VCALENDAR\r\n`,
  };
}

/** Scans a thread's messages (newest first) for an inline `.ics` `VEVENT` invite. */
export function extractInviteFromMessages(
  messages: readonly Message[],
): ExtractedThreadInvite | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.body_text && /BEGIN:VEVENT/i.test(msg.body_text)) {
      const parsed = parseFirstIcsInvite(msg.body_text);
      if (parsed) return parsed;
    }
    const rawHeader = msg.headers_json?.["x-hearth-ics"] ?? msg.headers_json?.["X-Hearth-ICS"];
    if (typeof rawHeader === "string" && /BEGIN:VEVENT/i.test(rawHeader)) {
      const parsed = parseFirstIcsInvite(rawHeader);
      if (parsed) return parsed;
    }
  }
  return null;
}

/**
 * Finds the next available 45-minute window starting at the next half-hour mark
 * during working hours (09:00–18:00) for Email-to-Timeblock.
 */
export function findNextFreeTimeblockSlot(
  events: readonly CalendarEvent[],
  now: Date = new Date(),
  durationMinutes = 45,
  workStartHour = 9,
  workEndHour = 18,
): { startAt: Date; endAt: Date } {
  const safeStart = Math.max(0, Math.min(22, Math.floor(workStartHour)));
  const safeEnd = Math.max(safeStart + 1, Math.min(23, Math.floor(workEndHour)));
  const candidate = new Date(now.getTime());
  candidate.setSeconds(0, 0);
  const mins = candidate.getMinutes();
  if (mins === 0) {
    candidate.setMinutes(30);
  } else if (mins <= 30) {
    candidate.setMinutes(30);
  } else {
    candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
  }

  for (let attempt = 0; attempt < 96; attempt++) {
    const hr = candidate.getHours();
    if (hr < safeStart) {
      candidate.setHours(safeStart, 0, 0, 0);
    } else if (hr >= safeEnd) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(safeStart, 0, 0, 0);
    }
    const endAt = new Date(candidate.getTime() + durationMinutes * 60_000);
    if (!findConflictingEvent(events, candidate, endAt)) {
      return { startAt: new Date(candidate.getTime()), endAt };
    }
    candidate.setMinutes(candidate.getMinutes() + 30);
  }

  const fallbackStart = new Date(now.getTime() + 30 * 60_000);
  return {
    startAt: fallbackStart,
    endAt: new Date(fallbackStart.getTime() + durationMinutes * 60_000),
  };
}
