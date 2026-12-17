CREATE TABLE IF NOT EXISTS calendars (
    id TEXT PRIMARY KEY,
    account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL,
    space_id TEXT REFERENCES spaces(id) ON DELETE SET NULL,
    provider TEXT NOT NULL DEFAULT 'local' CHECK (provider IN ('local', 'caldav', 'google')),
    provider_calendar_id TEXT,
    name TEXT NOT NULL,
    color_preset TEXT NOT NULL CHECK (color_preset IN ('cobalt', 'emerald', 'amber', 'rose', 'violet', 'teal')),
    is_primary INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0, 1)),
    is_visible INTEGER NOT NULL DEFAULT 1 CHECK (is_visible IN (0, 1)),
    is_read_only INTEGER NOT NULL DEFAULT 0 CHECK (is_read_only IN (0, 1)),
    is_local_only INTEGER NOT NULL DEFAULT 1 CHECK (is_local_only IN (0, 1)),
    sync_token TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT PRIMARY KEY,
    calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
    uid TEXT NOT NULL,
    provider_event_id TEXT,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    location TEXT,
    video_url TEXT,
    start_at TEXT NOT NULL,
    end_at TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    is_all_day INTEGER NOT NULL DEFAULT 0 CHECK (is_all_day IN (0, 1)),
    rrule TEXT,
    status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'tentative', 'cancelled')),
    self_rsvp TEXT NOT NULL DEFAULT 'accepted' CHECK (self_rsvp IN ('accepted', 'tentative', 'declined', 'needs_action')),
    organizer_email TEXT,
    organizer_name TEXT,
    linked_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL,
    is_timeblock INTEGER NOT NULL DEFAULT 0 CHECK (is_timeblock IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS calendar_event_attendees (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES calendar_events(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    display_name TEXT,
    rsvp_status TEXT NOT NULL DEFAULT 'needs_action' CHECK (rsvp_status IN ('accepted', 'tentative', 'declined', 'needs_action')),
    is_optional INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0, 1)),
    is_organizer INTEGER NOT NULL DEFAULT 0 CHECK (is_organizer IN (0, 1))
);

CREATE TABLE IF NOT EXISTS private_event_notes (
    event_id TEXT PRIMARY KEY REFERENCES calendar_events(id) ON DELETE CASCADE,
    markdown TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calendars_space_sort
    ON calendars (space_id, sort_order ASC);

CREATE INDEX IF NOT EXISTS idx_calendar_events_range
    ON calendar_events (start_at ASC, end_at ASC);

CREATE INDEX IF NOT EXISTS idx_calendar_events_cal_range
    ON calendar_events (calendar_id, start_at ASC);

CREATE INDEX IF NOT EXISTS idx_calendar_events_uid
    ON calendar_events (uid);

CREATE INDEX IF NOT EXISTS idx_calendar_events_linked_thread
    ON calendar_events (linked_thread_id);

CREATE INDEX IF NOT EXISTS idx_calendar_event_attendees_event
    ON calendar_event_attendees (event_id);

INSERT OR IGNORE INTO calendars (
    id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
    is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
    created_at, updated_at
) VALUES (
    'cal-local-personal', NULL, NULL, 'local', NULL, 'Personal', 'emerald',
    1, 1, 0, 1, NULL, 0,
    '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
);
