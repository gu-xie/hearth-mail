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

  it("hides duplicate inspector toggle while inspector is open and renders abbreviated period heading", async () => {
    const api = createStubApi();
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
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="Toggle event inspector"]')).toBeNull();
    expect(container.querySelector(".cal-period-full")?.textContent?.trim()).toBeTruthy();
    expect(container.querySelector(".cal-period-short")?.textContent?.trim()).toBeTruthy();

    await act(async () => {
      (container!.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    const toggleBtn = container.querySelector(
      'button[aria-label="Toggle event inspector"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();

    await act(async () => {
      toggleBtn.click();
    });
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeTruthy();
    expect(container.querySelector('button[aria-label="Toggle event inspector"]')).toBeNull();
  });

  it("navigates periods on horizontal trackpad wheel with inertia gating and ignores pinch-zoom", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 17, 10, 0, 0));
      const api = createStubApi();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          <CalendarWorkspace
            calendars={SAMPLE_CALENDARS}
            events={[]}
            theme="dark"
            api={api}
            onSwitchToMail={vi.fn()}
            onOpenSettings={vi.fn()}
            onToggleTheme={vi.fn()}
            showWindowControls={false}
          />,
        );
      });

      // Switch to Day view so stepping by 1 changes the single day header number
      await act(async () => {
        (container!.querySelector('[data-testid="cal-view-day"]') as HTMLButtonElement).click();
      });
      const getVisibleDayNum = () =>
        container!.querySelector(".cal-day-num")?.textContent?.trim();
      expect(getVisibleDayNum()).toBe("17");

      const stage = container.querySelector(".cal-stage") as HTMLElement;

      // Vertical scroll & ctrlKey pinch-zoom are ignored
      await act(async () => {
        stage.dispatchEvent(new WheelEvent("wheel", { deltaX: 10, deltaY: 90, bubbles: true }));
        stage.dispatchEvent(
          new WheelEvent("wheel", { deltaX: 120, deltaY: 0, ctrlKey: true, bubbles: true }),
        );
      });
      expect(getVisibleDayNum()).toBe("17");

      // Single horizontal swipe right advances 1 day (17 -> 18)
      await act(async () => {
        vi.advanceTimersByTime(500);
        stage.dispatchEvent(new WheelEvent("wheel", { deltaX: 60, deltaY: 2, bubbles: true }));
      });
      expect(getVisibleDayNum()).toBe("18");

      // Decaying macOS momentum tail over >500ms must not advance again
      await act(async () => {
        let delta = 55;
        for (let i = 0; i < 35; i++) {
          vi.advanceTimersByTime(16);
          delta = Math.max(1, delta * 0.9);
          stage.dispatchEvent(new WheelEvent("wheel", { deltaX: delta, deltaY: 0, bubbles: true }));
        }
      });
      expect(getVisibleDayNum()).toBe("18");

      // After a gesture pause (>180ms), reverse swipe steps back (18 -> 17)
      await act(async () => {
        vi.advanceTimersByTime(250);
        stage.dispatchEvent(new WheelEvent("wheel", { deltaX: -30, deltaY: 0, bubbles: true }));
        vi.advanceTimersByTime(16);
        stage.dispatchEvent(new WheelEvent("wheel", { deltaX: -30, deltaY: 0, bubbles: true }));
      });
      expect(getVisibleDayNum()).toBe("17");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deploys a new event block and focuses the inspector title input when clicking a calendar slot", async () => {
    const api = createStubApi();
    const onEventsChanged = vi.fn();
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
          onEventsChanged={onEventsChanged}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    // Switch to Day view and close inspector first
    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-day"]') as HTMLButtonElement).click();
      (container!.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();

    // Click an empty hour slot
    const slots = container.querySelectorAll(".cal-hour-slot");
    expect(slots.length).toBeGreaterThan(2);
    await act(async () => {
      (slots[2] as HTMLElement).click();
    });

    expect(api.createEvent).toHaveBeenCalledTimes(1);
    const req = (api.createEvent as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as CreateCalendarEventRequest;
    expect(req.calendar_id).toBe("cal-work");
    expect(req.title).toBe("New Event");
    expect(new Date(req.end_at).getTime() - new Date(req.start_at).getTime()).toBe(60 * 60_000);
    expect(container.querySelector('[data-testid="cal-quickadd-modal"]')).toBeNull();
    expect(onEventsChanged).toHaveBeenCalled();

    // New block is rendered immediately and inspector opens with focused title input
    expect(container.querySelector('[data-testid="cal-event-ev-created"]')).toBeTruthy();
    const titleInput = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
    expect(titleInput).toBeTruthy();
    expect(titleInput.value).toBe("New Event");
    expect(document.activeElement).toBe(titleInput);

    // Share times mode still paints a slot without calling createEvent
    await act(async () => {
      (container!.querySelector('[data-testid="cal-share-times-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (slots[3] as HTMLElement).click();
    });
    expect(api.createEvent).toHaveBeenCalledTimes(1);
  });
});
