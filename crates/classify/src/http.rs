use std::future::Future;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::Utc;
use hearth_core::{HearthError, NetworkLogEntry, NetworkLogPurpose, Result};
use reqwest::Client;
use url::Url;
use uuid::Uuid;

use crate::network_log::NetworkLogSink;

#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct ClassifyCallContext {
    pub user_approved: bool,
    pub timeout: Option<Duration>,
}

tokio::task_local! {
    static CALL_CONTEXT: ClassifyCallContext;
}

pub(crate) async fn with_call_context<F, T>(ctx: ClassifyCallContext, fut: F) -> T
where
    F: Future<Output = T>,
{
    CALL_CONTEXT.scope(ctx, fut).await
}

pub(crate) fn current_call_context() -> ClassifyCallContext {
    CALL_CONTEXT.try_with(|c| *c).unwrap_or_default()
}

pub(crate) fn join_endpoint_url(base_url: &str, target_path: &str) -> Result<Url> {
    let mut parsed = Url::parse(base_url)
        .map_err(|e| HearthError::InvalidUrl(format!("invalid endpoint URL '{base_url}': {e}")))?;

    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(HearthError::InvalidUrl(format!(
            "unsupported URL scheme '{}' in '{base_url}'",
            parsed.scheme()
        )));
    }
    if parsed.host_str().is_none() {
        return Err(HearthError::InvalidUrl(format!(
            "missing host in URL '{base_url}'"
        )));
    }

    let base_path = parsed.path().trim_end_matches('/');
    let normalized_target = if target_path.starts_with('/') {
        target_path.to_string()
    } else {
        format!("/{target_path}")
    };

    let full_path = if is_decide_endpoint_path(base_path) && is_decide_endpoint_path(&normalized_target) {
        base_path.to_string()
    } else if is_decide_endpoint_path(base_path) && !is_decide_endpoint_path(&normalized_target) {
        // Strip known inference suffix when resolving sibling endpoints like `/health`.
        let root = strip_known_inference_suffix(base_path);
        format!("{root}{normalized_target}")
    } else if base_path.ends_with("/v1") && normalized_target.starts_with("/v1/") {
        format!("{base_path}{}", &normalized_target[3..])
    } else if base_path.ends_with("/v1beta") && normalized_target.starts_with("/v1beta/") {
        format!("{base_path}{}", &normalized_target[7..])
    } else {
        format!("{base_path}{normalized_target}")
    };

    parsed.set_path(&full_path);
    Ok(parsed)
}

fn is_decide_endpoint_path(path: &str) -> bool {
    path.ends_with("/v1/decide")
        || path.ends_with("/v1/systemone")
        || path.ends_with("/v1/decisions")
        || path.ends_with("/v1beta/decisions")
        || path.ends_with("/v1/chat/completions")
        || path.ends_with("/v1/completions")
        || path.ends_with("/api/chat")
        || path.ends_with("/api/generate")
}

fn strip_known_inference_suffix(path: &str) -> &str {
    for suffix in [
        "/v1/decide",
        "/v1/systemone",
        "/v1/decisions",
        "/v1beta/decisions",
        "/v1/chat/completions",
        "/v1/completions",
        "/api/chat",
        "/api/generate",
    ] {
        if let Some(prefix) = path.strip_suffix(suffix) {
            return prefix;
        }
    }
    path
}

#[derive(Debug, Clone)]
pub(crate) struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
    pub duration_ms: u64,
}

struct PendingNetworkLog {
    sink: Arc<dyn NetworkLogSink>,
    provider_id: String,
    method: String,
    host: String,
    path: String,
    bytes_sent: u64,
    user_approved: bool,
    started_at: Instant,
    recorded: bool,
}

impl PendingNetworkLog {
    fn new(
        sink: Arc<dyn NetworkLogSink>,
        provider_id: &str,
        method: &str,
        url: &Url,
        bytes_sent: u64,
        user_approved: bool,
    ) -> Self {
        let host = url
            .host_str()
            .unwrap_or("unknown")
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_ascii_lowercase();
        let path = if url.path().is_empty() {
            "/".to_string()
        } else {
            url.path().to_string()
        };

        Self {
            sink,
            provider_id: provider_id.to_string(),
            method: method.to_string(),
            host,
            path,
            bytes_sent,
            user_approved,
            started_at: Instant::now(),
            recorded: false,
        }
    }

    fn finish(
        &mut self,
        status_code: Option<u16>,
        bytes_received: u64,
        error: Option<String>,
    ) -> u64 {
        self.recorded = true;
        let duration_ms = self.started_at.elapsed().as_millis() as u64;
        let entry = NetworkLogEntry {
            id: Uuid::new_v4().to_string(),
            purpose: NetworkLogPurpose::Classify,
            provider_id: self.provider_id.clone(),
            method: self.method.clone(),
            host: self.host.clone(),
            path: self.path.clone(),
            status_code,
            bytes_sent: self.bytes_sent,
            bytes_received,
            duration_ms,
            user_approved: self.user_approved,
            error,
            throttled: false,
            retry_attempt: None,
            repair_count: None,
            created_at: Utc::now(),
        };
        let _ = self.sink.record(entry);
        duration_ms
    }
}

