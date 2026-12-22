//! Built-in auto-updater.
//!
//! Checks start at [`UPDATE_ENDPOINT`], and downloads start at this repository's GitHub release
//! URLs. Both can follow redirects to GitHub's release asset hosts. Each check and download is
//! recorded in `network_log` with `purpose = external_approved` and `user_approved = true`.
//! While `privacy.local_only_mode` is on, nothing is requested at all.
//!
//! Installing is never automatic: [`install_update`] only runs when the user clicks
//! "Download & Restart", and the frontend relaunches the app afterwards.

use std::cmp::Ordering;
use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::UpdaterExt;

use hearth_core::{AppConfig, NetworkLogEntry, NetworkLogPurpose};

use crate::events::{NetworkLoggedEvent, EVENT_NETWORK_LOGGED, EVENT_UPDATE_STATUS};
use crate::state::AppState;

/// The fixed starting URL for update checks.
pub const UPDATE_ENDPOINT: &str =
    "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json";

/// Unauthenticated GitHub Releases API endpoint used on demand to load release notes.
pub const RELEASES_API_ENDPOINT: &str =
    "https://api.github.com/repos/gu-xie/hearth-mail/releases?per_page=100";

/// Base URL for Hearth Mail releases on GitHub (browser link fallback).
pub const RELEASES_PAGE_BASE: &str = "https://github.com/gu-xie/hearth-mail/releases";

/// Timeout for fetching release notes from the GitHub Releases API.
pub const RELEASE_NOTES_TIMEOUT: Duration = Duration::from_secs(10);

/// `app_metadata` key storing the last installed version for which "What's new" was shown
/// (or initialized on first launch). Stored in SQLite so it survives in-place updates.
pub const METADATA_WHATS_NEW_LAST_SEEN_VERSION: &str = "whats_new.last_seen_version";

const RELEASE_DOWNLOAD_PATH: &str = "/gu-xie/hearth-mail/releases/download/";
const RELEASES_API_PATH_PREFIX: &str = "/repos/gu-xie/hearth-mail/releases";
const MAX_UPDATE_REDIRECTS: usize = 5;

fn is_releases_api_redirect_allowed(url: &url::Url) -> bool {
    is_https_update_url(url)
        && url.host_str() == Some("api.github.com")
        && url.path().starts_with(RELEASES_API_PATH_PREFIX)
}

fn is_https_update_url(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
}

fn is_release_download_url(url: &url::Url) -> bool {
    is_https_update_url(url)
        && url.host_str() == Some("github.com")
        && url.path().starts_with(RELEASE_DOWNLOAD_PATH)
        && url.query().is_none()
}

fn is_update_redirect_allowed(url: &url::Url) -> bool {
    is_release_download_url(url)
        || (is_https_update_url(url)
            && matches!(
                url.host_str(),
                Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com")
            ))
}

/// `provider_id` recorded in `network_log` for updater traffic.
pub const UPDATER_PROVIDER_ID: &str = "hearth-updater";

/// Delay before the first automatic check after launch, so startup stays quiet and fast.
pub const AUTO_CHECK_INITIAL_DELAY: Duration = Duration::from_secs(15);
/// Interval between automatic checks while the app stays open (hourly).
pub const AUTO_CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);
/// Wall-clock polling tick for the background checker so waking from sleep catches up promptly.
pub const AUTO_CHECK_POLL_TICK: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateCheckStatus {
    /// No check has run yet in this session.
    Idle,
    UpToDate,
    Available,
    /// Checks are blocked because `privacy.local_only_mode` is on. Nothing was requested.
    Disabled,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub status: UpdateCheckStatus,
    pub current_version: String,
    pub available_version: Option<String>,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
    pub checked_at: Option<DateTime<Utc>>,
    pub error: Option<String>,
}

impl UpdateCheckResult {
    pub fn idle(current_version: &str) -> Self {
        Self {
            status: UpdateCheckStatus::Idle,
            current_version: current_version.to_string(),
            available_version: None,
            notes: None,
            pub_date: None,
            checked_at: None,
            error: None,
        }
    }
}

/// Metadata of an update announced by `latest.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AvailableUpdate {
    pub version: String,
    pub notes: Option<String>,
    pub pub_date: Option<String>,
}

/// Abstraction over the update source so the gating and logging logic is testable without network.
#[async_trait]
pub trait UpdateSource: Send + Sync {
    async fn check(
        &self,
        requests: &mut Vec<NetworkLogEntry>,
    ) -> Result<Option<AvailableUpdate>, String>;
}

/// Update checks are allowed unless the user turned on local-only mode.
pub fn update_checks_allowed(config: &AppConfig) -> bool {
    !config.privacy.local_only_mode
}

/// Background checks additionally require `updates.auto_check`.
pub fn auto_check_allowed(config: &AppConfig) -> bool {
    update_checks_allowed(config) && config.updates.auto_check
}

/// Returns `true` when enough wall-clock time (`>= interval`) has elapsed since `last_checked_at`
/// (or when no check has run yet). Using wall-clock time ensures a machine waking from sleep
/// catches up on overdue checks instead of waiting for monotonic sleep timers to finish.
pub fn auto_check_is_due(
    last_checked_at: Option<DateTime<Utc>>,
    now: DateTime<Utc>,
    interval: Duration,
) -> bool {
    let Some(last) = last_checked_at else {
        return true;
    };
    let Ok(interval_chrono) = chrono::Duration::from_std(interval) else {
        return true;
    };
    let elapsed = now.signed_duration_since(last);
    elapsed >= interval_chrono || elapsed <= -interval_chrono
}

/// Builds the `network_log` row for one updater request to `url`.
pub fn updater_network_log_entry(
    url: &str,
    status_code: Option<u16>,
    bytes_received: u64,
    duration: Duration,
    error: Option<String>,
) -> NetworkLogEntry {
    let (host, path) = match url::Url::parse(url) {
        Ok(parsed) => (
            parsed.host_str().unwrap_or_default().to_string(),
            parsed.path().to_string(),
        ),
        Err(_) => (String::new(), url.to_string()),
    };
    NetworkLogEntry {
        id: uuid::Uuid::new_v4().to_string(),
        purpose: NetworkLogPurpose::ExternalApproved,
        provider_id: UPDATER_PROVIDER_ID.to_string(),
        method: "GET".to_string(),
        host,
        path,
        status_code,
        bytes_sent: 0,
        bytes_received,
        duration_ms: duration.as_millis().min(u128::from(u64::MAX)) as u64,
        user_approved: true,
        error,
        throttled: false,
        retry_attempt: None,
        repair_count: None,
        created_at: Utc::now(),
    }
}

const UPDATE_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_TRANSIENT_SEND_RETRIES: u32 = 1;
const TRANSIENT_RETRY_BACKOFF: Duration = Duration::from_millis(600);

/// Formats a `reqwest::Error` without embedding any request URL while preserving up to two
/// underlying `source()` causes (e.g. connection refused, DNS failure, TLS error) so update
/// errors are actionable instead of an opaque `"error sending request"`.
fn format_reqwest_error(error: reqwest::Error) -> String {
    let stripped = error.without_url();
    let mut parts = vec![stripped.to_string()];
    let mut current: Option<&(dyn std::error::Error + 'static)> =
        std::error::Error::source(&stripped);
    while let Some(cause) = current {
        if parts.len() >= 3 {
            break;
        }
        let text = cause.to_string();
        if !text.is_empty() && !parts.iter().any(|existing| existing == &text) {
            parts.push(text);
        }
        current = cause.source();
    }
    parts.join(": ")
}

fn is_transient_reqwest_error(error: &reqwest::Error) -> bool {
    error.is_connect() || error.is_timeout() || error.is_request()
}

struct UpdateSendError {
    message: String,
    retryable: bool,
}

/// How long one update fetch may take.
#[derive(Debug, Clone, Copy)]
enum UpdateTimeoutPolicy {
    /// A hard budget for the whole fetch — every redirect hop and the body read included.
    /// Right for the small manifest, where a slow response means an unhealthy endpoint.
    OverallDeadline(Duration),
    /// No total budget: each phase — connecting, waiting for the response head, and every
    /// single body read — fails only after stalling for this long. A stalled transfer still
    /// fails, while a slow transfer that keeps making progress can finish. Right for the
    /// artifact body, whose download time is a function of connection speed, not of the
    /// artifact, so any total budget would cut healthy downloads short.
    ReadIdle(Duration),
}

fn update_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::none())
        .user_agent("Hearth Mail Updater")
        .build()
        .map_err(format_reqwest_error)
}

/// Sends one update request. Under [`UpdateTimeoutPolicy::OverallDeadline`] the per-hop
/// timeout the caller set on the builder bounds it; under [`UpdateTimeoutPolicy::ReadIdle`]
/// there is no total budget, so the idle window bounds connecting and waiting for the
/// response head instead.
async fn send_update_request(
    request: reqwest::RequestBuilder,
    policy: UpdateTimeoutPolicy,
) -> Result<reqwest::Response, UpdateSendError> {
    match policy {
        UpdateTimeoutPolicy::OverallDeadline(_) => request.send().await.map_err(|error| {
            let retryable = is_transient_reqwest_error(&error);
            UpdateSendError {
                message: format_reqwest_error(error),
                retryable,
            }
        }),
        UpdateTimeoutPolicy::ReadIdle(idle) => tokio::time::timeout(idle, request.send())
            .await
            .map_err(|_| UpdateSendError {
                message: "GitHub update request timed out".to_string(),
                retryable: false,
            })?
            .map_err(|error| {
                let retryable = is_transient_reqwest_error(&error);
                UpdateSendError {
                    message: format_reqwest_error(error),
                    retryable,
                }
            }),
    }
}

