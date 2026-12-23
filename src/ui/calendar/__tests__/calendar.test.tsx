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
  expandEventsForRange,
  formatSharedSlotsText,
  layoutDayEvents,
  parseNaturalEventInput,
  resolveDefaultCalendar,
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
    provider: "google",
    provider_calendar_id: "product@example.com",
    name: "Product",
    color_preset: "cobalt",
    is_primary: true,
    is_visible: true,
    is_read_only: false,
    is_local_only: false,
    sync_token: null,
    sort_order: 0,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "cal-personal",
    account_id: null,
    space_id: null,
    provider: "caldav",
    provider_calendar_id: "https://cal.example.com/personal/",
    name: "Personal",
    color_preset: "emerald",
    is_primary: false,
    is_visible: true,
    is_read_only: false,
    is_local_only: false,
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
  localStorage.removeItem("hearth.calendar.hourHeight");
  localStorage.removeItem("hearth-pane-layout:main");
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

  it("expands weekly BYDAY recurring events preserving DST wall-clock time and suppressing moved exceptions", () => {
    // Master starts Mon Oct 5, 2026 at 15:15 America/Los_Angeles (PDT, UTC-7 = 22:15Z)
    const master: CalendarEvent = {
      ...SAMPLE_EVENTS[1],
      id: "ev-rec-1",
      provider_event_id: "gcal-series-1",
      uid: "gcal-series-1@example.com",
      title: "Weekday Sync",
      start_at: "2026-10-05T22:15:00Z",
      end_at: "2026-10-05T22:45:00Z",
      timezone: "America/Los_Angeles",
      rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR",
    };
    // Modified Wed Dec 16, 2026 exception moved 30 min later (PST, UTC-8 -> orig 23:15Z)
    const exception: CalendarEvent = {
      ...SAMPLE_EVENTS[1],
      id: "ev-rec-exc-wed",
      provider_event_id: "gcal-series-1_20261216T231500Z",
      uid: "gcal-series-1@example.com",
      title: "Weekday Sync (Shifted)",
      start_at: "2026-12-16T23:45:00Z",
      end_at: "2026-12-17T00:15:00Z",
      timezone: "America/Los_Angeles",
      rrule: null,
    };

    const expanded = expandEventsForRange(
      [master, exception],
      new Date(Date.UTC(2026, 11, 14, 0, 0, 0)),
      new Date(Date.UTC(2026, 11, 20, 23, 59, 59)),
    );
    const seriesOccs = expanded.filter((e) => e.uid === "gcal-series-1@example.com");
    // Mon, Tue, Thu, Fri from master + Wed from moved exception = 5 total (no duplicate Wed)
    expect(seriesOccs).toHaveLength(5);
    const mon = seriesOccs.find((e) => e.start_at.startsWith("2026-12-14"));
    // In winter PST (UTC-8), 15:15 America/Los_Angeles is 23:15Z (not 22:15Z)
    expect(mon?.start_at).toBe("2026-12-14T23:15:00.000Z");
    const wedOccs = seriesOccs.filter((e) => e.start_at.startsWith("2026-12-16"));
    expect(wedOccs).toHaveLength(1);
    expect(wedOccs[0].id).toBe("ev-rec-exc-wed");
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
    const ev1 = container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLElement;
    expect(ev1).toBeTruthy();

    // Floating inspector starts closed and opens when clicking an event
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    await act(async () => {
      ev1.click();
    });
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeTruthy();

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
            initialFocusEventId="ev-1"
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

  it("renders floating inspector popup inside calendar stage without shifting and keeps accessible heading", async () => {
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

    const stage = container.querySelector(".cal-stage") as HTMLElement;
    expect(stage.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    const toggleBtn = container.querySelector(
      'button[aria-label="Toggle event inspector"]',
    ) as HTMLButtonElement;
    expect(toggleBtn).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");

    const heading = container.querySelector(".cal-period-heading") as HTMLHeadingElement;
    expect(heading.getAttribute("aria-label")?.trim()).toBeTruthy();
    expect(container.querySelector(".cal-period-full")?.textContent?.trim()).toBe(
      heading.getAttribute("aria-label"),
    );
    expect(container.querySelector(".cal-period-short")?.textContent?.trim()).toBeTruthy();

    await act(async () => {
      toggleBtn.click();
    });
    expect(stage.querySelector('[data-testid="cal-inspector"]')).toBeTruthy();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("true");

    // Pressing Escape closes the floating popup
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(stage.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    expect(toggleBtn.getAttribute("aria-pressed")).toBe("false");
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

      // Line-mode horizontal tilt wheel (deltaMode === 1, e.g. Windows mouse) steps forward (17 -> 18)
      await act(async () => {
        vi.advanceTimersByTime(250);
        stage.dispatchEvent(
          new WheelEvent("wheel", { deltaX: 2, deltaY: 0, deltaMode: 1, bubbles: true }),
        );
      });
      expect(getVisibleDayNum()).toBe("18");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deploys a discardable local draft on slot click (removed on Escape or click-outside) and saves on Enter/Save", async () => {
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

    // Switch to Day view (inspector starts closed)
    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-day"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();

    // 1. Click an empty hour slot -> creates a local draft WITHOUT calling api.createEvent
    const slots = container.querySelectorAll(".cal-hour-slot");
    expect(slots.length).toBeGreaterThan(2);
    await act(async () => {
      (slots[2] as HTMLElement).click();
    });
    expect(api.createEvent).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="cal-quickadd-modal"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')).toBeTruthy();
    const titleInput = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
    expect(titleInput).toBeTruthy();
    expect(titleInput.placeholder).toBe("New Event");
    expect(document.activeElement).toBe(titleInput);

    // 2. Pressing Escape discards the unsaved draft cleanly
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    expect(api.createEvent).not.toHaveBeenCalled();

    // 3. Clicking outside the inspector discards an unsaved draft even if typed into
    await act(async () => {
      (slots[2] as HTMLElement).click();
    });
    const titleInput2 = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(titleInput2, "Abandoned Draft");
    });
    expect(
      container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')?.textContent,
    ).toContain("Abandoned Draft");
    const topbar = container.querySelector(".cal-topbar") as HTMLElement;
    await act(async () => {
      topbar.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();
    expect(api.createEvent).not.toHaveBeenCalled();

    // 4. Typing a title and clicking Save commits the event via api.createEvent
    await act(async () => {
      (slots[2] as HTMLElement).click();
    });
    const titleInput3 = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(titleInput3, "Confirmed Sync");
    });
    await act(async () => {
      (container!.querySelector('[data-testid="cal-draft-save-btn"]') as HTMLButtonElement).click();
    });
    expect(api.createEvent).toHaveBeenCalledTimes(1);
    const req = (api.createEvent as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as CreateCalendarEventRequest;
    expect(req.calendar_id).toBe("cal-work");
    expect(req.title).toBe("Confirmed Sync");
    expect(new Date(req.end_at).getTime() - new Date(req.start_at).getTime()).toBe(60 * 60_000);
    expect(onEventsChanged).toHaveBeenCalled();
    expect(container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-event-ev-created"]')).toBeTruthy();

    // Renaming and clicking Undo reverts the pending event title immediately
    const savedTitleInput = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
    await act(async () => {
      setNativeInputValue(savedTitleInput, "Design Sync");
    });
    await act(async () => {
      savedTitleInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="cal-event-ev-created"]')?.textContent,
    ).toContain("Design Sync");
    const undoBtn = Array.from(
      container.querySelectorAll('[data-testid="cal-toast"] button'),
    ).find((b) => b.textContent?.includes("Undo")) as HTMLButtonElement | undefined;
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    expect(
      container.querySelector('[data-testid="cal-event-ev-created"]')?.textContent,
    ).toContain("Confirmed Sync");

    // Share times mode still paints a slot without calling createEvent
    await act(async () => {
      (container!.querySelector('[data-testid="cal-share-times-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (slots[3] as HTMLElement).click();
    });
    expect(api.createEvent).toHaveBeenCalledTimes(1);
  });

  it("pops out a timed event on drag, snaps to 15-min slots on drop, and cancels cleanly on Escape", async () => {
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

    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-day"]') as HTMLButtonElement).click();
    });

    const cols = container.querySelector(".cal-day-columns") as HTMLElement;
    vi.spyOn(cols, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 600,
      height: 800,
      right: 600,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    const evBtn = container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLButtonElement;
    expect(evBtn).toBeTruthy();

    // Drag down and cancel with Escape -> no updateEvent call
    await act(async () => {
      evBtn.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 100, clientY: 152, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-drag-preview"]')).toBeTruthy();
    expect(evBtn.className).toContain("is-drag-origin");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-drag-preview"]')).toBeNull();
    expect(api.updateEvent).not.toHaveBeenCalled();

    // Drag down 1 hour (default hourHeightPx = 54) and drop -> calls updateEvent shifted +1h
    const origStartMs = new Date(SAMPLE_EVENTS[0].start_at).getTime();
    const origEndMs = new Date(SAMPLE_EVENTS[0].end_at).getTime();
    await act(async () => {
      evBtn.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 100, clientY: 154, bubbles: true }),
      );
      window.dispatchEvent(
        new MouseEvent("pointerup", { clientX: 100, clientY: 154, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-drag-preview"]')).toBeNull();
    expect(api.updateEvent).toHaveBeenCalledWith({
      id: "ev-1",
      start_at: new Date(origStartMs + 60 * 60_000).toISOString(),
      end_at: new Date(origEndMs + 60 * 60_000).toISOString(),
    });

    // Re-rendering with Rust-formatted ISO strings (without .000) prunes optimisticMoves cleanly
    const stripMs = (iso: string) => iso.replace(/\.000Z$/, "Z");
    const movedStart = stripMs(new Date(origStartMs + 60 * 60_000).toISOString());
    const movedEnd = stripMs(new Date(origEndMs + 60 * 60_000).toISOString());
    const laterStart = stripMs(new Date(origStartMs + 120 * 60_000).toISOString());
    const laterEnd = stripMs(new Date(origEndMs + 120 * 60_000).toISOString());
    const renderEvents = async (evs: CalendarEvent[]) => {
      await act(async () => {
        root?.render(
          <CalendarWorkspace
            calendars={SAMPLE_CALENDARS}
            events={evs}
            theme="dark"
            api={api}
            onSwitchToMail={vi.fn()}
            onOpenSettings={vi.fn()}
            onToggleTheme={vi.fn()}
            showWindowControls={false}
          />,
        );
      });
    };
    await renderEvents([
      { ...SAMPLE_EVENTS[0], start_at: movedStart, end_at: movedEnd },
      SAMPLE_EVENTS[1],
    ]);
    await renderEvents([
      { ...SAMPLE_EVENTS[0], start_at: laterStart, end_at: laterEnd },
      SAMPLE_EVENTS[1],
    ]);
    const shiftedEl = container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLElement;
    const expectedLaterTop = (new Date(laterStart).getHours() - 7) * 54;
    expect(shiftedEl.style.top).toBe(`${expectedLaterTop}px`);

    // Pressing Escape while dragging an active draft cancels the drag WITHOUT discarding the draft
    const slots = container.querySelectorAll(".cal-hour-slot");
    await act(async () => {
      (slots[6] as HTMLElement).click();
    });
    const draftEl = container.querySelector(
      '[data-testid="cal-event-__hearth_draft_event__"]',
    ) as HTMLButtonElement;
    expect(draftEl).toBeTruthy();
    await act(async () => {
      draftEl.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 100, clientY: 200, bubbles: true }),
      );
      window.dispatchEvent(
        new MouseEvent("pointermove", { clientX: 100, clientY: 254, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-drag-preview"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-drag-preview"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-event-__hearth_draft_event__"]')).toBeTruthy();
  });

  it("refuses to create a slot event on a hidden calendar when all visible calendars are read-only", async () => {
    const api = createStubApi();
    const mixedCalendars: Calendar[] = [
      { ...SAMPLE_CALENDARS[0], is_visible: true, is_read_only: true },
      { ...SAMPLE_CALENDARS[1], is_visible: false, is_read_only: false },
    ];
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={mixedCalendars}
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

    await act(async () => {
      (container!.querySelector('[data-testid="cal-view-day"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container!.querySelector(".cal-hour-slot") as HTMLElement).click();
    });
    expect(api.createEvent).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="cal-toast"]')?.textContent).toContain(
      "No visible writable calendar available.",
    );
  });

  it("starts Time Zones and Calendars collapsed, omits sidebar ICS buttons, and persists timezone toggles", async () => {
    const api = createStubApi();
    const onSecondaryTimezonesChange = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[]}
          calendarConfig={{
            default_view: "week",
            week_starts_on: "monday",
            work_day_start_hour: 9,
            work_day_end_hour: 18,
            secondary_timezones: ["pt"],
            caldav_accounts: [],
          }}
          onSecondaryTimezonesChange={onSecondaryTimezonesChange}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    // No Import/Export buttons in the sidebar
    expect(container.querySelector(".cal-sidebar-ics-row")).toBeNull();
    expect(container.textContent).not.toContain("Import .ics");

    // Both sections start collapsed
    const tzToggle = container.querySelector('[data-testid="cal-timezones-toggle"]') as HTMLButtonElement;
    const calToggle = container.querySelector('[data-testid="cal-calendars-toggle"]') as HTMLButtonElement;
    expect(tzToggle.getAttribute("aria-expanded")).toBe("false");
    expect(calToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="cal-sidebar-tz-pt"]')).toBeNull();
    expect(container.querySelector('[data-testid="calendar-toggle-cal-work"]')).toBeNull();

    // Expand Time Zones and uncheck PT -> emits []
    await act(async () => {
      tzToggle.click();
    });
    expect(tzToggle.getAttribute("aria-expanded")).toBe("true");
    const ptBtn = container.querySelector('[data-testid="cal-sidebar-tz-pt"]') as HTMLButtonElement;
    expect(ptBtn).toBeTruthy();
    await act(async () => {
      ptBtn.click();
    });
    expect(onSecondaryTimezonesChange).toHaveBeenCalledWith([]);

    // No '+' local calendar creator button; expanding Calendars lists synced calendars
    expect(container.querySelector('button[aria-label="New calendar"]')).toBeNull();
    await act(async () => {
      calToggle.click();
    });
    expect(calToggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[data-testid="calendar-toggle-cal-work"]')).toBeTruthy();
    expect(container.querySelector(".cal-inline-create")).toBeNull();
  });

  it("defaults popup to Coming Up instead of oldest event, shows Today/Needs RSVP/Next 14 Days, and navigates on click", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(2026, 11, 17, 9, 0, 0));
      const api = createStubApi();
      const oldEvent: CalendarEvent = {
        ...SAMPLE_EVENTS[1],
        id: "ev-old-2021",
        title: "Ancient Event",
        start_at: "2021-03-01T00:00:00Z",
        end_at: "2021-03-02T00:00:00Z",
        is_all_day: true,
        rrule: null,
      };
      const todayEvent: CalendarEvent = {
        ...SAMPLE_EVENTS[0],
        id: "ev-today",
        title: "Morning Sync",
        start_at: new Date(2026, 11, 17, 11, 0, 0).toISOString(),
        end_at: new Date(2026, 11, 17, 11, 30, 0).toISOString(),
        self_rsvp: "needs_action",
      };
      const futureEvent: CalendarEvent = {
        ...SAMPLE_EVENTS[1],
        id: "ev-next-week",
        title: "Team Offsite",
        start_at: new Date(2026, 11, 22, 14, 0, 0).toISOString(),
        end_at: new Date(2026, 11, 22, 15, 0, 0).toISOString(),
      };

      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);

      await act(async () => {
        root?.render(
          <CalendarWorkspace
            calendars={SAMPLE_CALENDARS}
            events={[oldEvent, todayEvent, futureEvent]}
            theme="dark"
            api={api}
            onSwitchToMail={vi.fn()}
            onOpenSettings={vi.fn()}
            onToggleTheme={vi.fn()}
            showWindowControls={false}
          />,
        );
      });

      // Starts closed; toggling opens Coming Up (not Ancient Event)
      expect(container.querySelector('[data-testid="cal-inspector"]')).toBeNull();
      await act(async () => {
        (
          container!.querySelector('button[aria-label="Toggle event inspector"]') as HTMLButtonElement
        ).click();
      });
      const comingUpView = container.querySelector('[data-testid="cal-coming-up-view"]');
      expect(comingUpView).toBeTruthy();
      expect(comingUpView?.textContent).toContain("Today");
      expect(comingUpView?.textContent).toContain("Needs RSVP");
      expect(comingUpView?.textContent).toContain("Next 14 Days");
      expect(comingUpView?.textContent).toContain("Morning Sync");
      expect(comingUpView?.textContent).toContain("Team Offsite");
      expect(comingUpView?.textContent).not.toContain("Ancient Event");

      // Clicking a Coming Up item opens its details; Back returns to Coming Up
      await act(async () => {
        (
          container!.querySelector('[data-testid="cal-coming-up-item-ev-next-week"]') as HTMLButtonElement
        ).click();
      });
      const titleInput = container.querySelector(".cal-insp-title-input") as HTMLInputElement;
      expect(titleInput.value).toBe("Team Offsite");

      await act(async () => {
        (
          container!.querySelector('button[aria-label="Back to Coming Up"]') as HTMLButtonElement
        ).click();
      });
      expect(container.querySelector('[data-testid="cal-coming-up-view"]')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens right-click context menu on calendar events with Open, Join, Email, Duplicate, and Delete actions", async () => {
    const api = createStubApi();
    const onEmailAttendees = vi.fn();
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
          onEmailAttendees={onEmailAttendees}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    const ev1 = container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLElement;
    await act(async () => {
      ev1.dispatchEvent(
        new MouseEvent("contextmenu", { clientX: 200, clientY: 200, bubbles: true, cancelable: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-open"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-join"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-email"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-duplicate"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-delete"]')).toBeTruthy();

    // Join video call
    await act(async () => {
      (container!.querySelector('[data-testid="cal-ctx-join"]') as HTMLButtonElement).click();
    });
    expect(api.openVideoUrl).toHaveBeenCalledWith("https://meet.google.com/abc-defg-hij");
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeNull();

    // Re-open and Email attendees
    const openCtx = async (el: HTMLElement) => {
      await act(async () => {
        el.dispatchEvent(
          new MouseEvent("contextmenu", { clientX: 200, clientY: 200, bubbles: true, cancelable: true }),
        );
      });
    };
    await openCtx(ev1);
    await act(async () => {
      (container!.querySelector('[data-testid="cal-ctx-email"]') as HTMLButtonElement).click();
    });
    expect(onEmailAttendees).toHaveBeenCalledWith(["maya@example.com"], "Design Critique");
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeNull();

    // Re-open and Escape closes menu cleanly
    await openCtx(ev1);
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeNull();

    // Re-open and Duplicate (+1h, rrule: null)
    const origStart = new Date(SAMPLE_EVENTS[0].start_at).getTime();
    const origEnd = new Date(SAMPLE_EVENTS[0].end_at).getTime();
    await openCtx(ev1);
    await act(async () => {
      (container!.querySelector('[data-testid="cal-ctx-duplicate"]') as HTMLButtonElement).click();
    });
    expect(api.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        calendar_id: "cal-work",
        title: "Design Critique",
        start_at: new Date(origStart + 60 * 60_000).toISOString(),
        end_at: new Date(origEnd + 60 * 60_000).toISOString(),
        rrule: null,
      }),
    );
    expect(container.querySelector('[data-testid="cal-event-context-menu"]')).toBeNull();

    // Re-open and Delete -> Undo preserves private note for non-selected event
    await act(async () => {
      (container!.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement).click();
    });
    await openCtx(ev1);
    await act(async () => {
      (container!.querySelector('[data-testid="cal-ctx-delete"]') as HTMLButtonElement).click();
    });
    expect(api.getPrivateNote).toHaveBeenCalledWith("ev-1");
    expect(api.deleteEvent).toHaveBeenCalledWith("ev-1");
    const undoBtn = Array.from(
      container.querySelectorAll('[data-testid="cal-toast"] button'),
    ).find((b) => b.textContent?.includes("Undo")) as HTMLButtonElement | undefined;
    expect(undoBtn).toBeTruthy();
    await act(async () => {
      undoBtn!.click();
    });
    expect(api.setPrivateNote).toHaveBeenCalledWith("ev-created", "Local only note");

    // Read-only calendar hides Duplicate and Delete
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={[{ ...SAMPLE_CALENDARS[0], is_read_only: true }]}
          events={[SAMPLE_EVENTS[0]]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });
    await openCtx(container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLElement);
    expect(container.querySelector('[data-testid="cal-ctx-open"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-ctx-duplicate"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-ctx-delete"]')).toBeNull();
  });

  it("resizes writable timed events by dragging top/bottom edges, snaps to 15 min, and cancels on Escape", async () => {
    const api = createStubApi();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[SAMPLE_EVENTS[0]]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    const dayCols = container.querySelector(".cal-day-columns") as HTMLElement;
    vi.spyOn(dayCols, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 100,
      right: 700,
      bottom: 910,
      width: 700,
      height: 810,
      x: 0,
      y: 100,
      toJSON: () => {},
    });

    // Default non-dense hourHeightPx is 54px -> 27px = 30 min
    const bottomHandle = container.querySelector(
      '[data-testid="cal-resize-bottom-ev-1"]',
    ) as HTMLElement;
    expect(bottomHandle).toBeTruthy();

    await act(async () => {
      bottomHandle.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 50, clientY: 316, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 50, clientY: 343, bubbles: true }),
      );
    });
    expect(
      container.querySelector('[data-testid="cal-event-ev-1"]')?.classList.contains("is-resizing"),
    ).toBe(true);
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 50, clientY: 343, bubbles: true }),
      );
    });

    const origStart = new Date(SAMPLE_EVENTS[0].start_at).getTime();
    const origEnd = new Date(SAMPLE_EVENTS[0].end_at).getTime();
    expect(api.updateEvent).toHaveBeenCalledTimes(1);
    expect(api.updateEvent).toHaveBeenCalledWith({
      id: "ev-1",
      start_at: new Date(origStart).toISOString(),
      end_at: new Date(origEnd + 30 * 60_000).toISOString(),
    });

    // Drag top handle up 15 min (13.5px -> 14px) and cancel with Escape -> no updateEvent call
    const topHandle = container.querySelector(
      '[data-testid="cal-resize-top-ev-1"]',
    ) as HTMLElement;
    await act(async () => {
      topHandle.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 50, clientY: 262, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 50, clientY: 248, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 50, clientY: 248, bubbles: true }),
      );
    });
    expect(api.updateEvent).toHaveBeenCalledTimes(1);

    // Read-only calendar omits resize handles
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={[{ ...SAMPLE_CALENDARS[0], is_read_only: true }]}
          events={[SAMPLE_EVENTS[0]]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });
    expect(container.querySelector('[data-testid="cal-resize-bottom-ev-1"]')).toBeNull();
    expect(container.querySelector('[data-testid="cal-resize-top-ev-1"]')).toBeNull();
  });

  it("zooms calendar vertical hour height on Cmd/Ctrl + wheel, persists in localStorage, and resets via pill", async () => {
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

    const stage = container.querySelector(".cal-stage") as HTMLElement;
    const gridScroll = container.querySelector(".cal-grid-scroll") as HTMLElement;
    expect(stage.style.getPropertyValue("--cal-hour-height")).toBe("54px");
    expect(container.querySelector('[data-testid="cal-zoom-reset-btn"]')).toBeNull();

    const wheelEv = new WheelEvent("wheel", {
      deltaY: -120,
      ctrlKey: true,
      clientY: 200,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      gridScroll.dispatchEvent(wheelEv);
    });
    expect(wheelEv.defaultPrevented).toBe(true);
    const zoomed = parseInt(stage.style.getPropertyValue("--cal-hour-height"), 10);
    expect(zoomed).toBeGreaterThan(54);
    expect(localStorage.getItem("hearth.calendar.hourHeight")).toBe(String(zoomed));

    const resetBtn = container.querySelector(
      '[data-testid="cal-zoom-reset-btn"]',
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(stage.style.getPropertyValue("--cal-hour-height")).toBe("54px");
    expect(localStorage.getItem("hearth.calendar.hourHeight")).toBeNull();
    expect(container.querySelector('[data-testid="cal-zoom-reset-btn"]')).toBeNull();
  });

  it("paints a Share Times slot by dragging and resizes it via edge handle without deleting on click", async () => {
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

    // Enable Share Times mode
    const shareBtn = container.querySelector(
      '[data-testid="cal-share-times-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      shareBtn.click();
    });

    const dayCols = container.querySelector(".cal-day-columns") as HTMLElement;
    vi.spyOn(dayCols, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 100,
      right: 700,
      bottom: 910,
      width: 700,
      height: 810,
      x: 0,
      y: 100,
      toJSON: () => {},
    });

    // Drag across 2 hours (108px) starting at 9:00 AM (2 * 54 = 108px below top=100 -> clientY=208)
    const firstSlot = container.querySelector(".cal-hour-slot") as HTMLElement;
    await act(async () => {
      firstSlot.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 208, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-share-preview"]')).toBeTruthy();
    // Simulate pointerup immediately followed by the browser's trailing click in the same task
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
      firstSlot.click();
    });

    const slots = container.querySelectorAll('[data-testid="cal-share-slot"]');
    expect(slots.length).toBe(1);
    expect(slots[0].textContent).toMatch(/9(:00)?\s*AM/i);
    expect(slots[0].textContent).toMatch(/11(:00)?\s*AM/i);

    // Drag bottom resize handle down 1 hour (54px) and simulate trailing click on slot
    const existingSlot = slots[0] as HTMLButtonElement;
    const resizeBottom = container.querySelector(
      '[data-testid="cal-share-resize-bottom"]',
    ) as HTMLElement;
    await act(async () => {
      resizeBottom.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 370, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 370, bubbles: true }),
      );
      existingSlot.click();
    });
    const afterSlots = container.querySelectorAll('[data-testid="cal-share-slot"]');
    expect(afterSlots.length).toBe(1);
    expect(afterSlots[0].textContent).toMatch(/12(:00)?\s*PM/i);
  });

  it("anchors the Event Inspector beside the clicked event, flips left near the right edge, and keeps Coming Up docked", async () => {
    const api = createStubApi();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[SAMPLE_EVENTS[0]]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    const stage = container.querySelector(".cal-stage") as HTMLElement;
    Object.defineProperty(stage, "clientWidth", { value: 1000, configurable: true });
    Object.defineProperty(stage, "clientHeight", { value: 700, configurable: true });
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 1000,
      bottom: 700,
      width: 1000,
      height: 700,
      x: 0,
      y: 0,
      toJSON: () => {},
    });

    const ev1 = container.querySelector('[data-testid="cal-event-ev-1"]') as HTMLElement;
    const evRectSpy = vi.spyOn(ev1, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 200,
      right: 220,
      bottom: 260,
      width: 120,
      height: 60,
      x: 100,
      y: 200,
      toJSON: () => {},
    });

    await act(async () => {
      ev1.click();
    });
    let inspector = container.querySelector('[data-testid="cal-inspector"]') as HTMLElement;
    expect(inspector.classList.contains("is-anchored")).toBe(true);
    expect(inspector.classList.contains("is-side-right")).toBe(true);

    // Move event near right edge -> flips to left side
    evRectSpy.mockReturnValue({
      left: 820,
      top: 200,
      right: 960,
      bottom: 260,
      width: 140,
      height: 60,
      x: 820,
      y: 200,
      toJSON: () => {},
    });
    await act(async () => {
      ev1.click();
    });
    inspector = container.querySelector('[data-testid="cal-inspector"]') as HTMLElement;
    expect(inspector.classList.contains("is-anchored")).toBe(true);
    expect(inspector.classList.contains("is-side-left")).toBe(true);

    // Close and open Coming Up via topbar toggle -> stays docked (no .is-anchored)
    await act(async () => {
      (container!.querySelector('button[aria-label="Close inspector"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (
        container!.querySelector('button[aria-label="Toggle event inspector"]') as HTMLButtonElement
      ).click();
    });
    inspector = container.querySelector('[data-testid="cal-inspector"]') as HTMLElement;
    expect(inspector).toBeTruthy();
    expect(inspector.classList.contains("is-anchored")).toBe(false);
  });

  it("keeps start_at < end_at when nudging off-grid events during resize", async () => {
    const api = createStubApi();
    const earlyEvent: CalendarEvent = {
      ...SAMPLE_EVENTS[0],
      id: "ev-early",
      title: "Early Check-in",
      start_at: localIso(0, 6, 0),
      end_at: localIso(0, 6, 30),
    };
    const lateEvent: CalendarEvent = {
      ...SAMPLE_EVENTS[0],
      id: "ev-late",
      title: "Late Check-in",
      start_at: localIso(0, 22, 30),
      end_at: localIso(0, 23, 0),
    };
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[earlyEvent, lateEvent]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    const dayCols = container.querySelector(".cal-day-columns") as HTMLElement;
    vi.spyOn(dayCols, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 100,
      right: 700,
      bottom: 910,
      width: 700,
      height: 810,
      x: 0,
      y: 100,
      toJSON: () => {},
    });

    // Small 3px nudge (deltaMin = 0) on early event top handle should not invert to 07:00-06:30
    const earlyTop = container.querySelector(
      '[data-testid="cal-resize-top-ev-early"]',
    ) as HTMLElement;
    await act(async () => {
      earlyTop.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 100, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 103, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 103, bubbles: true }),
      );
    });
    expect(api.updateEvent).not.toHaveBeenCalled();

    // Dragging early event top handle down 60px still clamps to at least 15-min duration (06:15-06:30)
    await act(async () => {
      earlyTop.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 100, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 160, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 160, bubbles: true }),
      );
    });
    expect(api.updateEvent).toHaveBeenCalledTimes(1);
    const earlyCall = (api.updateEvent as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as UpdateCalendarEventRequest;
    expect(Date.parse(earlyCall.end_at!) - Date.parse(earlyCall.start_at!)).toBe(15 * 60_000);
    expect(Date.parse(earlyCall.start_at!)).toBe(Date.parse(earlyEvent.start_at) + 15 * 60_000);

    // Small 3px nudge on late event bottom handle should not invert to 22:30-22:00
    const lateBottom = container.querySelector(
      '[data-testid="cal-resize-bottom-ev-late"]',
    ) as HTMLElement;
    await act(async () => {
      lateBottom.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 900, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 903, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 903, bubbles: true }),
      );
    });
    expect(api.updateEvent).toHaveBeenCalledTimes(1);
  });

  it("cancels active Share Times drag when exiting via 's' and suppresses click after delayed Escape release", async () => {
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

    const shareBtn = container.querySelector(
      '[data-testid="cal-share-times-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      shareBtn.click();
    });

    const dayCols = container.querySelector(".cal-day-columns") as HTMLElement;
    vi.spyOn(dayCols, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 100,
      right: 700,
      bottom: 910,
      width: 700,
      height: 810,
      x: 0,
      y: 100,
      toJSON: () => {},
    });

    // 1. Escape cancel while dragging to create, followed by a macrotask delay before pointerup + click
    const firstSlot = container.querySelector(".cal-hour-slot") as HTMLElement;
    await act(async () => {
      firstSlot.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 208, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
    });
    expect(container.querySelector('[data-testid="cal-share-preview"]')).toBeTruthy();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-testid="cal-share-preview"]')).toBeNull();
    // Simulate user holding mouse button past a macrotask tick before releasing
    await new Promise((resolve) => setTimeout(resolve, 10));
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
      firstSlot.click();
    });
    expect(container.querySelectorAll('[data-testid="cal-share-slot"]').length).toBe(0);

    // 2. Pressing 's' mid-drag exits Share Times, clears cursor/dragging class, and does not commit slot on release
    await act(async () => {
      firstSlot.dispatchEvent(
        new MouseEvent("pointerdown", { button: 0, clientX: 40, clientY: 208, bubbles: true }),
      );
    });
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointermove", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
    });
    expect(dayCols.classList.contains("is-dragging-active")).toBe(true);
    expect(document.body.style.cursor).toBe("crosshair");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
    });
    expect(dayCols.classList.contains("is-dragging-active")).toBe(false);
    expect(document.body.style.cursor).toBe("");
    await act(async () => {
      window.dispatchEvent(
        new MouseEvent("pointerup", { button: 0, clientX: 40, clientY: 316, bubbles: true }),
      );
    });
    // Re-enter Share Times to verify no slot was committed
    await act(async () => {
      shareBtn.click();
    });
    expect(container.querySelectorAll('[data-testid="cal-share-slot"]').length).toBe(0);
  });

  it("places the Mail/Calendar switcher directly above the Settings footer in Calendar view", async () => {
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

    const switcher = container.querySelector<HTMLElement>(".sidebar-mode-switch-wrap")!;
    const footer = container.querySelector<HTMLElement>(".sidebar-footer")!;
    expect(switcher).toBeTruthy();
    expect(switcher.nextElementSibling).toBe(footer);
  });

  it("shares sidebar width, rail toggle, resize divider, shortcuts button, active space, and tablist arrow navigation", async () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    localStorage.setItem(
      "hearth-pane-layout:main",
      JSON.stringify({ sidebar: "expanded", listHidden: false, sidebarWidth: 280, listWidth: 410 }),
    );
    const api = createStubApi();
    const onSwitchToMail = vi.fn();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    try {
      await act(async () => {
        root?.render(
          <CalendarWorkspace
            calendars={SAMPLE_CALENDARS}
            events={[]}
            spaces={[
              {
                id: "sp-work",
                name: "Work",
                color_preset: "cobalt",
                account_ids: [],
                sort_order: 0,
                created_at: "2026-01-01T00:00:00Z",
              },
            ]}
            activeSpaceId="sp-work"
            theme="dark"
            api={api}
            onSwitchToMail={onSwitchToMail}
            onOpenSettings={vi.fn()}
            onToggleTheme={vi.fn()}
            showWindowControls={false}
          />,
        );
      });

      const shell = container.querySelector<HTMLElement>('[data-testid="calendar-workspace"]')!;
      expect(shell.style.getPropertyValue("--sidebar-width")).toBe("280px");
      expect(shell.getAttribute("data-sidebar")).toBe("expanded");
      expect(shell.classList.contains("has-active-space")).toBe(true);
      expect(shell.classList.contains("space-preset-cobalt")).toBe(true);
      expect(shell.getAttribute("data-active-space")).toBe("sp-work");

      // Keyboard-resizing the shared PaneDivider updates --sidebar-width and persists
      const divider = container.querySelector<HTMLElement>('.pane-divider[aria-controls="calendar-sidebar"]')!;
      expect(divider).toBeTruthy();
      await act(async () => {
        divider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(shell.style.getPropertyValue("--sidebar-width")).toBe("290px");
      expect(JSON.parse(localStorage.getItem("hearth-pane-layout:main")!).sidebarWidth).toBe(290);

      // Footer includes both Theme and Keyboard Shortcuts (?) buttons matching Mail
      const utilBtns = container.querySelectorAll(".sidebar-footer-utils .sidebar-util-btn");
      expect(utilBtns.length).toBe(2);
      const helpBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Keyboard shortcuts"]')!;
      await act(async () => {
        helpBtn.click();
      });
      expect(helpBtn.getAttribute("aria-expanded")).toBe("true");
      // Single-key shortcuts (e.g. 's' Share Times) must not fire behind open ShortcutsHud
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }));
      });
      expect(container.querySelector(".cal-day-columns.is-share-mode")).toBeNull();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(helpBtn.getAttribute("aria-expanded")).toBe("false");

      // ArrowLeft inside the workspace mode tablist switches to Mail instead of stepping the calendar
      const calTab = container.querySelector<HTMLButtonElement>('[data-testid="mode-switch-calendar"]')!;
      const headingBefore = container.querySelector("h1")?.textContent;
      await act(async () => {
        calTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      });
      expect(onSwitchToMail).toHaveBeenCalledTimes(1);
      expect(container.querySelector("h1")?.textContent).toBe(headingBefore);

      // Collapse sidebar toggle switches to rail mode and hides divider
      const collapseBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Collapse sidebar"]')!;
      await act(async () => {
        collapseBtn.click();
      });
      expect(shell.getAttribute("data-sidebar")).toBe("rail");
      expect(container.querySelector(".pane-divider")).toBeNull();
      expect(JSON.parse(localStorage.getItem("hearth-pane-layout:main")!).sidebar).toBe("rail");
    } finally {
      Object.defineProperty(window, "innerWidth", { value: prevWidth, configurable: true });
    }
  });

  it("resolves default_calendar_id skipping read-only/local calendars and honors it on slot click", async () => {
    const localCal: Calendar = {
      ...SAMPLE_CALENDARS[0],
      id: "cal-local",
      provider: "local",
      is_local_only: true,
      is_primary: true,
    };
    const readOnlyCal: Calendar = {
      ...SAMPLE_CALENDARS[0],
      id: "cal-ro",
      is_read_only: true,
    };
    expect(resolveDefaultCalendar([localCal, readOnlyCal], "cal-local")).toBeNull();
    expect(
      resolveDefaultCalendar([localCal, SAMPLE_CALENDARS[0], SAMPLE_CALENDARS[1]], "cal-personal")
        ?.id,
    ).toBe("cal-personal");
    expect(resolveDefaultCalendar([localCal, SAMPLE_CALENDARS[0], SAMPLE_CALENDARS[1]], null)?.id)
      .toBe("cal-work");
    expect(resolveDefaultCalendar([localCal, SAMPLE_CALENDARS[0], SAMPLE_CALENDARS[1]], "missing")
      ?.id).toBe("cal-work");

    const api = createStubApi();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={[localCal, ...SAMPLE_CALENDARS]}
          events={[]}
          calendarConfig={{
            default_view: "week",
            week_starts_on: "monday",
            work_day_start_hour: 9,
            work_day_end_hour: 18,
            secondary_timezones: [],
            default_calendar_id: "cal-personal",
            caldav_accounts: [],
          }}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    const firstSlot = container.querySelector(".cal-hour-slot") as HTMLElement;
    await act(async () => {
      firstSlot.click();
    });
    const saveBtn = container.querySelector(
      '[data-testid="cal-draft-save-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });
    expect(api.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({ calendar_id: "cal-personal" }),
    );

    // With 0 writable synced calendars, Share Times copy shows combined toast instead of overwriting warning
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={[localCal, readOnlyCal]}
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
    await act(async () => {
      (container!.querySelector('[data-testid="cal-share-times-btn"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container!.querySelector(".cal-hour-slot") as HTMLElement).click();
    });
    await act(async () => {
      (container!.querySelector(".cal-send-cta") as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="cal-toast"]')?.textContent).toContain(
      "connect Google Calendar or a CalDAV calendar in Settings to place holds",
    );
    expect(api.createEvent).toHaveBeenCalledTimes(1);
  });

  it("lets users choose a writable shared destination calendar before saving and blocks edits on read-only calendars", async () => {
    const primaryCal: Calendar = {
      ...SAMPLE_CALENDARS[0],
      id: "cal-owner-primary",
      provider: "google",
      provider_calendar_id: "alex@example.com",
      name: "Alex Primary",
      is_primary: true,
      is_visible: true,
      is_read_only: false,
      is_local_only: false,
    };
    const sharedWritableCal: Calendar = {
      ...SAMPLE_CALENDARS[1],
      id: "cal-shared-writer",
      provider: "google",
      provider_calendar_id: "team-shared@group.calendar.google.com",
      name: "Team Shared",
      is_primary: false,
      is_visible: true,
      is_read_only: false,
      is_local_only: false,
    };
    const readOnlyCal: Calendar = {
      ...SAMPLE_CALENDARS[1],
      id: "cal-holidays-ro",
      provider: "google",
      provider_calendar_id: "holidays@group.calendar.google.com",
      name: "Holidays",
      is_primary: false,
      is_visible: true,
      is_read_only: true,
      is_local_only: false,
    };
    const nowDay = new Date();
    const roStart = new Date(nowDay.getFullYear(), nowDay.getMonth(), nowDay.getDate(), 11, 0, 0);
    const roEnd = new Date(nowDay.getFullYear(), nowDay.getMonth(), nowDay.getDate(), 12, 0, 0);
    const readOnlyEvent: CalendarEvent = {
      ...SAMPLE_EVENTS[0],
      id: "evt-ro-1",
      calendar_id: readOnlyCal.id,
      title: "Public Holiday",
      start_at: roStart.toISOString(),
      end_at: roEnd.toISOString(),
    };

    const api: CalendarWorkspaceApi = {
      ...createStubApi(),
      createEvent: vi.fn(async (req) => ({
        ...SAMPLE_EVENTS[0],
        id: "evt-shared-created",
        calendar_id: req.calendar_id,
        title: req.title,
        start_at: req.start_at,
        end_at: req.end_at,
      })),
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={[primaryCal, sharedWritableCal, readOnlyCal]}
          events={[readOnlyEvent]}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    // 1. Slot click draft inspector offers destination selector with writable owned + shared calendars (excludes read-only)
    const firstSlot = container!.querySelector(".cal-hour-slot") as HTMLElement;
    await act(async () => {
      firstSlot.click();
    });
    const destSelect = container!.querySelector<HTMLSelectElement>(
      '[data-testid="cal-draft-calendar-select"]',
    )!;
    expect(destSelect).not.toBeNull();
    const optionValues = [...destSelect.options].map((o) => o.value);
    expect(optionValues).toEqual(["cal-owner-primary", "cal-shared-writer"]);
    expect(optionValues).not.toContain("cal-holidays-ro");
    expect(destSelect.value).toBe("cal-owner-primary");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
      setter.call(destSelect, "cal-shared-writer");
      destSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const saveBtn = container!.querySelector<HTMLButtonElement>(
      '[data-testid="cal-draft-save-btn"]',
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(api.createEvent).toHaveBeenCalledWith(
      expect.objectContaining({ calendar_id: "cal-shared-writer" }),
    );

    // 2. Selecting a read-only calendar event disables title/location/description editing and hides delete/shift controls
    const roEl = container!.querySelector<HTMLElement>('[data-testid="cal-event-evt-ro-1"]')!;
    await act(async () => {
      roEl.click();
    });
    const titleInput = container!.querySelector<HTMLInputElement>('input[aria-label="Event title"]')!;
    const locInput = container!.querySelector<HTMLInputElement>(
      '[data-testid="cal-event-location-input"]',
    )!;
    expect(titleInput.disabled).toBe(true);
    expect(locInput.disabled).toBe(true);
    expect(container!.querySelector('button[aria-label="Delete event"]')).toBeNull();
    expect(container!.querySelector('[data-testid="cal-inspector"]')?.textContent).toContain(
      "Read-only",
    );
    expect(api.deleteEvent).not.toHaveBeenCalled();
  });
});
