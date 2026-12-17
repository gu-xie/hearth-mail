// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import type {
  Calendar,
  CalendarEvent,
  CreateCalendarEventRequest,
  UpdateCalendarEventRequest,
} from "../../../contracts";
import {
  CalendarWorkspace,
  eventOccursOnLocalDay,
  formatSharedSlotsText,
  layoutDayEvents,
  parseNaturalEventInput,
  type CalendarWorkspaceApi,
} from "../index";
import { setPlatformOverrideForTest } from "../../shared/platform";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: vi.fn().mockResolvedValue(undefined),
    toggleMaximize: vi.fn().mockResolvedValue(undefined),
  }),
}));

const SAMPLE_CALENDARS: Calendar[] = [
  {
    id: "cal-work",
    account_id: null,
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Product",
    color_preset: "cobalt",
    is_primary: true,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "cal-personal",
    account_id: null,
    space_id: null,
    provider: "local",
    provider_calendar_id: null,
    name: "Personal",
    color_preset: "emerald",
    is_primary: false,
    is_visible: true,
    is_read_only: false,
    is_local_only: true,
    sync_token: null,
    sort_order: 1,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

function localIso(dayOffset: number, hour: number, minute = 0): string {
  const now = new Date();
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + dayOffset,
    hour,
    minute,
    0,
    0,
  ).toISOString();
}

const SAMPLE_EVENTS: CalendarEvent[] = [
  {
    id: "ev-1",
    calendar_id: "cal-work",
    uid: "ev-1@example.com",
    provider_event_id: null,
    title: "Design Critique",
    description: "Review smoked glass calendar cards",
    location: "Studio B",
    video_url: "https://meet.google.com/abc-defg-hij",
    start_at: localIso(0, 10, 0),
    end_at: localIso(0, 11, 0),
    timezone: "UTC",
    is_all_day: false,
    rrule: null,
    status: "confirmed",
    self_rsvp: "needs_action",
    organizer_email: "maya@example.com",
    organizer_name: "Maya Lin",
    linked_thread_id: "thr-1",
    is_timeblock: false,
    attendees: [
      {
        id: "att-1",
        event_id: "ev-1",
        email: "maya@example.com",
        display_name: "Maya Lin",
        rsvp_status: "accepted",
        is_optional: false,
        is_organizer: true,
      },
    ],
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
  },
  {
    id: "ev-2",
    calendar_id: "cal-personal",
    uid: "ev-2@example.com",
    provider_event_id: null,
    title: "Coffee with Sam",
    description: "",
    location: "Blue Bottle",
    video_url: null,
    start_at: localIso(0, 10, 30),
    end_at: localIso(0, 11, 15),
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
    created_at: "2026-12-17T00:00:00Z",
    updated_at: "2026-12-17T00:00:00Z",
  },
];

function createStubApi(): CalendarWorkspaceApi {
  return {
    createCalendar: vi.fn(async (req) => ({
      ...SAMPLE_CALENDARS[0],
      id: "cal-new",
      name: req.name,
      color_preset: req.color_preset,
      is_primary: false,
    })),
    updateCalendar: vi.fn(async (req) => ({
      ...SAMPLE_CALENDARS[0],
      id: req.id,
      is_visible: req.is_visible ?? true,
    })),
    deleteCalendar: vi.fn(async () => {}),
    createEvent: vi.fn(async (req: CreateCalendarEventRequest): Promise<CalendarEvent> => ({
      id: "ev-created",
      calendar_id: req.calendar_id,
      uid: "ev-created@example.com",
      provider_event_id: null,
      title: req.title,
      description: req.description ?? "",
      location: req.location ?? null,
      video_url: req.video_url ?? null,
      start_at: req.start_at,
      end_at: req.end_at,
      timezone: req.timezone ?? "UTC",
      is_all_day: req.is_all_day ?? false,
      rrule: null,
      status: "confirmed",
      self_rsvp: "accepted",
      organizer_email: null,
      organizer_name: null,
      linked_thread_id: null,
      is_timeblock: false,
      attendees: [],
      created_at: "2026-12-17T00:00:00Z",
      updated_at: "2026-12-17T00:00:00Z",
    })),
    updateEvent: vi.fn(async (req: UpdateCalendarEventRequest): Promise<CalendarEvent> => ({
      ...SAMPLE_EVENTS[0],
      id: req.id,
      self_rsvp: req.self_rsvp ?? SAMPLE_EVENTS[0].self_rsvp,
      title: req.title ?? SAMPLE_EVENTS[0].title,
    })),
    deleteEvent: vi.fn(async () => {}),
    getPrivateNote: vi.fn(async () => ({
      event_id: "ev-1",
      markdown: "Local only note",
      updated_at: "2026-12-17T00:00:00Z",
    })),
    setPrivateNote: vi.fn(async (eventId, markdown) => ({
      event_id: eventId,
      markdown,
      updated_at: "2026-12-17T00:00:00Z",
    })),
    importIcs: vi.fn(async () => []),
    exportIcs: vi.fn(async () => "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"),
    openVideoUrl: vi.fn(async () => {}),
  };
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("calendarState helpers", () => {
  it("parses natural-language event input locally with location, calendar tag, and conflict detection", () => {
    const ref = new Date(2026, 11, 17, 9, 0, 0);
    const parsed = parseNaturalEventInput(
      "Lunch with Maya tomorrow 12:30-1:30pm @ Blue Bottle /personal",
      ref,
      SAMPLE_CALENDARS,
      [],
    );
    expect(parsed.title).toBe("Lunch with Maya");
    expect(parsed.location).toBe("Blue Bottle");
    expect(parsed.calendarId).toBe("cal-personal");
    expect(parsed.startAt.getDate()).toBe(18);
    expect(parsed.startAt.getHours()).toBe(12);
    expect(parsed.startAt.getMinutes()).toBe(30);
    expect(parsed.endAt.getHours()).toBe(13);
    expect(parsed.endAt.getMinutes()).toBe(30);
    expect(parsed.hasConflict).toBe(false);
  });

  it("assigns side-by-side columns for overlapping day events", () => {
    const positioned = layoutDayEvents(SAMPLE_EVENTS);
    expect(positioned).toHaveLength(2);
    expect(positioned[0].colCount).toBe(2);
    expect(positioned[1].colCount).toBe(2);
    expect(positioned[0].colIndex).not.toBe(positioned[1].colIndex);
  });

  it("formats Share Times slots cleanly with timezone label", () => {
    const txt = formatSharedSlotsText(
      [
        {
          id: "s1",
          startIso: new Date(2026, 11, 17, 14, 0, 0).toISOString(),
          endIso: new Date(2026, 11, 17, 15, 0, 0).toISOString(),
        },
      ],
      "CT",
    );
    expect(txt).toContain("Here are a few times that work for me (CT):");
    expect(txt).toContain("2 PM – 3 PM");
  });

  it("matches UTC all-day ICS events across multi-day spans without shifting west of UTC", () => {
    const allDay: CalendarEvent = {
      ...SAMPLE_EVENTS[1],
      id: "ev-allday",
      is_all_day: true,
      start_at: "2026-12-17T00:00:00Z",
      end_at: "2026-12-19T00:00:00Z",
    };
    expect(eventOccursOnLocalDay(allDay, new Date(2026, 11, 16))).toBe(false);
    expect(eventOccursOnLocalDay(allDay, new Date(2026, 11, 17))).toBe(true);
    expect(eventOccursOnLocalDay(allDay, new Date(2026, 11, 18))).toBe(true);
    expect(eventOccursOnLocalDay(allDay, new Date(2026, 11, 19))).toBe(false);
  });
});

describe("CalendarWorkspace UI", () => {
  it("renders views, inspector private notes, explicit RSVP confirmation, and local Quick Add", async () => {
    const api = createStubApi();
    const onSwitchToMail = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={SAMPLE_EVENTS}
          theme="dark"
          api={api}
          onSwitchToMail={onSwitchToMail}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    expect(container.querySelector('[data-testid="calendar-workspace"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-event-ev-1"]')).toBeTruthy();

    // Private notes stay strictly local
    const notes = container.querySelector(
      'textarea[aria-label="Private local-only notes"]',
    ) as HTMLTextAreaElement;
    expect(notes.value).toBe("Local only note");

    // RSVP requires explicit confirmation (Hard Rule #1)
    const yesBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Yes",
    )!;
    await act(async () => {
      yesBtn.click();
    });
    expect(api.updateEvent).not.toHaveBeenCalled();

    const confirmBtn = container.querySelector(
      '[data-testid="cal-confirm-rsvp-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });
    expect(api.updateEvent).toHaveBeenCalledWith({
      id: "ev-1",
      self_rsvp: "accepted",
    });

    // Switch between Month and Agenda views
    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-month"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-month-view"]')).toBeTruthy();
    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-agenda"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-agenda-view"]')).toBeTruthy();

    // Open Natural-Language Quick Add and submit
    await act(async () => {
      (
        container!.querySelector('[data-testid="calendar-new-event-btn"]') as HTMLButtonElement
      ).click();
    });
    const input = container.querySelector(".cal-quickadd-input") as HTMLInputElement;
    expect(input).toBeTruthy();
    await act(async () => {
      setNativeInputValue(input, "Design sync tomorrow 3-4pm @ Studio A /personal");
    });
    await act(async () => {
      (
        container!.querySelector('[data-testid="cal-quickadd-submit"]') as HTMLButtonElement
      ).click();
    });
    expect(api.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_id: "cal-personal",
        title: "Design sync",
        location: "Studio A",
      }),
    );

    // Switch back to Mail via mode switcher
    await act(async () => {
      (container!.querySelector('[data-testid="mode-switch-mail"]') as HTMLButtonElement).click();
    });
    expect(onSwitchToMail).toHaveBeenCalledTimes(1);
  });

  it("supports Windows PC privacy copy, G I chord back to Mail, and Ctrl+, Settings shortcut", async () => {
    setPlatformOverrideForTest("windows");
    try {
      const api = createStubApi();
      const onSwitchToMail = vi.fn();
      const onOpenSettings = vi.fn();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          <CalendarWorkspace
            calendars={SAMPLE_CALENDARS}
            events={SAMPLE_EVENTS}
            theme="dark"
            api={api}
            onSwitchToMail={onSwitchToMail}
            onOpenSettings={onOpenSettings}
            onToggleTheme={vi.fn()}
            showWindowControls={false}
          />,
        );
      });

      expect(container.textContent).toContain("Stays on this PC");
      expect(container.textContent).not.toContain("Stays on this Mac");

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true }));
      });
      expect(onOpenSettings).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "g", bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "i", bubbles: true }));
      });
      expect(onSwitchToMail).toHaveBeenCalledTimes(1);
    } finally {
      setPlatformOverrideForTest(null);
    }
  });
});