impl Drop for PendingNetworkLog {
    fn drop(&mut self) {
        if !self.recorded {
            let duration_ms = self.started_at.elapsed().as_millis() as u64;
            let entry = NetworkLogEntry {
                id: Uuid::new_v4().to_string(),
                purpose: NetworkLogPurpose::Classify,
                provider_id: self.provider_id.clone(),
                method: self.method.clone(),
                host: self.host.clone(),
                path: self.path.clone(),
                status_code: None,
                bytes_sent: self.bytes_sent,
                bytes_received: 0,
                duration_ms,
                user_approved: self.user_approved,
                error: Some("request timed out or cancelled".to_string()),
                throttled: false,
                retry_attempt: None,
                repair_count: None,
                created_at: Utc::now(),
            };
            let _ = self.sink.record(entry);
        }
    }
}

pub(crate) fn build_client(builder: reqwest::ClientBuilder) -> Result<Client> {
    hearth_core::ai_http::build_client(builder).map_err(|err| HearthError::Provider {
        provider: "classifier".to_string(),
        message: format!("failed to build HTTP client: {}", err.without_url()),
    })
}

pub(crate) async fn execute_logged_request(
    client: &Client,
    sink: &Arc<dyn NetworkLogSink>,
    provider_id: &str,
    method: reqwest::Method,
    url: &Url,
    bearer_token: Option<&str>,
    json_body: Option<Vec<u8>>,
) -> Result<HttpResponse> {
    execute_logged_request_with_headers(
        client,
        sink,
        provider_id,
        method,
        url,
        bearer_token,
        &[],
        json_body,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_logged_request_with_headers(
    client: &Client,
    sink: &Arc<dyn NetworkLogSink>,
    provider_id: &str,
    method: reqwest::Method,
    url: &Url,
    bearer_token: Option<&str>,
    extra_headers: &[(&str, &str)],
    json_body: Option<Vec<u8>>,
) -> Result<HttpResponse> {
    let ctx = current_call_context();
    let bytes_sent = json_body.as_ref().map(|b| b.len() as u64).unwrap_or(0);
    let mut pending = PendingNetworkLog::new(
        Arc::clone(sink),
        provider_id,
        method.as_str(),
        url,
        bytes_sent,
        ctx.user_approved,
    );

    let mut req = client.request(method, url.clone());
    if let Some(timeout) = ctx.timeout {
        req = req.timeout(timeout);
    }
    if let Some(token) = bearer_token {
        req = req.bearer_auth(token);
    }
    for (name, value) in extra_headers {
        req = req.header(*name, *value);
    }
    if let Some(body) = json_body {
        req = req
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body);
    }

    let response = match req.send().await {
        Ok(resp) => resp,
        Err(err) => {
            let status_code = err.status().map(|s| s.as_u16());
            let msg = if err.is_timeout() {
                "request timed out".to_string()
            } else {
                let err = err.without_url();
                let mut detail = err.to_string();
                let mut cur = std::error::Error::source(&err);
                let mut leaf: Option<String> = None;
                while let Some(src) = cur {
                    leaf = Some(src.to_string());
                    cur = src.source();
                }
                if let Some(cause) = leaf {
                    if !cause.is_empty() && !detail.contains(&cause) {
                        detail = format!("{detail} ({cause})");
                    }
                }
                format!("transport error: {detail}")
            };
            pending.finish(status_code, 0, Some(msg.clone()));
            return Err(HearthError::Provider {
                provider: provider_id.to_string(),
                message: msg,
            });
        }
    };

    let status = response.status();
    if let Some(message) = hearth_core::ai_http::redirect_error(status) {
        pending.finish(Some(status.as_u16()), 0, Some(message.clone()));
        return Err(HearthError::Provider {
            provider: provider_id.to_string(),
            message,
        });
    }
    let status = status.as_u16();
    let body = match response.bytes().await {
        Ok(b) => b.to_vec(),
        Err(err) => {
            let msg = if err.is_timeout() {
                "response body timed out".to_string()
            } else {
                format!("failed to read response body: {}", err.without_url())
            };
            pending.finish(Some(status), 0, Some(msg.clone()));
            return Err(HearthError::Provider {
                provider: provider_id.to_string(),
                message: msg,
            });
        }
    };

    let bytes_received = body.len() as u64;
    let err_msg = if (200..300).contains(&status) {
        None
    } else {
        Some(format!("HTTP {status}"))
    };
    let duration_ms = pending.finish(Some(status), bytes_received, err_msg);

    Ok(HttpResponse {
        status,
        body,
        duration_ms,
    })
}
