-- Remove orphaned account-backed calendars whose owning account was deleted
-- (previously left behind because calendars.account_id used ON DELETE SET NULL
-- and account removal skipped deleting local Google calendars), along with any
-- leftover local-only calendars. Valid CalDAV calendars intentionally store
-- account_id = NULL because CalDAV accounts live in config.toml and are kept.
DELETE FROM calendar_event_attendees
WHERE event_id IN (
    SELECT id FROM calendar_events
    WHERE calendar_id IN (
        SELECT id FROM calendars
        WHERE provider = 'local'
           OR is_local_only = 1
           OR (provider = 'google' AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts)))
           OR (provider != 'caldav' AND account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts))
    )
);

DELETE FROM private_event_notes
WHERE event_id IN (
    SELECT id FROM calendar_events
    WHERE calendar_id IN (
        SELECT id FROM calendars
        WHERE provider = 'local'
           OR is_local_only = 1
           OR (provider = 'google' AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts)))
           OR (provider != 'caldav' AND account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts))
    )
);

DELETE FROM calendar_events
WHERE calendar_id IN (
    SELECT id FROM calendars
    WHERE provider = 'local'
       OR is_local_only = 1
       OR (provider = 'google' AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts)))
       OR (provider != 'caldav' AND account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts))
);

DELETE FROM calendars
WHERE provider = 'local'
   OR is_local_only = 1
   OR (provider = 'google' AND (account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts)))
   OR (provider != 'caldav' AND account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts));

-- Clean up any dangling child rows referencing removed calendars or events.
DELETE FROM calendar_events
WHERE calendar_id NOT IN (SELECT id FROM calendars);

DELETE FROM calendar_event_attendees
WHERE event_id NOT IN (SELECT id FROM calendar_events);

DELETE FROM private_event_notes
WHERE event_id NOT IN (SELECT id FROM calendar_events);
