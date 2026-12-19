//! Pure-Rust RFC 5545 iCalendar (`.ics`) parser and serializer.
//!
//! Zero external network calls; never serializes `private_event_notes`.

use std::collections::HashMap;

use chrono::{DateTime, Duration, NaiveDate, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::calendar::{CalendarAttendee, CalendarEvent, EventStatus, RsvpStatus};

/// Parsed `VEVENT` extracted from an `.ics` payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ParsedIcsEvent {
    pub uid: String,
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
    pub organizer_email: Option<String>,
    pub organizer_name: Option<String>,
    pub attendees: Vec<CalendarAttendee>,
    pub method: Option<String>,
}

/// Unfolds RFC 5545 folded lines (CRLF or LF followed by a single space or tab).
fn unfold_ics_lines(raw: &str) -> Vec<String> {
    let normalized = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut out: Vec<String> = Vec::new();
    for line in normalized.split('\n') {
        if let Some(rest) = line.strip_prefix(' ').or_else(|| line.strip_prefix('\t')) {
            if let Some(last) = out.last_mut() {
                last.push_str(rest);
                continue;
            }
        }
        out.push(line.to_string());
    }
    out
}

/// Unescapes RFC 5545 TEXT values (`\n`, `\N`, `\,`, `\;`, `\\`).
fn unescape_ics_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(',') => out.push(','),
                Some(';') => out.push(';'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => out.push('\\'),
            }
        } else {
            out.push(c);
        }
    }
    out
}

/// Escapes text for RFC 5545 TEXT values.
fn escape_ics_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len() + 16);
    for c in input.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            ';' => out.push_str("\\;"),
            ',' => out.push_str("\\,"),
            '\n' => out.push_str("\\n"),
            '\r' => {}
            other => out.push(other),
        }
    }
    out
}

/// Extracts a verified HTTPS video meeting URL from free text (location, description, URL).
pub fn extract_video_url(text: &str) -> Option<String> {
    const KNOWN_HOSTS: &[&str] = &[
        "meet.google.com/",
        "zoom.us/j/",
        "us02web.zoom.us/j/",
        "us04web.zoom.us/j/",
        "us05web.zoom.us/j/",
        "us06web.zoom.us/j/",
        "teams.microsoft.com/l/meetup-join/",
        "facetime.apple.com/join",
        "meet.jit.si/",
        "whereby.com/",
    ];

    let lower = text.to_ascii_lowercase();
    for host in KNOWN_HOSTS {
        for (pos, _) in lower.match_indices(host) {
            let prefix = &text[..pos];
            let start = if prefix.to_ascii_lowercase().ends_with("https://") {
                pos - "https://".len()
            } else {
                continue;
            };
            let candidate: String = text[start..]
                .chars()
                .take_while(|c| {
                    !c.is_whitespace()
                        && !matches!(c, '"' | '\'' | '<' | '>' | ')' | ']' | '}' | ',')
                })
                .collect();
            if candidate.len() > "https://".len() + host.len() - 1 {
                return Some(candidate);
            }
        }
    }
    None
}

fn parse_params(header: &str) -> (String, Vec<(String, String)>) {
    let mut parts = header.split(';');
    let name = parts.next().unwrap_or("").trim().to_ascii_uppercase();
    let mut params = Vec::new();
    for part in parts {
        if let Some((k, v)) = part.split_once('=') {
            let key = k.trim().to_ascii_uppercase();
            let val = v.trim().trim_matches('"').to_string();
            params.push((key, val));
        }
    }
    (name, params)
}

fn find_param<'a>(params: &'a [(String, String)], key: &str) -> Option<&'a str> {
    params
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case(key))
        .map(|(_, v)| v.as_str())
}

/// Parses an RFC 5545 UTC offset string (`+HHMM`, `-HHMM`, `+HHMMSS`, `-HHMMSS`) into seconds east of UTC.
fn parse_utc_offset_seconds(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let sign = match trimmed.as_bytes().first()? {
        b'+' => 1_i64,
        b'-' => -1_i64,
        _ => return None,
    };
    let digits = &trimmed[1..];
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    match digits.len() {
        4 => {
            let h: i64 = digits[0..2].parse().ok()?;
            let m: i64 = digits[2..4].parse().ok()?;
            Some(sign * (h * 3600 + m * 60))
        }
        6 => {
            let h: i64 = digits[0..2].parse().ok()?;
            let m: i64 = digits[2..4].parse().ok()?;
            let s: i64 = digits[4..6].parse().ok()?;
            Some(sign * (h * 3600 + m * 60 + s))
        }
        _ => None,
    }
}

