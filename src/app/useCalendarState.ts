import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hearthApi,
  type Calendar,
  type CalendarEvent,
  type PrivateEventNote,
  type StorageStatus,
} from "../contracts";
import {
  BROWSER_DEMO_CALENDARS,
  createBrowserDemoCalendarEvents,
} from "../demoFallback";
import { findUpNextEvent, type CalendarWorkspaceApi } from "../ui/calendar";

export function useCalendarState({
  tauri,
  showDemoData,
  storageStatus,
}: {
  tauri: boolean;
  showDemoData: boolean;
  storageStatus: StorageStatus;
}) {
  const [calendars, setCalendars] = useState<Calendar[]>(() =>
    tauri ? [] : BROWSER_DEMO_CALENDARS,
  );
  const [events, setEvents] = useState<CalendarEvent[]>(() =>
    tauri ? [] : createBrowserDemoCalendarEvents(),
  );
  const [demoCalendars, setDemoCalendars] = useState<Calendar[]>(
    () => BROWSER_DEMO_CALENDARS,
  );
  const [demoEvents, setDemoEvents] = useState<CalendarEvent[]>(() =>
    createBrowserDemoCalendarEvents(),
  );
  const demoNotesRef = useRef(new Map<string, PrivateEventNote>());
  const demoSeqRef = useRef(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const refreshCalendars = useCallback(async () => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    try {
      const list = await hearthApi.listCalendars();
      if (Array.isArray(list)) setCalendars(list);
    } catch {
      // Non-fatal while storage initializes.
    }
  }, [tauri, showDemoData, storageStatus.status]);

  const refreshEvents = useCallback(async () => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    try {
      const list = await hearthApi.listCalendarEvents({ include_hidden: true });
      if (Array.isArray(list)) setEvents(list);
    } catch {
      // Non-fatal while storage initializes.
    }
  }, [tauri, showDemoData, storageStatus.status]);

  useEffect(() => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    void refreshCalendars();
    void refreshEvents();
  }, [tauri, showDemoData, storageStatus.status, refreshCalendars, refreshEvents]);

  const demoApi: CalendarWorkspaceApi = useMemo<CalendarWorkspaceApi>(
    () => ({
      createCalendar: async (req) => {
        const now = new Date().toISOString();
        const created: Calendar = {
          id: `cal-demo-${++demoSeqRef.current}`,
          account_id: req.account_id ?? null,
          space_id: req.space_id ?? null,
          provider: "local",
          provider_calendar_id: null,
          name: req.name.trim(),
          color_preset: req.color_preset,
          is_primary: false,
          is_visible: true,
          is_read_only: false,
          is_local_only: req.is_local_only ?? true,
          sync_token: null,
          sort_order: demoCalendars.length,
          created_at: now,
          updated_at: now,
        };
        setDemoCalendars((prev) => [...prev, created]);
        return created;
      },
      updateCalendar: async (req) => {
        let updated: Calendar | null = null;
        setDemoCalendars((prev) =>
          prev.map((c) => {
            if (c.id !== req.id) return c;
            updated = {
              ...c,
              name: req.name ?? c.name,
              color_preset: req.color_preset ?? c.color_preset,
              space_id: req.space_id !== undefined ? req.space_id : c.space_id,
              is_visible: req.is_visible !== undefined ? req.is_visible : c.is_visible,
              updated_at: new Date().toISOString(),
            };
            return updated;
          }),
        );
        return updated ?? demoCalendars[0];
      },
      deleteCalendar: async (calendarId) => {
        setDemoCalendars((prev) => prev.filter((c) => c.id !== calendarId));
        setDemoEvents((prev) => prev.filter((e) => e.calendar_id !== calendarId));
      },
      createEvent: async (req) => {
        const now = new Date().toISOString();
        const id = `cal-ev-demo-${++demoSeqRef.current}`;
        const created: CalendarEvent = {
          id,
          calendar_id: req.calendar_id,
          uid: req.uid ?? `${id}@example.com`,
          provider_event_id: null,
          title: req.title.trim(),
          description: req.description ?? "",
          location: req.location ?? null,
          video_url: req.video_url ?? null,
          start_at: req.start_at,
          end_at: req.end_at,
          timezone: req.timezone ?? "UTC",
          is_all_day: req.is_all_day ?? false,
          rrule: req.rrule ?? null,
          status: req.status ?? "confirmed",
          self_rsvp: req.self_rsvp ?? "accepted",
          organizer_email: req.organizer_email ?? null,
          organizer_name: req.organizer_name ?? null,
          linked_thread_id: req.linked_thread_id ?? null,
          is_timeblock: req.is_timeblock ?? false,
          attendees: req.attendees ?? [],
          created_at: now,
          updated_at: now,
        };
        setDemoEvents((prev) => [...prev, created]);
        return created;
      },
      updateEvent: async (req) => {
        let updated: CalendarEvent | null = null;
        setDemoEvents((prev) =>
          prev.map((e) => {
            if (e.id !== req.id) return e;
            updated = {
              ...e,
              calendar_id: req.calendar_id ?? e.calendar_id,
              title: req.title ?? e.title,
              description: req.description ?? e.description,
              location: req.location !== undefined ? req.location : e.location,
              video_url: req.video_url !== undefined ? req.video_url : e.video_url,
              start_at: req.start_at ?? e.start_at,
              end_at: req.end_at ?? e.end_at,
              timezone: req.timezone ?? e.timezone,
              is_all_day: req.is_all_day ?? e.is_all_day,
              rrule: req.rrule !== undefined ? req.rrule : e.rrule,
              status: req.status ?? e.status,
              self_rsvp: req.self_rsvp ?? e.self_rsvp,
              linked_thread_id:
                req.linked_thread_id !== undefined
                  ? req.linked_thread_id
                  : e.linked_thread_id,
              is_timeblock: req.is_timeblock ?? e.is_timeblock,
              attendees: req.attendees ?? e.attendees,
              updated_at: new Date().toISOString(),
            };
            return updated;
          }),
        );
        return updated ?? demoEvents[0];
      },
      deleteEvent: async (eventId) => {
        setDemoEvents((prev) => prev.filter((e) => e.id !== eventId));
      },
      getPrivateNote: async (eventId) => demoNotesRef.current.get(eventId) ?? null,
      setPrivateNote: async (eventId, markdown) => {
        const note: PrivateEventNote = {
          event_id: eventId,
          markdown,
          updated_at: new Date().toISOString(),
        };
        demoNotesRef.current.set(eventId, note);
        return note;
      },
      importIcs: async (calendarId, icsContent) => {
        const summary = icsContent.match(/SUMMARY:(.+)/i)?.[1]?.trim() || "Imported Event";
        const now = new Date();
        const nowIso = now.toISOString();
        const id = `cal-ev-demo-${++demoSeqRef.current}`;
        const created: CalendarEvent = {
          id,
          calendar_id: calendarId,
          uid: `${id}@example.com`,
          provider_event_id: null,
          title: summary,
          description: "",
          location: null,
          video_url: null,
          start_at: nowIso,
          end_at: new Date(now.getTime() + 45 * 60_000).toISOString(),
          timezone: "UTC",
          is_all_day: false,
          rrule: null,
          status: "confirmed",
          self_rsvp: "accepted",
          organizer_email: null,
          organizer_name: null,
          linked_thread_id: null,
          is_timeblock: false,
          attendees: [],
          created_at: nowIso,
          updated_at: nowIso,
        };
        setDemoEvents((prev) => [...prev, created]);
        return [created];
      },
      exportIcs: async () =>
        "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Hearth Mail//Hearth Calendar//EN\r\nEND:VCALENDAR\r\n",
      openVideoUrl: async (url) => {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== "https:") return;
          window.open(parsed.toString(), "_blank", "noopener,noreferrer");
        } catch {
          // Reject malformed URLs
        }
      },
    }),
    [demoCalendars, demoEvents],
  );

  const tauriApi = useMemo<CalendarWorkspaceApi>(
    () => ({
      createCalendar: (req) => hearthApi.createCalendar(req),
      updateCalendar: (req) => hearthApi.updateCalendar(req),
      deleteCalendar: (calendarId) => hearthApi.deleteCalendar(calendarId),
      createEvent: (req) => hearthApi.createCalendarEvent(req),
      updateEvent: (req) => hearthApi.updateCalendarEvent(req),
      deleteEvent: (eventId) => hearthApi.deleteCalendarEvent(eventId),
      getPrivateNote: (eventId) => hearthApi.getPrivateEventNote(eventId),
      setPrivateNote: (eventId, markdown) =>
        hearthApi.setPrivateEventNote(eventId, markdown),
      importIcs: async (calendarId, icsContent) => {
        const res = await hearthApi.importIcsEvents({
          calendar_id: calendarId,
          ics_content: icsContent,
        });
        return res.imported;
      },
      exportIcs: (calendarId) => hearthApi.exportCalendarIcs(calendarId),
      openVideoUrl: async (url) => {
        try {
          const parsed = new URL(url);
          if (parsed.protocol !== "https:") return;
          await hearthApi.openEmailLink(parsed.toString());
        } catch {
          // Reject malformed or non-HTTPS URLs
        }
      },
    }),
    [],
  );

  const shownCalendars = showDemoData ? demoCalendars : calendars;
  const shownEvents = showDemoData ? demoEvents : events;
  const upNext = useMemo(
    () => findUpNextEvent(shownEvents, nowMs),
    [shownEvents, nowMs],
  );
  const calendarUpNextLabel = upNext
    ? upNext.isLive
      ? "now"
      : `${upNext.minutesUntil}m`
    : null;

  return {
    calendars: shownCalendars,
    events: shownEvents,
    calendarApi: showDemoData ? demoApi : tauriApi,
    calendarUpNextLabel,
    refreshCalendars,
    refreshEvents,
  };
}
