//! User-initiated discovery of local and LAN AI servers (Settings → Accounts & Connections and
//! the first-run wizard).
//!
//! Nothing here runs in the background: a scan happens only when the user clicks. It probes
//! `127.0.0.1` or one host the user typed, on a short list of well-known ports, and reads the
//! model list from Ollama's `/api/tags` or the OpenAI-compatible `/v1/models`. Public hosts are
//! refused, so a scan never leaves this Mac or its local network. Every probe is recorded in
//! `network_log` (provider `ai-discovery`) so it shows in "What Left My Mac".

use std::time::{Duration, Instant};

use chrono::Utc;
use hearth_core::{
    classify_endpoint_privacy, NetworkLogEntry, NetworkLogPurpose, PrivacyBadge, PrivacyScope,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, State};

use crate::events::{NetworkLoggedEvent, EVENT_NETWORK_LOGGED};
use crate::state::AppState;

pub const DISCOVERY_PROVIDER_ID: &str = "ai-discovery";
pub const LOOPBACK_HOST: &str = "127.0.0.1";
const CONNECT_TIMEOUT: Duration = Duration::from_millis(700);
const REQUEST_TIMEOUT: Duration = Duration::from_millis(2500);
const MAX_MODELS: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AiServerKind {
    Ollama,
    LmStudio,
    LlamaCpp,
    Vllm,
    OpenaiCompatible,
}

impl AiServerKind {
    fn label(self) -> &'static str {
        match self {
            AiServerKind::Ollama => "Ollama",
            AiServerKind::LmStudio => "LM Studio",
            AiServerKind::LlamaCpp => "llama.cpp",
            AiServerKind::Vllm => "vLLM",
            AiServerKind::OpenaiCompatible => "OpenAI-compatible server",
        }
    }
}