/// Fallback standard UTC offset (seconds east of UTC) for common IANA/Windows TZIDs
/// when an `.ics` payload omits a `VTIMEZONE` definition.
fn fallback_tzid_offset_seconds(tzid: &str) -> Option<i64> {
    let clean = tzid.trim().trim_start_matches('/');
    match clean {
        "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT" | "Europe/London" => Some(0),
        "America/New_York" | "US/Eastern" | "Eastern Standard Time" => Some(-5 * 3600),
        "America/Chicago" | "US/Central" | "Central Standard Time" => Some(-6 * 3600),
        "America/Denver" | "US/Mountain" | "Mountain Standard Time" => Some(-7 * 3600),
        "America/Los_Angeles" | "US/Pacific" | "Pacific Standard Time" => Some(-8 * 3600),
        "America/Anchorage" | "US/Alaska" => Some(-9 * 3600),
        "Pacific/Honolulu" | "US/Hawaii" => Some(-10 * 3600),
        "Europe/Paris" | "Europe/Berlin" | "Europe/Amsterdam" | "Europe/Zurich"
        | "Europe/Madrid" | "Europe/Rome" | "CET" => Some(3600),
        "Europe/Helsinki" | "Europe/Athens" | "EET" => Some(2 * 3600),
        "Asia/Kolkata" | "Asia/Calcutta" => Some(5 * 3600 + 1800),
        "Asia/Singapore" | "Asia/Shanghai" | "Asia/Hong_Kong" | "Asia/Taipei" => Some(8 * 3600),
        "Asia/Tokyo" | "Asia/Seoul" => Some(9 * 3600),
        "Australia/Sydney" | "Australia/Melbourne" => Some(10 * 3600),
        _ => None,
    }
}

/// Extracts `TZID -> offset_seconds` from any `VTIMEZONE` components in the `.ics` payload.
fn parse_vtimezone_offsets(lines: &[String]) -> HashMap<String, i64> {
    let mut map = HashMap::new();
    let mut in_tz = false;
    let mut in_standard = false;
    let mut current_tzid: Option<String> = None;
    let mut fallback_offset: Option<i64> = None;
    let mut standard_offset: Option<i64> = None;

    for line in lines {
        let trimmed = line.trim();
        if trimmed.eq_ignore_ascii_case("BEGIN:VTIMEZONE") {
            in_tz = true;
            in_standard = false;
            current_tzid = None;
            fallback_offset = None;
            standard_offset = None;
            continue;
        }
        if trimmed.eq_ignore_ascii_case("END:VTIMEZONE") {
            if in_tz {
                if let (Some(tzid), Some(offset)) =
                    (current_tzid.take(), standard_offset.or(fallback_offset))
                {
                    map.insert(tzid, offset);
                }
            }
            in_tz = false;
            in_standard = false;
            continue;
        }
        if !in_tz {
            continue;
        }
        if trimmed.eq_ignore_ascii_case("BEGIN:STANDARD") {
            in_standard = true;
            continue;
        }
        if trimmed.eq_ignore_ascii_case("END:STANDARD") {
            in_standard = false;
            continue;
        }
        if let Some((hdr, val)) = trimmed.split_once(':') {
            let prop = hdr.split(';').next().unwrap_or("").trim().to_ascii_uppercase();
            if prop == "TZID" {
                current_tzid = Some(val.trim().to_string());
            } else if prop == "TZOFFSETTO" {
                if let Some(secs) = parse_utc_offset_seconds(val) {
                    if in_standard {
                        standard_offset = Some(secs);
                    } else if fallback_offset.is_none() {
                        fallback_offset = Some(secs);
                    }
                }
            }
        }
    }
    map
}

