//! Full-text search indexing helpers and FTS5 query compiler.
//!
//! Keeps all FTS5 parsing, HTML-to-searchable-text extraction, and date-bound parsing
//! in one isolated module so `db.rs` stays focused on persistence and migrations.

use chrono::{DateTime, NaiveDate, TimeZone, Utc};

use crate::error::{HearthError, Result};
use crate::snippet::extract_visible_text_from_html;

/// Maximum UTF-8 byte size indexed per message body to prevent pathological multi-megabyte
/// HTML newsletters from bloating the encrypted FTS5 index.
const MAX_SEARCHABLE_BODY_BYTES: usize = 256 * 1024;

/// Compiled FTS5 representation of a free-text search string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompiledTextQuery {
    /// Positive FTS5 `MATCH` expression (e.g. `"flight"* AND "receipt"*`).
    /// `None` if the user only entered negated terms or punctuation with no indexable tokens.
    pub include_fts: Option<String>,
    /// Negated FTS5 `MATCH` expressions (each excluded via `NOT IN (SELECT thread_id ...)`).
    pub exclude_fts: Vec<String>,
    /// Positive lowercase substrings used as a fallback for header-only threads with no
    /// messages or punctuation-only queries that produce zero FTS5 tokens.
    pub fallback_terms: Vec<String>,
    /// Negated lowercase substrings used as a fallback when no messages exist.
    pub exclude_terms: Vec<String>,
}

/// Extracts clean, visible plain text suitable for FTS5 indexing from a message's MIME bodies.
///
/// Prefers clean `body_text` when present and substantive, otherwise strips HTML tags,
/// `<style>`, `<script>`, comments, and CSS from `body_html` so searching `"div"` or `"href"`
/// does not falsely match every HTML email.
pub fn extract_searchable_body(body_text: Option<&str>, body_html: Option<&str>) -> String {
    let text = body_text.map(str::trim).filter(|s| !s.is_empty());
    let html = body_html.map(str::trim).filter(|s| !s.is_empty());

    let raw = match (text, html) {
        (Some(t), Some(h)) => {
            if looks_like_raw_html(t) {
                extract_visible_text_from_html(h)
            } else if t.len() < 80 {
                // Short plain-text stubs (e.g. "View this email in your browser") often omit
                // the actual HTML body content.
                let html_visible = extract_visible_text_from_html(h);
                if html_visible.len() > t.len() {
                    html_visible
                } else {
                    t.to_string()
                }
            } else {
                t.to_string()
            }
        }
        (Some(t), None) => {
            if looks_like_raw_html(t) {
                extract_visible_text_from_html(t)
            } else {
                t.to_string()
            }
        }
        (None, Some(h)) => extract_visible_text_from_html(h),
        (None, None) => String::new(),
    };

    let cleaned = if raw.contains('\0') {
        raw.replace('\0', "")
    } else {
        raw
    };
    truncate_utf8_bytes(cleaned, MAX_SEARCHABLE_BODY_BYTES)
}

fn looks_like_raw_html(s: &str) -> bool {
    let sample: String = s.chars().take(1024).collect();
    let lower = sample.to_ascii_lowercase();
    lower.contains("<!doctype html")
        || lower.contains("<html")
        || lower.contains("<head")
        || lower.contains("<style")
        || lower.contains("<body")
}

