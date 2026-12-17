//! Network logging sink and HTTP execution wrapper for Gmail API & OAuth calls.

use std::sync::Mutex;
use std::time::Instant;

use chrono::Utc;
use hearth_core::{Database, HearthError, NetworkLogEntry, NetworkLogPurpose, Result};
use reqwest::Method;
use url::Url;
use uuid::Uuid;

/// Sink that records every remote HTTP call performed by `GmailProvider`.
pub trait NetworkLogSink: Send + Sync {
    fn record(&self, entry: NetworkLogEntry) -> Result<()>;
}

/// Default no-op sink used when `GmailProvider::new()` is constructed without a database.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoopNetworkLogSink;

impl NetworkLogSink for NoopNetworkLogSink {
    fn record(&self, _entry: NetworkLogEntry) -> Result<()> {
        Ok(())
    }
}

/// Persists `NetworkLogEntry` rows into Hearth Mail's SQLite `network_log` table.
#[derive(Clone)]
pub struct DatabaseNetworkLogSink {
    db: Database,
}

impl DatabaseNetworkLogSink {
    pub fn new(db: Database) -> Self {
        Self { db }
    }
}

impl NetworkLogSink for DatabaseNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        self.db.insert_network_log(&entry)
    }
}

/// Thread-safe in-memory `NetworkLogSink` useful for unit and integration tests.
#[derive(Debug, Default)]
pub struct InMemoryNetworkLogSink {
    entries: Mutex<Vec<NetworkLogEntry>>,
}

impl InMemoryNetworkLogSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn entries(&self) -> Vec<NetworkLogEntry> {
        self.entries
            .lock()
            .map(|guard| guard.clone())
            .unwrap_or_default()
    }
}

impl NetworkLogSink for InMemoryNetworkLogSink {
    fn record(&self, entry: NetworkLogEntry) -> Result<()> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| HearthError::Config("network log sink lock poisoned".to_string()))?;
        guard.push(entry);
        Ok(())
    }
}

pub(crate) struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub retry_after_secs: Option<u64>,
    pub content_type: Option<String>,
}

pub(crate) struct LoggedRequest<'a> {
    pub provider_id: &'a str,
    pub purpose: NetworkLogPurpose,
    pub method: Method,
    pub url: &'a str,
    pub bearer_token: Option<&'a str>,
    pub content_type: Option<&'a str>,
    pub body: Option<Vec<u8>>,
    pub retry_attempt: Option<u32>,
}