fn parse_ics_datetime(
    val: &str,
    params: &[(String, String)],
    tz_offsets: &HashMap<String, i64>,
) -> Option<(DateTime<Utc>, bool, Option<String>)> {
    let trimmed = val.trim();
    let tzid = find_param(params, "TZID").map(|s| s.to_string());
    let is_date_param = find_param(params, "VALUE")
        .map(|v| v.eq_ignore_ascii_case("DATE"))
        .unwrap_or(false);

    if is_date_param || (trimmed.len() == 8 && trimmed.chars().all(|c| c.is_ascii_digit())) {
        let date = NaiveDate::parse_from_str(trimmed, "%Y%m%d").ok()?;
        let dt = Utc.from_utc_datetime(&date.and_hms_opt(0, 0, 0)?);
        return Some((dt, true, tzid));
    }

    if let Some(stripped) = trimmed.strip_suffix('Z') {
        let naive = NaiveDateTime::parse_from_str(stripped, "%Y%m%dT%H%M%S").ok()?;
        return Some((Utc.from_utc_datetime(&naive), false, Some("UTC".to_string())));
    }

    if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, "%Y%m%dT%H%M%S") {
        let offset_secs = tzid
            .as_deref()
            .and_then(|z| tz_offsets.get(z).copied().or_else(|| fallback_tzid_offset_seconds(z)))
            .unwrap_or(0);
        let utc_dt = Utc.from_utc_datetime(&naive) - Duration::seconds(offset_secs);
        return Some((utc_dt, false, tzid));
    }

    if let Ok(rfc) = DateTime::parse_from_rfc3339(trimmed) {
        return Some((rfc.with_timezone(&Utc), false, tzid));
    }

    None
}

fn parse_ics_duration(raw: &str) -> Option<Duration> {
    let s = raw.trim();
    let negative = s.starts_with('-');
    let body = s.trim_start_matches(['+', '-']).strip_prefix('P')?;
    let mut secs: i64 = 0;
    let mut num_buf = String::new();
    let mut in_time = false;
    for ch in body.chars() {
        if ch == 'T' {
            in_time = true;
            continue;
        }
        if ch.is_ascii_digit() {
            num_buf.push(ch);
            continue;
        }
        let n: i64 = num_buf.parse().ok()?;
        num_buf.clear();
        match (in_time, ch) {
            (false, 'W') => secs += n * 7 * 86_400,
            (false, 'D') => secs += n * 86_400,
            (true, 'H') => secs += n * 3_600,
            (true, 'M') => secs += n * 60,
            (true, 'S') => secs += n,
            _ => return None,
        }
    }
    if secs == 0 {
        return None;
    }
    Some(Duration::seconds(if negative { -secs } else { secs }))
}

fn strip_mailto(val: &str) -> String {
    let trimmed = val.trim();
    if trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("mailto:"))
    {
        trimmed[7..].trim().to_string()
    } else {
        trimmed.to_string()
    }
}

fn parse_partstat(val: Option<&str>) -> RsvpStatus {
    match val.unwrap_or("").to_ascii_uppercase().as_str() {
        "ACCEPTED" => RsvpStatus::Accepted,
        "TENTATIVE" => RsvpStatus::Tentative,
        "DECLINED" => RsvpStatus::Declined,
        _ => RsvpStatus::NeedsAction,
    }
}