/// Reads a response body under [`UpdateTimeoutPolicy::ReadIdle`]: every chunk must arrive
/// within `idle` of the previous one, so a stalled transfer fails while a progressing one
/// can finish however slow the connection is.
async fn read_idle_body(
    response: &mut reqwest::Response,
    idle: Duration,
) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    loop {
        match tokio::time::timeout(idle, response.chunk()).await {
            Err(_elapsed) => {
                return Err(format!(
                    "GitHub update download stalled: no data received for {} ms",
                    idle.as_millis()
                ));
            }
            Ok(Ok(Some(chunk))) => body.extend_from_slice(&chunk),
            Ok(Ok(None)) => break,
            Ok(Err(error)) => return Err(format_reqwest_error(error)),
        }
    }
    Ok(body)
}

async fn fetch_update_resource(
    client: &reqwest::Client,
    mut url: url::Url,
    accept: &str,
    allow_redirect: fn(&url::Url) -> bool,
    timeout: UpdateTimeoutPolicy,
    requests: &mut Vec<NetworkLogEntry>,
) -> Result<(reqwest::StatusCode, Vec<u8>), String> {
    let deadline = match timeout {
        UpdateTimeoutPolicy::OverallDeadline(budget) => Some(Instant::now() + budget),
        UpdateTimeoutPolicy::ReadIdle(_) => None,
    };
    let mut redirect_count = 0;
    let mut send_attempts: u32 = 0;
    loop {
        let started = Instant::now();
        let mut request = client
            .get(url.clone())
            .header(reqwest::header::ACCEPT, accept);
        if let Some(deadline) = deadline {
            let remaining = deadline.saturating_duration_since(started);
            if remaining.is_zero() {
                return Err("GitHub update request timed out".to_string());
            }
            request = request.timeout(remaining);
        }
        let response = send_update_request(request, timeout).await;
        let response = match response {
            Ok(response) => response,
            Err(err) => {
                let mut entry = updater_network_log_entry(
                    url.as_str(),
                    None,
                    0,
                    started.elapsed(),
                    Some(err.message.clone()),
                );
                entry.retry_attempt = (send_attempts > 0).then_some(send_attempts);
                requests.push(entry);
                let has_retry_budget = match deadline {
                    None => true,
                    Some(d) => {
                        d.saturating_duration_since(Instant::now()) > TRANSIENT_RETRY_BACKOFF
                    }
                };
                if err.retryable && send_attempts < MAX_TRANSIENT_SEND_RETRIES && has_retry_budget {
                    send_attempts += 1;
                    tokio::time::sleep(TRANSIENT_RETRY_BACKOFF).await;
                    continue;
                }
                return Err(err.message);
            }
        };
        let status = response.status();
        if status.is_success() {
            let mut response = response;
            let body = match timeout {
                // `.timeout(remaining)` above already bounds this read.
                UpdateTimeoutPolicy::OverallDeadline(_) => response
                    .bytes()
                    .await
                    .map(|bytes| bytes.to_vec())
                    .map_err(format_reqwest_error),
                UpdateTimeoutPolicy::ReadIdle(idle) => read_idle_body(&mut response, idle).await,
            };
            let mut entry = updater_network_log_entry(
                url.as_str(),
                Some(status.as_u16()),
                body.as_ref().map_or(0, |bytes| bytes.len() as u64),
                started.elapsed(),
                body.as_ref().err().cloned(),
            );
            entry.retry_attempt = (send_attempts > 0).then_some(send_attempts);
            requests.push(entry);
            return body.map(|bytes| (status, bytes));
        }

        let next = match status.as_u16() {
            301 | 302 | 303 | 307 | 308 if redirect_count < MAX_UPDATE_REDIRECTS => response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|location| url.join(location).ok())
                .filter(allow_redirect)
                .ok_or_else(|| {
                    "GitHub update redirected outside approved release destinations".to_string()
                }),
            301 | 302 | 303 | 307 | 308 => Err("Too many GitHub update redirects".to_string()),
            _ => Err(format!("GitHub update request returned HTTP {status}")),
        };
        let mut entry = updater_network_log_entry(
            url.as_str(),
            Some(status.as_u16()),
            0,
            started.elapsed(),
            next.as_ref().err().cloned(),
        );
        entry.retry_attempt = (send_attempts > 0).then_some(send_attempts);
        requests.push(entry);
        url = next?;
        redirect_count += 1;
        send_attempts = 0;
    }
}

/// Runs one update check: refuses in local-only mode, otherwise queries `source`, records the
/// requests in `network_log`, and returns the result plus the logged rows.
pub async fn run_update_check(
    state: &AppState,
    source: &dyn UpdateSource,
    current_version: &str,
) -> Result<(UpdateCheckResult, Vec<NetworkLogEntry>), String> {
    let config = state.read_config()?;
    if !update_checks_allowed(&config) {
        return Ok((
            UpdateCheckResult {
                status: UpdateCheckStatus::Disabled,
                checked_at: Some(Utc::now()),
                ..UpdateCheckResult::idle(current_version)
            },
            Vec::new(),
        ));
    }

    let mut requests = Vec::new();
    let outcome = source.check(&mut requests).await;
    for entry in &requests {
        state.db.insert_network_log(entry).map_err(|e| e.to_string())?;
    }

    let checked_at = Some(Utc::now());
    let result = match outcome {
        Ok(Some(update)) => UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            available_version: Some(update.version),
            notes: update.notes,
            pub_date: update.pub_date,
            checked_at,
            ..UpdateCheckResult::idle(current_version)
        },
        Ok(None) => UpdateCheckResult {
            status: UpdateCheckStatus::UpToDate,
            checked_at,
            ..UpdateCheckResult::idle(current_version)
        },
        Err(err) => UpdateCheckResult {
            status: UpdateCheckStatus::Error,
            checked_at,
            error: Some(err),
            ..UpdateCheckResult::idle(current_version)
        },
    };
    Ok((result, requests))
}

/// Session state: the last check result, pending update handle, and per-session release-notes cache.
pub struct UpdaterState {
    last: Mutex<Option<UpdateCheckResult>>,
    pending: Mutex<Option<tauri_plugin_updater::Update>>,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    last_installed_bundle: Mutex<Option<std::path::PathBuf>>,
    check_lock: tokio::sync::Mutex<()>,
    notes_cache: Mutex<ReleaseNotesCache>,
    notes_fetch_lock: tokio::sync::Mutex<()>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            last: Mutex::new(None),
            pending: Mutex::new(None),
            last_installed_bundle: Mutex::new(None),
            check_lock: tokio::sync::Mutex::new(()),
            notes_cache: Mutex::new(ReleaseNotesCache::default()),
            notes_fetch_lock: tokio::sync::Mutex::new(()),
        }
    }
}

