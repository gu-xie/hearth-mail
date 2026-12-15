//! Endpoint resolution and Google host classification built on `hearth_core` IMAP preset types.

use hearth_core::{
    imap_preset_defaults, normalize_app_password, redact_secret, HearthError, ImapAccountConfig,
    ImapConnectionParams, ImapPreset, ImapTlsMode, Result,
};

/// Resolved non-secret IMAP and SMTP endpoints for a connection attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedEndpoints {
    pub preset: ImapPreset,
    pub imap_host: String,
    pub imap_port: u16,
    pub imap_tls_mode: ImapTlsMode,
    pub smtp_host: String,
    pub smtp_port: u16,
    pub smtp_tls_mode: ImapTlsMode,
    pub smtp_fallback_port: Option<u16>,
    pub smtp_fallback_tls_mode: Option<ImapTlsMode>,
    pub username: String,
}

impl ResolvedEndpoints {
    /// Resolves host/port/TLS defaults from `ImapConnectionParams` (filling preset defaults
    /// unless overridden, and validating `Other` custom endpoints).
    pub fn from_params(params: &ImapConnectionParams) -> Result<Self> {
        let defaults = imap_preset_defaults(params.preset);
        let email = params.email.trim();
        let username = params
            .username
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(email)
            .to_string();
        if username.is_empty() {
            return Err(HearthError::Config(
                "Email address or username cannot be empty".to_string(),
            ));
        }

        let imap_host = params
            .imap_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| defaults.as_ref().map(|d| d.imap_host.clone()))
            .ok_or_else(|| HearthError::Config("IMAP host is required".to_string()))?;

        let imap_port = params
            .imap_port
            .filter(|&p| p > 0)
            .or_else(|| defaults.as_ref().map(|d| d.imap_port))
            .ok_or_else(|| HearthError::Config("IMAP port must be greater than 0".to_string()))?;

        let imap_tls_mode = params
            .imap_tls_mode
            .or_else(|| defaults.as_ref().map(|d| d.imap_tls_mode))
            .unwrap_or(ImapTlsMode::Tls);

        let smtp_host = params
            .smtp_host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .or_else(|| defaults.as_ref().map(|d| d.smtp_host.clone()))
            .ok_or_else(|| HearthError::Config("SMTP host is required".to_string()))?;

        let smtp_port = params
            .smtp_port
            .filter(|&p| p > 0)
            .or_else(|| defaults.as_ref().map(|d| d.smtp_port))
            .ok_or_else(|| HearthError::Config("SMTP port must be greater than 0".to_string()))?;

        let smtp_tls_mode = params
            .smtp_tls_mode
            .or_else(|| defaults.as_ref().map(|d| d.smtp_tls_mode))
            .unwrap_or(ImapTlsMode::Tls);

        // Enable preset SMTP fallback (e.g. 465 TLS -> 587 STARTTLS) whenever the resolved
        // endpoint matches the preset's default SMTP host & port, even when callers (such as
        // onboarding UI / Tauri IPC) explicitly echo the preset defaults in `params`.
        let use_preset_fallback = defaults.as_ref().is_some_and(|d| {
            d.smtp_host.eq_ignore_ascii_case(&smtp_host) && d.smtp_port == smtp_port
        });
        let smtp_fallback_port = if use_preset_fallback {
            defaults.as_ref().and_then(|d| d.smtp_fallback_port)
        } else {
            None
        };
        let smtp_fallback_tls_mode = if use_preset_fallback {
            defaults.as_ref().and_then(|d| d.smtp_fallback_tls_mode)
        } else {
            None
        };