/// Parses all valid `VEVENT` blocks from an RFC 5545 `.ics` string.
pub fn parse_ics_events(raw: &str) -> Vec<ParsedIcsEvent> {
    let lines = unfold_ics_lines(raw);
    let tz_offsets = parse_vtimezone_offsets(&lines);
    let mut out = Vec::new();
    let mut cal_method: Option<String> = None;

    let mut in_event = false;
    let mut in_alarm = false;

    let mut uid: Option<String> = None;
    let mut title = String::new();
    let mut description = String::new();
    let mut location: Option<String> = None;
    let mut explicit_url: Option<String> = None;
    let mut start_at: Option<DateTime<Utc>> = None;
    let mut end_at: Option<DateTime<Utc>> = None;
    let mut duration: Option<Duration> = None;
    let mut timezone = "UTC".to_string();
    let mut is_all_day = false;
    let mut rrule: Option<String> = None;
    let mut status = EventStatus::Confirmed;
    let mut organizer_email: Option<String> = None;
    let mut organizer_name: Option<String> = None;
    let mut attendees: Vec<CalendarAttendee> = Vec::new();

    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.eq_ignore_ascii_case("BEGIN:VEVENT") {
            in_event = true;
            in_alarm = false;
            uid = None;
            title.clear();
            description.clear();
            location = None;
            explicit_url = None;
            start_at = None;
            end_at = None;
            duration = None;
            timezone = "UTC".to_string();
            is_all_day = false;
            rrule = None;
            status = EventStatus::Confirmed;
            organizer_email = None;
            organizer_name = None;
            attendees.clear();
            continue;
        }
        if trimmed.eq_ignore_ascii_case("BEGIN:VALARM") {
            in_alarm = true;
            continue;
        }
        if trimmed.eq_ignore_ascii_case("END:VALARM") {
            in_alarm = false;
            continue;
        }
        if trimmed.eq_ignore_ascii_case("END:VEVENT") {
            if in_event {
                if let Some(start) = start_at {
                    let computed_end = end_at
                        .or_else(|| duration.map(|d| start + d))
                        .unwrap_or_else(|| {
                            if is_all_day {
                                start + Duration::days(1)
                            } else {
                                start + Duration::minutes(30)
                            }
                        });
                    let final_end = if computed_end <= start {
                        start + Duration::minutes(30)
                    } else {
                        computed_end
                    };
                    let video_url = explicit_url
                        .as_deref()
                        .and_then(extract_video_url)
                        .or_else(|| location.as_deref().and_then(extract_video_url))
                        .or_else(|| extract_video_url(&description));

                    out.push(ParsedIcsEvent {
                        uid: uid
                            .take()
                            .filter(|u| !u.trim().is_empty())
                            .unwrap_or_else(|| format!("ics-{}@hearth.local", Uuid::new_v4())),
                        title: if title.trim().is_empty() {
                            "(Untitled event)".to_string()
                        } else {
                            title.trim().to_string()
                        },
                        description: description.clone(),
                        location: location.take().filter(|l| !l.trim().is_empty()),
                        video_url,
                        start_at: start,
                        end_at: final_end,
                        timezone: timezone.clone(),
                        is_all_day,
                        rrule: rrule.clone(),
                        status,
                        organizer_email: organizer_email.clone(),
                        organizer_name: organizer_name.clone(),
                        attendees: attendees.clone(),
                        method: cal_method.clone(),
                    });
                }
            }
            in_event = false;
            continue;
        }

        if in_alarm {
            continue;
        }

        let Some((header, value)) = line.split_once(':') else {
            continue;
        };
        let (prop, params) = parse_params(header);

        if !in_event {
            if prop == "METHOD" {
                let m = value.trim().to_ascii_uppercase();
                if !m.is_empty() {
                    cal_method = Some(m);
                }
            }
            continue;
        }

        match prop.as_str() {
            "UID" => uid = Some(value.trim().to_string()),
            "SUMMARY" => title = unescape_ics_text(value),
            "DESCRIPTION" => description = unescape_ics_text(value),
            "LOCATION" => location = Some(unescape_ics_text(value)),
            "URL" | "X-GOOGLE-CONFERENCE" => {
                let v = value.trim();
                if v.starts_with("https://") {
                    explicit_url = Some(v.to_string());
                }
            }
            "DTSTART" => {
                if let Some((dt, all_day, tz)) = parse_ics_datetime(value, &params, &tz_offsets) {
                    start_at = Some(dt);
                    is_all_day = all_day;
                    if let Some(tz_name) = tz {
                        timezone = tz_name;
                    }
                }
            }
            "DTEND" => {
                if let Some((dt, _, _)) = parse_ics_datetime(value, &params, &tz_offsets) {
                    end_at = Some(dt);
                }
            }
            "DURATION" => {
                duration = parse_ics_duration(value);
            }
            "RRULE" => {
                let v = value.trim();
                if !v.is_empty() {
                    rrule = Some(v.to_string());
                }
            }
            "STATUS" => {
                status = match value.trim().to_ascii_uppercase().as_str() {
                    "TENTATIVE" => EventStatus::Tentative,
                    "CANCELLED" => EventStatus::Cancelled,
                    _ => EventStatus::Confirmed,
                };
            }
            "ORGANIZER" => {
                let email = strip_mailto(value);
                if !email.is_empty() {
                    organizer_email = Some(email);
                }
                organizer_name = find_param(&params, "CN").map(|s| s.to_string());
            }
            "ATTENDEE" => {
                let email = strip_mailto(value);
                if !email.is_empty() {
                    let is_optional = find_param(&params, "ROLE")
                        .map(|r| r.eq_ignore_ascii_case("OPT-PARTICIPANT"))
                        .unwrap_or(false);
                    attendees.push(CalendarAttendee {
                        id: String::new(),
                        event_id: String::new(),
                        email,
                        display_name: find_param(&params, "CN").map(|s| s.to_string()),
                        rsvp_status: parse_partstat(find_param(&params, "PARTSTAT")),
                        is_optional,
                        is_organizer: false,
                    });
                }
            }
            _ => {}
        }
    }

    out
}