#[derive(Debug, Default)]
struct ReleaseNotesCache {
    /// Parsed releases from the latest successful GitHub Releases API fetch in this session.
    releases: Option<Vec<GitHubRelease>>,
    /// Normalized target versions for which an API fetch was already attempted this session.
    attempted_targets: HashSet<String>,
    /// Set on HTTP 403 or 429 so we do not retry until the next session.
    rate_limited: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrereleaseIdent {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PrereleaseIdent {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::AlphaNumeric(_)) => Ordering::Less,
            (Self::AlphaNumeric(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::AlphaNumeric(a), Self::AlphaNumeric(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PrereleaseIdent {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Minimal SemVer 2.0.0 representation for comparing Hearth Mail release tags.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    prerelease: Vec<PrereleaseIdent>,
}

impl SemVer {
    pub fn is_prerelease(&self) -> bool {
        !self.prerelease.is_empty()
    }

    pub fn canonical(&self) -> String {
        format!("{}.{}.{}", self.major, self.minor, self.patch)
    }
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.prerelease.cmp(&other.prerelease),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Parses a semver string with an optional leading `v`/`V`.
pub fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim();
    let without_v = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let without_build = without_v.split('+').next()?;
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) if !p.is_empty() => (c, Some(p)),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let mut prerelease = Vec::new();
    if let Some(pre_str) = pre {
        for ident in pre_str.split('.') {
            if ident.is_empty() {
                return None;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                prerelease.push(PrereleaseIdent::Numeric(ident.parse::<u64>().ok()?));
            } else {
                prerelease.push(PrereleaseIdent::AlphaNumeric(ident.to_string()));
            }
        }
    }
    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn normalize_version_string(raw: &str) -> String {
    raw.trim()
        .trim_start_matches(['v', 'V'])
        .to_string()
}

/// Canonical GitHub release page URL for a version, always within the strict allowlist.
pub fn release_tag_url(version: &str) -> String {
    let normalized = normalize_version_string(version);
    if parse_semver(&normalized).is_some() {
        format!("{RELEASES_PAGE_BASE}/tag/v{normalized}")
    } else {
        RELEASES_PAGE_BASE.to_string()
    }
}

/// True when `from < to` and there may be intermediate versions between them (for fallback copy
/// when `latest.json` only carries the newest release's notes).
pub fn might_have_skipped_versions(from: &SemVer, to: &SemVer) -> bool {
    if to <= from {
        return false;
    }
    if from.major == to.major && from.minor == to.minor {
        to.patch > from.patch + 1
    } else if from.major == to.major {
        to.minor > from.minor + 1 || to.patch > 0
    } else {
        to.major > from.major + 1 || to.minor > 0 || to.patch > 0
    }
}

/// Minimal subset of a GitHub Releases API object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitHubRelease {
    pub tag_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseNoteEntry {
    pub version: String,
    pub tag_name: String,
    pub name: Option<String>,
    pub published_at: Option<String>,
    pub body: String,
    pub html_url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseNotesSource {
    GithubApi,
    LatestManifest,
    FallbackLink,
    LocalOnly,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseNotesResult {
    pub entries: Vec<ReleaseNoteEntry>,
    pub source: ReleaseNotesSource,
    pub release_url: String,
    pub skipped_earlier_versions: bool,
    pub rate_limited: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WhatsNewState {
    pub current_version: String,
    pub last_seen_version: Option<String>,
}

/// Filters GitHub releases to published, non-draft, non-prerelease entries matching:
/// - `from < version <= to` when `from_version` is `Some(...)`, or
/// - `version == to` when `from_version` is `None`.
///
/// Results are sorted newest first and deduplicated by version.
pub fn filter_releases(
    releases: &[GitHubRelease],
    from_version: Option<&str>,
    to_version: &str,
) -> Vec<ReleaseNoteEntry> {
    let Some(to_semver) = parse_semver(to_version) else {
        return Vec::new();
    };
    let from_semver = from_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(parse_semver);

    let mut matched: Vec<(SemVer, ReleaseNoteEntry)> = Vec::new();
    for release in releases {
        if release.draft || release.prerelease {
            continue;
        }
        let Some(ver) = parse_semver(&release.tag_name) else {
            continue;
        };
        if ver.is_prerelease() {
            continue;
        }
        let include = match &from_semver {
            Some(from) => ver > *from && ver <= to_semver,
            None => ver == to_semver,
        };
        if !include {
            continue;
        }
        let canonical = ver.canonical();
        matched.push((
            ver,
            ReleaseNoteEntry {
                version: canonical.clone(),
                tag_name: format!("v{canonical}"),
                name: release
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                published_at: release
                    .published_at
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                body: release.body.clone().unwrap_or_default(),
                html_url: release_tag_url(&canonical),
            },
        ));
    }

    matched.sort_by(|a, b| b.0.cmp(&a.0));
    let mut seen = HashSet::new();
    matched
        .into_iter()
        .filter(|(_, entry)| seen.insert(entry.version.clone()))
        .map(|(_, entry)| entry)
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchReleasesError {
    pub status_code: Option<u16>,
    pub message: String,
}

#[async_trait]
pub trait ReleaseNotesSourceProvider: Send + Sync {
    async fn fetch_releases(
        &self,
        requests: &mut Vec<NetworkLogEntry>,
    ) -> Result<Vec<GitHubRelease>, FetchReleasesError>;
}

struct GitHubReleasesApiSource;

#[async_trait]
impl ReleaseNotesSourceProvider for GitHubReleasesApiSource {
    async fn fetch_releases(
        &self,
        requests: &mut Vec<NetworkLogEntry>,
    ) -> Result<Vec<GitHubRelease>, FetchReleasesError> {
        let endpoint = url::Url::parse(RELEASES_API_ENDPOINT).map_err(|e| FetchReleasesError {
            status_code: None,
            message: e.to_string(),
        })?;
        let client = update_client().map_err(|message| FetchReleasesError {
            status_code: None,
            message,
        })?;
        let (_, bytes) = fetch_update_resource(
            &client,
            endpoint,
            "application/vnd.github+json",
            is_releases_api_redirect_allowed,
            UpdateTimeoutPolicy::OverallDeadline(RELEASE_NOTES_TIMEOUT),
            requests,
        )
        .await
        .map_err(|message| FetchReleasesError {
            status_code: requests.last().and_then(|entry| entry.status_code),
            message,
        })?;
        serde_json::from_slice::<Vec<GitHubRelease>>(&bytes).map_err(|e| FetchReleasesError {
            status_code: None,
            message: format!("Invalid GitHub Releases response: {e}"),
        })
    }
}

fn build_fallback_release_notes(
    last_check: Option<&UpdateCheckResult>,
    from_version: Option<&str>,
    to_version: &str,
    rate_limited: bool,
    error: Option<String>,
) -> ReleaseNotesResult {
    let normalized_to = normalize_version_string(to_version);
    let release_url = release_tag_url(&normalized_to);
    let to_semver = parse_semver(&normalized_to);
    let from_semver = from_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(parse_semver);
    let skipped = match (&from_semver, &to_semver) {
        (Some(from), Some(to)) => might_have_skipped_versions(from, to),
        _ => false,
    };

    if let Some(last) = last_check {
        let last_matches_target = last
            .available_version
            .as_deref()
            .is_some_and(|v| normalize_version_string(v) == normalized_to);
        if last_matches_target {
            if let Some(body) = last.notes.as_deref().filter(|b| !b.trim().is_empty()) {
                return ReleaseNotesResult {
                    entries: vec![ReleaseNoteEntry {
                        version: normalized_to.clone(),
                        tag_name: format!("v{normalized_to}"),
                        name: None,
                        published_at: last.pub_date.clone(),
                        body: body.to_string(),
                        html_url: release_url.clone(),
                    }],
                    source: ReleaseNotesSource::LatestManifest,
                    release_url,
                    skipped_earlier_versions: skipped,
                    rate_limited,
                    error,
                };
            }
        }
    }

    ReleaseNotesResult {
        entries: Vec::new(),
        source: ReleaseNotesSource::FallbackLink,
        release_url,
        skipped_earlier_versions: skipped,
        rate_limited,
        error,
    }
}

/// Fetches release notes for `from_version < v <= to_version` (or `v == to_version` when
/// `from_version` is `None`), respecting local-only mode, per-session caching, rate-limit backoff,
/// `network_log` recording, and `latest.json` -> release-link fallback.
pub async fn run_get_release_notes(
    state: &AppState,
    updater: &UpdaterState,
    source: &dyn ReleaseNotesSourceProvider,
    from_version: Option<&str>,
    to_version: &str,
) -> Result<(ReleaseNotesResult, Vec<NetworkLogEntry>), String> {
    let normalized_to = normalize_version_string(to_version);
    let release_url = release_tag_url(&normalized_to);

    let config = state.read_config()?;
    if !update_checks_allowed(&config) {
        return Ok((
            ReleaseNotesResult {
                entries: Vec::new(),
                source: ReleaseNotesSource::LocalOnly,
                release_url,
                skipped_earlier_versions: false,
                rate_limited: false,
                error: None,
            },
            Vec::new(),
        ));
    }

    let _fetch_guard = updater.notes_fetch_lock.lock().await;
    let last_check = updater.last.lock().ok().and_then(|g| g.clone());

    if let Ok(cache) = updater.notes_cache.lock() {
        let already_attempted = cache.attempted_targets.contains(&normalized_to);
        if let Some(cached) = &cache.releases {
            let has_target = parse_semver(&normalized_to).is_some_and(|target| {
                cached.iter().any(|r| {
                    !r.draft
                        && !r.prerelease
                        && parse_semver(&r.tag_name).is_some_and(|v| v == target)
                })
            });
            if already_attempted || has_target {
                let entries = filter_releases(cached, from_version, &normalized_to);
                if entries.is_empty() {
                    let fallback = build_fallback_release_notes(
                        last_check.as_ref(),
                        from_version,
                        &normalized_to,
                        cache.rate_limited,
                        None,
                    );
                    if !fallback.entries.is_empty() {
                        return Ok((fallback, Vec::new()));
                    }
                }
                return Ok((
                    ReleaseNotesResult {
                        entries,
                        source: ReleaseNotesSource::GithubApi,
                        release_url,
                        skipped_earlier_versions: false,
                        rate_limited: cache.rate_limited,
                        error: None,
                    },
                    Vec::new(),
                ));
            }
        }
        if already_attempted || cache.rate_limited {
            let err_msg = if cache.rate_limited {
                Some("GitHub Releases API rate limit reached for this session".to_string())
            } else {
                None
            };
            return Ok((
                build_fallback_release_notes(
                    last_check.as_ref(),
                    from_version,
                    &normalized_to,
                    cache.rate_limited,
                    err_msg,
                ),
                Vec::new(),
            ));
        }
    }

    let mut requests = Vec::new();
    let outcome = source.fetch_releases(&mut requests).await;
    for entry in &requests {
        state
            .db
            .insert_network_log(entry)
            .map_err(|e| e.to_string())?;
    }

    match outcome {
        Ok(releases) => {
            let entries = filter_releases(&releases, from_version, &normalized_to);
            if let Ok(mut cache) = updater.notes_cache.lock() {
                cache.attempted_targets.insert(normalized_to.clone());
                cache.releases = Some(releases);
            }
            if entries.is_empty() {
                let fallback = build_fallback_release_notes(
                    last_check.as_ref(),
                    from_version,
                    &normalized_to,
                    false,
                    None,
                );
                if !fallback.entries.is_empty() {
                    return Ok((fallback, requests));
                }
            }
            Ok((
                ReleaseNotesResult {
                    entries,
                    source: ReleaseNotesSource::GithubApi,
                    release_url,
                    skipped_earlier_versions: false,
                    rate_limited: false,
                    error: None,
                },
                requests,
            ))
        }
        Err(err) => {
            let is_rate_limited = matches!(err.status_code, Some(403 | 429));
            if let Ok(mut cache) = updater.notes_cache.lock() {
                cache.attempted_targets.insert(normalized_to.clone());
                if is_rate_limited {
                    cache.rate_limited = true;
                }
            }
            Ok((
                build_fallback_release_notes(
                    last_check.as_ref(),
                    from_version,
                    &normalized_to,
                    is_rate_limited,
                    Some(err.message),
                ),
                requests,
            ))
        }
    }
}

pub fn read_whats_new_last_seen_version(state: &AppState) -> Result<Option<String>, String> {
    state
        .db
        .get_metadata(METADATA_WHATS_NEW_LAST_SEEN_VERSION)
        .map_err(|e| e.to_string())
        .map(|opt| {
            opt.map(|v| normalize_version_string(&v))
                .filter(|v| !v.is_empty())
        })
}

pub fn write_whats_new_last_seen_version(
    state: &AppState,
    version: &str,
) -> Result<String, String> {
    let normalized = normalize_version_string(version);
    if parse_semver(&normalized).is_none() {
        return Err(format!("Invalid version for What's new state: {version}"));
    }
    state
        .db
        .set_metadata(METADATA_WHATS_NEW_LAST_SEEN_VERSION, &normalized)
        .map_err(|e| e.to_string())?;
    Ok(normalized)
}

/// [`UpdateSource`] backed by `tauri-plugin-updater`, pinned to [`UPDATE_ENDPOINT`].
struct TauriUpdateSource<'a> {
    app: &'a AppHandle,
    pending: &'a Mutex<Option<tauri_plugin_updater::Update>>,
}

#[async_trait]
impl UpdateSource for TauriUpdateSource<'_> {
    async fn check(
        &self,
        requests: &mut Vec<NetworkLogEntry>,
    ) -> Result<Option<AvailableUpdate>, String> {
        let endpoint = url::Url::parse(UPDATE_ENDPOINT).map_err(|e| e.to_string())?;
        let (status, bytes) = fetch_update_resource(
            &update_client()?,
            endpoint,
            "application/json",
            is_update_redirect_allowed,
            UpdateTimeoutPolicy::OverallDeadline(UPDATE_REQUEST_TIMEOUT),
            requests,
        )
        .await?;
        if status == reqwest::StatusCode::NO_CONTENT {
            return Ok(None);
        }
        let manifest = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
        let updater = self.app.updater_builder().build().map_err(|e| e.to_string())?;
        // Tauri still selects the target/version and binds the artifact signature to the version.
        let found = updater.restore_update(manifest).map_err(|e| e.to_string())?;
        if found
            .as_ref()
            .is_some_and(|update| !is_release_download_url(&update.download_url))
        {
            return Err("Update manifest points outside Hearth Mail GitHub releases".to_string());
        }
        let meta = found.as_ref().map(|u| AvailableUpdate {
            version: u.version.clone(),
            notes: u.body.clone(),
            pub_date: u.raw_json.get("pub_date").and_then(|v| v.as_str()).map(str::to_string),
        });
        if let Ok(mut pending) = self.pending.lock() {
            *pending = found;
        }
        Ok(meta)
    }
}

fn current_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Shared by the command and the background scheduler.
pub async fn check_and_emit(
    app: &AppHandle,
    state: &AppState,
    updater: &UpdaterState,
) -> Result<UpdateCheckResult, String> {
    let _guard = updater.check_lock.lock().await;
    let source = TauriUpdateSource {
        app,
        pending: &updater.pending,
    };
    let (result, entries) = run_update_check(state, &source, &current_version(app)).await?;
    if result.status != UpdateCheckStatus::Available {
        if let Ok(mut pending) = updater.pending.lock() {
            *pending = None;
        }
    }
    for entry in entries {
        let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
    }
    if let Ok(mut last) = updater.last.lock() {
        *last = Some(result.clone());
    }
    let _ = app.emit(EVENT_UPDATE_STATUS, result.clone());
    Ok(result)
}

/// Spawns the background checker: one check shortly after launch, then hourly while the app
/// stays open (catching up promptly after system sleep/wake), each only when
/// `updates.auto_check` is on and local-only mode is off.
pub fn spawn_auto_checker(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(AUTO_CHECK_INITIAL_DELAY).await;
        let mut last_attempt_at: Option<DateTime<Utc>> = None;
        loop {
            let state = app.state::<AppState>();
            let allowed = state.read_config().map(|c| auto_check_allowed(&c)).unwrap_or(false);
            if allowed {
                let updater = app.state::<UpdaterState>();
                let last_recorded = updater
                    .last
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().and_then(|r| r.checked_at));
                let last_checked_at = match (last_attempt_at, last_recorded) {
                    (Some(a), Some(b)) => Some(a.max(b)),
                    (Some(a), None) => Some(a),
                    (None, Some(b)) => Some(b),
                    (None, None) => None,
                };
                let now = Utc::now();
                if auto_check_is_due(last_checked_at, now, AUTO_CHECK_INTERVAL) {
                    last_attempt_at = Some(now);
                    if let Err(err) = check_and_emit(&app, &state, &updater).await {
                        tracing::warn!("automatic update check failed: {err}");
                    }
                }
            }
            tokio::time::sleep(AUTO_CHECK_POLL_TICK).await;
        }
    });
}

#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updater: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    check_and_emit(&app, &state, &updater).await
}

#[tauri::command]
pub async fn get_update_status(
    app: AppHandle,
    updater: State<'_, UpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let last = updater
        .last
        .lock()
        .map_err(|_| "updater state lock poisoned".to_string())?
        .clone();
    Ok(last.unwrap_or_else(|| UpdateCheckResult::idle(&current_version(&app))))
}

/// Fetches release notes for `from_version < version <= to_version` (or `version == to_version`
/// when `from_version` is omitted), using the GitHub Releases API with per-session caching and
/// `latest.json` / release-link fallbacks. Never blocks or affects update installation.
#[tauri::command]
pub async fn get_release_notes(
    app: AppHandle,
    state: State<'_, AppState>,
    updater: State<'_, UpdaterState>,
    from_version: Option<String>,
    to_version: String,
) -> Result<ReleaseNotesResult, String> {
    let (result, entries) = run_get_release_notes(
        &state,
        &updater,
        &GitHubReleasesApiSource,
        from_version.as_deref(),
        &to_version,
    )
    .await?;
    for entry in entries {
        let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
    }
    Ok(result)
}

/// Returns the running version and the last-seen "What's new" version stored in SQLite
/// `app_metadata`.
#[tauri::command]
pub async fn get_whats_new_state(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<WhatsNewState, String> {
    state.ensure_storage_ready()?;
    Ok(WhatsNewState {
        current_version: current_version(&app),
        last_seen_version: read_whats_new_last_seen_version(&state)?,
    })
}

/// Stores the last-seen "What's new" version in SQLite `app_metadata`.
#[tauri::command]
pub async fn set_whats_new_last_seen_version(
    state: State<'_, AppState>,
    version: String,
) -> Result<String, String> {
    state.ensure_storage_ready()?;
    write_whats_new_last_seen_version(&state, &version)
}

/// Downloads, verifies (Ed25519 signature against the bundled public key) and installs the
/// update found by the last check. Only called from the user's "Download & Restart" click; the
/// frontend relaunches the app once this resolves.
#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    updater: State<'_, UpdaterState>,
) -> Result<(), String> {
    let config = state.read_config()?;
    if !update_checks_allowed(&config) {
        return Err("Updates are disabled while local-only mode is on".to_string());
    }
    let update = updater
        .pending
        .lock()
        .map_err(|_| "updater state lock poisoned".to_string())?
        .clone()
        .ok_or_else(|| "No update is available. Check for updates first.".to_string())?;

    let mut requests = Vec::new();
    // The artifact body can legitimately take minutes on a slow connection, so it is bounded
    // by a read-idle timeout rather than an overall deadline: a stalled transfer fails, while
    // a transfer that keeps making progress finishes.
    let outcome = fetch_update_resource(
        &update_client()?,
        update.download_url.clone(),
        "application/octet-stream",
        is_update_redirect_allowed,
        UpdateTimeoutPolicy::ReadIdle(UPDATE_REQUEST_TIMEOUT),
        &mut requests,
    )
    .await;
    for entry in requests {
        state.db.insert_network_log(&entry).map_err(|e| e.to_string())?;
        let _ = app.emit(EVENT_NETWORK_LOGGED, NetworkLoggedEvent { entry });
    }

    let (_, bytes) = outcome?;
    #[cfg(target_os = "macos")]
    {
        update.verify(&bytes).map_err(|e| e.to_string())?;
        if let Ok(exe) = std::env::current_exe() {
            if let Some(target_bundle) =
                crate::macos_install::resolve_update_target_bundle(&exe, dirs::home_dir().as_deref())
            {
                crate::macos_install::install_verified_tarball_in_place(&bytes, &target_bundle)?;
                if let Ok(mut slot) = updater.last_installed_bundle.lock() {
                    *slot = Some(target_bundle);
                }
                return Ok(());
            }
        }
    }
    update.install(bytes).map_err(|e| e.to_string())
}

/// Reports where the currently running Hearth Mail bundle lives and whether the app should
/// offer to move itself into `/Applications/Hearth Mail.app`.
#[tauri::command]
pub async fn get_install_location_status(
    state: State<'_, AppState>,
) -> Result<crate::macos_install::InstallLocationStatus, String> {
    let dismissed = state
        .read_config()
        .map(|cfg| cfg.updates.dismiss_move_to_applications)
        .unwrap_or(false);
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    Ok(crate::macos_install::classify_install_location(
        &exe,
        dirs::home_dir().as_deref(),
        dismissed,
    ))
}

/// Copies the currently running macOS `.app` bundle into `/Applications/Hearth Mail.app`
/// (replacing any older copy in place while preserving its `.app` inode) and schedules
/// the next `relaunch_app` to open `/Applications/Hearth Mail.app`.
#[tauri::command]
pub async fn move_to_applications(
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    updater: State<'_, UpdaterState>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let current_bundle = crate::macos_install::bundle_path_from_executable(&exe).ok_or_else(
            || "Hearth Mail is not running from a macOS .app bundle".to_string(),
        )?;
        let target = std::path::PathBuf::from(crate::macos_install::APPLICATIONS_APP_PATH);
        crate::macos_install::move_bundle_to_applications(&current_bundle, &target)?;
        if let Ok(mut slot) = updater.last_installed_bundle.lock() {
            *slot = Some(target);
        }
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("Move to Applications is only supported on macOS".to_string())
    }
}

/// Persists the user's choice to dismiss the Move-to-Applications prompt.
#[tauri::command]
pub async fn dismiss_move_to_applications(state: State<'_, AppState>) -> Result<(), String> {
    let mut cfg = state.read_config()?;
    cfg.updates.dismiss_move_to_applications = true;
    state.update_config(cfg)?;
    Ok(())
}

/// Validates in-flight / queued send guards before restarting the app for an update or install move.
///
/// - Always blocks restart when an active send is in flight (`send_intents` pending or
///   `send_queue` row in `sending`).
/// - When `allow_queued == Some(true)`, marks `state.set_allow_quit_with_queued(true)` so
///   `app.request_restart()`'s `RunEvent::ExitRequested` will not re-open the quit prompt.
/// - When `queued > 0` and neither `allow_queued == Some(true)` nor `state.allow_quit_with_queued()`,
///   blocks restart defensively so bundled macOS `app.exit(0)` cannot silently bypass the prompt.
pub fn prepare_relaunch_with_state(
    state: &AppState,
    allow_queued: Option<bool>,
) -> Result<(), String> {
    if !state.is_storage_ready() {
        return Ok(());
    }
    let in_flight = hearth_core::count_in_flight_send_intents(&state.db).unwrap_or(0)
        + hearth_core::count_sending_sends(&state.db).unwrap_or(0);
    // AC 68: Scheduled sends do not block quit or update restart; only undo-window sends do.
    let queued = hearth_core::count_undo_window_queued_sends(&state.db).unwrap_or(0);

    if allow_queued == Some(true) && in_flight == 0 {
        state.set_allow_quit_with_queued(true);
    }

    match crate::lifecycle::quit_guard_for_sends(
        in_flight,
        queued,
        state.allow_quit_with_queued(),
    ) {
        crate::lifecycle::QuitDecision::AllowQuit => Ok(()),
        crate::lifecycle::QuitDecision::WarnPendingSends { message, .. } => Err(message),
        crate::lifecycle::QuitDecision::PromptQueuedSends { queued_count } => Err(format!(
            "{queued_count} queued message(s) waiting to send. Choose Send now or Keep queued before restarting."
        )),
    }
}

/// Cleanly exits the current process and launches the updated (or moved) bundle afterwards.
///
/// On macOS, waits for this PID to exit before running `/usr/bin/open <bundle>` (without
/// `-n` or `-g`) so LaunchServices re-attaches the new process to the existing pinned Dock tile.
#[tauri::command]
pub async fn relaunch_app(
    app: AppHandle,
    state: State<'_, AppState>,
    #[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
    updater: State<'_, UpdaterState>,
    allow_queued: Option<bool>,
) -> Result<(), String> {
    prepare_relaunch_with_state(&state, allow_queued)?;
    state.prepare_clean_quit();
    crate::lifecycle::cleanup_on_quit();

    #[cfg(target_os = "macos")]
    {
        let target_bundle = updater
            .last_installed_bundle
            .lock()
            .ok()
            .and_then(|slot| slot.clone())
            .or_else(|| {
                std::env::current_exe()
                    .ok()
                    .and_then(|exe| crate::macos_install::bundle_path_from_executable(&exe))
            });

        if let Some(bundle) = target_bundle.filter(|p| p.exists()) {
            crate::macos_install::spawn_post_exit_relaunch(&bundle, std::process::id())?;
            app.exit(0);
            return Ok(());
        }
    }

    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use hearth_core::InMemorySecretStore;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct FakeSource {
        calls: AtomicUsize,
        response: Result<Option<AvailableUpdate>, String>,
    }

    impl FakeSource {
        fn new(response: Result<Option<AvailableUpdate>, String>) -> Self {
            Self {
                calls: AtomicUsize::new(0),
                response,
            }
        }
    }

    #[async_trait]
    impl UpdateSource for FakeSource {
        async fn check(
            &self,
            requests: &mut Vec<NetworkLogEntry>,
        ) -> Result<Option<AvailableUpdate>, String> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            requests.push(updater_network_log_entry(
                UPDATE_ENDPOINT,
                self.response.as_ref().ok().map(|_| 200),
                0,
                Duration::ZERO,
                self.response.as_ref().err().cloned(),
            ));
            self.response.clone()
        }
    }

