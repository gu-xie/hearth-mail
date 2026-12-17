// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Calendar, CalendarEvent, Message } from "../../../contracts";
import {
  CalendarPeekRail,
  CalendarWorkspace,
  ThreadInviteCard,
  extractInviteFromMessages,
  findNextFreeTimeblockSlot,
  parseFirstIcsInvite,
  type CalendarWorkspaceApi,
} from "../index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
];

const SAMPLE_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "BEGIN:VEVENT",
  "UID:bridge-invite-1@example.com",
  "DTSTART:20261217T160000Z",
  "DTEND:20261217T164500Z",
  "SUMMARY:Q4 Motion & Calendar Review",
  "LOCATION:Studio B",
  "DESCRIPTION:Walk through Peek rail.\\nhttps://meet.google.com/abc-defg-hij",
  "ORGANIZER;CN=\"Maya Lin\":mailto:maya@example.com",
  "ATTENDEE;CN=\"Devon Park\";PARTSTAT=ACCEPTED:mailto:devon@example.com",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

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

describe("Mail ↔ Calendar bridges", () => {
  it("extracts inline ICS invite from messages with Meet URL and attendees", () => {
    const msg: Message = {
      id: "m1",
      thread_id: "thr-1",
      account_id: "acc-1",
      provider_message_id: "pm-1",
      from_addr: { name: "Maya Lin", email: "maya@example.com" },
      to_addrs: [{ email: "alex@example.com" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Invite: Q4 Motion & Calendar Review",
      snippet: "Attached invite",
      body_text: `See you soon!\n\n${SAMPLE_ICS}`,
      body_html: null,
      sent_at: "2026-12-17T09:00:00Z",
      is_unread: true,
      is_draft: false,
      has_attachments: false,
      label_ids: [],
      created_at: "2026-12-17T09:00:00Z",
    };

    const invite = extractInviteFromMessages([msg]);
    expect(invite).not.toBeNull();
    expect(invite!.uid).toBe("bridge-invite-1@example.com");
    expect(invite!.title).toBe("Q4 Motion & Calendar Review");
    expect(invite!.location).toBe("Studio B");
    expect(invite!.videoUrl).toBe("https://meet.google.com/abc-defg-hij");
    expect(invite!.attendees).toHaveLength(1);
  });

  it("finds next free 45m working-hours slot for Email-to-Timeblock", () => {
    const now = new Date(2026, 11, 17, 9, 5, 0);
    const busy: CalendarEvent = {
      id: "ev-busy",
      calendar_id: "cal-work",
      uid: "busy@example.com",
      provider_event_id: null,
      title: "Morning Standup",
      description: "",
      location: null,
      video_url: null,
      start_at: new Date(2026, 11, 17, 9, 30, 0).toISOString(),
      end_at: new Date(2026, 11, 17, 10, 30, 0).toISOString(),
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
      created_at: now.toISOString(),
      updated_at: now.toISOString(),
    };
    const slot = findNextFreeTimeblockSlot([busy], now, 45);
    expect(slot.startAt.getHours()).toBe(10);
    expect(slot.startAt.getMinutes()).toBe(30);
    expect(slot.endAt.getTime() - slot.startAt.getTime()).toBe(45 * 60_000);
  });

  it("renders ThreadInviteCard with conflict check and requires explicit confirmation before RSVP", async () => {
    const invite = parseFirstIcsInvite(SAMPLE_ICS)!;
    const onConfirmRsvp = vi.fn(async () => {});
    const onViewInCalendar = vi.fn();

    const conflictingEvent: CalendarEvent = {
      id: "ev-conflict",
      calendar_id: "cal-work",
      uid: "conflict@example.com",
      provider_event_id: null,
      title: "Architecture Sync",
      description: "",
      location: null,
      video_url: null,
      start_at: invite.startAt.toISOString(),
      end_at: invite.endAt.toISOString(),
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
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ThreadInviteCard
          invite={invite}
          calendarEvents={[conflictingEvent]}
          onConfirmRsvp={onConfirmRsvp}
          onViewInCalendar={onViewInCalendar}
        />,
      );
    });

    expect(container.querySelector('[data-testid="invite-conflict-badge"]')?.textContent).toContain(
      "Architecture Sync",
    );

    // Selecting "Yes" must NOT mutate until explicit confirmation button is pressed
    const yesBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Yes",
    )!;
    await act(async () => {
      yesBtn.click();
    });
    expect(onConfirmRsvp).not.toHaveBeenCalled();

    const confirmBtn = container.querySelector(
      '[data-testid="invite-confirm-rsvp-btn"]',
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });
    expect(onConfirmRsvp).toHaveBeenCalledWith(invite, "accepted");
  });

  it("renders CalendarPeekRail with proposed invite banner and bridge actions", async () => {
    const invite = parseFirstIcsInvite(SAMPLE_ICS)!;
    const onTimeblock = vi.fn();
    const onPropose = vi.fn();
    const onOpenCalendar = vi.fn();
    const onClose = vi.fn();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarPeekRail
          calendars={SAMPLE_CALENDARS}
          events={[]}
          activeInvite={invite}
          canTimeblockThread
          onTimeblockThread={onTimeblock}
          onProposeTimes={onPropose}
          onOpenCalendar={onOpenCalendar}
          onClose={onClose}
        />,
      );
    });

    expect(container.querySelector('[data-testid="calendar-peek-rail"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="cal-peek-proposed-invite"]')).toBeTruthy();

    await act(async () => {
      (container!.querySelector('[data-testid="peek-timeblock-btn"]') as HTMLButtonElement).click();
      (
        container!.querySelector('[data-testid="peek-propose-times-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(onTimeblock).toHaveBeenCalledTimes(1);
    expect(onPropose).toHaveBeenCalledTimes(1);
  });

  it("ignores nested VALARM, parses VALUE=DATE-TIME, DURATION, single-pass escapes, and quoted colons", () => {
    const complexIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:complex-invite@example.com",
      "DTSTART;VALUE=DATE-TIME:20261218T150000Z",
      "DURATION:PT1H30M",
      "SUMMARY:Roadmap\\, Deep Dive",
      "DESCRIPTION:Agenda\\\\nLiteral\\nJoin: https://meet.google.com/xyz-uvwx-yzq",
      'ORGANIZER;CN="Team: Core":mailto:core@example.com',
      "BEGIN:VALARM",
      "ACTION:DISPLAY",
      "DESCRIPTION:Reminder",
      "SUMMARY:Alarm Summary Should Be Ignored",
      "TRIGGER:-PT10M",
      "END:VALARM",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const invite = parseFirstIcsInvite(complexIcs);
    expect(invite).not.toBeNull();
    expect(invite!.isAllDay).toBe(false);
    expect(invite!.title).toBe("Roadmap, Deep Dive");
    expect(invite!.endAt.getTime() - invite!.startAt.getTime()).toBe(90 * 60_000);
    expect(invite!.description).toBe("Agenda\\nLiteral\nJoin: https://meet.google.com/xyz-uvwx-yzq");
    expect(invite!.videoUrl).toBe("https://meet.google.com/xyz-uvwx-yzq");
    expect(invite!.organizerName).toBe("Team: Core");
    expect(invite!.organizerEmail).toBe("core@example.com");
  });

  it("renders all-day invites on their exact calendar date without off-by-one shift or timed conflicts", async () => {
    const allDayIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:allday-invite@example.com",
      "DTSTART;VALUE=DATE:20261224",
      "DTEND;VALUE=DATE:20261225",
      "SUMMARY:Winter Offsite",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const invite = parseFirstIcsInvite(allDayIcs)!;
    expect(invite.isAllDay).toBe(true);

    const timedEventSameDay: CalendarEvent = {
      id: "ev-timed-24",
      calendar_id: "cal-work",
      uid: "timed-24@example.com",
      provider_event_id: null,
      title: "Morning Sync",
      description: "",
      location: null,
      video_url: null,
      start_at: "2026-12-24T15:00:00Z",
      end_at: "2026-12-24T16:00:00Z",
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
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ThreadInviteCard
          invite={invite}
          calendarEvents={[timedEventSameDay]}
          onConfirmRsvp={vi.fn()}
          onViewInCalendar={vi.fn()}
        />,
      );
    });

    expect(container.querySelector(".cal-date-tile-day")?.textContent).toBe("24");
    expect(container.querySelector('[data-testid="invite-free-badge"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="invite-conflict-badge"]')).toBeNull();
  });

  it("resets unconfirmed RSVP state when switching ThreadInviteCard to another invite", async () => {
    const inviteA = parseFirstIcsInvite(SAMPLE_ICS)!;
    const inviteB = parseFirstIcsInvite(
      SAMPLE_ICS.replace("bridge-invite-1@example.com", "bridge-invite-2@example.com").replace(
        "Q4 Motion & Calendar Review",
        "Design System Sync",
      ),
    )!;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <ThreadInviteCard
          invite={inviteA}
          calendarEvents={[]}
          onConfirmRsvp={vi.fn()}
          onViewInCalendar={vi.fn()}
        />,
      );
    });

    const yesBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Yes",
    )!;
    await act(async () => {
      yesBtn.click();
    });
    expect(container.querySelector('[data-testid="invite-confirm-rsvp-btn"]')).toBeTruthy();

    await act(async () => {
      root?.render(
        <ThreadInviteCard
          invite={inviteB}
          calendarEvents={[]}
          onConfirmRsvp={vi.fn()}
          onViewInCalendar={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="invite-confirm-rsvp-btn"]')).toBeNull();
  });

  it("syncs CalendarPeekRail peekDay when activeInvite changes and avoids self-conflict", async () => {
    const inviteA = parseFirstIcsInvite(SAMPLE_ICS)!;
    const inviteB = parseFirstIcsInvite(
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:bridge-invite-later@example.com",
        "DTSTART:20261221T160000Z",
        "DTEND:20261221T170000Z",
        "SUMMARY:Next Week Planning",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    )!;

    const alreadySavedInviteB: CalendarEvent = {
      id: "ev-saved-b",
      calendar_id: "cal-work",
      uid: inviteB.uid,
      provider_event_id: null,
      title: inviteB.title,
      description: "",
      location: null,
      video_url: null,
      start_at: inviteB.startAt.toISOString(),
      end_at: inviteB.endAt.toISOString(),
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
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarPeekRail
          calendars={SAMPLE_CALENDARS}
          events={[alreadySavedInviteB]}
          activeInvite={inviteA}
          onOpenCalendar={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    await act(async () => {
      root?.render(
        <CalendarPeekRail
          calendars={SAMPLE_CALENDARS}
          events={[alreadySavedInviteB]}
          activeInvite={inviteB}
          onOpenCalendar={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    const banner = container.querySelector('[data-testid="cal-peek-proposed-invite"]');
    expect(banner).toBeTruthy();
    expect(banner?.textContent).toContain("Next Week Planning");
    expect(banner?.textContent).toContain("Free at this time");
    expect(banner?.classList.contains("is-conflict")).toBe(false);
  });

  it("does not re-snap CalendarWorkspace back to initialFocusEventId on subsequent events refreshes", async () => {
    const evA: CalendarEvent = {
      id: "ev-a",
      calendar_id: "cal-work",
      uid: "ev-a@example.com",
      provider_event_id: null,
      title: "Event Alpha",
      description: "",
      location: null,
      video_url: null,
      start_at: new Date(2026, 11, 17, 10, 0, 0).toISOString(),
      end_at: new Date(2026, 11, 17, 11, 0, 0).toISOString(),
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
    };
    const evB: CalendarEvent = {
      ...evA,
      id: "ev-b",
      uid: "ev-b@example.com",
      title: "Event Beta",
      start_at: new Date(2026, 11, 17, 13, 0, 0).toISOString(),
      end_at: new Date(2026, 11, 17, 14, 0, 0).toISOString(),
    };

    const api: CalendarWorkspaceApi = {
      createCalendar: vi.fn(),
      updateCalendar: vi.fn(),
      deleteCalendar: vi.fn(),
      createEvent: vi.fn(),
      updateEvent: vi.fn(),
      deleteEvent: vi.fn(),
      getPrivateNote: vi.fn().mockResolvedValue(null),
      setPrivateNote: vi.fn(),
      importIcs: vi.fn(),
      exportIcs: vi.fn(),
      openVideoUrl: vi.fn(),
    };
    const onConsumeInitialFocus = vi.fn();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[evA, evB]}
          initialFocusEventId="ev-a"
          onConsumeInitialFocus={onConsumeInitialFocus}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    expect(onConsumeInitialFocus).toHaveBeenCalledTimes(1);
    const titleInput = () =>
      container!.querySelector('input[aria-label="Event title"]') as HTMLInputElement;
    expect(titleInput()?.value).toBe("Event Alpha");

    // User clicks Event Beta
    const betaChip = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Event Beta"),
    )!;
    await act(async () => {
      betaChip.click();
    });
    expect(titleInput()?.value).toBe("Event Beta");

    // Parent passes a fresh `events` array reference even if initialFocusEventId prop wasn't cleared yet
    await act(async () => {
      root?.render(
        <CalendarWorkspace
          calendars={SAMPLE_CALENDARS}
          events={[{ ...evA }, { ...evB }]}
          initialFocusEventId="ev-a"
          onConsumeInitialFocus={onConsumeInitialFocus}
          theme="dark"
          api={api}
          onSwitchToMail={vi.fn()}
          onOpenSettings={vi.fn()}
          onToggleTheme={vi.fn()}
          showWindowControls={false}
        />,
      );
    });

    // Selection must remain on Event Beta, NOT snap back to Event Alpha
    expect(titleInput()?.value).toBe("Event Beta");
  });
});
