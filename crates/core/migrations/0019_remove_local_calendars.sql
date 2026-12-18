-- Remove all local-only calendars (including the seeded Personal calendar) and
-- any associated events, attendees, and private notes.
DELETE FROM calendar_event_attendees
WHERE event_id IN (
    SELECT id FROM calendar_events
    WHERE calendar_id IN (SELECT id FROM calendars WHERE provider = 'local' OR is_local_only = 1)
);

DELETE FROM private_event_notes
WHERE event_id IN (
    SELECT id FROM calendar_events
    WHERE calendar_id IN (SELECT id FROM calendars WHERE provider = 'local' OR is_local_only = 1)
);

DELETE FROM calendar_events
WHERE calendar_id IN (SELECT id FROM calendars WHERE provider = 'local' OR is_local_only = 1);

DELETE FROM calendars WHERE provider = 'local' OR is_local_only = 1;