    fn test_state() -> AppState {
        let dir = std::env::temp_dir().join(format!("hearth-updater-test-{}", uuid::Uuid::new_v4()));
        AppState::in_memory_for_test(Arc::new(InMemorySecretStore::new()), dir.join("config.toml"))
    }

    #[test]
    fn updater_limits_release_urls_and_redirect_destinations() {
        let release = url::Url::parse(
            "https://github.com/gu-xie/hearth-mail/releases/download/v0.4.0/hearth.app.tar.gz",
        )
        .unwrap();
        assert!(is_release_download_url(&release));
        assert!(is_update_redirect_allowed(&release));
        for host in ["objects.githubusercontent.com", "release-assets.githubusercontent.com"] {
            let asset = url::Url::parse(&format!("https://{host}/asset?signature=synthetic")).unwrap();
            assert!(!is_release_download_url(&asset));
            assert!(is_update_redirect_allowed(&asset));
        }

        for rejected in [
            "http://release-assets.githubusercontent.com/asset",
            "https://release-assets.githubusercontent.com:8443/asset",
            "https://name@objects.githubusercontent.com/asset",
            "https://objects.githubusercontent.com.example.test/asset",
            "https://github.com/other/hearth-mail/releases/download/v1/asset",
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.4.0",
            "https://github.com/gu-xie/hearth-mail/releases/download/v1/asset?redirect=example",
        ] {
            let url = url::Url::parse(rejected).unwrap();
            assert!(!is_release_download_url(&url), "{rejected}");
            assert!(!is_update_redirect_allowed(&url), "{rejected}");
        }
    }

