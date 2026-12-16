//! Local-first thread summarization (TL;DR, key points, action items, and review-only quick replies).
//!
//! Uses the user's configured drafting AI router (`DraftRouter`), inheriting all privacy guards
//! (`local_only_mode`, `ask_before_cloud_fallback`, missing-key cloud blocking, and live
//! `network_log` recording). Quick replies only pre-fill the composer and NEVER send mail.

use hearth_core::PrivacyBadge;
use serde::{Deserialize, Serialize};

const MAX_SUMMARY_CONTEXT_CHARS: usize = 4_500;
const MAX_MESSAGES_IN_CONTEXT: usize = 12;
const MAX_QUICK_REPLIES: usize = 3;
const MAX_KEY_POINTS: usize = 4;
const MAX_ACTION_ITEMS: usize = 4;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummaryMessageInput {
    pub from: String,
    pub sent_at: String,
    pub body_excerpt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadSummaryRequest {
    pub thread_id: String,
    pub subject: String,
    pub messages: Vec<SummaryMessageInput>,
    #[serde(default)]
    pub self_address: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuickReplySuggestion {
    pub label: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadSummaryResponse {
    pub thread_id: String,
    pub summary: String,
    pub key_points: Vec<String>,
    pub action_items: Vec<String>,
    pub quick_replies: Vec<QuickReplySuggestion>,
    pub provider_id: String,
    pub model: String,
    pub latency_ms: u64,
    pub leaves_device: bool,
    pub privacy_badge: PrivacyBadge,
    pub cached: bool,
}

pub const SUMMARY_SYSTEM_PROMPT: &str = "\
You are Hearth Mail's concise, private email assistant. \
Summarize the email thread for the user and suggest up to 3 short, natural quick replies. \
Respond ONLY with valid JSON matching this exact schema (no markdown fences, no commentary): \
{\"summary\":\"1-2 sentence TL;DR\",\"key_points\":[\"short point\"],\"action_items\":[\"concrete task for user, or empty array\"],\"quick_replies\":[{\"label\":\"2-4 word button label\",\"body\":\"short 1-2 sentence reply draft\"}]}. \
Keep key_points <= 4 items, action_items <= 4 items, and quick_replies <= 3 items. \
Never invent facts not present in the thread.";

pub fn build_summary_user_prompt(req: &ThreadSummaryRequest) -> String {
    let mut out = String::new();
    out.push_str("Subject: ");
    out.push_str(if req.subject.trim().is_empty() {
        "(No subject)"
    } else {
        req.subject.trim()
    });
    if let Some(self_addr) = req.self_address.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        out.push_str("\nUser email: ");
        out.push_str(self_addr);
    }
    out.push_str("\n\nMessages (chronological, newest last):\n");

    let start = req.messages.len().saturating_sub(MAX_MESSAGES_IN_CONTEXT);
    let selected = &req.messages[start..];
    let per_msg_budget = if selected.is_empty() {
        MAX_SUMMARY_CONTEXT_CHARS
    } else {
        (MAX_SUMMARY_CONTEXT_CHARS / selected.len()).max(320)
    };

    for (idx, msg) in selected.iter().enumerate() {
        if out.len() >= MAX_SUMMARY_CONTEXT_CHARS {
            break;
        }
        let header = format!("\n--- Message {} | From: {} | Date: {} ---\n", idx + 1, msg.from.trim(), msg.sent_at.trim());
        out.push_str(&header);
        let excerpt = truncate_chars(msg.body_excerpt.trim(), per_msg_budget);
        out.push_str(&excerpt);
    }

    truncate_chars(&out, MAX_SUMMARY_CONTEXT_CHARS + 512)
}

#[derive(Debug, Deserialize)]
struct RawSummaryJson {
    #[serde(default)]
    summary: String,
    #[serde(default)]
    key_points: Vec<String>,
    #[serde(default)]
    action_items: Vec<String>,
    #[serde(default)]
    quick_replies: Vec<RawQuickReply>,
}

#[derive(Debug, Deserialize)]
struct RawQuickReply {
    #[serde(default)]
    label: String,
    #[serde(default)]
    body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSummaryContent {
    pub summary: String,
    pub key_points: Vec<String>,
    pub action_items: Vec<String>,
    pub quick_replies: Vec<QuickReplySuggestion>,
}

/// Parses model output into structured summary fields, handling raw JSON,
/// Markdown-fenced JSON, or plain-text fallback from smaller local models.
pub fn parse_summary_output(raw: &str) -> ParsedSummaryContent {
    let trimmed = raw.trim();
    let json_slice = extract_json_object(trimmed);
    if let Some(candidate) = json_slice {
        if let Ok(parsed) = serde_json::from_str::<RawSummaryJson>(candidate) {
            let summary = clean_line(&parsed.summary);
            let key_points = clean_list(parsed.key_points, MAX_KEY_POINTS);
            let action_items = clean_list(parsed.action_items, MAX_ACTION_ITEMS);
            let quick_replies: Vec<QuickReplySuggestion> = parsed
                .quick_replies
                .into_iter()
                .filter_map(|qr| {
                    let label = truncate_chars(&clean_line(&qr.label), 48);
                    let body = qr.body.trim().to_string();
                    if label.is_empty() || body.is_empty() {
                        None
                    } else {
                        Some(QuickReplySuggestion { label, body })
                    }
                })
                .take(MAX_QUICK_REPLIES)
                .collect();

            if !summary.is_empty() || !key_points.is_empty() {
                return ParsedSummaryContent {
                    summary: if summary.is_empty() {
                        key_points.first().cloned().unwrap_or_default()
                    } else {
                        summary
                    },
                    key_points,
                    action_items,
                    quick_replies,
                };
            }
        }
    }

    // Graceful fallback when a small local model returns plain text / bullet lines.
    let mut summary_lines = Vec::new();
    let mut key_points = Vec::new();
    for line in trimmed.lines() {
        let l = line.trim();
        if l.is_empty() || l.starts_with("```") {
            continue;
        }
        if let Some(bullet) = l
            .strip_prefix("- ")
            .or_else(|| l.strip_prefix("* "))
            .or_else(|| l.strip_prefix("• "))
        {
            let cleaned = clean_line(bullet);
            if !cleaned.is_empty() && key_points.len() < MAX_KEY_POINTS {
                key_points.push(cleaned);
            }
        } else if summary_lines.len() < 2 {
            summary_lines.push(clean_line(l));
        }
    }
    let summary = if !summary_lines.is_empty() {
        summary_lines.join(" ")
    } else if let Some(first) = key_points.first() {
        first.clone()
    } else {
        truncate_chars(&clean_line(trimmed), 280)
    };

    ParsedSummaryContent {
        summary,
        key_points,
        action_items: Vec::new(),
        quick_replies: Vec::new(),
    }
}

/// Deterministic offline summary used in Demo Mode (zero network calls).
pub fn build_demo_summary(req: &ThreadSummaryRequest) -> ThreadSummaryResponse {
    let latest = req.messages.last();
    let sender = latest
        .map(|m| m.from.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or("the sender");
    let excerpt = latest
        .map(|m| truncate_chars(&clean_line(&m.body_excerpt), 160))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("Discussion regarding {}.", req.subject));

    let msg_count = req.messages.len().max(1);
    let summary = format!(
        "{msg_count}-message thread on \"{}\" — latest from {sender}: {excerpt}",
        if req.subject.trim().is_empty() {
            "(No subject)"
        } else {
            req.subject.trim()
        }
    );

    let key_points = req
        .messages
        .iter()
        .rev()
        .take(3)
        .filter_map(|m| {
            let line = truncate_chars(&clean_line(&m.body_excerpt), 110);
            if line.is_empty() {
                None
            } else {
                Some(format!("{}: {line}", m.from.trim()))
            }
        })
        .collect();

    let has_question = req
        .messages
        .iter()
        .any(|m| m.body_excerpt.contains('?'));
    let action_items = if has_question {
        vec![format!("Reply to {sender} with your decision or confirmation.")]
    } else {
        Vec::new()
    };

    let quick_replies = vec![
        QuickReplySuggestion {
            label: "Sounds good".to_string(),
            body: "Thanks for the update — sounds good to me!".to_string(),
        },
        QuickReplySuggestion {
            label: "Ask for details".to_string(),
            body: "Thanks for reaching out. Could you share a bit more detail on next steps?"
                .to_string(),
        },
        QuickReplySuggestion {
            label: "Follow up later".to_string(),
            body: "Got it, thank you! I'll review this and follow up shortly.".to_string(),
        },
    ];

    ThreadSummaryResponse {
        thread_id: req.thread_id.clone(),
        summary,
        key_points,
        action_items,
        quick_replies,
        provider_id: "demo-local".to_string(),
        model: "local-demo".to_string(),
        latency_ms: 12,
        leaves_device: false,
        privacy_badge: hearth_core::offline_privacy_badge(),
        cached: false,
    }
}

fn extract_json_object(input: &str) -> Option<&str> {
    let start = input.find('{')?;
    let end = input.rfind('}')?;
    if end > start {
        Some(&input[start..=end])
    } else {
        None
    }
}

fn clean_line(raw: &str) -> String {
    raw.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn clean_list(items: Vec<String>, limit: usize) -> Vec<String> {
    items
        .into_iter()
        .map(|s| clean_line(&s))
        .filter(|s| !s.is_empty())
        .take(limit)
        .collect()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        out = out.trim_end().to_string();
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_clean_and_fenced_json_summary_outputs() {
        let fenced = "```json\n{\"summary\":\"Team aligned on Q4 ship date.\",\"key_points\":[\"Freeze on Friday\",\"Docs updated\"],\"action_items\":[\"Approve release checklist\"],\"quick_replies\":[{\"label\":\"Approve now\",\"body\":\"Looks great — approved!\"}]}\n```";
        let parsed = parse_summary_output(fenced);
        assert_eq!(parsed.summary, "Team aligned on Q4 ship date.");
        assert_eq!(parsed.key_points, vec!["Freeze on Friday", "Docs updated"]);
        assert_eq!(parsed.action_items, vec!["Approve release checklist"]);
        assert_eq!(parsed.quick_replies.len(), 1);
        assert_eq!(parsed.quick_replies[0].label, "Approve now");
    }

    #[test]
    fn falls_back_gracefully_for_plain_prose_and_bullets() {
        let prose = "Quick wrap-up of the flight itinerary.\n- Departs 8:15 AM\n- Terminal B";
        let parsed = parse_summary_output(prose);
        assert_eq!(parsed.summary, "Quick wrap-up of the flight itinerary.");
        assert_eq!(parsed.key_points, vec!["Departs 8:15 AM", "Terminal B"]);
        assert!(parsed.quick_replies.is_empty());
    }

    #[test]
    fn builds_bounded_prompt_and_demo_summary() {
        let req = ThreadSummaryRequest {
            thread_id: "thr-1".into(),
            subject: "Design Review".into(),
            self_address: Some("owner@example.com".into()),
            messages: vec![SummaryMessageInput {
                from: "Alex <alex@example.com>".into(),
                sent_at: "2026-07-01T10:00:00Z".into(),
                body_excerpt: "Can you confirm Thursday at 2 PM works?".into(),
            }],
        };
        let prompt = build_summary_user_prompt(&req);
        assert!(prompt.contains("Design Review"));
        assert!(prompt.contains("Thursday at 2 PM"));

        let demo = build_demo_summary(&req);
        assert!(!demo.leaves_device);
        assert_eq!(demo.action_items.len(), 1);
        assert_eq!(demo.quick_replies.len(), 3);
    }
}