/// Strips CR/LF and ASCII control characters from single-line ICS property values.
fn sanitize_ics_line_value(input: &str) -> String {
    input
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n') && !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

/// Sanitizes an ICS parameter value (e.g. `CN="..."`) preventing CRLF and parameter injection.
fn sanitize_ics_param(input: &str) -> String {
    input
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '"' | ';' | ':') && !c.is_control())
        .collect::<String>()
        .trim()
        .to_string()
}

/// Serializes calendar events to an RFC 5545 `.ics` document.
/// Strictly omits any local-only private notes.
pub fn export_events_to_ics(calendar_name: &str, events: &[CalendarEvent]) -> String {
    let mut lines = vec![
        "BEGIN:VCALENDAR".to_string(),
        "VERSION:2.0".to_string(),
        "PRODID:-//Hearth Mail//Hearth Calendar//EN".to_string(),
        "CALSCALE:GREGORIAN".to_string(),
        format!("X-WR-CALNAME:{}", escape_ics_text(calendar_name)),
    ];

    for ev in events {
        lines.push("BEGIN:VEVENT".to_string());
        lines.push(format!("UID:{}", sanitize_ics_line_value(&ev.uid)));
        lines.push(format!(
            "DTSTAMP:{}",
            ev.updated_at.format("%Y%m%dT%H%M%SZ")
        ));
        if ev.is_all_day {
            lines.push(format!("DTSTART;VALUE=DATE:{}", ev.start_at.format("%Y%m%d")));
            lines.push(format!("DTEND;VALUE=DATE:{}", ev.end_at.format("%Y%m%d")));
        } else {
            lines.push(format!("DTSTART:{}", ev.start_at.format("%Y%m%dT%H%M%SZ")));
            lines.push(format!("DTEND:{}", ev.end_at.format("%Y%m%dT%H%M%SZ")));
        }
        lines.push(format!("SUMMARY:{}", escape_ics_text(&ev.title)));
        if !ev.description.is_empty() {
            lines.push(format!("DESCRIPTION:{}", escape_ics_text(&ev.description)));
        }
        if let Some(loc) = &ev.location {
            if !loc.trim().is_empty() {
                lines.push(format!("LOCATION:{}", escape_ics_text(loc)));
            }
        }
        if let Some(url) = &ev.video_url {
            let safe_url = sanitize_ics_line_value(url);
            if safe_url.starts_with("https://") {
                lines.push(format!("URL:{safe_url}"));
            }
        }
        if let Some(rrule) = &ev.rrule {
            let safe_rrule = sanitize_ics_line_value(rrule);
            if !safe_rrule.is_empty() {
                lines.push(format!("RRULE:{safe_rrule}"));
            }
        }
        let status_str = match ev.status {
            EventStatus::Confirmed => "CONFIRMED",
            EventStatus::Tentative => "TENTATIVE",
            EventStatus::Cancelled => "CANCELLED",
        };
        lines.push(format!("STATUS:{status_str}"));
        if let Some(org_email) = &ev.organizer_email {
            let safe_email = sanitize_ics_line_value(org_email);
            if !safe_email.is_empty() {
                if let Some(org_name) = &ev.organizer_name {
                    let safe_name = sanitize_ics_param(org_name);
                    lines.push(format!(
                        "ORGANIZER;CN=\"{safe_name}\":mailto:{safe_email}"
                    ));
                } else {
                    lines.push(format!("ORGANIZER:mailto:{safe_email}"));
                }
            }
        }
        for att in &ev.attendees {
            let safe_email = sanitize_ics_line_value(&att.email);
            if safe_email.is_empty() {
                continue;
            }
            let partstat = match att.rsvp_status {
                RsvpStatus::Accepted => "ACCEPTED",
                RsvpStatus::Tentative => "TENTATIVE",
                RsvpStatus::Declined => "DECLINED",
                RsvpStatus::NeedsAction => "NEEDS-ACTION",
            };
            let role = if att.is_optional {
                "OPT-PARTICIPANT"
            } else {
                "REQ-PARTICIPANT"
            };
            if let Some(name) = &att.display_name {
                let safe_name = sanitize_ics_param(name);
                lines.push(format!(
                    "ATTENDEE;CN=\"{safe_name}\";ROLE={role};PARTSTAT={partstat}:mailto:{safe_email}"
                ));
            } else {
                lines.push(format!(
                    "ATTENDEE;ROLE={role};PARTSTAT={partstat}:mailto:{safe_email}"
                ));
            }
        }
        lines.push("END:VEVENT".to_string());
    }

    lines.push("END:VCALENDAR".to_string());
    lines.join("\r\n") + "\r\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_ics_invite_with_folded_lines_and_meet_url() {
        let ics = concat!(
            "BEGIN:VCALENDAR\r\n",
            "VERSION:2.0\r\n",
            "METHOD:REQUEST\r\n",
            "BEGIN:VEVENT\r\n",
            "UID:evt-100@example.com\r\n",
            "DTSTART:20261217T160000Z\r\n",
            "DTEND:20261217T164500Z\r\n",
            "SUMMARY:Q4 Motion & Calendar Spec Review\r\n",
            "DESCRIPTION:Walk through Smoked Glass calendar blocks.\\nJoin: https://meet.\r\n",
            " google.com/abc-defg-hij\r\n",
            "LOCATION:Studio B\r\n",
            "ORGANIZER;CN=\"Maya Lin\":mailto:maya@example.com\r\n",
            "ATTENDEE;CN=\"Devon Park\";PARTSTAT=ACCEPTED:mailto:devon@example.com\r\n",
            "ATTENDEE;CN=\"Sam Rivera\";ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:sam@example.com\r\n",
            "STATUS:CONFIRMED\r\n",
            "END:VEVENT\r\n",
            "END:VCALENDAR\r\n",
        );

        let parsed = parse_ics_events(ics);
        assert_eq!(parsed.len(), 1);
        let ev = &parsed[0];
        assert_eq!(ev.uid, "evt-100@example.com");
        assert_eq!(ev.title, "Q4 Motion & Calendar Spec Review");
        assert_eq!(ev.location.as_deref(), Some("Studio B"));
        assert_eq!(
            ev.video_url.as_deref(),
            Some("https://meet.google.com/abc-defg-hij")
        );
        assert_eq!(ev.organizer_email.as_deref(), Some("maya@example.com"));
        assert_eq!(ev.organizer_name.as_deref(), Some("Maya Lin"));
        assert_eq!(ev.attendees.len(), 2);
        assert_eq!(ev.attendees[0].rsvp_status, RsvpStatus::Accepted);
        assert!(ev.attendees[1].is_optional);
        assert_eq!(ev.method.as_deref(), Some("REQUEST"));
        assert!(!ev.is_all_day);
    }

    #[test]
    fn parses_all_day_and_duration_and_roundtrips_ics() {
        let ics = "BEGIN:VCALENDAR\n\
BEGIN:VEVENT\n\
UID:all-day-1@example.com\n\
DTSTART;VALUE=DATE:20261218\n\
SUMMARY:Release Freeze\n\
END:VEVENT\n\
BEGIN:VEVENT\n\
UID:dur-2@example.com\n\
DTSTART:20261218T150000Z\n\
DURATION:PT45M\n\
SUMMARY:Quick Sync\n\
END:VEVENT\n\
END:VCALENDAR\n";

        let parsed = parse_ics_events(ics);
        assert_eq!(parsed.len(), 2);
        assert!(parsed[0].is_all_day);
        assert_eq!(parsed[0].end_at - parsed[0].start_at, Duration::days(1));
        assert_eq!(parsed[1].end_at - parsed[1].start_at, Duration::minutes(45));

        let now = Utc::now();
        let cal_ev = CalendarEvent {
            id: "ev-1".to_string(),
            calendar_id: "cal-local-personal".to_string(),
            uid: parsed[1].uid.clone(),
            provider_event_id: None,
            title: parsed[1].title.clone(),
            description: "Shared agenda".to_string(),
            location: Some("Room 4".to_string()),
            video_url: Some("https://meet.google.com/xyz-uvwx-yz".to_string()),
            start_at: parsed[1].start_at,
            end_at: parsed[1].end_at,
            timezone: "UTC".to_string(),
            is_all_day: false,
            rrule: None,
            status: EventStatus::Confirmed,
            self_rsvp: RsvpStatus::Accepted,
            organizer_email: Some("alex@example.com".to_string()),
            organizer_name: Some("Alex".to_string()),
            linked_thread_id: None,
            is_timeblock: false,
            attendees: vec![],
            created_at: now,
            updated_at: now,
        };
        let exported = export_events_to_ics("Personal", &[cal_ev]);
        assert!(exported.contains("BEGIN:VCALENDAR"));
        assert!(exported.contains("SUMMARY:Quick Sync"));
        assert!(exported.contains("URL:https://meet.google.com/xyz-uvwx-yz"));
        let reparsed = parse_ics_events(&exported);
        assert_eq!(reparsed.len(), 1);
        assert_eq!(reparsed[0].uid, "dur-2@example.com");
        assert_eq!(
            reparsed[0].video_url.as_deref(),
            Some("https://meet.google.com/xyz-uvwx-yz")
        );
    }

    #[test]
    fn extracts_second_https_video_url_and_strips_crlf_on_export() {
        assert_eq!(
            extract_video_url("See meet.google.com/foo or https://meet.google.com/real-call-id"),
            Some("https://meet.google.com/real-call-id".to_string())
        );

        let now = Utc::now();
        let ev = CalendarEvent {
            id: "ev-crlf".to_string(),
            calendar_id: "cal-1".to_string(),
            uid: "safe\r\nSUMMARY:Injected".to_string(),
            provider_event_id: None,
            title: "Clean".to_string(),
            description: String::new(),
            location: None,
            video_url: Some("https://meet.google.com/ok\r\nX-EVIL:1".to_string()),
            start_at: now,
            end_at: now + Duration::minutes(30),
            timezone: "UTC".to_string(),
            is_all_day: false,
            rrule: None,
            status: EventStatus::Confirmed,
            self_rsvp: RsvpStatus::Accepted,
            organizer_email: Some("org@example.com\r\nX-BAD:1".to_string()),
            organizer_name: Some("Maya;evil:\r\nLin".to_string()),
            linked_thread_id: None,
            is_timeblock: false,
            attendees: vec![],
            created_at: now,
            updated_at: now,
        };
        let ics = export_events_to_ics("Test", &[ev]);
        assert!(!ics.contains("\r\nX-EVIL:"));
        assert!(!ics.contains("\r\nX-BAD:"));
        assert!(!ics.contains("\r\nSUMMARY:Injected"));
    }

    #[test]
    fn parses_vtimezone_and_tzid_fallback_offsets_while_preserving_all_day() {
        let raw = "\
BEGIN:VCALENDAR\r\n\
VERSION:2.0\r\n\
BEGIN:VTIMEZONE\r\n\
TZID:America/Custom_Zone\r\n\
BEGIN:STANDARD\r\n\
TZOFFSETFROM:-0500\r\n\
TZOFFSETTO:-0600\r\n\
END:STANDARD\r\n\
END:VTIMEZONE\r\n\
BEGIN:VEVENT\r\n\
UID:tz-test-1@example.com\r\n\
SUMMARY:VTIMEZONE Event\r\n\
DTSTART;TZID=America/Custom_Zone:20261217T100000\r\n\
DTEND;TZID=America/Custom_Zone:20261217T110000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:tz-test-2@example.com\r\n\
SUMMARY:Fallback IANA Event\r\n\
DTSTART;TZID=Asia/Tokyo:20261217T180000\r\n\
DTEND;TZID=Asia/Tokyo:20261217T190000\r\n\
END:VEVENT\r\n\
BEGIN:VEVENT\r\n\
UID:tz-test-3@example.com\r\n\
SUMMARY:All Day Event\r\n\
DTSTART;VALUE=DATE:20261224\r\n\
DTEND;VALUE=DATE:20261225\r\n\
END:VEVENT\r\n\
END:VCALENDAR\r\n";

        let events = parse_ics_events(raw);
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].start_at.to_rfc3339(), "2026-12-17T16:00:00+00:00");
        assert_eq!(events[0].timezone, "America/Custom_Zone");
        assert_eq!(events[1].start_at.to_rfc3339(), "2026-12-17T09:00:00+00:00");
        assert!(events[2].is_all_day);
        assert_eq!(events[2].start_at.to_rfc3339(), "2026-12-24T00:00:00+00:00");
    }
}