    #[tokio::test]
    async fn updater_records_manifest_and_download_redirect_hops() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        async fn reply(listener: &TcpListener, response: &str) -> String {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0; 1024];
            while !request.ends_with(b"\r\n\r\n") {
                let read = stream.read(&mut chunk).await.unwrap();
                assert_ne!(read, 0);
                request.extend_from_slice(&chunk[..read]);
            }
            stream.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        }

        let origin = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let assets = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let asset_port = assets.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for (path, mime, status) in [
                ("latest.json", "application/json", "201 Created"),
                ("update.tar.gz", "application/octet-stream", "200 OK"),
            ] {
                let redirect = format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://localhost:{asset_port}/assets/{path}?signature=synthetic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                );
                let request = reply(&origin, &redirect).await;
                assert!(request.starts_with(&format!("GET /{path} ")));
                let ok = format!(
                    "HTTP/1.1 {status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK"
                );
                let request = reply(&assets, &ok).await.to_ascii_lowercase();
                assert!(request.contains(&format!("accept: {mime}")));
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();

        let mut requests = Vec::new();
        for (path, mime, status) in [
            ("latest.json", "application/json", 201),
            ("update.tar.gz", "application/octet-stream", 200),
        ] {
            let url = url::Url::parse(&format!("http://{origin_addr}/{path}")).unwrap();
            let (received_status, body) = fetch_update_resource(
                &client,
                url,
                mime,
                |url| url.host_str() == Some("localhost"),
                UpdateTimeoutPolicy::OverallDeadline(UPDATE_REQUEST_TIMEOUT),
                &mut requests,
            )
            .await
            .unwrap();
            assert_eq!(received_status.as_u16(), status);
            assert_eq!(body, b"OK");
        }

        server.await.unwrap();
        assert_eq!(requests.len(), 4);
        for (index, path, status) in [(0, "latest.json", 201), (2, "update.tar.gz", 200)] {
            let origin = &requests[index];
            assert_eq!(origin.host, "127.0.0.1");
            assert_eq!(origin.path, format!("/{path}"));
            assert_eq!(origin.status_code, Some(302));
            assert_eq!(origin.bytes_received, 0);
            let asset = &requests[index + 1];
            assert_eq!(asset.host, "localhost");
            assert_eq!(asset.path, format!("/assets/{path}"));
            assert_eq!(asset.status_code, Some(status));
            assert_eq!(asset.bytes_received, 2);
        }
    }

    #[tokio::test]
    async fn artifact_download_outlives_the_manifest_deadline_while_stalls_still_fail() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        use tokio::time::sleep;

        // The artifact is served as three chunks 250 ms apart, so the transfer takes well
        // over the short manifest deadline below. Every gap is far inside the read-idle
        // window, so a download that keeps making progress is never cut off.
        let chunk_gap = Duration::from_millis(250);
        let manifest_deadline = Duration::from_millis(400);
        let artifact: Vec<u8> = b"hearth-synthetic-artifact".to_vec();
        let artifact_for_server = artifact.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        // One scripted response per request, in order: the manifest, the artifact under an
        // overall deadline (the client gives up mid-transfer), the same artifact under a
        // read-idle policy, and finally a transfer that stalls after its first chunk.
        let server = tokio::spawn(async move {
            for path in [
                "latest.json",
                "artifact.tar.gz",
                "artifact.tar.gz",
                "stall.tar.gz",
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = Vec::new();
                let mut chunk = [0; 1024];
                while !request.ends_with(b"\r\n\r\n") {
                    let read = stream.read(&mut chunk).await.unwrap();
                    assert_ne!(read, 0);
                    request.extend_from_slice(&chunk[..read]);
                }
                assert!(request.starts_with(format!("GET /{path} ").as_bytes()));
                if path == "latest.json" {
                    let body: Vec<u8> = br#"{"version":"9.9.9"}"#.to_vec();
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    stream.write_all(head.as_bytes()).await.unwrap();
                    stream.write_all(&body).await.unwrap();
                } else {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        artifact_for_server.len()
                    );
                    if path == "artifact.tar.gz" {
                        stream.write_all(head.as_bytes()).await.unwrap();
                        // Dribble the body out. Writes after the first may fail because the
                        // overall-deadline client gives up mid-transfer; that is the point.
                        for (index, chunk) in artifact_for_server.chunks(8).enumerate() {
                            if index > 0 {
                                sleep(chunk_gap).await;
                            }
                            let _ = stream.write_all(chunk).await;
                            let _ = stream.flush().await;
                        }
                    } else {
                        // stall.tar.gz: advertise the full body, send one chunk, then stall.
                        stream.write_all(head.as_bytes()).await.unwrap();
                        let _ = stream.write_all(&artifact_for_server[..4]).await;
                        let _ = stream.flush().await;
                        sleep(Duration::from_secs(2)).await;
                    }
                }
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let mut requests = Vec::new();

        // The manifest obeys the short overall deadline and succeeds.
        let (status, body) = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{addr}/latest.json")).unwrap(),
            "application/json",
            |_| true,
            UpdateTimeoutPolicy::OverallDeadline(manifest_deadline),
            &mut requests,
        )
        .await
        .unwrap();
        assert_eq!(status.as_u16(), 200);
        assert_eq!(body, br#"{"version":"9.9.9"}"#.to_vec());

        // The same chunked artifact under the same overall budget dies mid-transfer: this is
        // the regression the read-idle policy exists to prevent.
        let outcome = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{addr}/artifact.tar.gz")).unwrap(),
            "application/octet-stream",
            |_| true,
            UpdateTimeoutPolicy::OverallDeadline(manifest_deadline),
            &mut requests,
        )
        .await;
        assert!(
            outcome.is_err(),
            "an overall budget must cut off a slow download"
        );
        let last = requests.last().unwrap();
        assert_eq!(last.status_code, Some(200));
        assert!(last.error.is_some(), "the cut-off transfer is logged with an error");

        // Under a read-idle policy the artifact that keeps making progress completes, even
        // though it takes far longer than the manifest deadline.
        let started = Instant::now();
        let (status, body) = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{addr}/artifact.tar.gz")).unwrap(),
            "application/octet-stream",
            |_| true,
            UpdateTimeoutPolicy::ReadIdle(Duration::from_millis(1_000)),
            &mut requests,
        )
        .await
        .unwrap();
        let elapsed = started.elapsed();
        assert_eq!(status.as_u16(), 200);
        assert_eq!(body, artifact);
        assert!(
            elapsed > manifest_deadline,
            "the download outlived the manifest deadline ({elapsed:?})"
        );

        // A stalled transfer still fails under the read-idle policy.
        let outcome = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{addr}/stall.tar.gz")).unwrap(),
            "application/octet-stream",
            |_| true,
            UpdateTimeoutPolicy::ReadIdle(Duration::from_millis(500)),
            &mut requests,
        )
        .await;
        let error = outcome.expect_err("a stalled download must fail");
        assert!(error.contains("stalled"), "unexpected error: {error}");
        let last = requests.last().unwrap();
        assert_eq!(last.status_code, Some(200));
        assert!(last
            .error
            .as_deref()
            .unwrap_or_default()
            .contains("stalled"));

        server.abort();
    }

    #[test]
    fn endpoint_is_the_single_approved_github_url() {
        assert_eq!(
            UPDATE_ENDPOINT,
            "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json"
        );
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).expect("tauri.conf.json");
        let endpoints = conf["plugins"]["updater"]["endpoints"]
            .as_array()
            .expect("updater endpoints configured");
        assert_eq!(endpoints.len(), 1);
        assert_eq!(endpoints[0], UPDATE_ENDPOINT);
        assert!(
            !UPDATE_ENDPOINT.contains("{{"),
            "endpoint must not template in version/target/arch identifiers"
        );
        let pubkey = conf["plugins"]["updater"]["pubkey"].as_str().unwrap_or_default();
        assert!(!pubkey.is_empty(), "updater public key must be configured");
        assert_eq!(conf["bundle"]["createUpdaterArtifacts"], true);

        // The plugin parses this at startup; a malformed block would abort the app.
        let plugin_cfg: tauri_plugin_updater::Config =
            serde_json::from_value(conf["plugins"]["updater"].clone())
                .expect("plugins.updater deserializes into the plugin's Config");
        assert!(plugin_cfg.require_signed_version);
        assert_eq!(plugin_cfg.endpoints.len(), 1);
        assert_eq!(plugin_cfg.endpoints[0].as_str(), UPDATE_ENDPOINT);
    }

    #[test]
    fn local_only_mode_and_auto_check_gate_checks() {
        let mut cfg = AppConfig::default();
        assert!(update_checks_allowed(&cfg));
        assert!(auto_check_allowed(&cfg));

        cfg.updates.auto_check = false;
        assert!(update_checks_allowed(&cfg), "manual checks stay available");
        assert!(!auto_check_allowed(&cfg));

        cfg.updates.auto_check = true;
        cfg.privacy.local_only_mode = true;
        assert!(!update_checks_allowed(&cfg));
        assert!(!auto_check_allowed(&cfg));
    }

    #[test]
    fn periodic_auto_check_runs_hourly_and_catches_up_after_sleep() {
        assert_eq!(AUTO_CHECK_INTERVAL, Duration::from_secs(60 * 60));
        assert!(AUTO_CHECK_POLL_TICK < AUTO_CHECK_INTERVAL);

        let t0 = DateTime::parse_from_rfc3339("2026-12-18T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        // Never checked yet -> due immediately.
        assert!(auto_check_is_due(None, t0, AUTO_CHECK_INTERVAL));
        // 30 minutes later -> not due yet.
        assert!(!auto_check_is_due(
            Some(t0),
            t0 + chrono::Duration::minutes(30),
            AUTO_CHECK_INTERVAL
        ));
        // 59m59s later -> not due yet.
        assert!(!auto_check_is_due(
            Some(t0),
            t0 + chrono::Duration::seconds(3599),
            AUTO_CHECK_INTERVAL
        ));
        // Exactly 1 hour later -> due.
        assert!(auto_check_is_due(
            Some(t0),
            t0 + chrono::Duration::hours(1),
            AUTO_CHECK_INTERVAL
        ));
        // After a 6-hour laptop sleep -> overdue and immediately due.
        assert!(auto_check_is_due(
            Some(t0),
            t0 + chrono::Duration::hours(6),
            AUTO_CHECK_INTERVAL
        ));
        // Minor NTP backward adjustment (2 minutes) -> does not spam checks.
        assert!(!auto_check_is_due(
            Some(t0),
            t0 - chrono::Duration::minutes(2),
            AUTO_CHECK_INTERVAL
        ));
    }

    #[tokio::test]
    async fn check_in_local_only_mode_makes_no_request_and_logs_nothing() {
        let state = test_state();
        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).unwrap();

        let source = FakeSource::new(Ok(None));
        let (result, entry) = run_update_check(&state, &source, "0.2.1").await.unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Disabled);
        assert!(entry.is_empty());
        assert_eq!(source.calls.load(Ordering::SeqCst), 0);
        assert!(state.db.list_network_log(10).unwrap().is_empty());
    }

    #[tokio::test]
    async fn available_update_is_reported_and_logged_as_external_approved() {
        let state = test_state();
        let source = FakeSource::new(Ok(Some(AvailableUpdate {
            version: "0.3.0".to_string(),
            notes: Some("Bug fixes".to_string()),
            pub_date: Some("2026-12-14T20:00:00Z".to_string()),
        })));
        let (result, entry) = run_update_check(&state, &source, "0.2.1").await.unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Available);
        assert_eq!(result.current_version, "0.2.1");
        assert_eq!(result.available_version.as_deref(), Some("0.3.0"));
        assert_eq!(result.notes.as_deref(), Some("Bug fixes"));
        assert!(result.checked_at.is_some());

        let [entry] = entry.as_slice() else { panic!("one check request is logged") };
        let rows = state.db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 1);
        let row = &rows[0];
        assert_eq!(row.id, entry.id);
        assert_eq!(row.purpose, NetworkLogPurpose::ExternalApproved);
        assert!(row.user_approved);
        assert_eq!(row.provider_id, UPDATER_PROVIDER_ID);
        assert_eq!(row.method, "GET");
        assert_eq!(row.host, "github.com");
        assert_eq!(row.path, "/gu-xie/hearth-mail/releases/latest/download/latest.json");
        assert_eq!(row.bytes_sent, 0);
        assert_eq!(row.status_code, Some(200));
    }

    #[tokio::test]
    async fn up_to_date_and_failed_checks_are_also_logged() {
        let state = test_state();
        let (result, _) = run_update_check(&state, &FakeSource::new(Ok(None)), "0.2.1")
            .await
            .unwrap();
        assert_eq!(result.status, UpdateCheckStatus::UpToDate);
        assert!(result.available_version.is_none());

        let (result, _) = run_update_check(
            &state,
            &FakeSource::new(Err("network unreachable".to_string())),
            "0.2.1",
        )
        .await
        .unwrap();
        assert_eq!(result.status, UpdateCheckStatus::Error);
        assert_eq!(result.error.as_deref(), Some("network unreachable"));

        let rows = state.db.list_network_log(10).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|r| r.purpose == NetworkLogPurpose::ExternalApproved
            && r.user_approved
            && r.host == "github.com"));
        assert!(rows
            .iter()
            .any(|r| r.error.as_deref() == Some("network unreachable") && r.status_code.is_none()));
    }

    #[test]
    fn download_log_entry_records_download_host_and_bytes() {
        let entry = updater_network_log_entry(
            "https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz",
            Some(200),
            1234,
            Duration::from_millis(42),
            None,
        );
        assert_eq!(entry.host, "github.com");
        assert!(entry.path.ends_with(".app.tar.gz"));
        assert_eq!(entry.bytes_received, 1234);
        assert_eq!(entry.duration_ms, 42);
        assert_eq!(entry.purpose, NetworkLogPurpose::ExternalApproved);
        assert!(entry.user_approved);
    }

    #[test]
    fn check_result_serializes_with_snake_case_status() {
        let json = serde_json::to_value(UpdateCheckResult::idle("0.2.1")).unwrap();
        assert_eq!(json["status"], "idle");
        assert_eq!(json["current_version"], "0.2.1");
        let json = serde_json::to_value(UpdateCheckStatus::UpToDate).unwrap();
        assert_eq!(json, "up_to_date");
    }

    struct FakeReleasesSource {
        calls: AtomicUsize,
        response: Result<Vec<GitHubRelease>, FetchReleasesError>,
    }

    impl FakeReleasesSource {
        fn new(response: Result<Vec<GitHubRelease>, FetchReleasesError>) -> Self {
            Self {
                calls: AtomicUsize::new(0),
                response,
            }
        }
    }

    #[async_trait]
    impl ReleaseNotesSourceProvider for FakeReleasesSource {
        async fn fetch_releases(
            &self,
            requests: &mut Vec<NetworkLogEntry>,
        ) -> Result<Vec<GitHubRelease>, FetchReleasesError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let status_code = match &self.response {
                Ok(_) => Some(200),
                Err(err) => err.status_code,
            };
            let error = self.response.as_ref().err().map(|e| e.message.clone());
            requests.push(updater_network_log_entry(
                RELEASES_API_ENDPOINT,
                status_code,
                if self.response.is_ok() { 512 } else { 0 },
                Duration::from_millis(12),
                error,
            ));
            self.response.clone()
        }
    }

    fn sample_releases_fixture() -> Vec<GitHubRelease> {
        vec![
            GitHubRelease {
                tag_name: "v0.11.19".to_string(),
                name: Some("Hearth Mail v0.11.19".to_string()),
                body: Some("Future release".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-16T10:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.18".to_string(),
                name: Some("Hearth Mail v0.11.18".to_string()),
                body: Some("## What's new\n- Streaming mail".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-15T10:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.18-rc.1".to_string(),
                name: Some("RC".to_string()),
                body: Some("Prerelease notes".to_string()),
                draft: false,
                prerelease: true,
                published_at: Some("2026-12-15T08:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.17".to_string(),
                name: Some("Hearth Mail v0.11.17".to_string()),
                body: Some("## What's new\n- Quota pacing".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-14T18:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.16".to_string(),
                name: Some("Draft".to_string()),
                body: Some("Unpublished draft".to_string()),
                draft: true,
                prerelease: false,
                published_at: None,
            },
            GitHubRelease {
                tag_name: "v0.11.16".to_string(),
                name: Some("Hearth Mail v0.11.16".to_string()),
                body: Some("## What's new\n- Removed relay allowlist".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-14T15:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.15".to_string(),
                name: Some("Hearth Mail v0.11.15".to_string()),
                body: Some("## What's new\n- Thread context menu".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-14T12:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.14".to_string(),
                name: Some("Hearth Mail v0.11.14".to_string()),
                body: Some("Already installed".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-14T09:00:00Z".to_string()),
            },
            GitHubRelease {
                tag_name: "v0.11.13".to_string(),
                name: Some("Older".to_string()),
                body: Some("Too old".to_string()),
                draft: false,
                prerelease: false,
                published_at: Some("2026-12-13T09:00:00Z".to_string()),
            },
        ]
    }

    #[test]
    fn filter_releases_combines_skipped_versions_newest_first_excluding_installed_drafts_and_prereleases()
    {
        let mut fixture = sample_releases_fixture();
        // Shuffle order to verify sorting is by semver descending, not API order.
        fixture.reverse();

        let entries = filter_releases(&fixture, Some("0.11.14"), "0.11.18");
        let versions: Vec<&str> = entries.iter().map(|e| e.version.as_str()).collect();
        assert_eq!(versions, vec!["0.11.18", "0.11.17", "0.11.16", "0.11.15"]);
        assert_eq!(entries[0].body, "## What's new\n- Streaming mail");
        assert_eq!(
            entries[0].html_url,
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18"
        );
        // Draft v0.11.16 was excluded, published v0.11.16 was kept.
        assert_eq!(entries[2].body, "## What's new\n- Removed relay allowlist");

        // Single-version lookup when from_version is None (Settings -> Release notes).
        let single = filter_releases(&fixture, None, "0.11.17");
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].version, "0.11.17");
    }

    #[test]
    fn releases_api_redirects_are_strictly_scoped() {
        let ok = url::Url::parse(
            "https://api.github.com/repos/gu-xie/hearth-mail/releases?per_page=100",
        )
        .unwrap();
        assert!(is_releases_api_redirect_allowed(&ok));

        for bad in [
            "http://api.github.com/repos/gu-xie/hearth-mail/releases",
            "https://api.github.com/repos/other/hearth-mail/releases",
            "https://github.com/gu-xie/hearth-mail/releases",
            "https://api.github.com.evil.test/repos/gu-xie/hearth-mail/releases",
        ] {
            let parsed = url::Url::parse(bad).unwrap();
            assert!(!is_releases_api_redirect_allowed(&parsed), "{bad}");
        }
    }

    #[tokio::test]
    async fn release_notes_caches_per_target_version_and_logs_network_request() {
        let state = test_state();
        let updater = UpdaterState::default();
        let source = FakeReleasesSource::new(Ok(sample_releases_fixture()));

        let (first, logs) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.14"),
            "0.11.18",
        )
        .await
        .unwrap();
        assert_eq!(first.source, ReleaseNotesSource::GithubApi);
        assert_eq!(first.entries.len(), 4);
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        assert_eq!(logs.len(), 1);
        assert_eq!(logs[0].host, "api.github.com");
        assert_eq!(logs[0].path, "/repos/gu-xie/hearth-mail/releases");
        assert_eq!(logs[0].purpose, NetworkLogPurpose::ExternalApproved);
        assert!(logs[0].user_approved);

        // Second call for the same target version uses the in-session cache with 0 network calls.
        let (second, logs2) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.14"),
            "0.11.18",
        )
        .await
        .unwrap();
        assert_eq!(second.entries, first.entries);
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        assert!(logs2.is_empty());

        // Single-version call for a release already in the cached list also makes 0 network calls.
        let (third, logs3) =
            run_get_release_notes(&state, &updater, &source, None, "0.11.17")
                .await
                .unwrap();
        assert_eq!(third.entries.len(), 1);
        assert_eq!(third.entries[0].version, "0.11.17");
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        assert!(logs3.is_empty());

        let db_logs = state.db.list_network_log(10).unwrap();
        assert_eq!(db_logs.len(), 1);
        assert_eq!(db_logs[0].host, "api.github.com");
    }

    #[tokio::test]
    async fn release_notes_403_and_429_fall_back_to_manifest_and_stop_retrying_this_session() {
        for status_code in [403u16, 429u16] {
            let state = test_state();
            let updater = UpdaterState::default();
            *updater.last.lock().unwrap() = Some(UpdateCheckResult {
                status: UpdateCheckStatus::Available,
                current_version: "0.11.14".to_string(),
                available_version: Some("0.11.18".to_string()),
                notes: Some("Fallback notes from latest.json".to_string()),
                pub_date: Some("2026-12-15T10:00:00Z".to_string()),
                checked_at: Some(Utc::now()),
                error: None,
            });
            let source = FakeReleasesSource::new(Err(FetchReleasesError {
                status_code: Some(status_code),
                message: format!("HTTP {status_code}"),
            }));

            let (result, logs) = run_get_release_notes(
                &state,
                &updater,
                &source,
                Some("0.11.14"),
                "0.11.18",
            )
            .await
            .unwrap();
            assert_eq!(result.source, ReleaseNotesSource::LatestManifest);
            assert!(result.rate_limited);
            assert!(result.skipped_earlier_versions);
            assert_eq!(result.entries.len(), 1);
            assert_eq!(result.entries[0].body, "Fallback notes from latest.json");
            assert_eq!(logs.len(), 1);
            assert_eq!(logs[0].status_code, Some(status_code));
            assert_eq!(source.calls.load(Ordering::SeqCst), 1);

            // Even a different target version does not retry after 403/429 in the same session.
            let (next, next_logs) = run_get_release_notes(
                &state,
                &updater,
                &source,
                Some("0.11.14"),
                "0.11.19",
            )
            .await
            .unwrap();
            assert_eq!(next.source, ReleaseNotesSource::FallbackLink);
            assert!(next.rate_limited);
            assert!(next.entries.is_empty());
            assert_eq!(
                next.release_url,
                "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.19"
            );
            assert_eq!(source.calls.load(Ordering::SeqCst), 1);
            assert!(next_logs.is_empty());
        }
    }

    #[tokio::test]
    async fn release_notes_falls_back_to_release_link_when_api_and_manifest_are_empty() {
        let state = test_state();
        let updater = UpdaterState::default();
        *updater.last.lock().unwrap() = Some(UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            current_version: "0.11.17".to_string(),
            available_version: Some("0.11.18".to_string()),
            notes: Some("   ".to_string()),
            pub_date: None,
            checked_at: Some(Utc::now()),
            error: None,
        });
        let source = FakeReleasesSource::new(Err(FetchReleasesError {
            status_code: None,
            message: "GitHub update request timed out".to_string(),
        }));

        let (result, _) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.17"),
            "0.11.18",
        )
        .await
        .unwrap();
        assert_eq!(result.source, ReleaseNotesSource::FallbackLink);
        assert!(result.entries.is_empty());
        assert!(!result.skipped_earlier_versions);
        assert_eq!(
            result.release_url,
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18"
        );
    }

    #[tokio::test]
    async fn release_notes_falls_back_to_manifest_when_api_succeeds_without_target_version() {
        let state = test_state();
        let updater = UpdaterState::default();
        *updater.last.lock().unwrap() = Some(UpdateCheckResult {
            status: UpdateCheckStatus::Available,
            current_version: "0.11.19".to_string(),
            available_version: Some("0.11.20".to_string()),
            notes: Some("## What's new\n- Notes from latest.json".to_string()),
            pub_date: Some("2026-12-16T10:00:00Z".to_string()),
            checked_at: Some(Utc::now()),
            error: None,
        });
        // API succeeds with releases only up to v0.11.19 (e.g. post-publish API lag).
        let source = FakeReleasesSource::new(Ok(sample_releases_fixture()));

        let (first, logs) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.19"),
            "0.11.20",
        )
        .await
        .unwrap();
        assert_eq!(first.source, ReleaseNotesSource::LatestManifest);
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.entries[0].version, "0.11.20");
        assert_eq!(first.entries[0].body, "## What's new\n- Notes from latest.json");
        assert_eq!(
            first.entries[0].published_at.as_deref(),
            Some("2026-12-16T10:00:00Z")
        );
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        assert_eq!(logs.len(), 1);

        // Second call stays cached (0 extra network calls) and still falls back to manifest.
        let (second, logs2) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.19"),
            "0.11.20",
        )
        .await
        .unwrap();
        assert_eq!(second.source, ReleaseNotesSource::LatestManifest);
        assert_eq!(second.entries, first.entries);
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);
        assert!(logs2.is_empty());
    }

    #[tokio::test]
    async fn fetch_update_resource_retries_once_on_transient_send_error_and_preserves_error_cause() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            // First connection: accept and close immediately so the client hits a transient send error.
            let (mut first, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 256];
            let _ = first.read(&mut buf).await;
            drop(first);

            // Second connection (retry): succeed.
            let (mut second, _) = listener.accept().await.unwrap();
            let _ = second.read(&mut buf).await;
            second
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK")
                .await
                .unwrap();
            second.flush().await.unwrap();
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let mut requests = Vec::new();
        let (status, body) = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{addr}/latest.json")).unwrap(),
            "application/json",
            |_| true,
            UpdateTimeoutPolicy::OverallDeadline(Duration::from_secs(5)),
            &mut requests,
        )
        .await
        .unwrap();
        server.await.unwrap();

        assert_eq!(status.as_u16(), 200);
        assert_eq!(body, b"OK");
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].status_code, None);
        assert_eq!(requests[0].retry_attempt, None);
        assert!(requests[0].error.is_some());
        assert_eq!(requests[1].status_code, Some(200));
        assert_eq!(requests[1].retry_attempt, Some(1));
        assert_eq!(requests[1].error, None);

        // Exhausting retries on a closed port surfaces an actionable cause chain without URLs.
        let closed_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_addr = closed_listener.local_addr().unwrap();
        drop(closed_listener);

        let mut refused_requests = Vec::new();
        let err = fetch_update_resource(
            &client,
            url::Url::parse(&format!("http://{closed_addr}/latest.json")).unwrap(),
            "application/json",
            |_| true,
            UpdateTimeoutPolicy::OverallDeadline(Duration::from_secs(5)),
            &mut refused_requests,
        )
        .await
        .expect_err("connection to closed port must fail");
        assert!(
            err.contains(": "),
            "expected underlying cause detail in reqwest error, got: {err}"
        );
        assert!(
            !err.contains("/latest.json"),
            "error must strip request URL: {err}"
        );
        assert_eq!(refused_requests.len(), 2);
        assert_eq!(refused_requests[0].retry_attempt, None);
        assert_eq!(refused_requests[1].retry_attempt, Some(1));
    }

    #[tokio::test]
    async fn release_notes_in_local_only_mode_makes_no_request_and_logs_nothing() {
        let state = test_state();
        let mut cfg = state.read_config().unwrap();
        cfg.privacy.local_only_mode = true;
        state.update_config(cfg).unwrap();

        let updater = UpdaterState::default();
        let source = FakeReleasesSource::new(Ok(sample_releases_fixture()));

        let (result, logs) = run_get_release_notes(
            &state,
            &updater,
            &source,
            Some("0.11.14"),
            "0.11.18",
        )
        .await
        .unwrap();
        assert_eq!(result.source, ReleaseNotesSource::LocalOnly);
        assert!(result.entries.is_empty());
        assert_eq!(
            result.release_url,
            "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18"
        );
        assert_eq!(source.calls.load(Ordering::SeqCst), 0);
        assert!(logs.is_empty());
        assert!(state.db.list_network_log(10).unwrap().is_empty());
    }

    #[test]
    fn whats_new_last_seen_version_persists_in_app_metadata() {
        let state = test_state();
        assert_eq!(read_whats_new_last_seen_version(&state).unwrap(), None);

        let stored = write_whats_new_last_seen_version(&state, "v0.11.18").unwrap();
        assert_eq!(stored, "0.11.18");
        assert_eq!(
            read_whats_new_last_seen_version(&state).unwrap().as_deref(),
            Some("0.11.18")
        );
        assert_eq!(
            state
                .db
                .get_metadata(METADATA_WHATS_NEW_LAST_SEEN_VERSION)
                .unwrap()
                .as_deref(),
            Some("0.11.18")
        );

        assert!(write_whats_new_last_seen_version(&state, "not-a-version").is_err());
    }

    #[test]
    fn prepare_relaunch_guards_in_flight_and_honors_allow_queued_for_update_restart() {
        let dir = std::env::temp_dir().join(format!(
            "hearth-relaunch-guard-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let state = AppState::in_memory_demo_for_test(dir.join("config.toml"));
        let now = Utc::now();

        // 0 in-flight, 0 queued -> relaunch allowed without allow_queued.
        assert!(prepare_relaunch_with_state(&state, None).is_ok());
        assert!(!state.allow_quit_with_queued());

        // Scheduled row alone must NOT block relaunch (AC 68).
        let _scheduled = hearth_core::enqueue_send(
            &state.db,
            hearth_core::NewQueuedSend {
                id: None,
                idempotency_key: "relaunch-scheduled-only".to_string(),
                account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: hearth_core::SendQueueKind::New,
                payload: hearth_core::QueuedSendPayload {
                    account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                    to: vec![hearth_core::EmailAddress {
                        name: None,
                        email: "recipient@example.com".to_string(),
                    }],
                    cc: vec![],
                    bcc: vec![],
                    subject: "Scheduled later".to_string(),
                    body_text: "Synthetic body".to_string(),
                    body_html: None,
                    thread_id: None,
                    in_reply_to_message_id: None,
                    user_confirmed_send: true,
                    attachment_ids: vec![],
                    gmail_draft_id: None,
                },
                send_at: now + chrono::Duration::hours(2),
                scheduled: true,
            },
        )
        .unwrap();
        assert!(prepare_relaunch_with_state(&state, None).is_ok());

        // Enqueue a delayed undo-window send.
        let row = hearth_core::enqueue_send(
            &state.db,
            hearth_core::NewQueuedSend {
                id: None,
                idempotency_key: "relaunch-key-1".to_string(),
                account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                draft_id: None,
                kind: hearth_core::SendQueueKind::New,
                payload: hearth_core::QueuedSendPayload {
                    account_id: crate::fake_provider::DEMO_PERSONAL_ACCOUNT_ID.to_string(),
                    to: vec![hearth_core::EmailAddress {
                        name: None,
                        email: "recipient@example.com".to_string(),
                    }],
                    cc: vec![],
                    bcc: vec![],
                    subject: "Pending restart".to_string(),
                    body_text: "Synthetic body".to_string(),
                    body_html: None,
                    thread_id: None,
                    in_reply_to_message_id: None,
                    user_confirmed_send: true,
                    attachment_ids: vec![],
                    gmail_draft_id: None,
                },
                send_at: now + chrono::Duration::seconds(30),
                scheduled: false,
            },
        )
        .unwrap();

        // Queued row without allow_queued -> blocked, flag stays false.
        let err = prepare_relaunch_with_state(&state, None)
            .expect_err("relaunch must block queued send unless allow_queued is true");
        assert!(err.contains("queued"));
        assert!(!state.allow_quit_with_queued());

        // Keep queued (`allow_queued = Some(true)`) -> allowed, sets allow_quit_with_queued so
        // `ExitRequested` will not re-open the quit prompt, and keeps row in SQLite.
        assert!(prepare_relaunch_with_state(&state, Some(true)).is_ok());
        assert!(state.allow_quit_with_queued());
        assert_eq!(
            crate::lifecycle::quit_guard_for_sends(
                0,
                hearth_core::count_queued_sends(&state.db).unwrap(),
                state.allow_quit_with_queued()
            ),
            crate::lifecycle::QuitDecision::AllowQuit
        );
        assert_eq!(
            hearth_core::get_queued_send(&state.db, &row.id)
                .unwrap()
                .unwrap()
                .status,
            hearth_core::SendQueueStatus::Queued
        );

        // Claim the row (`sending`) -> in-flight send ALWAYS blocks relaunch, even with allow_queued=true.
        state.set_allow_quit_with_queued(false);
        let _claimed = hearth_core::claim_send_by_id(&state.db, &row.id)
            .unwrap()
            .unwrap();
        let in_flight_err = prepare_relaunch_with_state(&state, Some(true))
            .expect_err("in-flight send must block relaunch even with allow_queued=true");
        assert!(in_flight_err.contains("still sending"));
        assert!(!state.allow_quit_with_queued());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
