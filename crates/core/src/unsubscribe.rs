//! RFC 2369 (`List-Unsubscribe`) and RFC 8058 (`List-Unsubscribe-Post`) parser and validator.
//!
//! Strictly validates every HTTPS URL against private/loopback/local hosts to prevent SSRF
//! and ensures `mailto:` targets remain review-only (manual send only).

use std::net::IpAddr;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnsubscribeKind {
    OneClickHttps,
    HttpsLink,
    Mailto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnsubscribeMailto {
    pub to: String,
    pub subject: Option<String>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnsubscribeInfo {
    pub kind: UnsubscribeKind,
    pub https_url: Option<String>,
    pub host: Option<String>,
    pub mailto: Option<UnsubscribeMailto>,
}

/// Parses `List-Unsubscribe` and `List-Unsubscribe-Post` headers from a message's
/// `headers_json` map.
///
/// Preference order:
/// 1. RFC 8058 one-click HTTPS POST (`List-Unsubscribe-Post: List-Unsubscribe=One-Click` + valid public `https://` URL)
/// 2. Valid public `https://` unsubscribe link (opens in user's browser on explicit click)
/// 3. Valid `mailto:` unsubscribe target (opens pre-filled Compose modal; never auto-sent)
pub fn parse_unsubscribe_headers(headers: &Value) -> Option<UnsubscribeInfo> {
    let map = headers.as_object()?;
    let list_unsub = find_header_ci(map, "list-unsubscribe")?;
    let list_unsub_post = find_header_ci(map, "list-unsubscribe-post");

    let one_click = list_unsub_post
        .map(|v| v.to_ascii_lowercase().contains("list-unsubscribe=one-click"))
        .unwrap_or(false);

    let mut https_candidate: Option<(String, String)> = None;
    let mut mailto_candidate: Option<UnsubscribeMailto> = None;

    for raw_uri in extract_angle_bracket_uris(list_unsub) {
        if https_candidate.is_none() {
            if let Some((url, host)) = validate_public_https_url(raw_uri) {
                https_candidate = Some((url, host));
                continue;
            }
        }
        if mailto_candidate.is_none() {
            if let Some(mailto) = parse_mailto_uri(raw_uri) {
                mailto_candidate = Some(mailto);
            }
        }
    }

    if let Some((https_url, host)) = https_candidate {
        return Some(UnsubscribeInfo {
            kind: if one_click {
                UnsubscribeKind::OneClickHttps
            } else {
                UnsubscribeKind::HttpsLink
            },
            https_url: Some(https_url),
            host: Some(host),
            mailto: mailto_candidate,
        });
    }

    mailto_candidate.map(|mailto| UnsubscribeInfo {
        kind: UnsubscribeKind::Mailto,
        https_url: None,
        host: mailto.to.split('@').nth(1).map(|d| d.to_ascii_lowercase()),
        mailto: Some(mailto),
    })
}

fn find_header_ci<'a>(map: &'a serde_json::Map<String, Value>, target: &str) -> Option<&'a str> {
    for (k, v) in map {
        if k.eq_ignore_ascii_case(target) {
            if let Some(s) = v.as_str() {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed);
                }
            }
        }
    }
    None
}

fn extract_angle_bracket_uris(header_value: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut rest = header_value;
    while let Some(start) = rest.find('<') {
        let after_start = &rest[start + 1..];
        let Some(end) = after_start.find('>') else {
            break;
        };
        let uri = after_start[..end].trim();
        if !uri.is_empty() {
            out.push(uri);
        }
        rest = &after_start[end + 1..];
    }
    if out.is_empty() {
        let trimmed = header_value.trim();
        if !trimmed.is_empty() {
            out.push(trimmed);
        }
    }
    out
}

/// Validates that `raw` is a public `https://` URL (never `http://`, IP literals, loopback,
/// RFC 1918, link-local, or `.local` / `.localhost` hosts).
pub fn validate_public_https_url(raw: &str) -> Option<(String, String)> {
    let parsed = Url::parse(raw.trim()).ok()?;
    if parsed.scheme() != "https" {
        return None;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    let host = parsed.host_str()?.trim().to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        return None;
    }
    if host.parse::<IpAddr>().is_ok() {
        return None;
    }
    if let Ok(stripped) = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .parse::<IpAddr>()
    {
        let _ = stripped;
        return None;
    }
    Some((parsed.to_string(), host))
}

