import { useEffect, useMemo, useState } from "react";
import type { CalendarEvent, CalendarRsvpStatus } from "../../contracts";
import { Icon } from "../shared/Icon";
import {
  eventStartLocalDay,
  findConflictingEvent,
  formatEventDuration,
  formatEventTimeRange,
  formatFullDateLabel,
} from "./calendarState";
import type { ExtractedThreadInvite } from "./icsPreview";
import "./calendar.css";

export interface ThreadInviteCardProps {
  invite: ExtractedThreadInvite;
  calendarEvents: readonly CalendarEvent[];
  existingEvent?: CalendarEvent | null;
  onConfirmRsvp: (invite: ExtractedThreadInvite, rsvp: CalendarRsvpStatus) => Promise<void> | void;
  onViewInCalendar: (eventId?: string) => void;
}

export function ThreadInviteCard({
  invite,
  calendarEvents,
  existingEvent = null,
  onConfirmRsvp,
  onViewInCalendar,
}: ThreadInviteCardProps) {
  const [selectedRsvp, setSelectedRsvp] = useState<CalendarRsvpStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelectedRsvp(null);
    setSaving(false);
    setError(null);
  }, [invite.uid]);

  const conflict = useMemo(() => {
    if (invite.isAllDay) return null;
    return findConflictingEvent(
      calendarEvents,
      invite.startAt,
      invite.endAt,
      existingEvent?.id,
    );
  }, [calendarEvents, invite.isAllDay, invite.startAt, invite.endAt, existingEvent?.id]);

  const activeRsvp = selectedRsvp ?? existingEvent?.self_rsvp ?? null;
  const displayDate = useMemo(
    () => eventStartLocalDay(invite.startAt, invite.isAllDay),
    [invite.startAt, invite.isAllDay],
  );
  const monthShort = displayDate
    .toLocaleDateString(undefined, { month: "short" })
    .toUpperCase();
  const dayNum = displayDate.getDate();

  const handleConfirm = async () => {
    if (!selectedRsvp) return;
    setSaving(true);
    setError(null);
    try {
      await onConfirmRsvp(invite, selectedRsvp);
      setSelectedRsvp(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const rsvpLabel = (status: CalendarRsvpStatus) =>
    status === "accepted" ? "Yes" : status === "tentative" ? "Maybe" : "No";

  return (
    <section
      className="cal-thread-invite-card"
      aria-label="Calendar invitation"
      data-testid="thread-invite-card"
    >
      <div className="cal-invite-main">
        <div className="cal-date-tile" aria-hidden="true">
          <span className="cal-date-tile-month">{monthShort}</span>
          <span className="cal-date-tile-day tabular">{dayNum}</span>
        </div>

        <div className="cal-invite-details">
          <div className="cal-invite-title">{invite.title}</div>
          <div className="cal-invite-meta tabular">
            <span>{formatFullDateLabel(displayDate)}</span>
            <span>·</span>
            <span>
              {invite.isAllDay
                ? "All-day"
                : `${formatEventTimeRange(invite.startAt.toISOString(), invite.endAt.toISOString())} (${formatEventDuration(invite.startAt.toISOString(), invite.endAt.toISOString())})`}
            </span>
            {invite.location && (
              <>
                <span>·</span>
                <span>{invite.location}</span>
              </>
            )}
          </div>
          <div className="cal-invite-badges">
            {conflict ? (
              <span className="cal-conflict-pill" data-testid="invite-conflict-badge">
                <Icon name="warning" size={12} />
                <span>Overlaps {conflict.title}</span>
              </span>
            ) : (
              <span className="cal-privacy-pill" data-testid="invite-free-badge">
                <Icon name="check" size={12} />
                <span>You&apos;re free at this time</span>
              </span>
            )}
            {invite.videoUrl && (
              <span className="hearth-chip">
                <Icon name="video" size={12} />
                <span>Video call</span>
              </span>
            )}
          </div>
        </div>

        <div className="cal-invite-actions">
          <div className="cal-rsvp-group" role="group" aria-label="Invitation RSVP">
            {(["accepted", "tentative", "declined"] as const).map((status) => (
              <button
                key={status}
                type="button"
                className={`cal-rsvp-btn ${activeRsvp === status ? `is-${status}` : ""}`}
                onClick={() => setSelectedRsvp(status)}
              >
                {rsvpLabel(status)}
              </button>
            ))}
          </div>
          {selectedRsvp && (
            <button
              type="button"
              className="cal-send-cta"
              disabled={saving}
              data-testid="invite-confirm-rsvp-btn"
              onClick={() => void handleConfirm()}
            >
              <Icon name="check" size={14} />
              <span>
                {saving
                  ? "Saving…"
                  : `Save RSVP (${rsvpLabel(selectedRsvp)}) & Add to Calendar`}
              </span>
            </button>
          )}
          <button
            type="button"
            className="hearth-btn-ghost"
            onClick={() => onViewInCalendar(existingEvent?.id)}
          >
            <Icon name="calendar" size={12} />
            <span>{existingEvent ? "View in Calendar" : "Open Calendar"}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="cal-conflict-pill" role="alert">
          <Icon name="warning" size={12} />
          <span>{error}</span>
        </div>
      )}
    </section>
  );
}
