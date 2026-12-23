//! Local-first Calendar domain types and encrypted SQLCipher storage operations.
//!
//! Private notes live in the dedicated `private_event_notes` table and are never
//! included in `.ics` exports or external provider sync payloads.

use std::collections::HashMap;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Deserializer, Serialize};
use uuid::Uuid;

use crate::db::Database;
use crate::error::{HearthError, Result};
use crate::ics::{export_events_to_ics, extract_video_url, parse_ics_events};
use crate::types::SpaceColorPreset;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalendarProviderKind {
    Local,
    Caldav,
    Google,
}

impl CalendarProviderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Local => "local",
            Self::Caldav => "caldav",
            Self::Google => "google",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "caldav" => Self::Caldav,
            "google" => Self::Google,
            _ => Self::Local,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventStatus {
    Confirmed,
    Tentative,
    Cancelled,
}

impl EventStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Confirmed => "confirmed",
            Self::Tentative => "tentative",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "tentative" => Self::Tentative,
            "cancelled" => Self::Cancelled,
            _ => Self::Confirmed,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RsvpStatus {
    Accepted,
    Tentative,
    Declined,
    NeedsAction,
}

impl RsvpStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::Tentative => "tentative",
            Self::Declined => "declined",
            Self::NeedsAction => "needs_action",
        }
    }

    pub fn parse(value: &str) -> Self {
        match value.trim().to_ascii_lowercase().as_str() {
            "accepted" => Self::Accepted,
            "tentative" => Self::Tentative,
            "declined" => Self::Declined,
            _ => Self::NeedsAction,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Calendar {
    pub id: String,
    pub account_id: Option<String>,
    pub space_id: Option<String>,
    pub provider: CalendarProviderKind,
    pub provider_calendar_id: Option<String>,
    pub name: String,
    pub color_preset: SpaceColorPreset,
    pub is_primary: bool,
    pub is_visible: bool,
    pub is_read_only: bool,
    pub is_local_only: bool,
    pub sync_token: Option<String>,
    pub sort_order: i64,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateCalendarRequest {
    pub name: String,
    pub color_preset: SpaceColorPreset,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default = "default_true")]
    pub is_local_only: bool,
}

fn deserialize_double_option<'de, T, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCalendarRequest {
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub color_preset: Option<SpaceColorPreset>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub space_id: Option<Option<String>>,
    #[serde(default)]
    pub is_visible: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CalendarAttendee {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub event_id: String,
    pub email: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default = "default_rsvp_needs_action")]
    pub rsvp_status: RsvpStatus,
    #[serde(default)]
    pub is_optional: bool,
    #[serde(default)]
    pub is_organizer: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CalendarEvent {
    pub id: String,
    pub calendar_id: String,
    pub uid: String,
    pub provider_event_id: Option<String>,
    pub title: String,
    pub description: String,
    pub location: Option<String>,
    pub video_url: Option<String>,
    pub start_at: DateTime<Utc>,
    pub end_at: DateTime<Utc>,
    pub timezone: String,
    pub is_all_day: bool,
    pub rrule: Option<String>,
    pub status: EventStatus,
    pub self_rsvp: RsvpStatus,
    pub organizer_email: Option<String>,
    pub organizer_name: Option<String>,
    pub linked_thread_id: Option<String>,
    pub is_timeblock: bool,
    #[serde(default)]
    pub attendees: Vec<CalendarAttendee>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListCalendarEventsRequest {
    #[serde(default)]
    pub range_start: Option<DateTime<Utc>>,
    #[serde(default)]
    pub range_end: Option<DateTime<Utc>>,
    #[serde(default)]
    pub calendar_ids: Option<Vec<String>>,
    #[serde(default)]
    pub space_id: Option<String>,
    #[serde(default)]
    pub include_hidden: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateCalendarEventRequest {
    pub calendar_id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub location: Option<String>,
    #[serde(default)]
    pub video_url: Option<String>,
    pub start_at: DateTime<Utc>,
    pub end_at: DateTime<Utc>,
    #[serde(default = "default_timezone")]
    pub timezone: String,
    #[serde(default)]
    pub is_all_day: bool,
    #[serde(default)]
    pub rrule: Option<String>,
    #[serde(default = "default_event_status")]
    pub status: EventStatus,
    #[serde(default = "default_rsvp_accepted")]
    pub self_rsvp: RsvpStatus,
    #[serde(default)]
    pub organizer_email: Option<String>,
    #[serde(default)]
    pub organizer_name: Option<String>,
    #[serde(default)]
    pub linked_thread_id: Option<String>,
    #[serde(default)]
    pub is_timeblock: bool,
    #[serde(default)]
    pub attendees: Vec<CalendarAttendee>,
    #[serde(default)]
    pub uid: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCalendarEventRequest {
    pub id: String,
    #[serde(default)]
    pub calendar_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub location: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub video_url: Option<Option<String>>,
    #[serde(default)]
    pub start_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub end_at: Option<DateTime<Utc>>,
    #[serde(default)]
    pub timezone: Option<String>,
    #[serde(default)]
    pub is_all_day: Option<bool>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub rrule: Option<Option<String>>,
    #[serde(default)]
    pub status: Option<EventStatus>,
    #[serde(default)]
    pub self_rsvp: Option<RsvpStatus>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub linked_thread_id: Option<Option<String>>,
    #[serde(default)]
    pub is_timeblock: Option<bool>,
    #[serde(default)]
    pub attendees: Option<Vec<CalendarAttendee>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrivateEventNote {
    pub event_id: String,
    pub markdown: String,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportIcsRequest {
    pub calendar_id: String,
    pub ics_content: String,
    #[serde(default)]
    pub linked_thread_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImportIcsResult {
    pub imported: Vec<CalendarEvent>,
    pub updated_count: usize,
    pub skipped_count: usize,
}

fn default_true() -> bool {
    true
}
fn default_timezone() -> String {
    "UTC".to_string()
}
fn default_event_status() -> EventStatus {
    EventStatus::Confirmed
}
fn default_rsvp_accepted() -> RsvpStatus {
    RsvpStatus::Accepted
}
fn default_rsvp_needs_action() -> RsvpStatus {
    RsvpStatus::NeedsAction
}

/// Validates a user-supplied or extracted video URL (strictly `https://`, no whitespace/controls).
pub fn sanitize_video_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if !trimmed.starts_with("https://") {
        return None;
    }
    if trimmed.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some(trimmed.to_string())
}

fn parse_rfc3339_utc(s: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(s)
        .map(|dt| dt.with_timezone(&Utc))
        .unwrap_or_else(|_| Utc::now())
}

fn row_to_calendar(row: &rusqlite::Row<'_>) -> rusqlite::Result<Calendar> {
    let provider_raw: String = row.get(3)?;
    let color_raw: String = row.get(6)?;
    let created_raw: String = row.get(13)?;
    let updated_raw: String = row.get(14)?;
    Ok(Calendar {
        id: row.get(0)?,
        account_id: row.get(1)?,
        space_id: row.get(2)?,
        provider: CalendarProviderKind::parse(&provider_raw),
        provider_calendar_id: row.get(4)?,
        name: row.get(5)?,
        color_preset: SpaceColorPreset::parse(&color_raw).unwrap_or(SpaceColorPreset::Cobalt),
        is_primary: row.get::<_, i64>(7)? != 0,
        is_visible: row.get::<_, i64>(8)? != 0,
        is_read_only: row.get::<_, i64>(9)? != 0,
        is_local_only: row.get::<_, i64>(10)? != 0,
        sync_token: row.get(11)?,
        sort_order: row.get(12)?,
        created_at: parse_rfc3339_utc(&created_raw),
        updated_at: parse_rfc3339_utc(&updated_raw),
    })
}

fn load_attendees_for_events(
    conn: &Connection,
    event_ids: &[String],
) -> Result<HashMap<String, Vec<CalendarAttendee>>> {
    let mut map: HashMap<String, Vec<CalendarAttendee>> = HashMap::new();
    if event_ids.is_empty() {
        return Ok(map);
    }
    let placeholders = vec!["?"; event_ids.len()].join(", ");
    let sql = format!(
        "SELECT id, event_id, email, display_name, rsvp_status, is_optional, is_organizer
         FROM calendar_event_attendees
         WHERE event_id IN ({placeholders})
         ORDER BY is_organizer DESC, email ASC"
    );
    let mut stmt = conn.prepare(&sql)?;
    let params_refs: Vec<&dyn rusqlite::ToSql> = event_ids
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect();
    let rows = stmt.query_map(params_refs.as_slice(), |row| {
        let rsvp_raw: String = row.get(4)?;
        Ok(CalendarAttendee {
            id: row.get(0)?,
            event_id: row.get(1)?,
            email: row.get(2)?,
            display_name: row.get(3)?,
            rsvp_status: RsvpStatus::parse(&rsvp_raw),
            is_optional: row.get::<_, i64>(5)? != 0,
            is_organizer: row.get::<_, i64>(6)? != 0,
        })
    })?;
    for att in rows {
        let att = att?;
        map.entry(att.event_id.clone()).or_default().push(att);
    }
    Ok(map)
}

fn row_to_event_without_attendees(row: &rusqlite::Row<'_>) -> rusqlite::Result<CalendarEvent> {
    let start_raw: String = row.get(8)?;
    let end_raw: String = row.get(9)?;
    let status_raw: String = row.get(13)?;
    let rsvp_raw: String = row.get(14)?;
    let created_raw: String = row.get(19)?;
    let updated_raw: String = row.get(20)?;
    Ok(CalendarEvent {
        id: row.get(0)?,
        calendar_id: row.get(1)?,
        uid: row.get(2)?,
        provider_event_id: row.get(3)?,
        title: row.get(4)?,
        description: row.get(5)?,
        location: row.get(6)?,
        video_url: row.get(7)?,
        start_at: parse_rfc3339_utc(&start_raw),
        end_at: parse_rfc3339_utc(&end_raw),
        timezone: row.get(10)?,
        is_all_day: row.get::<_, i64>(11)? != 0,
        rrule: row.get(12)?,
        status: EventStatus::parse(&status_raw),
        self_rsvp: RsvpStatus::parse(&rsvp_raw),
        organizer_email: row.get(15)?,
        organizer_name: row.get(16)?,
        linked_thread_id: row.get(17)?,
        is_timeblock: row.get::<_, i64>(18)? != 0,
        attendees: Vec::new(),
        created_at: parse_rfc3339_utc(&created_raw),
        updated_at: parse_rfc3339_utc(&updated_raw),
    })
}

fn replace_event_attendees(
    conn: &Connection,
    event_id: &str,
    attendees: &[CalendarAttendee],
) -> Result<()> {
    conn.execute(
        "DELETE FROM calendar_event_attendees WHERE event_id = ?1",
        params![event_id],
    )?;
    for att in attendees {
        let email = att.email.trim();
        if email.is_empty() {
            continue;
        }
        let att_id = if att.id.trim().is_empty() {
            format!("att-{}", Uuid::new_v4())
        } else {
            att.id.clone()
        };
        conn.execute(
            "INSERT INTO calendar_event_attendees (
                id, event_id, email, display_name, rsvp_status, is_optional, is_organizer
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                att_id,
                event_id,
                email,
                att.display_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                att.rsvp_status.as_str(),
                i64::from(att.is_optional),
                i64::from(att.is_organizer),
            ],
        )?;
    }
    Ok(())
}

impl Database {
    pub fn list_calendars(&self) -> Result<Vec<Calendar>> {
        self.with_connection(|conn| {
            let mut stmt = conn.prepare(
                "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                 FROM calendars
                 ORDER BY is_primary DESC, sort_order ASC, name COLLATE NOCASE ASC",
            )?;
            let rows = stmt.query_map([], row_to_calendar)?;
            let mut calendars = Vec::new();
            for row in rows {
                calendars.push(row?);
            }
            Ok(calendars)
        })
    }

    pub fn create_calendar(&self, _req: &CreateCalendarRequest) -> Result<Calendar> {
        Err(HearthError::Config(
            "Local-only calendars are not supported. Connect Google Calendar or a CalDAV calendar in Settings."
                .to_string(),
        ))
    }

    pub fn create_caldav_calendar(
        &self,
        name: &str,
        color_preset: SpaceColorPreset,
        provider_calendar_id: &str,
        sync_token: Option<&str>,
    ) -> Result<Calendar> {
        let trimmed = name.trim();
        let safe_name: String = if trimmed.is_empty() {
            "Calendar".to_string()
        } else {
            trimmed.chars().take(48).collect()
        };
        let now_str = Utc::now().to_rfc3339();
        let id = format!("cal-{}", Uuid::new_v4());

        self.with_connection(|conn| {
            let max_order: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sort_order), -1) FROM calendars",
                [],
                |row| row.get(0),
            )?;
            let sort_order = max_order + 1;
            conn.execute(
                "INSERT INTO calendars (
                    id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                    is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                    created_at, updated_at
                ) VALUES (?1, NULL, NULL, 'caldav', ?2, ?3, ?4, 0, 1, 0, 0, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    provider_calendar_id,
                    safe_name,
                    color_preset.as_str(),
                    sync_token,
                    sort_order,
                    now_str,
                    now_str,
                ],
            )?;
            let cal = conn.query_row(
                "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                 FROM calendars WHERE id = ?1",
                params![id],
                row_to_calendar,
            )?;
            Ok(cal)
        })
    }

    pub fn get_calendar(&self, calendar_id: &str) -> Result<Option<Calendar>> {
        self.with_connection(|conn| {
            conn.query_row(
                "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                 FROM calendars WHERE id = ?1",
                params![calendar_id],
                row_to_calendar,
            )
            .optional()
            .map_err(Into::into)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn upsert_google_calendar(
        &self,
        account_id: &str,
        provider_calendar_id: &str,
        name: &str,
        color_preset: SpaceColorPreset,
        is_primary: bool,
        is_read_only: bool,
        space_id: Option<&str>,
    ) -> Result<Calendar> {
        let trimmed = name.trim();
        let safe_name: String = if trimmed.is_empty() {
            "Google Calendar".to_string()
        } else {
            trimmed.chars().take(48).collect()
        };
        let now_str = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            let existing_id: Option<String> = conn
                .query_row(
                    "SELECT id FROM calendars
                     WHERE provider = 'google' AND account_id = ?1 AND provider_calendar_id = ?2",
                    params![account_id, provider_calendar_id],
                    |row| row.get(0),
                )
                .optional()?;

            let id = if let Some(eid) = existing_id {
                conn.execute(
                    "UPDATE calendars
                     SET name = ?1, is_primary = ?2, is_read_only = ?3, space_id = COALESCE(space_id, ?4), updated_at = ?5
                     WHERE id = ?6",
                    params![
                        safe_name,
                        i64::from(is_primary),
                        i64::from(is_read_only),
                        space_id,
                        now_str,
                        eid
                    ],
                )?;
                eid
            } else {
                let new_id = format!("cal-{}", Uuid::new_v4());
                let max_order: i64 = conn.query_row(
                    "SELECT COALESCE(MAX(sort_order), -1) FROM calendars",
                    [],
                    |row| row.get(0),
                )?;
                conn.execute(
                    "INSERT INTO calendars (
                        id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                    ) VALUES (?1, ?2, ?3, 'google', ?4, ?5, ?6, ?7, 1, ?8, 0, NULL, ?9, ?10, ?11)",
                    params![
                        new_id,
                        account_id,
                        space_id,
                        provider_calendar_id,
                        safe_name,
                        color_preset.as_str(),
                        i64::from(is_primary),
                        i64::from(is_read_only),
                        max_order + 1,
                        now_str,
                        now_str,
                    ],
                )?;
                new_id
            };

            let cal = conn.query_row(
                "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                 FROM calendars WHERE id = ?1",
                params![id],
                row_to_calendar,
            )?;
            Ok(cal)
        })
    }

    pub fn update_calendar_sync_token(
        &self,
        calendar_id: &str,
        sync_token: Option<&str>,
    ) -> Result<()> {
        let now_str = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            conn.execute(
                "UPDATE calendars SET sync_token = ?1, updated_at = ?2 WHERE id = ?3",
                params![sync_token, now_str, calendar_id],
            )?;
            Ok(())
        })
    }

    pub fn update_calendar(&self, req: &UpdateCalendarRequest) -> Result<Calendar> {
        let now_str = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            let existing: Calendar = conn
                .query_row(
                    "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                            is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                            created_at, updated_at
                     FROM calendars WHERE id = ?1",
                    params![req.id],
                    row_to_calendar,
                )
                .optional()?
                .ok_or_else(|| HearthError::Config(format!("Calendar not found: {}", req.id)))?;

            let name = match &req.name {
                Some(n) => {
                    let trimmed = n.trim();
                    if trimmed.is_empty() {
                        return Err(HearthError::Config(
                            "Calendar name cannot be empty.".to_string(),
                        ));
                    }
                    if trimmed.chars().count() > 48 {
                        return Err(HearthError::Config(
                            "Calendar name must be 48 characters or fewer.".to_string(),
                        ));
                    }
                    trimmed.to_string()
                }
                None => existing.name,
            };
            let color_preset = req.color_preset.unwrap_or(existing.color_preset);
            let space_id = match &req.space_id {
                Some(inner) => inner.clone(),
                None => existing.space_id,
            };
            let is_visible = req.is_visible.unwrap_or(existing.is_visible);

            conn.execute(
                "UPDATE calendars
                 SET name = ?1, color_preset = ?2, space_id = ?3, is_visible = ?4, updated_at = ?5
                 WHERE id = ?6",
                params![
                    name,
                    color_preset.as_str(),
                    space_id,
                    i64::from(is_visible),
                    now_str,
                    req.id,
                ],
            )?;
            let updated = conn.query_row(
                "SELECT id, account_id, space_id, provider, provider_calendar_id, name, color_preset,
                        is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order,
                        created_at, updated_at
                 FROM calendars WHERE id = ?1",
                params![req.id],
                row_to_calendar,
            )?;
            Ok(updated)
        })
    }

    pub fn delete_calendar(&self, calendar_id: &str) -> Result<()> {
        self.with_connection(|conn| {
            let exists: Option<i64> = conn
                .query_row(
                    "SELECT 1 FROM calendars WHERE id = ?1",
                    params![calendar_id],
                    |row| row.get(0),
                )
                .optional()?;
            if exists.is_none() {
                return Err(HearthError::Config(format!(
                    "Calendar not found: {calendar_id}"
                )));
            }
            conn.execute("DELETE FROM calendars WHERE id = ?1", params![calendar_id])?;
            Ok(())
        })
    }

    pub fn list_calendar_events(
        &self,
        req: &ListCalendarEventsRequest,
    ) -> Result<Vec<CalendarEvent>> {
        self.with_connection(|conn| {
            let mut sql = String::from(
                "SELECT e.id, e.calendar_id, e.uid, e.provider_event_id, e.title, e.description,
                        e.location, e.video_url, e.start_at, e.end_at, e.timezone, e.is_all_day,
                        e.rrule, e.status, e.self_rsvp, e.organizer_email, e.organizer_name,
                        e.linked_thread_id, e.is_timeblock, e.created_at, e.updated_at
                 FROM calendar_events e
                 INNER JOIN calendars c ON c.id = e.calendar_id
                 WHERE 1=1",
            );
            let mut bound: Vec<String> = Vec::new();
            if !req.include_hidden {
                sql.push_str(" AND c.is_visible = 1");
            }
            if let Some(ref space_id) = req.space_id {
                sql.push_str(" AND c.space_id = ?");
                bound.push(space_id.clone());
            }
            if let Some(range_start) = req.range_start {
                sql.push_str(" AND e.end_at > ?");
                bound.push(range_start.to_rfc3339());
            }
            if let Some(range_end) = req.range_end {
                sql.push_str(" AND e.start_at < ?");
                bound.push(range_end.to_rfc3339());
            }
            if let Some(ref ids) = req.calendar_ids {
                if ids.is_empty() {
                    return Ok(Vec::new());
                }
                let placeholders = vec!["?"; ids.len()].join(", ");
                sql.push_str(&format!(" AND e.calendar_id IN ({placeholders})"));
                bound.extend(ids.iter().cloned());
            }
            sql.push_str(" ORDER BY e.start_at ASC, e.id ASC");

            let mut stmt = conn.prepare(&sql)?;
            let params_refs: Vec<&dyn rusqlite::ToSql> = bound
                .iter()
                .map(|s| s as &dyn rusqlite::ToSql)
                .collect();
            let rows = stmt.query_map(params_refs.as_slice(), row_to_event_without_attendees)?;
            let mut filtered = Vec::new();
            for row in rows {
                filtered.push(row?);
            }

            let event_ids: Vec<String> = filtered.iter().map(|e| e.id.clone()).collect();
            let mut att_map = load_attendees_for_events(conn, &event_ids)?;
            for ev in &mut filtered {
                if let Some(atts) = att_map.remove(&ev.id) {
                    ev.attendees = atts;
                }
            }
            Ok(filtered)
        })
    }

    pub fn get_calendar_event(&self, event_id: &str) -> Result<Option<CalendarEvent>> {
        self.with_connection(|conn| {
            let maybe = conn
                .query_row(
                    "SELECT id, calendar_id, uid, provider_event_id, title, description,
                            location, video_url, start_at, end_at, timezone, is_all_day,
                            rrule, status, self_rsvp, organizer_email, organizer_name,
                            linked_thread_id, is_timeblock, created_at, updated_at
                     FROM calendar_events WHERE id = ?1",
                    params![event_id],
                    row_to_event_without_attendees,
                )
                .optional()?;
            let Some(mut ev) = maybe else {
                return Ok(None);
            };
            let mut att_map = load_attendees_for_events(conn, std::slice::from_ref(&ev.id))?;
            ev.attendees = att_map.remove(&ev.id).unwrap_or_default();
            Ok(Some(ev))
        })
    }

    pub fn create_calendar_event(&self, req: &CreateCalendarEventRequest) -> Result<CalendarEvent> {
        let title = req.title.trim();
        if title.is_empty() {
            return Err(HearthError::Config(
                "Event title cannot be empty.".to_string(),
            ));
        }
        if req.end_at <= req.start_at {
            return Err(HearthError::Config(
                "Event end time must be after start time.".to_string(),
            ));
        }
        let target_cal = self.get_calendar(&req.calendar_id)?.ok_or_else(|| {
            HearthError::Config(format!("Calendar not found: {}", req.calendar_id))
        })?;
        if target_cal.is_read_only {
            return Err(HearthError::Config(
                "This calendar is read-only and cannot be modified.".to_string(),
            ));
        }

        let id = format!("evt-{}", Uuid::new_v4());
        let uid = req
            .uid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("{id}@hearth.local"));
        let now = Utc::now().to_rfc3339();
        let video_url = sanitize_video_url(req.video_url.as_deref())
            .or_else(|| req.location.as_deref().and_then(extract_video_url))
            .or_else(|| extract_video_url(&req.description));
        let location = req
            .location
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let tz = if req.timezone.trim().is_empty() {
            "UTC".to_string()
        } else {
            req.timezone.trim().to_string()
        };

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO calendar_events (
                    id, calendar_id, uid, provider_event_id, title, description, location,
                    video_url, start_at, end_at, timezone, is_all_day, rrule, status,
                    self_rsvp, organizer_email, organizer_name, linked_thread_id, is_timeblock,
                    created_at, updated_at
                ) VALUES (
                    ?1, ?2, ?3, NULL, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                    ?14, ?15, ?16, ?17, ?18, ?19, ?20
                )",
                params![
                    id,
                    req.calendar_id,
                    uid,
                    title,
                    req.description,
                    location,
                    video_url,
                    req.start_at.to_rfc3339(),
                    req.end_at.to_rfc3339(),
                    tz,
                    i64::from(req.is_all_day),
                    req.rrule,
                    req.status.as_str(),
                    req.self_rsvp.as_str(),
                    req.organizer_email,
                    req.organizer_name,
                    req.linked_thread_id,
                    i64::from(req.is_timeblock),
                    now,
                    now,
                ],
            )?;
            replace_event_attendees(&tx, &id, &req.attendees)?;
            tx.commit()?;
            Ok(())
        })?;

        self.get_calendar_event(&id)?
            .ok_or_else(|| HearthError::Config("Failed to load created calendar event".to_string()))
    }

    pub fn update_calendar_event(&self, req: &UpdateCalendarEventRequest) -> Result<CalendarEvent> {
        let existing = self
            .get_calendar_event(&req.id)?
            .ok_or_else(|| HearthError::Config(format!("Calendar event not found: {}", req.id)))?;
        if let Some(existing_cal) = self.get_calendar(&existing.calendar_id)? {
            if existing_cal.is_read_only {
                return Err(HearthError::Config(
                    "This calendar is read-only and cannot be modified.".to_string(),
                ));
            }
        }
        if let Some(ref next_cal_id) = req.calendar_id {
            if next_cal_id != &existing.calendar_id {
                let target_cal = self.get_calendar(next_cal_id)?.ok_or_else(|| {
                    HearthError::Config(format!("Calendar not found: {next_cal_id}"))
                })?;
                if target_cal.is_read_only {
                    return Err(HearthError::Config(
                        "Cannot move an event into a read-only calendar.".to_string(),
                    ));
                }
            }
        }

        let title = match &req.title {
            Some(t) => {
                let trimmed = t.trim();
                if trimmed.is_empty() {
                    return Err(HearthError::Config(
                        "Event title cannot be empty.".to_string(),
                    ));
                }
                trimmed.to_string()
            }
            None => existing.title,
        };
        let start_at = req.start_at.unwrap_or(existing.start_at);
        let end_at = req.end_at.unwrap_or(existing.end_at);
        if end_at <= start_at {
            return Err(HearthError::Config(
                "Event end time must be after start time.".to_string(),
            ));
        }

        let calendar_id = req.calendar_id.clone().unwrap_or(existing.calendar_id);
        let description = req.description.clone().unwrap_or(existing.description);
        let location = match &req.location {
            Some(inner) => inner
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            None => existing.location,
        };
        let video_url = match &req.video_url {
            Some(inner) => sanitize_video_url(inner.as_deref()),
            None => existing.video_url,
        };
        let timezone = req
            .timezone
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or(existing.timezone);
        let is_all_day = req.is_all_day.unwrap_or(existing.is_all_day);
        let rrule = match &req.rrule {
            Some(inner) => inner.clone(),
            None => existing.rrule,
        };
        let status = req.status.unwrap_or(existing.status);
        let self_rsvp = req.self_rsvp.unwrap_or(existing.self_rsvp);
        let linked_thread_id = match &req.linked_thread_id {
            Some(inner) => inner.clone(),
            None => existing.linked_thread_id,
        };
        let is_timeblock = req.is_timeblock.unwrap_or(existing.is_timeblock);
        let now = Utc::now().to_rfc3339();

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "UPDATE calendar_events
                 SET calendar_id = ?1, title = ?2, description = ?3, location = ?4,
                     video_url = ?5, start_at = ?6, end_at = ?7, timezone = ?8,
                     is_all_day = ?9, rrule = ?10, status = ?11, self_rsvp = ?12,
                     linked_thread_id = ?13, is_timeblock = ?14, updated_at = ?15
                 WHERE id = ?16",
                params![
                    calendar_id,
                    title,
                    description,
                    location,
                    video_url,
                    start_at.to_rfc3339(),
                    end_at.to_rfc3339(),
                    timezone,
                    i64::from(is_all_day),
                    rrule,
                    status.as_str(),
                    self_rsvp.as_str(),
                    linked_thread_id,
                    i64::from(is_timeblock),
                    now,
                    req.id,
                ],
            )?;
            if let Some(ref atts) = req.attendees {
                replace_event_attendees(&tx, &req.id, atts)?;
            }
            tx.commit()?;
            Ok(())
        })?;

        self.get_calendar_event(&req.id)?
            .ok_or_else(|| HearthError::Config("Failed to reload updated event".to_string()))
    }

    pub fn delete_calendar_event(&self, event_id: &str) -> Result<()> {
        let existing = self
            .get_calendar_event(event_id)?
            .ok_or_else(|| HearthError::Config(format!("Calendar event not found: {event_id}")))?;
        if let Some(cal) = self.get_calendar(&existing.calendar_id)? {
            if cal.is_read_only {
                return Err(HearthError::Config(
                    "This calendar is read-only and cannot be modified.".to_string(),
                ));
            }
        }
        self.with_connection(|conn| {
            let deleted = conn.execute(
                "DELETE FROM calendar_events WHERE id = ?1",
                params![event_id],
            )?;
            if deleted == 0 {
                return Err(HearthError::Config(format!(
                    "Calendar event not found: {event_id}"
                )));
            }
            Ok(())
        })
    }

    pub fn delete_calendar_event_by_provider_id(
        &self,
        calendar_id: &str,
        provider_event_id: &str,
    ) -> Result<bool> {
        self.with_connection(|conn| {
            let deleted = conn.execute(
                "DELETE FROM calendar_events WHERE calendar_id = ?1 AND provider_event_id = ?2",
                params![calendar_id, provider_event_id],
            )?;
            Ok(deleted > 0)
        })
    }

    pub fn set_calendar_event_provider_id(
        &self,
        event_id: &str,
        provider_event_id: &str,
        uid: Option<&str>,
    ) -> Result<()> {
        let now_str = Utc::now().to_rfc3339();
        self.with_connection(|conn| {
            if let Some(u) = uid.map(str::trim).filter(|s| !s.is_empty()) {
                conn.execute(
                    "UPDATE calendar_events
                     SET provider_event_id = ?1, uid = ?2, updated_at = ?3
                     WHERE id = ?4",
                    params![provider_event_id, u, now_str, event_id],
                )?;
            } else {
                conn.execute(
                    "UPDATE calendar_events
                     SET provider_event_id = ?1, updated_at = ?2
                     WHERE id = ?3",
                    params![provider_event_id, now_str, event_id],
                )?;
            }
            Ok(())
        })
    }

    /// Upserts a remote calendar event (e.g. from Google Calendar API v3) in place so any
    /// local `private_event_notes` FK on `event_id` is preserved across syncs.
    /// Returns `(event_id, was_inserted)`.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_remote_calendar_event(
        &self,
        calendar_id: &str,
        provider_event_id: &str,
        uid: &str,
        title: &str,
        description: &str,
        location: Option<&str>,
        video_url: Option<&str>,
        start_at: DateTime<Utc>,
        end_at: DateTime<Utc>,
        timezone: &str,
        is_all_day: bool,
        rrule: Option<&str>,
        status: EventStatus,
        self_rsvp: RsvpStatus,
        organizer_email: Option<&str>,
        organizer_name: Option<&str>,
        attendees: &[CalendarAttendee],
    ) -> Result<(String, bool)> {
        let now_str = Utc::now().to_rfc3339();
        let safe_title = if title.trim().is_empty() {
            "(No title)"
        } else {
            title.trim()
        };
        let safe_video = sanitize_video_url(video_url);
        let safe_uid = if uid.trim().is_empty() {
            format!("gcal-{provider_event_id}@google.com")
        } else {
            uid.trim().to_string()
        };
        let start_str = start_at.to_rfc3339();
        let end_str = end_at.to_rfc3339();

        self.with_connection(|conn| {
            let tx = conn.unchecked_transaction()?;
            // Match by provider_event_id first so recurring-event exceptions
            // (which share the master event's iCalUID) never overwrite the master row.
            // Fall back to uid ONLY for locally-created unpushed events (provider_event_id IS NULL).
            let existing_id: Option<String> = tx
                .query_row(
                    "SELECT id FROM calendar_events
                     WHERE calendar_id = ?1 AND provider_event_id = ?2
                     LIMIT 1",
                    params![calendar_id, provider_event_id],
                    |row| row.get(0),
                )
                .optional()?;
            let existing_id: Option<String> = match existing_id {
                Some(id) => Some(id),
                None => tx
                    .query_row(
                        "SELECT id FROM calendar_events
                         WHERE calendar_id = ?1
                           AND provider_event_id IS NULL
                           AND uid = ?2
                         LIMIT 1",
                        params![calendar_id, safe_uid],
                        |row| row.get(0),
                    )
                    .optional()?,
            };

            let (event_id, inserted) = if let Some(eid) = existing_id {
                tx.execute(
                    "UPDATE calendar_events
                     SET provider_event_id = ?1, uid = ?2, title = ?3, description = ?4,
                         location = ?5, video_url = ?6, start_at = ?7, end_at = ?8,
                         timezone = ?9, is_all_day = ?10, rrule = ?11, status = ?12,
                         self_rsvp = ?13, organizer_email = ?14, organizer_name = ?15,
                         updated_at = ?16
                     WHERE id = ?17",
                    params![
                        provider_event_id,
                        safe_uid,
                        safe_title,
                        description,
                        location.map(str::trim).filter(|s| !s.is_empty()),
                        safe_video,
                        start_str,
                        end_str,
                        timezone,
                        i64::from(is_all_day),
                        rrule,
                        status.as_str(),
                        self_rsvp.as_str(),
                        organizer_email.map(str::trim).filter(|s| !s.is_empty()),
                        organizer_name.map(str::trim).filter(|s| !s.is_empty()),
                        now_str,
                        eid,
                    ],
                )?;
                (eid, false)
            } else {
                let new_id = format!("ev-{}", Uuid::new_v4());
                tx.execute(
                    "INSERT INTO calendar_events (
                        id, calendar_id, uid, provider_event_id, title, description, location,
                        video_url, start_at, end_at, timezone, is_all_day, rrule, status,
                        self_rsvp, organizer_email, organizer_name, linked_thread_id,
                        is_timeblock, created_at, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, NULL, 0, ?18, ?19)",
                    params![
                        new_id,
                        calendar_id,
                        safe_uid,
                        provider_event_id,
                        safe_title,
                        description,
                        location.map(str::trim).filter(|s| !s.is_empty()),
                        safe_video,
                        start_str,
                        end_str,
                        timezone,
                        i64::from(is_all_day),
                        rrule,
                        status.as_str(),
                        self_rsvp.as_str(),
                        organizer_email.map(str::trim).filter(|s| !s.is_empty()),
                        organizer_name.map(str::trim).filter(|s| !s.is_empty()),
                        now_str,
                        now_str,
                    ],
                )?;
                (new_id, true)
            };

            replace_event_attendees(&tx, &event_id, attendees)?;
            tx.commit()?;
            Ok((event_id, inserted))
        })
    }

    /// Reads strictly local-only private notes for an event (never synced externally).
    pub fn get_private_event_note(&self, event_id: &str) -> Result<Option<PrivateEventNote>> {
        self.with_connection(|conn| {
            let row = conn
                .query_row(
                    "SELECT event_id, markdown, updated_at FROM private_event_notes WHERE event_id = ?1",
                    params![event_id],
                    |row| {
                        let updated_raw: String = row.get(2)?;
                        Ok(PrivateEventNote {
                            event_id: row.get(0)?,
                            markdown: row.get(1)?,
                            updated_at: parse_rfc3339_utc(&updated_raw),
                        })
                    },
                )
                .optional()?;
            Ok(row)
        })
    }

    /// Persists strictly local-only private notes for an event in SQLCipher.
    pub fn set_private_event_note(
        &self,
        event_id: &str,
        markdown: &str,
    ) -> Result<PrivateEventNote> {
        let now = Utc::now();
        let now_str = now.to_rfc3339();
        self.with_connection(|conn| {
            conn.execute(
                "INSERT INTO private_event_notes (event_id, markdown, updated_at)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT(event_id) DO UPDATE SET markdown = excluded.markdown, updated_at = excluded.updated_at",
                params![event_id, markdown, now_str],
            )?;
            Ok(PrivateEventNote {
                event_id: event_id.to_string(),
                markdown: markdown.to_string(),
                updated_at: now,
            })
        })
    }

    /// Parses an `.ics` payload and inserts or updates matching UIDs inside `calendar_id`.
    pub fn import_ics_events(&self, req: &ImportIcsRequest) -> Result<ImportIcsResult> {
        let parsed = parse_ics_events(&req.ics_content);
        if parsed.is_empty() {
            return Ok(ImportIcsResult {
                imported: Vec::new(),
                updated_count: 0,
                skipped_count: 0,
            });
        }

        let mut imported = Vec::new();
        let mut updated_count = 0usize;

        for item in parsed {
            let existing_id: Option<String> = self.with_connection(|conn| {
                conn.query_row(
                    "SELECT id FROM calendar_events WHERE calendar_id = ?1 AND uid = ?2 LIMIT 1",
                    params![req.calendar_id, item.uid],
                    |row| row.get(0),
                )
                .optional()
                .map_err(HearthError::from)
            })?;

            if let Some(eid) = existing_id {
                let updated = self.update_calendar_event(&UpdateCalendarEventRequest {
                    id: eid,
                    calendar_id: None,
                    title: Some(item.title),
                    description: Some(item.description),
                    location: Some(item.location),
                    video_url: Some(item.video_url),
                    start_at: Some(item.start_at),
                    end_at: Some(item.end_at),
                    timezone: Some(item.timezone),
                    is_all_day: Some(item.is_all_day),
                    rrule: Some(item.rrule),
                    status: Some(item.status),
                    self_rsvp: None,
                    linked_thread_id: req.linked_thread_id.clone().map(Some),
                    is_timeblock: None,
                    attendees: Some(item.attendees),
                })?;
                updated_count += 1;
                imported.push(updated);
            } else {
                let is_invite = item
                    .method
                    .as_deref()
                    .map(|m| m.eq_ignore_ascii_case("REQUEST"))
                    .unwrap_or(false)
                    || !item.attendees.is_empty();
                let created = self.create_calendar_event(&CreateCalendarEventRequest {
                    calendar_id: req.calendar_id.clone(),
                    title: item.title,
                    description: item.description,
                    location: item.location,
                    video_url: item.video_url,
                    start_at: item.start_at,
                    end_at: item.end_at,
                    timezone: item.timezone,
                    is_all_day: item.is_all_day,
                    rrule: item.rrule,
                    status: item.status,
                    self_rsvp: if is_invite {
                        RsvpStatus::NeedsAction
                    } else {
                        RsvpStatus::Accepted
                    },
                    organizer_email: item.organizer_email,
                    organizer_name: item.organizer_name,
                    linked_thread_id: req.linked_thread_id.clone(),
                    is_timeblock: false,
                    attendees: item.attendees,
                    uid: Some(item.uid),
                })?;
                imported.push(created);
            }
        }

        Ok(ImportIcsResult {
            imported,
            updated_count,
            skipped_count: 0,
        })
    }

    /// Exports all events for a calendar as RFC 5545 `.ics` (private notes strictly omitted).
    pub fn export_calendar_ics(&self, calendar_id: &str) -> Result<String> {
        let calendars = self.list_calendars()?;
        let cal = calendars
            .into_iter()
            .find(|c| c.id == calendar_id)
            .ok_or_else(|| HearthError::Config(format!("Calendar not found: {calendar_id}")))?;
        let events = self.list_calendar_events(&ListCalendarEventsRequest {
            calendar_ids: Some(vec![calendar_id.to_string()]),
            include_hidden: true,
            ..Default::default()
        })?;
        Ok(export_events_to_ics(&cal.name, &events))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Duration;

    #[test]
    fn calendar_crud_private_notes_and_ics_isolation() {
        let db = Database::open_in_memory().expect("in-memory db opens");
        let initial = db.list_calendars().expect("lists calendars");
        assert!(initial.is_empty(), "migration 0019 removes seeded local calendars");

        // Creating a local-only calendar is rejected.
        assert!(db
            .create_calendar(&CreateCalendarRequest {
                name: "Local".to_string(),
                color_preset: SpaceColorPreset::Cobalt,
                space_id: None,
                account_id: None,
                is_local_only: true,
            })
            .is_err());

        let work = db
            .create_caldav_calendar(
                "Product",
                SpaceColorPreset::Cobalt,
                "https://cal.example.com/product/",
                None,
            )
            .expect("creates synced calendar");
        assert_eq!(work.name, "Product");
        assert!(!work.is_local_only);

        let start = Utc::now();
        let end = start + Duration::hours(1);
        let ev = db
            .create_calendar_event(&CreateCalendarEventRequest {
                calendar_id: work.id.clone(),
                title: "Design Critique".to_string(),
                description: "Walk through calendar grid https://meet.google.com/aaa-bbbb-ccc"
                    .to_string(),
                location: Some("Studio A".to_string()),
                video_url: None,
                start_at: start,
                end_at: end,
                timezone: "America/Chicago".to_string(),
                is_all_day: false,
                rrule: None,
                status: EventStatus::Confirmed,
                self_rsvp: RsvpStatus::Accepted,
                organizer_email: Some("maya@example.com".to_string()),
                organizer_name: Some("Maya Lin".to_string()),
                linked_thread_id: None,
                is_timeblock: false,
                attendees: vec![CalendarAttendee {
                    id: String::new(),
                    event_id: String::new(),
                    email: "devon@example.com".to_string(),
                    display_name: Some("Devon Park".to_string()),
                    rsvp_status: RsvpStatus::Accepted,
                    is_optional: false,
                    is_organizer: false,
                }],
                uid: None,
            })
            .expect("creates event");
        assert_eq!(
            ev.video_url.as_deref(),
            Some("https://meet.google.com/aaa-bbbb-ccc")
        );
        assert_eq!(ev.attendees.len(), 1);

        // Save strictly local private note and confirm `.ics` export NEVER leaks it.
        db.set_private_event_note(&ev.id, "PRIVATE-LOCAL-ONLY-THOUGHT")
            .expect("saves private note");
        let loaded_note = db
            .get_private_event_note(&ev.id)
            .expect("reads note")
            .expect("note exists");
        assert_eq!(loaded_note.markdown, "PRIVATE-LOCAL-ONLY-THOUGHT");

        let ics = db.export_calendar_ics(&work.id).expect("exports ics");
        assert!(ics.contains("Design Critique"));
        assert!(!ics.contains("PRIVATE-LOCAL-ONLY-THOUGHT"));

        // Deleting a calendar cascades to its events; deleting missing fails.
        assert!(db.delete_calendar("cal-does-not-exist").is_err());
        db.delete_calendar(&work.id).expect("deletes work calendar");
        assert!(db.get_calendar_event(&ev.id).unwrap().is_none());
    }

    #[test]
    fn import_ics_deduplicates_by_uid() {
        let db = Database::open_in_memory().expect("in-memory db opens");
        let cal = db
            .create_caldav_calendar(
                "Work",
                SpaceColorPreset::Cobalt,
                "https://cal.example.com/work/",
                None,
            )
            .expect("creates synced calendar");
        let ics = "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\n\
UID:dedup-1@example.com\r\nDTSTART:20261217T160000Z\r\nDTEND:20261217T164500Z\r\n\
SUMMARY:Initial Title\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";

        let first = db
            .import_ics_events(&ImportIcsRequest {
                calendar_id: cal.id.clone(),
                ics_content: ics.to_string(),
                linked_thread_id: None,
            })
            .expect("first import");
        assert_eq!(first.imported.len(), 1);
        assert_eq!(first.updated_count, 0);
        assert_eq!(first.imported[0].self_rsvp, RsvpStatus::NeedsAction);

        let updated_ics = ics.replace("Initial Title", "Updated Title");
        let second = db
            .import_ics_events(&ImportIcsRequest {
                calendar_id: cal.id,
                ics_content: updated_ics,
                linked_thread_id: None,
            })
            .expect("second import");
        assert_eq!(second.imported.len(), 1);
        assert_eq!(second.updated_count, 1);
        assert_eq!(second.imported[0].title, "Updated Title");
    }

    #[test]
    fn double_option_update_distinguishes_omitted_vs_explicit_null() {
        let omitted: UpdateCalendarEventRequest =
            serde_json::from_str(r#"{"id":"ev-1","title":"Keep location"}"#).unwrap();
        assert_eq!(omitted.location, None);

        let cleared: UpdateCalendarEventRequest =
            serde_json::from_str(r#"{"id":"ev-1","location":null,"video_url":null}"#).unwrap();
        assert_eq!(cleared.location, Some(None));
        assert_eq!(cleared.video_url, Some(None));
    }

    #[test]
    fn migration_0020_removes_orphaned_google_calendars_and_preserves_valid_and_caldav() {
        let db = Database::open_in_memory().expect("in-memory db opens");
        let now = Utc::now().to_rfc3339();
        let start = (Utc::now() + Duration::hours(1)).to_rfc3339();
        let end = (Utc::now() + Duration::hours(2)).to_rfc3339();

        db.with_connection(|conn| {
            conn.execute(
                "INSERT INTO accounts (id, provider, email, display_name, created_at, updated_at)
                 VALUES ('acc-live', 'gmail', 'alex@example.com', 'Alex', ?1, ?1)",
                params![now],
            )?;
            // Valid Google calendar (existing account) -> keep.
            conn.execute(
                "INSERT INTO calendars (id, account_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sort_order, created_at, updated_at)
                 VALUES ('cal-google-live', 'acc-live', 'google', 'primary', 'Work', 'cobalt', 1, 1, 0, 0, 0, ?1, ?1)",
                params![now],
            )?;
            // Orphaned Google calendar (account_id = NULL from prior ON DELETE SET NULL) -> remove.
            conn.execute(
                "INSERT INTO calendars (id, account_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sort_order, created_at, updated_at)
                 VALUES ('cal-google-orphan-null', NULL, 'google', 'old-primary', 'Old Work', 'amber', 0, 1, 0, 0, 1, ?1, ?1)",
                params![now],
            )?;
            // Orphaned Google calendar (dangling account_id with FKs temporarily off) -> remove.
            conn.pragma_update(None, "foreign_keys", "OFF")?;
            conn.execute(
                "INSERT INTO calendars (id, account_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sort_order, created_at, updated_at)
                 VALUES ('cal-google-orphan-missing', 'acc-deleted', 'google', 'gone-primary', 'Gone', 'rose', 0, 1, 0, 0, 2, ?1, ?1)",
                params![now],
            )?;
            // Valid CalDAV calendar (account_id is intentionally NULL) -> keep.
            conn.execute(
                "INSERT INTO calendars (id, account_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sort_order, created_at, updated_at)
                 VALUES ('cal-caldav-live', NULL, 'caldav', 'caldav:cd-1:https://cal.example.com/team/', 'Team', 'emerald', 0, 1, 0, 0, 3, ?1, ?1)",
                params![now],
            )?;
            // Seed events + attendees + private notes on both orphaned and live calendars.
            for (ev_id, cal_id) in [
                ("ev-live", "cal-google-live"),
                ("ev-orphan-null", "cal-google-orphan-null"),
                ("ev-orphan-missing", "cal-google-orphan-missing"),
                ("ev-caldav", "cal-caldav-live"),
            ] {
                conn.execute(
                    "INSERT INTO calendar_events (id, calendar_id, uid, title, start_at, end_at, created_at, updated_at)
                     VALUES (?1, ?2, ?1, 'Event', ?3, ?4, ?5, ?5)",
                    params![ev_id, cal_id, start, end, now],
                )?;
                conn.execute(
                    "INSERT INTO calendar_event_attendees (id, event_id, email)
                     VALUES (?1, ?2, 'guest@example.com')",
                    params![format!("att-{ev_id}"), ev_id],
                )?;
                conn.execute(
                    "INSERT INTO private_event_notes (event_id, markdown, updated_at)
                     VALUES (?1, 'note', ?2)",
                    params![ev_id, now],
                )?;
            }
            conn.pragma_update(None, "foreign_keys", "ON")?;
            conn.execute_batch(include_str!("../migrations/0020_remove_orphaned_calendars.sql"))?;
            Ok(())
        })
        .unwrap();

        let remaining: Vec<String> = db.list_calendars().unwrap().into_iter().map(|c| c.id).collect();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.contains(&"cal-google-live".to_string()));
        assert!(remaining.contains(&"cal-caldav-live".to_string()));

        let remaining_events: i64 = db
            .with_connection(|conn| conn.query_row("SELECT COUNT(*) FROM calendar_events", [], |r| r.get(0)).map_err(Into::into))
            .unwrap();
        let remaining_attendees: i64 = db
            .with_connection(|conn| conn.query_row("SELECT COUNT(*) FROM calendar_event_attendees", [], |r| r.get(0)).map_err(Into::into))
            .unwrap();
        let remaining_notes: i64 = db
            .with_connection(|conn| conn.query_row("SELECT COUNT(*) FROM private_event_notes", [], |r| r.get(0)).map_err(Into::into))
            .unwrap();
        assert_eq!(remaining_events, 2);
        assert_eq!(remaining_attendees, 2);
        assert_eq!(remaining_notes, 2);
    }
}