fn parse_mailto_uri(raw: &str) -> Option<UnsubscribeMailto> {
    let trimmed = raw.trim();
    if trimmed.len() < 8 || !trimmed[..7].eq_ignore_ascii_case("mailto:") {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    let to = parsed.path().trim().to_string();
    if !to.contains('@') || to.contains(char::is_whitespace) || to.len() > 254 {
        return None;
    }
    let mut subject: Option<String> = None;
    let mut body: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        if k.eq_ignore_ascii_case("subject") && subject.is_none() {
            let s = v.trim();
            if !s.is_empty() {
                subject = Some(s.to_string());
            }
        } else if k.eq_ignore_ascii_case("body") && body.is_none() {
            let b = v.trim();
            if !b.is_empty() {
                body = Some(b.to_string());
            }
        }
    }
    Some(UnsubscribeMailto { to, subject, body })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn prefers_rfc8058_one_click_https_when_post_header_present() {
        let headers = json!({
            "List-Unsubscribe": "<mailto:unsub@news.example.com?subject=unsubscribe>, <https://unsubscribe.example.com/oneclick?id=42>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
        });
        let info = parse_unsubscribe_headers(&headers).unwrap();
        assert_eq!(info.kind, UnsubscribeKind::OneClickHttps);
        assert_eq!(
            info.https_url.as_deref(),
            Some("https://unsubscribe.example.com/oneclick?id=42")
        );
        assert_eq!(info.host.as_deref(), Some("unsubscribe.example.com"));
        assert_eq!(
            info.mailto.as_ref().map(|m| m.to.as_str()),
            Some("unsub@news.example.com")
        );
    }

    #[test]
    fn falls_back_to_https_link_without_post_header() {
        let headers = json!({
            "list-unsubscribe": "<https://mail.example.com/opt-out>"
        });
        let info = parse_unsubscribe_headers(&headers).unwrap();
        assert_eq!(info.kind, UnsubscribeKind::HttpsLink);
        assert_eq!(info.host.as_deref(), Some("mail.example.com"));
    }

    #[test]
    fn parses_mailto_only_with_subject_and_body() {
        let headers = json!({
            "List-Unsubscribe": "<mailto:leave@lists.example.com?subject=Unsubscribe%20Me&body=Please%20remove>"
        });
        let info = parse_unsubscribe_headers(&headers).unwrap();
        assert_eq!(info.kind, UnsubscribeKind::Mailto);
        assert_eq!(
            info.mailto,
            Some(UnsubscribeMailto {
                to: "leave@lists.example.com".to_string(),
                subject: Some("Unsubscribe Me".to_string()),
                body: Some("Please remove".to_string()),
            })
        );
    }

    #[test]
    fn rejects_insecure_http_javascript_and_private_hosts() {
        let rfc1918_10 = format!("<https://{}/unsub>", std::net::Ipv4Addr::new(10, 0, 0, 5));
        let rfc1918_172 = format!("<https://{}/unsub>", std::net::Ipv4Addr::new(172, 16, 0, 5));
        let rfc1918_192 = format!("<https://{}/unsub>", std::net::Ipv4Addr::new(192, 168, 1, 5));
        for bad in [
            "<http://example.com/unsub>",
            "<javascript:alert(1)>",
            "<https://127.0.0.1/unsub>",
            rfc1918_10.as_str(),
            rfc1918_172.as_str(),
            rfc1918_192.as_str(),
            "<https://localhost/unsub>",
            "<https://router.local/unsub>",
            "<https://user:pass@example.com/unsub>",
        ] {
            let headers = json!({
                "List-Unsubscribe": bad,
                "List-Unsubscribe-Post": "List-Unsubscribe=One-Click"
            });
            assert!(
                parse_unsubscribe_headers(&headers).is_none(),
                "expected rejection for {bad}"
            );
        }
    }
}
