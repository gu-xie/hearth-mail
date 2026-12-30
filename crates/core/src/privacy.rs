use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::Url;

use crate::error::{HearthError, Result};
use crate::types::{PrivacyBadge, PrivacyScope};

/// Computes the `PrivacyBadge` strictly from a provider URL.
///
/// The badge is never user-editable:
/// - Loopback (`127.0.0.1`, `::1`, `localhost`, `*.localhost`) -> `"Stays on this Mac"` (`leaves_device = false`, `is_cloud = false`)
/// - RFC1918 / link-local / ULA / `.local` LAN hosts -> `"Stays on your network"` (`leaves_device = true`, `is_cloud = false`)
/// - Any external host (including `api.typesafe.ai` / `api.jev.ai`) -> `"Sends email text"` (`leaves_device = true`, `is_cloud = true`)
pub fn classify_endpoint_privacy(base_url: &str) -> Result<PrivacyBadge> {
    let parsed = Url::parse(base_url)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid endpoint URL '{base_url}': {e}")))?;

    let host_raw = parsed
        .host_str()
        .ok_or_else(|| HearthError::InvalidUrl(format!("missing host in URL '{base_url}'")))?;
    let host_trimmed = host_raw.trim_start_matches('[').trim_end_matches(']');
    let host_lower = host_trimmed.to_ascii_lowercase();

    if is_loopback_host(&host_lower) {
        return Ok(PrivacyBadge {
            scope: PrivacyScope::OnThisMac,
            host: host_lower,
            label: "Stays on this Mac".to_string(),
            leaves_device: false,
            is_cloud: false,
        });
    }

    if is_lan_host(&host_lower) {
        return Ok(PrivacyBadge {
            scope: PrivacyScope::OnYourNetwork,
            host: host_lower,
            label: "Stays on your network".to_string(),
            leaves_device: true,
            is_cloud: false,
        });
    }

    Ok(PrivacyBadge {
        scope: PrivacyScope::ExternalHost,
        label: "Sends email text".to_string(),
        host: host_lower,
        leaves_device: true,
        is_cloud: true,
    })
}

/// Privacy badge for the rule-only `off` provider that makes zero network requests.
pub fn offline_privacy_badge() -> PrivacyBadge {
    PrivacyBadge {
        scope: PrivacyScope::OnThisMac,
        host: "local-rules".to_string(),
        label: "Stays on this Mac".to_string(),
        leaves_device: false,
        is_cloud: false,
    }
}

fn is_loopback_host(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return ip.is_loopback();
    }
    false
}

fn is_lan_host(host: &str) -> bool {
    if host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => is_private_or_link_local_v4(v4),
            IpAddr::V6(v6) => is_private_or_link_local_v6(v6),
        };
    }
    false
}

fn is_private_or_link_local_v4(ip: Ipv4Addr) -> bool {
    ip.is_private() || ip.is_link_local()
}

fn is_private_or_link_local_v6(ip: Ipv6Addr) -> bool {
    let seg0 = ip.segments()[0];
    // Unique local addresses (fc00::/7) or link-local unicast (fe80::/10)
    (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_loopback_urls_as_on_this_mac() {
        for url in [
            "http://127.0.0.1:11434",
            "http://localhost:8080/v1",
            "http://[::1]:11434",
            "http://ollama.localhost:11434",
        ] {
            let badge = classify_endpoint_privacy(url).expect("valid loopback url");
            assert_eq!(badge.scope, PrivacyScope::OnThisMac);
            assert_eq!(badge.label, "Stays on this Mac");
            assert!(!badge.leaves_device);
            assert!(!badge.is_cloud);
        }
    }

    #[test]
    fn classifies_lan_urls_as_on_your_network() {
        let lan_urls = [
            format!("http://{}:8081", Ipv4Addr::new(10, 0, 0, 5)),
            format!("http://{}:8080", Ipv4Addr::new(192, 168, 1, 42)),
            format!("http://{}:11434", Ipv4Addr::new(172, 16, 5, 10)),
            "http://studio.local:8081".to_string(),
            "http://[fd00::1]:8081".to_string(),
        ];
        for url in lan_urls {
            let badge = classify_endpoint_privacy(&url).expect("valid lan url");
            assert_eq!(badge.scope, PrivacyScope::OnYourNetwork);
            assert_eq!(badge.label, "Stays on your network");
            assert!(badge.leaves_device);
            assert!(!badge.is_cloud);
        }
    }

    #[test]
    fn classifies_jev_urls_as_external_cloud_with_generic_label() {
        for (url, expected_host) in [
            ("https://api.typesafe.ai/v1", "api.typesafe.ai"),
            ("https://api.jev.ai/v1", "api.jev.ai"),
        ] {
            let badge = classify_endpoint_privacy(url).expect("valid jev cloud url");
            assert_eq!(badge.scope, PrivacyScope::ExternalHost);
            assert_eq!(badge.host, expected_host);
            assert_eq!(badge.label, "Sends email text");
            assert!(badge.leaves_device);
            assert!(badge.is_cloud);
        }
    }

    #[test]
    fn classifies_external_urls_with_generic_label() {
        let badge =
            classify_endpoint_privacy("https://api.openai.com/v1").expect("valid cloud url");
        assert_eq!(badge.scope, PrivacyScope::ExternalHost);
        assert_eq!(badge.host, "api.openai.com");
        assert_eq!(badge.label, "Sends email text");
        assert!(badge.leaves_device);
        assert!(badge.is_cloud);
    }

    #[test]
    fn rejects_invalid_urls() {
        assert!(classify_endpoint_privacy("not-a-url").is_err());
        assert!(classify_endpoint_privacy("file:///tmp/test").is_err());
    }
}
