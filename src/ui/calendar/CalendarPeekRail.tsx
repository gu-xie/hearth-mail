import { useEffect, useMemo, useState } from "react";
import type { Calendar, CalendarEvent } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../shared/windowDrag";
import {
  addDays,
  calendarColorClass,
  eventOccursOnLocalDay,
  eventStartLocalDay,
  expandEventsForRange,
  findConflictingEvent,
  formatEventTimeRange,
  formatFullDateLabel,
  startOfLocalDay,
} from "./calendarState";
import type { ExtractedThreadInvite } from "./icsPreview";
import "./calendar.css";

export interface CalendarPeekRailProps {
  calendars: readonly Calendar[];
  events: readonly CalendarEvent[];
  activeInvite?: ExtractedThreadInvite | null;
  canTimeblockThread?: boolean;
  onTimeblockThread?: () => void;
  onProposeTimes?: () => void;
  onOpenCalendar: (focusEventId?: string) => void;
  onClose: () => void;
}

export function CalendarPeekRail({
  calendars,
  events,
  activeInvite = null,
  canTimeblockThread = false,
  onTimeblockThread,
  onProposeTimes,
  onOpenCalendar,
  onClose,
}: CalendarPeekRailProps) {
  const [peekDay, setPeekDay] = useState<Date>(() =>
    activeInvite
      ? eventStartLocalDay(activeInvite.startAt, activeInvite.isAllDay)
      : startOfLocalDay(new Date()),
  );

  const activeInviteUid = activeInvite?.uid ?? null;
  const activeInviteStartMs = activeInvite?.startAt.getTime() ?? null;
  const activeInviteAllDay = activeInvite?.isAllDay ?? false;

  useEffect(() => {
    if (activeInviteUid && activeInviteStartMs !== null) {
      setPeekDay(eventStartLocalDay(new Date(activeInviteStartMs), activeInviteAllDay));
    }
  }, [activeInviteUid, activeInviteStartMs, activeInviteAllDay]);

  const calById = useMemo(() => {
    const map = new Map<string, Calendar>();
    for (const c of calendars) map.set(c.id, c);
    return map;
  }, [calendars]);

  const dayEvents = useMemo(
    () =>
      expandEventsForRange(events, addDays(peekDay, -1), addDays(peekDay, 2))
        .filter((ev) => {
          const cal = calById.get(ev.calendar_id);
          if (cal && !cal.is_visible) return false;
          return eventOccursOnLocalDay(ev, peekDay);
        })
        .sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime()),
    [events, calById, peekDay],
  );

  const inviteConflict = useMemo(() => {
    if (!activeInvite || activeInvite.isAllDay) return null;
    const existing = events.find((ev) => ev.uid === activeInvite.uid);
    const expanded = expandEventsForRange(
      events,
      addDays(activeInvite.startAt, -1),
      addDays(activeInvite.endAt, 1),
    );
    return findConflictingEvent(expanded, activeInvite.startAt, activeInvite.endAt, existing?.id);
  }, [activeInvite, events]);

  const showInviteBanner =
    Boolean(activeInvite) &&
    eventOccursOnLocalDay(
      {
        id: "proposed",
        calendar_id: "",
        uid: activeInvite!.uid,
        title: activeInvite!.title,
        description: "",
        start_at: activeInvite!.startAt.toISOString(),
        end_at: activeInvite!.endAt.toISOString(),
        timezone: "UTC",
        is_all_day: activeInvite!.isAllDay,
        status: "confirmed",
        self_rsvp: "needs_action",
        is_timeblock: false,
        attendees: [],
        created_at: "",
        updated_at: "",
      },
      peekDay,
    );

  return (
    <aside
      className="cal-peek-rail"
      aria-label="Calendar Peek"
      data-testid="calendar-peek-rail"
    >
      <div
        className="cal-peek-win-caption-bar"
        data-tauri-drag-region
        onMouseDown={startWindowDragOnMouseDown}
        onDoubleClick={toggleWindowMaximizeOnDoubleClick}
      >
        <span className="cal-peek-win-label">Calendar</span>
      </div>
      <header
        className="cal-peek-topbar"
        data-tauri-drag-region
        onMouseDown={startWindowDragOnMouseDown}
        onDoubleClick={toggleWindowMaximizeOnDoubleClick}
      >
        <div className="cal-topbar-group">
          <button
            type="button"
            className="cal-mini-nav-btn"
            aria-label="Previous day"
            onClick={() => setPeekDay((d) => addDays(d, -1))}
          >
            <Icon name="chevronLeft" size={12} />
          </button>
          <strong className="cal-peek-heading">
            {peekDay.toLocaleDateString(undefined, {
              weekday: "short",
              month: "short",
              day: "numeric",
            })}
          </strong>
          <button
            type="button"
            className="cal-mini-nav-btn"
            aria-label="Next day"
            onClick={() => setPeekDay((d) => addDays(d, 1))}
          >
            <Icon name="chevronRight" size={12} />
          </button>
        </div>

        <div className="cal-topbar-group">
          <button
            type="button"
            className="hearth-btn-ghost"
            onClick={() => onOpenCalendar()}
            title="Open full Calendar"
          >
            <span>Full</span>
            <Icon name="popout" size={12} />
          </button>
          <button
            type="button"
            className="cal-mini-nav-btn"
            aria-label="Close Calendar Peek"
            title="Close Calendar Peek (P)"
            onClick={onClose}
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      </header>

      <div className="cal-peek-body">
        {showInviteBanner && activeInvite && (
          <div
            className={inviteConflict ? "cal-peek-proposed is-conflict" : "cal-peek-proposed"}
            data-testid="cal-peek-proposed-invite"
          >
            <div className="cal-ev-meta tabular">
              {activeInvite.isAllDay
                ? "All-day invite"
                : `${formatEventTimeRange(activeInvite.startAt.toISOString(), activeInvite.endAt.toISOString())} · Invite`}
            </div>
            <div className="cal-ev-title">{activeInvite.title}</div>
            <div className="cal-ev-meta">
              {inviteConflict
                ? `Overlaps ${inviteConflict.title}`
                : "Free at this time"}
            </div>
          </div>
        )}

        {dayEvents.length === 0 ? (
          <div className="cal-peek-empty">
            <Icon name="calendar" size={16} />
            <span>Open day on {formatFullDateLabel(peekDay)}</span>
          </div>
        ) : (
          dayEvents.map((ev) => {
            const cal = calById.get(ev.calendar_id);
            return (
              <button
                key={`${ev.id}:${ev.start_at}`}
                type="button"
                className={`cal-peek-event ${calendarColorClass(cal?.color_preset ?? "cobalt")} ${ev.is_timeblock ? "is-timeblock" : ""}`}
                onClick={() => onOpenCalendar(ev.id)}
              >
                <span className="cal-ev-meta tabular">
                  {ev.is_all_day
                    ? "All-day"
                    : formatEventTimeRange(ev.start_at, ev.end_at)}
                </span>
                <span className="cal-ev-title">{ev.title}</span>
              </button>
            );
          })
        )}
      </div>

      <footer className="cal-peek-footer">
        {canTimeblockThread && onTimeblockThread && (
          <button
            type="button"
            className="hearth-btn-ghost cal-peek-action-btn"
            data-testid="peek-timeblock-btn"
            onClick={onTimeblockThread}
            title="Block focus time for this thread (T)"
          >
            <Icon name="clock" size={12} />
            <span>Timeblock thread</span>
            <KeyboardHint subtle>T</KeyboardHint>
          </button>
        )}
        {onProposeTimes && (
          <button
            type="button"
            className="hearth-btn-primary cal-peek-action-btn"
            data-testid="peek-propose-times-btn"
            onClick={onProposeTimes}
            title="Paint available slots on Calendar to share in email"
          >
            <Icon name="calendar" size={12} />
            <span>Propose times</span>
          </button>
        )}
      </footer>
    </aside>
  );
}