/// Executes an HTTP request and guarantees a `NetworkLogEntry` is recorded without leaking
/// tokens, authorization headers, or email bodies.
pub(crate) async fn execute_logged_request(
    client: &reqwest::Client,
    sink: &dyn NetworkLogSink,
    request: LoggedRequest<'_>,
) -> Result<HttpResponse> {
    let LoggedRequest {
        provider_id,
        purpose,
        method,
        url: url_str,
        bearer_token,
        content_type,
        body,
        retry_attempt,
    } = request;
    let parsed = Url::parse(url_str)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid Gmail URL '{url_str}': {e}")))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| HearthError::InvalidUrl(format!("missing host in URL '{url_str}'")))?
        .to_string();
    let path = parsed.path().to_string();
    let method_str = method.as_str().to_string();

    let body_bytes = body.unwrap_or_default();
    let bytes_sent = body_bytes.len() as u64;

    let mut req = client.request(method, parsed);
    if let Some(token) = bearer_token {
        req = req.bearer_auth(token);
    }
    if let Some(ct) = content_type {
        req = req.header(reqwest::header::CONTENT_TYPE, ct);
    }
    if !body_bytes.is_empty() {
        req = req.body(body_bytes);
    }

    let started = Instant::now();
    let result = req.send().await;
    let duration_ms = started.elapsed().as_millis() as u64;

    match result {
        Ok(resp) => {
            let status = resp.status();
            if status.is_redirection() {
                let message = format!("HTTP {} redirect was not followed", status.as_u16());
                let _ = sink.record(NetworkLogEntry {
                    id: Uuid::new_v4().to_string(),
                    purpose,
                    provider_id: provider_id.to_string(),
                    method: method_str,
                    host,
                    path,
                    status_code: Some(status.as_u16()),
                    bytes_sent,
                    bytes_received: 0,
                    duration_ms,
                    user_approved: true,
                    error: Some(message.clone()),
                    throttled: false,
                    retry_attempt,
                    repair_count: None,
                    created_at: Utc::now(),
                });
                return Err(HearthError::Provider {
                    provider: provider_id.to_string(),
                    message,
                });
            }

            let status = status.as_u16();
            let now_utc = Utc::now();
            let retry_after_secs = resp
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| crate::quota::parse_retry_after_header(s, now_utc));
            let resp_content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .map(ToString::to_string);
            match resp.bytes().await {
                Ok(bytes) => {
                    let bytes_received = bytes.len() as u64;
                    let throttled = crate::is_gmail_rate_limit_response(status, &bytes);
                    let error = if throttled {
                        let reason_suffix = crate::extract_gmail_error_reason(&bytes)
                            .map(|r| format!(" [{r}]"))
                            .unwrap_or_default();
                        match (retry_after_secs, retry_attempt) {
                            (Some(secs), Some(attempt)) => Some(format!(
                                "HTTP {status} (rate limited{reason_suffix}; Retry-After {secs}s, retry #{attempt})"
                            )),
                            (Some(secs), None) => Some(format!(
                                "HTTP {status} (rate limited{reason_suffix}; Retry-After {secs}s)"
                            )),
                            (None, Some(attempt)) => Some(format!(
                                "HTTP {status} (rate limited{reason_suffix}; retry #{attempt})"
                            )),
                            (None, None) => {
                                Some(format!("HTTP {status} (rate limited{reason_suffix})"))
                            }
                        }
                    } else if status >= 400 {
                        Some(format!("HTTP {status}"))
                    } else {
                        None
                    };
                    let _ = sink.record(NetworkLogEntry {
                        id: Uuid::new_v4().to_string(),
                        purpose,
                        provider_id: provider_id.to_string(),
                        method: method_str,
                        host,
                        path,
                        status_code: Some(status),
                        bytes_sent,
                        bytes_received,
                        duration_ms,
                        user_approved: true,
                        error,
                        throttled,
                        retry_attempt,
                        repair_count: None,
                        created_at: now_utc,
                    });
                    Ok(HttpResponse {
                        status,
                        body: bytes.to_vec(),
                        retry_after_secs,
                        content_type: resp_content_type,
                    })
                }
                Err(err) => {
                    let is_timeout = err.is_timeout();
                    let err_msg = if is_timeout {
                        "response timed out".to_string()
                    } else {
                        format!("response read error: {}", err.without_url())
                    };
                    let _ = sink.record(NetworkLogEntry {
                        id: Uuid::new_v4().to_string(),
                        purpose,
                        provider_id: provider_id.to_string(),
                        method: method_str,
                        host,
                        path,
                        status_code: Some(status),
                        bytes_sent,
                        bytes_received: 0,
                        duration_ms,
                        user_approved: true,
                        error: Some(err_msg.clone()),
                        throttled: false,
                        retry_attempt,
                        repair_count: None,
                        created_at: Utc::now(),
                    });
                    if is_timeout {
                        Err(HearthError::Timeout {
                            provider: provider_id.to_string(),
                            message: err_msg,
                        })
                    } else {
                        Err(HearthError::Network {
                            provider: provider_id.to_string(),
                            message: err_msg,
                        })
                    }
                }
            }
        }
        Err(err) => {
            let is_timeout = err.is_timeout();
            let err_msg = if is_timeout {
                "request timed out".to_string()
            } else {
                format!("network error: {}", err.without_url())
            };
            let _ = sink.record(NetworkLogEntry {
                id: Uuid::new_v4().to_string(),
                purpose,
                provider_id: provider_id.to_string(),
                method: method_str,
                host,
                path,
                status_code: None,
                bytes_sent,
                bytes_received: 0,
                duration_ms,
                user_approved: true,
                error: Some(err_msg.clone()),
                throttled: false,
                retry_attempt,
                repair_count: None,
                created_at: Utc::now(),
            });
            if is_timeout {
                Err(HearthError::Timeout {
                    provider: provider_id.to_string(),
                    message: err_msg,
                })
            } else {
                Err(HearthError::Network {
                    provider: provider_id.to_string(),
                    message: err_msg,
                })
            }
        }
    }
}