        Ok(Self {
            preset: params.preset,
            imap_host,
            imap_port,
            imap_tls_mode,
            smtp_host,
            smtp_port,
            smtp_tls_mode,
            smtp_fallback_port,
            smtp_fallback_tls_mode,
            username,
        })
    }

    /// Builds `ResolvedEndpoints` from a persisted `ImapAccountConfig`.
    pub fn from_account_config(cfg: &ImapAccountConfig) -> Self {
        let defaults = imap_preset_defaults(cfg.preset);
        let matches_default_smtp = defaults
            .as_ref()
            .is_some_and(|d| d.smtp_host.eq_ignore_ascii_case(&cfg.smtp_host) && d.smtp_port == cfg.smtp_port);
        Self {
            preset: cfg.preset,
            imap_host: cfg.imap_host.clone(),
            imap_port: cfg.imap_port,
            imap_tls_mode: cfg.imap_tls_mode,
            smtp_host: cfg.smtp_host.clone(),
            smtp_port: cfg.smtp_port,
            smtp_tls_mode: cfg.smtp_tls_mode,
            smtp_fallback_port: if matches_default_smtp {
                defaults.as_ref().and_then(|d| d.smtp_fallback_port)
            } else {
                None
            },
            smtp_fallback_tls_mode: if matches_default_smtp {
                defaults.as_ref().and_then(|d| d.smtp_fallback_tls_mode)
            } else {
                None
            },
            username: cfg.username.clone(),
        }
    }

    /// Returns `true` when this connection targets Google / Gmail servers.
    pub fn is_google(&self) -> bool {
        self.preset.is_google()
            || is_google_mail_host(&self.imap_host)
            || is_google_mail_host(&self.smtp_host)
    }

    /// Returns `true` when the SMTP server automatically saves sent mail to the Sent folder.
    pub fn auto_saves_sent(&self) -> bool {
        self.is_google()
    }
}

/// Returns `true` for official Google mail hosts (`imap.gmail.com`, `smtp.gmail.com`, etc.).
pub fn is_google_mail_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == "imap.gmail.com"
        || h == "smtp.gmail.com"
        || h == "imap.googlemail.com"
        || h == "smtp.googlemail.com"
        || h.ends_with(".gmail.com")
        || h.ends_with(".googlemail.com")
}

/// Removes both raw and whitespace-stripped forms of `secret` from any text or error message.
pub fn sanitize_secret_text(text: &str, secret: &str) -> String {
    let pass1 = redact_secret(text, secret);
    let stripped = normalize_app_password(secret);
    if !stripped.is_empty() && stripped != secret {
        redact_secret(&pass1, &stripped)
    } else {
        pass1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn from_params_preserves_smtp_fallback_when_explicit_preset_defaults_are_passed() {
        let explicit_gmail = ImapConnectionParams {
            preset: ImapPreset::Gmail,
            email: "user@example.test".to_string(),
            username: None,
            display_name: None,
            app_password: "synthetic-password".to_string(),
            imap_host: Some("imap.gmail.com".to_string()),
            imap_port: Some(993),
            imap_tls_mode: Some(ImapTlsMode::Tls),
            smtp_host: Some("SMTP.GMAIL.COM".to_string()),
            smtp_port: Some(465),
            smtp_tls_mode: Some(ImapTlsMode::Tls),
        };
        let resolved = ResolvedEndpoints::from_params(&explicit_gmail).unwrap();
        assert_eq!(resolved.smtp_fallback_port, Some(587));
        assert_eq!(resolved.smtp_fallback_tls_mode, Some(ImapTlsMode::StartTls));

        // Omitted fields also get the fallback.
        let omitted_gmail = ImapConnectionParams {
            imap_host: None,
            imap_port: None,
            imap_tls_mode: None,
            smtp_host: None,
            smtp_port: None,
            smtp_tls_mode: None,
            ..explicit_gmail.clone()
        };
        let resolved_omitted = ResolvedEndpoints::from_params(&omitted_gmail).unwrap();
        assert_eq!(resolved_omitted.smtp_fallback_port, Some(587));
        assert_eq!(
            resolved_omitted.smtp_fallback_tls_mode,
            Some(ImapTlsMode::StartTls)
        );

        // Overridden custom host/port disables preset fallback.
        let custom_override = ImapConnectionParams {
            smtp_host: Some("127.0.0.1".to_string()),
            smtp_port: Some(2465),
            ..explicit_gmail
        };
        let resolved_custom = ResolvedEndpoints::from_params(&custom_override).unwrap();
        assert_eq!(resolved_custom.smtp_fallback_port, None);
        assert_eq!(resolved_custom.smtp_fallback_tls_mode, None);
    }
}