fn truncate_utf8_bytes(mut s: String, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    s
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedTerm {
    value: String,
    is_phrase: bool,
    negated: bool,
}

/// Compiles a free-text query string into safe FTS5 `MATCH` expressions.
///
/// Supports:
/// - Multi-term AND: `flight receipt` -> `"flight"* AND "receipt"*`
/// - Quoted exact phrases: `"quarterly budget"` -> `"quarterly budget"`
/// - Negated terms/phrases: `-newsletter`, `-"do not reply"`
/// - Safe sanitization of FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `*`, `:`, quotes, etc.)
///   so user input can never cause an FTS5 syntax error.
pub fn compile_text_query(raw: &str) -> CompiledTextQuery {
    let parsed = tokenize_user_query(raw);
    let mut include_clauses = Vec::new();
    let mut exclude_fts = Vec::new();
    let mut fallback_terms = Vec::new();
    let mut exclude_terms = Vec::new();

    for term in parsed {
        let trimmed = term.value.trim();
        if trimmed.is_empty() {
            continue;
        }
        if term.negated {
            exclude_terms.push(trimmed.to_lowercase());
            if let Some(expr) = build_fts_clause(trimmed, term.is_phrase) {
                exclude_fts.push(expr);
            }
        } else {
            fallback_terms.push(trimmed.to_lowercase());
            if let Some(expr) = build_fts_clause(trimmed, term.is_phrase) {
                include_clauses.push(expr);
            }
        }
    }

    let include_fts = if include_clauses.is_empty() {
        None
    } else {
        Some(include_clauses.join(" AND "))
    };

    CompiledTextQuery {
        include_fts,
        exclude_fts,
        fallback_terms,
        exclude_terms,
    }
}

/// Compiles a column-scoped FTS5 query (e.g. `subject` column only).
pub fn compile_column_query(column: &str, raw: &str) -> Option<String> {
    let parsed = tokenize_user_query(raw);
    let mut clauses = Vec::new();
    for term in parsed {
        if term.negated {
            continue;
        }
        if let Some(clause) = build_fts_clause(term.value.trim(), term.is_phrase) {
            clauses.push(format!("{column}:{clause}"));
        }
    }
    if clauses.is_empty() {
        None
    } else {
        Some(clauses.join(" AND "))
    }
}

fn tokenize_user_query(raw: &str) -> Vec<ParsedTerm> {
    let chars: Vec<char> = raw.chars().collect();
    let len = chars.len();
    let mut i = 0;
    let mut out = Vec::new();

    while i < len {
        while i < len && chars[i].is_whitespace() {
            i += 1;
        }
        if i >= len {
            break;
        }

        let mut negated = false;
        if chars[i] == '-' && i + 1 < len && !chars[i + 1].is_whitespace() {
            negated = true;
            i += 1;
        }

        if chars[i] == '"' {
            i += 1;
            let mut phrase = String::new();
            while i < len && chars[i] != '"' {
                phrase.push(chars[i]);
                i += 1;
            }
            if i < len && chars[i] == '"' {
                i += 1;
            }
            if !phrase.trim().is_empty() {
                out.push(ParsedTerm {
                    value: phrase,
                    is_phrase: true,
                    negated,
                });
            }
        } else {
            let mut token = String::new();
            while i < len && !chars[i].is_whitespace() {
                token.push(chars[i]);
                i += 1;
            }
            if !token.is_empty() {
                out.push(ParsedTerm {
                    value: token,
                    is_phrase: false,
                    negated,
                });
            }
        }
    }

    out
}

/// Splits a string into FTS5 `unicode61` alphanumeric token segments.
fn extract_fts_segments(input: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    for ch in input.chars() {
        if ch.is_alphanumeric() {
            current.push(ch);
        } else if !current.is_empty() {
            segments.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    segments
}

fn escape_fts_token(token: &str) -> String {
    token.replace('"', "\"\"")
}

fn build_fts_clause(term: &str, is_phrase: bool) -> Option<String> {
    let segments = extract_fts_segments(term);
    if segments.is_empty() {
        return None;
    }

    if is_phrase {
        let joined = segments
            .iter()
            .map(|s| escape_fts_token(s))
            .collect::<Vec<_>>()
            .join(" ");
        return Some(format!("\"{joined}\""));
    }

    if segments.len() == 1 {
        let escaped = escape_fts_token(&segments[0]);
        return Some(format!("\"{escaped}\"*"));
    }

    // Compound token like `alice@example.com` or `q4-budget`: match the exact adjacent
    // sequence of word segments with prefix matching on the last segment.
    let quoted_prefix = segments[..segments.len() - 1]
        .iter()
        .map(|s| format!("\"{}\"", escape_fts_token(s)))
        .collect::<Vec<_>>()
        .join(" + ");
    let last = format!("\"{}\"*", escape_fts_token(segments.last().unwrap()));
    Some(format!("({quoted_prefix} + {last})"))
}

/// Parses a search date bound (`YYYY-MM-DD` or RFC3339) into Unix epoch seconds.
///
/// For date-only `YYYY-MM-DD` inputs:
/// - `inclusive_end = false` (`after:2026-06-01`) -> start of that UTC day (`00:00:00Z`).
/// - `inclusive_end = true` (`before:2026-06-01`) -> start of that UTC day (`00:00:00Z`, used with `<`).
pub fn parse_search_date_bound(raw: &str) -> Result<i64> {
    let trimmed = raw.trim();
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Ok(dt.timestamp());
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let dt = Utc
            .from_utc_datetime(&date.and_hms_opt(0, 0, 0).expect("valid midnight"));
        return Ok(dt.timestamp());
    }
    Err(HearthError::Config(format!(
        "invalid search date bound '{raw}': expected YYYY-MM-DD or RFC3339"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compiles_multi_term_phrase_and_negation() {
        let q = compile_text_query(r#"flight "boarding pass" -newsletter -spam"#);
        assert_eq!(
            q.include_fts.as_deref(),
            Some(r#""flight"* AND "boarding pass""#)
        );
        assert_eq!(q.exclude_fts, vec![r#""newsletter"*"#, r#""spam"*"#]);
    }

    #[test]
    fn sanitizes_fts5_reserved_keywords_and_punctuation() {
        let q = compile_text_query("NOT OR AND NEAR (test) alice@example.com");
        assert_eq!(
            q.include_fts.as_deref(),
            Some(
                r#""NOT"* AND "OR"* AND "AND"* AND "NEAR"* AND "test"* AND ("alice" + "example" + "com"*)"#
            )
        );
    }

    #[test]
    fn punctuation_only_query_has_no_fts_clause_but_keeps_fallback() {
        let q = compile_text_query("$$$");
        assert!(q.include_fts.is_none());
        assert_eq!(q.fallback_terms, vec!["$$$"]);
    }

    #[test]
    fn extract_searchable_body_strips_html_and_css() {
        let html = "<html><head><style>body { color: red; }</style></head><body><div class=\"card\">Flight <b>confirmed</b></div></body></html>";
        let extracted = extract_searchable_body(None, Some(html));
        assert!(extracted.contains("Flight"));
        assert!(extracted.contains("confirmed"));
        assert!(!extracted.contains("<div"));
        assert!(!extracted.contains("color: red"));
    }

    #[test]
    fn parses_date_and_rfc3339_bounds() {
        assert_eq!(parse_search_date_bound("2026-06-01").unwrap(), 1_780_272_000);
        assert_eq!(
            parse_search_date_bound("2026-06-01T12:30:00Z").unwrap(),
            1_780_317_000
        );
        assert!(parse_search_date_bound("not-a-date").is_err());
    }
}