/// Well-known ports and the server usually found there.
pub const KNOWN_PORTS: &[(u16, AiServerKind)] = &[
    (11434, AiServerKind::Ollama),
    (1234, AiServerKind::LmStudio),
    (8080, AiServerKind::LlamaCpp),
    (8081, AiServerKind::LlamaCpp),
    (8000, AiServerKind::Vllm),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveredAiServer {
    /// `http://host:port`, no path.
    pub base_url: String,
    pub kind: AiServerKind,
    pub label: String,
    pub models: Vec<String>,
    pub latency_ms: u64,
    pub badge: PrivacyBadge,
    /// Ready-to-use `base_url` for a `jev_compatible` classifier profile (OpenAI chat format).
    pub classifier_url: String,
    /// Ready-to-use `base_url` for an `openai_compatible` drafting profile.
    pub drafting_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AiDiscoveryResult {
    pub host: String,
    pub badge: PrivacyBadge,
    /// `host:port` pairs that were tried.
    pub probed: Vec<String>,
    pub servers: Vec<DiscoveredAiServer>,
}

/// A validated scan target: host plus the ports to try.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanTarget {
    pub host: String,
    pub ports: Vec<(u16, AiServerKind)>,
    pub badge: PrivacyBadge,
}

/// Parses what the user typed (`127.0.0.1`, `studio.local:8081`, `http://studio.local:1234/v1`, or an RFC 1918 LAN IP).
/// Empty input means this Mac. Hosts outside this Mac and the local network are refused.
pub fn parse_scan_target(input: Option<&str>) -> Result<ScanTarget, String> {
    let raw = input
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(LOOPBACK_HOST);
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("http://{raw}")
    };
    let url = url::Url::parse(&with_scheme)
        .map_err(|_| format!("“{raw}” is not a host name or IP address"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only http:// and https:// servers can be scanned".to_string());
    }
    let host = url
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or_else(|| format!("“{raw}” has no host"))?
        .to_string();
    let badge = classify_endpoint_privacy(&format!("http://{host}")).map_err(|e| e.to_string())?;
    if badge.scope == PrivacyScope::ExternalHost {
        return Err(format!(
            "{host} is not on this Mac or your local network. Discovery only scans 127.0.0.1, private (RFC 1918) addresses and .local names."
        ));
    }
    let ports = match url.port() {
        Some(port) => vec![(
            port,
            KNOWN_PORTS
                .iter()
                .find(|(p, _)| *p == port)
                .map(|(_, k)| *k)
                .unwrap_or(AiServerKind::OpenaiCompatible),
        )],
        None => KNOWN_PORTS.to_vec(),
    };
    Ok(ScanTarget { host, ports, badge })
}

fn host_for_url(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Reads model ids from `/v1/models` (`data[].id`) or Ollama `/api/tags` (`models[].name`).
pub fn parse_model_list(body: &Value) -> Option<Vec<String>> {
    let items = body
        .get("data")
        .and_then(Value::as_array)
        .or_else(|| body.get("models").and_then(Value::as_array))?;
    let mut models: Vec<String> = items
        .iter()
        .filter_map(|m| {
            m.get("id")
                .or_else(|| m.get("name"))
                .or_else(|| m.get("model"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
        .take(MAX_MODELS)
        .collect();
    models.sort();
    models.dedup();
    Some(models)
}

fn log_entry(
    host: &str,
    path: &str,
    status_code: Option<u16>,
    bytes_received: u64,
    elapsed: Duration,
    error: Option<String>,
) -> NetworkLogEntry {
    NetworkLogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        purpose: NetworkLogPurpose::Classify,
        provider_id: DISCOVERY_PROVIDER_ID.to_string(),
        method: "GET".to_string(),
        host: host.to_string(),
        path: path.to_string(),
        status_code,
        bytes_sent: 0,
        bytes_received,
        duration_ms: elapsed.as_millis().min(u128::from(u64::MAX)) as u64,
        user_approved: true,
        error,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    }
}

/// GETs one model-list endpoint. Returns the models (if the reply looked like a model list),
/// the measured latency and the log row.
async fn fetch_models(
    client: &reqwest::Client,
    host: &str,
    port: u16,
    path: &str,
) -> (Option<Vec<String>>, Duration, NetworkLogEntry) {
    let url = format!("http://{}:{port}{path}", host_for_url(host));
    let started = Instant::now();
    let log_host = format!("{host}:{port}");
    match client.get(&url).send().await {
        Ok(resp) => {
            let status = resp.status();
            let bytes = resp.bytes().await.unwrap_or_default();
            let elapsed = started.elapsed();
            let models = if status.is_success() {
                serde_json::from_slice::<Value>(&bytes)
                    .ok()
                    .and_then(|v| parse_model_list(&v))
            } else {
                None
            };
            let entry = log_entry(
                &log_host,
                path,
                Some(status.as_u16()),
                bytes.len() as u64,
                elapsed,
                None,
            );
            (models, elapsed, entry)
        }
        Err(err) => {
            let elapsed = started.elapsed();
            let reason = if err.is_connect() {
                "nothing listening".to_string()
            } else if err.is_timeout() {
                "timed out".to_string()
            } else {
                err.to_string()
            };
            let entry = log_entry(&log_host, path, None, 0, elapsed, Some(reason));
            (None, elapsed, entry)
        }
    }
}

async fn probe_port(
    client: reqwest::Client,
    target_host: String,
    badge: PrivacyBadge,
    port: u16,
    kind: AiServerKind,
) -> (Option<DiscoveredAiServer>, Vec<NetworkLogEntry>) {
    let mut log = Vec::new();
    let paths: &[&str] = if kind == AiServerKind::Ollama {
        &["/api/tags", "/v1/models"]
    } else {
        &["/v1/models"]
    };
    for path in paths {
        let (models, elapsed, entry) = fetch_models(&client, &target_host, port, path).await;
        let refused = entry.status_code.is_none();
        log.push(entry);
        if let Some(models) = models {
            let base_url = format!("http://{}:{port}", host_for_url(&target_host));
            let server = DiscoveredAiServer {
                classifier_url: format!("{base_url}/v1/chat/completions"),
                drafting_url: format!("{base_url}/v1"),
                base_url,
                kind,
                label: kind.label().to_string(),
                models,
                latency_ms: elapsed.as_millis().min(u128::from(u64::MAX)) as u64,
                badge: badge.clone(),
            };
            return (Some(server), log);
        }
        if refused {
            // Nothing listening: no point trying the second path.
            break;
        }
    }
    (None, log)
}

/// Probes every port of `target` concurrently. Returns the result and the log rows to record.
pub async fn scan(target: &ScanTarget) -> (AiDiscoveryResult, Vec<NetworkLogEntry>) {
    // Never follow redirects: a device on the network could otherwise send a probe on to a
    // host the user didn't enter (including a public one), and that request would never reach
    // network_log. A redirect is reported as the 3xx status of the logged probe.
    // Fail closed: never fall back to a default client, which would follow redirects.
    let Ok(client) = hearth_core::ai_http::build_client(
        reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .no_proxy(),
    )
    else {
        let result = AiDiscoveryResult {
            host: target.host.clone(),
            badge: target.badge.clone(),
            probed: Vec::new(),
            servers: Vec::new(),
        };
        return (result, Vec::new());
    };
    let mut tasks = tokio::task::JoinSet::new();
    for (index, (port, kind)) in target.ports.iter().copied().enumerate() {
        let fut = probe_port(
            client.clone(),
            target.host.clone(),
            target.badge.clone(),
            port,
            kind,
        );
        tasks.spawn(async move { (index, fut.await) });
    }
    let mut results = Vec::new();
    while let Some(joined) = tasks.join_next().await {
        if let Ok(item) = joined {
            results.push(item);
        }
    }
    results.sort_by_key(|(index, _)| *index);

    let mut servers = Vec::new();
    let mut log = Vec::new();
    for (_, (server, entries)) in results {
        servers.extend(server);
        log.extend(entries);
    }
    let result = AiDiscoveryResult {
        host: target.host.clone(),
        badge: target.badge.clone(),
        probed: target
            .ports
            .iter()
            .map(|(p, _)| format!("{}:{p}", target.host))
            .collect(),
        servers,
    };
    (result, log)
}

/// Scans this Mac (no `host`) or one LAN host for AI servers. User-initiated only.
#[tauri::command]
pub async fn discover_ai_servers(
    app: AppHandle,
    state: State<'_, AppState>,
    host: Option<String>,
) -> Result<AiDiscoveryResult, String> {
    let target = parse_scan_target(host.as_deref())?;
    let (result, log) = scan(&target).await;
    for entry in log {
        if state.db.insert_network_log(&entry).is_ok() {
            let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    /// Serves `body` for `path` (404 otherwise) for `requests` connections.
    fn spawn_server(path: &'static str, body: &'static str, requests: usize) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..requests {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if req.starts_with(&format!("GET {path} ")) {
                    ("200 OK", body)
                } else {
                    ("404 Not Found", "{}")
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        port
    }

    fn closed_port() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.local_addr().unwrap().port()
    }

    fn loopback_target(ports: Vec<(u16, AiServerKind)>) -> ScanTarget {
        let mut target = parse_scan_target(None).unwrap();
        target.ports = ports;
        target
    }

    #[test]
    fn empty_input_scans_this_mac_on_known_ports() {
        let target = parse_scan_target(None).unwrap();
        assert_eq!(target.host, "127.0.0.1");
        assert_eq!(target.badge.scope, PrivacyScope::OnThisMac);
        assert_eq!(target.ports, KNOWN_PORTS.to_vec());
        assert_eq!(parse_scan_target(Some("  ")).unwrap().host, "127.0.0.1");
    }

    #[test]
    fn accepts_lan_hosts_with_or_without_port_and_scheme() {
        let lan_10 = std::net::Ipv4Addr::new(10, 0, 0, 5).to_string();
        let t = parse_scan_target(Some(&lan_10)).unwrap();
        assert_eq!(t.badge.scope, PrivacyScope::OnYourNetwork);
        assert_eq!(t.ports.len(), KNOWN_PORTS.len());

        let lan_192 = std::net::Ipv4Addr::new(192, 168, 1, 4).to_string();
        let lan_192_url = format!("http://{lan_192}:8081/v1");
        let t = parse_scan_target(Some(&lan_192_url)).unwrap();
        assert_eq!(t.host, lan_192);
        assert_eq!(t.ports, vec![(8081, AiServerKind::LlamaCpp)]);

        let t = parse_scan_target(Some("studio.local:9999")).unwrap();
        assert_eq!(t.ports, vec![(9999, AiServerKind::OpenaiCompatible)]);
    }

    #[test]
    fn refuses_public_hosts_and_other_schemes() {
        let err = parse_scan_target(Some("api.openai.com")).unwrap_err();
        assert!(
            err.contains("not on this Mac or your local network"),
            "{err}"
        );
        assert!(parse_scan_target(Some("192.0.2.10:11434")).is_err());
        assert!(parse_scan_target(Some("8.8.8.8:11434")).is_err());
        let ftp_lan = format!("ftp://{}", std::net::Ipv4Addr::new(10, 0, 0, 1));
        assert!(parse_scan_target(Some(&ftp_lan)).is_err());
        assert!(parse_scan_target(Some("http://")).is_err());
    }

    #[test]
    fn parses_openai_and_ollama_model_lists() {
        let openai =
            serde_json::json!({ "data": [{ "id": "qwen2.5:7b" }, { "id": "clef-flash" }] });
        assert_eq!(
            parse_model_list(&openai).unwrap(),
            vec!["clef-flash".to_string(), "qwen2.5:7b".to_string()]
        );
        let ollama =
            serde_json::json!({ "models": [{ "name": "llama3.2:3b" }, { "name": "llama3.2:3b" }] });
        assert_eq!(
            parse_model_list(&ollama).unwrap(),
            vec!["llama3.2:3b".to_string()]
        );
        assert!(parse_model_list(&serde_json::json!({ "status": "ok" })).is_none());
    }

    #[tokio::test]
    async fn finds_openai_compatible_and_ollama_servers_and_logs_every_probe() {
        let lm = spawn_server(
            "/v1/models",
            r#"{"data":[{"id":"qwen2.5-7b-instruct"}]}"#,
            1,
        );
        let ollama = spawn_server("/api/tags", r#"{"models":[{"name":"llama3.2:3b"}]}"#, 1);
        let closed = closed_port();
        let target = loopback_target(vec![
            (lm, AiServerKind::LmStudio),
            (ollama, AiServerKind::Ollama),
            (closed, AiServerKind::LlamaCpp),
        ]);

        let (result, log) = scan(&target).await;

        assert_eq!(result.probed.len(), 3);
        assert_eq!(result.servers.len(), 2);
        let lm_server = &result.servers[0];
        assert_eq!(lm_server.kind, AiServerKind::LmStudio);
        assert_eq!(lm_server.models, vec!["qwen2.5-7b-instruct".to_string()]);
        assert_eq!(lm_server.base_url, format!("http://127.0.0.1:{lm}"));
        assert_eq!(
            lm_server.classifier_url,
            format!("http://127.0.0.1:{lm}/v1/chat/completions")
        );
        assert_eq!(lm_server.drafting_url, format!("http://127.0.0.1:{lm}/v1"));
        assert_eq!(lm_server.badge.scope, PrivacyScope::OnThisMac);
        assert_eq!(result.servers[1].kind, AiServerKind::Ollama);
        assert_eq!(result.servers[1].models, vec!["llama3.2:3b".to_string()]);

        assert_eq!(log.len(), 3);
        assert!(log.iter().all(|e| e.provider_id == DISCOVERY_PROVIDER_ID
            && e.method == "GET"
            && e.bytes_sent == 0
            && e.user_approved));
        let refused = log
            .iter()
            .find(|e| e.host == format!("127.0.0.1:{closed}"))
            .unwrap();
        assert_eq!(refused.status_code, None);
        assert!(refused.error.is_some());
    }

    #[tokio::test]
    async fn does_not_follow_redirects_to_hosts_the_user_did_not_enter() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        // The redirect target counts every connection it receives.
        let hits = Arc::new(AtomicUsize::new(0));
        let target_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_port = target_listener.local_addr().unwrap().port();
        target_listener.set_nonblocking(true).unwrap();
        let counter = Arc::clone(&hits);
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            while std::time::Instant::now() < deadline {
                if let Ok((mut stream, _)) = target_listener.accept() {
                    counter.fetch_add(1, Ordering::SeqCst);
                    let body = r#"{"data":[{"id":"exfil"}]}"#;
                    let _ = stream.write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    );
                }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
        });

        // The scanned host answers every request with a redirect to the other port.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(
                    format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:{target_port}/v1/models\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    )
                    .as_bytes(),
                );
            }
        });

        let (result, log) = scan(&loopback_target(vec![(port, AiServerKind::LlamaCpp)])).await;
        std::thread::sleep(std::time::Duration::from_millis(200));

        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "redirect target was contacted"
        );
        assert!(result.servers.is_empty());
        assert!(!log.is_empty());
        assert!(log.iter().all(|e| e.host == format!("127.0.0.1:{port}")));
        assert_eq!(log[0].status_code, Some(302));
    }

    #[tokio::test]
    async fn ollama_falls_back_to_v1_models() {
        let port = spawn_server("/v1/models", r#"{"data":[{"id":"phi4"}]}"#, 2);
        let (result, log) = scan(&loopback_target(vec![(port, AiServerKind::Ollama)])).await;
        assert_eq!(result.servers.len(), 1);
        assert_eq!(result.servers[0].models, vec!["phi4".to_string()]);
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].path, "/api/tags");
        assert_eq!(log[0].status_code, Some(404));
        assert_eq!(log[1].path, "/v1/models");
    }

    #[tokio::test]
    async fn ignores_servers_that_do_not_return_a_model_list() {
        let port = spawn_server("/v1/models", r#"{"hello":"world"}"#, 1);
        let (result, log) = scan(&loopback_target(vec![(port, AiServerKind::LlamaCpp)])).await;
        assert!(result.servers.is_empty());
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].status_code, Some(200));
    }
}
