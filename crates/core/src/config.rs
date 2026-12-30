use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{HearthError, Result};
use crate::privacy::{classify_endpoint_privacy, offline_privacy_badge};
use crate::secrets::caldav_password_secret_key;
use crate::types::PrivacyBadge;

pub const DEFAULT_JEV_BASE_URL: &str = "https://api.typesafe.ai";
pub const DEFAULT_GEMINI_BASE_URL: &str = "https://generativelanguage.googleapis.com";
pub const DEFAULT_GEMINI_OPENAI_BASE_URL: &str = "https://generativelanguage.googleapis.com/v1beta/openai";
pub const DEFAULT_GEMINI_DECISION_MODEL: &str = "gemini-decision-2";
pub const DEFAULT_OPENAI_BASE_URL: &str = "https://api.openai.com";
pub const DEFAULT_OPENAI_API_V1_BASE_URL: &str = "https://api.openai.com/v1";
pub const DEFAULT_OPENAI_DECISION_MODEL: &str = "gpt-6-luna";
pub const DEFAULT_ANTHROPIC_BASE_URL: &str = "https://api.anthropic.com";
const LEGACY_JEV_HOSTS: &[&str] = &["api.jev.ai"];
/// TypeSafe's native model alias (tracks the newest official Jev build).
pub const DEFAULT_JEV_MODEL: &str = "jev-latest";
/// Model ids earlier Hearth builds wrote that TypeSafe rejects ("Unknown model").
const LEGACY_JEV_MODELS: &[&str] = &["jev-1.14"];
pub const APP_SUPPORT_DIR_NAME: &str = "Hearth Mail";
pub const CONFIG_FILE_NAME: &str = "config.toml";
/// Default send-delay undo window in seconds (fresh install and legacy configs without `[sending]`).
pub const DEFAULT_SEND_DELAY_SECONDS: u32 = 10;
/// Supported UI send-delay presets in seconds: Off, 5 s, 10 s, 30 s, 1 min, 5 min.
pub const ALLOWED_SEND_DELAY_SECONDS: &[u32] = &[0, 5, 10, 30, 60, 300];
/// Maximum permitted send delay in seconds (5 minutes).
pub const MAX_SEND_DELAY_SECONDS: u32 = 300;
/// Default email reading zoom percentage applied in 2-panel focus layout.
pub const DEFAULT_TWO_PANE_EMAIL_ZOOM: u16 = 115;
/// Minimum permitted 2-panel email reading zoom percentage.
pub const MIN_TWO_PANE_EMAIL_ZOOM: u16 = 100;
/// Maximum permitted 2-panel email reading zoom percentage.
pub const MAX_TWO_PANE_EMAIL_ZOOM: u16 = 150;

/// Resolves the effective base URL for a `kind = "jev"` profile, upgrading unset or legacy
/// placeholder `api.jev.ai` URLs to TypeSafe's live `https://api.typesafe.ai` endpoint.
pub fn resolve_jev_base_url(base_url: Option<&str>) -> &str {
    let Some(raw) = base_url.map(str::trim).filter(|s| !s.is_empty()) else {
        return DEFAULT_JEV_BASE_URL;
    };
    if let Ok(parsed) = url::Url::parse(raw) {
        if parsed
            .host_str()
            .is_some_and(|host| LEGACY_JEV_HOSTS.iter().any(|legacy| host.eq_ignore_ascii_case(legacy)))
        {
            return DEFAULT_JEV_BASE_URL;
        }
    }
    raw
}

/// Resolves the effective model for a `kind = "jev"` profile: unset or legacy ids that TypeSafe
/// never served (e.g. `jev-1.14`) become `jev-latest`; any other explicit id is kept as is.
pub fn resolve_jev_model(model: Option<&str>) -> &str {
    match model.map(str::trim).filter(|s| !s.is_empty()) {
        None => DEFAULT_JEV_MODEL,
        Some(m) if LEGACY_JEV_MODELS.iter().any(|l| m.eq_ignore_ascii_case(l)) => DEFAULT_JEV_MODEL,
        Some(m) => m,
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AppConfig {
    #[serde(default)]
    pub classifier: ClassifierConfig,
    #[serde(default)]
    pub drafting: DraftingConfig,
    #[serde(default)]
    pub notifications: NotificationsConfig,
    #[serde(default)]
    pub layout: LayoutConfig,
    #[serde(default)]
    pub privacy: PrivacyConfig,
    #[serde(default)]
    pub updates: UpdatesConfig,
    #[serde(default)]
    pub onboarding: OnboardingConfig,
    #[serde(default, deserialize_with = "deserialize_sending_compat")]
    pub sending: SendingConfig,
    #[serde(default, deserialize_with = "deserialize_window_compat")]
    pub window: WindowConfig,
    #[serde(default, deserialize_with = "deserialize_calendar_compat")]
    pub calendar: CalendarConfig,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClassifierConfig {
    pub active: String,
    #[serde(default)]
    pub fallback: Vec<String>,
    #[serde(default = "default_classifier_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_min_confidence")]
    pub min_confidence: f64,
    #[serde(default = "default_true")]
    pub ask_before_cloud_fallback: bool,
    #[serde(default)]
    pub compare: Option<ClassifierCompareConfig>,
    #[serde(default)]
    pub profiles: BTreeMap<String, ClassifierProfile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClassifierCompareConfig {
    #[serde(default)]
    pub enabled: bool,
    pub primary: String,
    pub secondary: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClassifierProfileKind {
    Jev,
    JevCompatible,
    GeminiDecision,
    OpenaiDecision,
    Logprob,
    Off,
}

/// Classifier profile configuration.
///
/// HARD RULE #2: Never store API keys or tokens in `config.toml`; use `keychain_item`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ClassifierProfile {
    pub kind: ClassifierProfileKind,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub keychain_item: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftingConfig {
    pub active: String,
    #[serde(default)]
    pub fallback: Vec<String>,
    #[serde(default = "default_draft_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default = "default_true")]
    pub ask_before_cloud_fallback: bool,
    #[serde(default)]
    pub auto_draft_on_reply: bool,
    #[serde(default)]
    pub profiles: BTreeMap<String, DraftProfile>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DraftProfileKind {
    OpenaiCompatible,
    Openai,
    Gemini,
    Anthropic,
    Off,
}

/// Drafting profile configuration.
///
/// HARD RULE #2: Never store API keys or tokens in `config.toml`; use `keychain_item`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftProfile {
    pub kind: DraftProfileKind,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub keychain_item: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NotificationsConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub accounts: Vec<String>,
    #[serde(default = "default_notification_categories")]
    pub categories: Vec<String>,
    #[serde(default = "default_true")]
    pub verification_codes: bool,
    #[serde(default)]
    pub quiet_hours: QuietHoursConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QuietHoursConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_quiet_start")]
    pub start: String,
    #[serde(default = "default_quiet_end")]
    pub end: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LayoutDensity {
    Compact,
    Comfortable,
    Spacious,
}

/// Primary inbox workspace pane arrangement.
///
/// - `three_pane`: Sidebar + Thread List + Condensed Reader side-by-side (default).
/// - `two_pane`: Sidebar + Full-width stage that swaps between wide Thread List and zoomed Email Reader.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaneLayoutMode {
    #[default]
    ThreePane,
    TwoPane,
}

/// Behavior after archiving, snoozing, or deleting the currently open thread in 2-panel mode.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TwoPaneAfterTriage {
    #[default]
    NextThread,
    ReturnToList,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThemeMode {
    #[default]
    System,
    Light,
    Dark,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColorPalette {
    #[default]
    Indigo,
    Hearth,
    Pine,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DarkEmailMode {
    Always,
    #[default]
    Needed,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DarkEmailSenderPref {
    Original,
    Dark,
}

fn deserialize_dark_email_mode_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<DarkEmailMode, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<DarkEmailMode>::deserialize(deserializer)?.unwrap_or_default())
}

fn deserialize_bool_false_compat<'de, D>(deserializer: D) -> std::result::Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<bool>::deserialize(deserializer)?.unwrap_or(false))
}

fn deserialize_dark_email_sender_prefs_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<BTreeMap<String, DarkEmailSenderPref>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<BTreeMap<String, DarkEmailSenderPref>>::deserialize(deserializer)?;
    let mut normalized = BTreeMap::new();
    if let Some(map) = raw {
        for (sender, pref) in map {
            let key = sender.trim().to_ascii_lowercase();
            if !key.is_empty() {
                normalized.insert(key, pref);
            }
        }
    }
    Ok(normalized)
}

/// Backward-compatible deserializer for the legacy `[layout].palette` field.
///
/// Accepts existing `config.toml` values (`indigo`, `hearth`, `pine`), omitted
/// fields, JSON `null`, or any unknown legacy palette string without error or
/// warning, falling back to [`ColorPalette::Indigo`] for unrecognized/null inputs.
fn deserialize_palette_compat<'de, D>(deserializer: D) -> std::result::Result<ColorPalette, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    Ok(match raw.as_deref().map(str::trim) {
        Some(v) if v.eq_ignore_ascii_case("hearth") => ColorPalette::Hearth,
        Some(v) if v.eq_ignore_ascii_case("pine") => ColorPalette::Pine,
        Some(v) if v.eq_ignore_ascii_case("indigo") => ColorPalette::Indigo,
        _ => ColorPalette::default(),
    })
}

/// Glass translucency depth for layered panes over an Atmosphere backdrop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum GlassFrost {
    Crystal,
    #[default]
    Frosted,
    Solid,
}

/// Split-pane edge presentation over an Atmosphere backdrop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum PaneStyle {
    #[default]
    Seamless,
    Framed,
}

/// Focal accent palette harmony derived from the active Atmosphere or chosen explicitly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AccentHarmony {
    #[default]
    Auto,
    Neutral,
    Pine,
    Terracotta,
    Slate,
    Amber,
    Lavender,
    Rose,
}

/// Local email reading paper tint (`auto` preserves existing `dark_email_mode` behavior).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EmailPaper {
    #[default]
    Auto,
    White,
    Newsprint,
    Slate,
    Match,
    Frosted,
}

/// Local reading font voice for plain-text and clean HTML emails.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ReadingFont {
    #[default]
    Sans,
    Serif,
    Mono,
}

/// Local line-height rhythm for email reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ReadingSpacing {
    Compact,
    #[default]
    Cozy,
    Book,
}

/// Local reading column width (measure) for email bodies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum ReadingMeasure {
    Narrow,
    #[default]
    Comfortable,
    Wide,
}

fn default_appearance_preset() -> String {
    "default".to_string()
}

fn default_backdrop_blur() -> u8 {
    50
}

fn default_backdrop_scrim() -> u8 {
    45
}

fn deserialize_bool_true_compat<'de, D>(deserializer: D) -> std::result::Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<bool>::deserialize(deserializer)?.unwrap_or(true))
}

fn deserialize_preset_compat<'de, D>(deserializer: D) -> std::result::Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<String>::deserialize(deserializer)?;
    let normalized = raw
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_ascii_lowercase)
        .unwrap_or_else(default_appearance_preset);
    Ok(normalized)
}

fn deserialize_percent_compat<'de, D>(
    deserializer: D,
    fallback: u8,
) -> std::result::Result<u8, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<i64>::deserialize(deserializer)?;
    Ok(match raw {
        Some(v) => v.clamp(0, 100) as u8,
        None => fallback,
    })
}

fn deserialize_blur_compat<'de, D>(deserializer: D) -> std::result::Result<u8, D::Error>
where
    D: serde::Deserializer<'de>,
{
    deserialize_percent_compat(deserializer, default_backdrop_blur())
}

fn deserialize_scrim_compat<'de, D>(deserializer: D) -> std::result::Result<u8, D::Error>
where
    D: serde::Deserializer<'de>,
{
    deserialize_percent_compat(deserializer, default_backdrop_scrim())
}

fn deserialize_hue_compat<'de, D>(deserializer: D) -> std::result::Result<Option<u16>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<i64>::deserialize(deserializer)?;
    Ok(raw.map(|v| v.rem_euclid(360) as u16))
}

fn deserialize_enum_or_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Default + serde::de::DeserializeOwned,
{
    let value = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::String(s)) => {
            let lowered = serde_json::Value::String(s.trim().to_ascii_lowercase());
            serde_json::from_value(lowered).unwrap_or_default()
        }
        Some(other) => serde_json::from_value(other).unwrap_or_default(),
        None => T::default(),
    })
}

/// Offline personalization preferences (`[layout.appearance]`).
///
/// Custom photo image bytes stay outside `config.toml` so exported profiles remain small
/// and portable across macOS and Windows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppearanceConfig {
    #[serde(
        default = "default_appearance_preset",
        deserialize_with = "deserialize_preset_compat"
    )]
    pub preset: String,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub frost: GlassFrost,
    #[serde(
        default = "default_backdrop_blur",
        deserialize_with = "deserialize_blur_compat"
    )]
    pub blur: u8,
    #[serde(
        default = "default_backdrop_scrim",
        deserialize_with = "deserialize_scrim_compat"
    )]
    pub scrim: u8,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub accent: AccentHarmony,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub pane_style: PaneStyle,
    #[serde(default, deserialize_with = "deserialize_bool_false_compat")]
    pub solar_drift: bool,
    #[serde(default, deserialize_with = "deserialize_bool_false_compat")]
    pub daily_rotation: bool,
    #[serde(default = "default_true", deserialize_with = "deserialize_bool_true_compat")]
    pub ambient_motion: bool,
    #[serde(default = "default_true", deserialize_with = "deserialize_bool_true_compat")]
    pub inbox_zero_reveal: bool,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub email_paper: EmailPaper,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub reading_font: ReadingFont,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub reading_spacing: ReadingSpacing,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub reading_measure: ReadingMeasure,
    #[serde(default, deserialize_with = "deserialize_bool_false_compat")]
    pub paper_grain: bool,
    #[serde(default, deserialize_with = "deserialize_bool_false_compat")]
    pub focus_desk: bool,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_hue_compat"
    )]
    pub custom_accent_hue: Option<u16>,
}

impl Default for AppearanceConfig {
    fn default() -> Self {
        Self {
            preset: default_appearance_preset(),
            frost: GlassFrost::default(),
            blur: default_backdrop_blur(),
            scrim: default_backdrop_scrim(),
            accent: AccentHarmony::default(),
            pane_style: PaneStyle::default(),
            solar_drift: false,
            daily_rotation: false,
            ambient_motion: true,
            inbox_zero_reveal: true,
            email_paper: EmailPaper::default(),
            reading_font: ReadingFont::default(),
            reading_spacing: ReadingSpacing::default(),
            reading_measure: ReadingMeasure::default(),
            paper_grain: false,
            focus_desk: false,
            custom_accent_hue: None,
        }
    }
}

fn deserialize_appearance_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<AppearanceConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<AppearanceConfig>::deserialize(deserializer)?.unwrap_or_default())
}

fn default_two_pane_email_zoom() -> u16 {
    DEFAULT_TWO_PANE_EMAIL_ZOOM
}

fn deserialize_two_pane_email_zoom_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<u16, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<i64>::deserialize(deserializer)?;
    Ok(match raw {
        Some(v) => v.clamp(
            i64::from(MIN_TWO_PANE_EMAIL_ZOOM),
            i64::from(MAX_TWO_PANE_EMAIL_ZOOM),
        ) as u16,
        None => DEFAULT_TWO_PANE_EMAIL_ZOOM,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LayoutConfig {
    #[serde(default = "default_true")]
    pub split_inbox: bool,
    #[serde(default = "default_shortcut_map")]
    pub shortcut_map: String,
    #[serde(default = "default_density")]
    pub density: LayoutDensity,
    #[serde(default = "default_theme")]
    pub theme: ThemeMode,
    #[serde(default, deserialize_with = "deserialize_palette_compat")]
    pub palette: ColorPalette,
    #[serde(default, deserialize_with = "deserialize_dark_email_mode_compat")]
    pub dark_email_mode: DarkEmailMode,
    #[serde(default, deserialize_with = "deserialize_bool_false_compat")]
    pub dark_email_dim_images: bool,
    #[serde(default, deserialize_with = "deserialize_dark_email_sender_prefs_compat")]
    pub dark_email_sender_prefs: BTreeMap<String, DarkEmailSenderPref>,
    #[serde(default, deserialize_with = "deserialize_appearance_compat")]
    pub appearance: AppearanceConfig,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub pane_layout: PaneLayoutMode,
    #[serde(
        default = "default_two_pane_email_zoom",
        deserialize_with = "deserialize_two_pane_email_zoom_compat"
    )]
    pub two_pane_email_zoom: u16,
    #[serde(default, deserialize_with = "deserialize_enum_or_default")]
    pub two_pane_after_triage: TwoPaneAfterTriage,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrivacyConfig {
    #[serde(default)]
    pub local_only_mode: bool,
    #[serde(default = "default_true")]
    pub ask_before_cloud_fallback: bool,
    #[serde(default = "default_true")]
    pub load_remote_images_by_default: bool,
}

/// Built-in updater preferences (`[updates]`).
///
/// Update checks only ever contact the single approved GitHub Releases endpoint, and are
/// disabled entirely while `privacy.local_only_mode` is on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdatesConfig {
    #[serde(default = "default_true")]
    pub auto_check: bool,
    /// Set to `true` after the user dismisses the prompt to move Hearth Mail into `/Applications`.
    #[serde(default)]
    pub dismiss_move_to_applications: bool,
}

/// First-run setup state (`[onboarding]`).
///
/// `completed` is set when the user finishes (or explicitly skips) the first-run wizard, so it
/// is not shown again. Config files from older builds have no `[onboarding]` table and default
/// to `completed = false`; the wizard is only shown while no mail account exists either.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OnboardingConfig {
    #[serde(default)]
    pub completed: bool,
}

/// Outgoing mail send-delay and Send Later preferences (`[sending]`).
///
/// Defaults to `10` seconds send delay, `background_send_helper_enabled = true`, and
/// `scheduled_send_notice_seen = false` on fresh installs and legacy configs that omit `[sending]`
/// or the newer fields. Supported UI send-delay presets are `0` (Off), `5`, `10`, `30`, `60`, and `300`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SendingConfig {
    #[serde(default = "default_send_delay_seconds")]
    pub delay_seconds: u32,
    #[serde(default = "default_true")]
    pub background_send_helper_enabled: bool,
    #[serde(default)]
    pub scheduled_send_notice_seen: bool,
}

impl Default for SendingConfig {
    fn default() -> Self {
        Self {
            delay_seconds: default_send_delay_seconds(),
            background_send_helper_enabled: true,
            scheduled_send_notice_seen: false,
        }
    }
}

fn default_send_delay_seconds() -> u32 {
    DEFAULT_SEND_DELAY_SECONDS
}

fn deserialize_sending_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<SendingConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<SendingConfig>::deserialize(deserializer)?.unwrap_or_default())
}

/// Window and system-tray lifecycle preferences (`[window]`).
///
/// On Windows, defaults to keeping Hearth Mail running in the system tray when the
/// main window is closed so background sync and notifications continue. Ignored on
/// macOS, where closing the main window always hides it to the Dock.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WindowConfig {
    #[serde(default = "default_true")]
    pub keep_running_in_tray: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            keep_running_in_tray: true,
        }
    }
}

fn deserialize_window_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<WindowConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<WindowConfig>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalendarDefaultView {
    #[default]
    Week,
    #[serde(rename = "3day")]
    ThreeDay,
    Day,
    Month,
    Agenda,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalendarWeekStart {
    Monday,
    #[default]
    Sunday,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CalDavPreset {
    #[serde(rename = "icloud")]
    ICloud,
    Fastmail,
    Nextcloud,
    #[default]
    Custom,
}

impl CalDavPreset {
    pub fn default_server_url(self) -> Option<&'static str> {
        match self {
            CalDavPreset::ICloud => Some("https://caldav.icloud.com/"),
            CalDavPreset::Fastmail => Some("https://caldav.fastmail.com/dav/calendars/"),
            CalDavPreset::Nextcloud | CalDavPreset::Custom => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            CalDavPreset::ICloud => "icloud",
            CalDavPreset::Fastmail => "fastmail",
            CalDavPreset::Nextcloud => "nextcloud",
            CalDavPreset::Custom => "custom",
        }
    }
}

/// CalDAV account metadata stored in `[calendar]` inside `config.toml`.
///
/// HARD RULE #2: Never store passwords or tokens in `config.toml`; store only `keychain_item`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CalDavAccountConfig {
    pub id: String,
    #[serde(default)]
    pub preset: CalDavPreset,
    pub display_name: String,
    pub server_url: String,
    pub username: String,
    pub keychain_item: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
}

/// Calendar preferences and optional direct CalDAV account metadata (`[calendar]`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CalendarConfig {
    #[serde(default)]
    pub default_view: CalendarDefaultView,
    #[serde(default)]
    pub week_starts_on: CalendarWeekStart,
    #[serde(default = "default_work_day_start_hour")]
    pub work_day_start_hour: u8,
    #[serde(default = "default_work_day_end_hour")]
    pub work_day_end_hour: u8,
    #[serde(default = "default_secondary_timezones")]
    pub secondary_timezones: Vec<String>,
    #[serde(default)]
    pub default_calendar_id: Option<String>,
    #[serde(default)]
    pub caldav_accounts: Vec<CalDavAccountConfig>,
}

impl Default for CalendarConfig {
    fn default() -> Self {
        Self {
            default_view: CalendarDefaultView::Week,
            week_starts_on: CalendarWeekStart::Sunday,
            work_day_start_hour: default_work_day_start_hour(),
            work_day_end_hour: default_work_day_end_hour(),
            secondary_timezones: default_secondary_timezones(),
            default_calendar_id: None,
            caldav_accounts: Vec::new(),
        }
    }
}

fn default_work_day_start_hour() -> u8 {
    9
}

fn default_work_day_end_hour() -> u8 {
    18
}

fn default_secondary_timezones() -> Vec<String> {
    vec!["pt".to_string()]
}

fn deserialize_calendar_compat<'de, D>(
    deserializer: D,
) -> std::result::Result<CalendarConfig, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<CalendarConfig>::deserialize(deserializer)?.unwrap_or_default())
}

impl Default for UpdatesConfig {
    fn default() -> Self {
        Self {
            auto_check: true,
            dismiss_move_to_applications: false,
        }
    }
}

impl Default for ClassifierConfig {
    fn default() -> Self {
        let mut profiles = BTreeMap::new();
        profiles.insert(
            "jev".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::Jev,
                base_url: None,
                model: Some("jev-latest".to_string()),
                keychain_item: Some("hearth.jev".to_string()),
            },
        );
        profiles.insert(
            "local".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::JevCompatible,
                base_url: Some("http://127.0.0.1:11434".to_string()),
                model: Some("clef-flash".to_string()),
                keychain_item: None,
            },
        );
        profiles.insert(
            "off".to_string(),
            ClassifierProfile {
                kind: ClassifierProfileKind::Off,
                base_url: None,
                model: None,
                keychain_item: None,
            },
        );

        Self {
            active: "off".to_string(),
            fallback: Vec::new(),
            timeout_ms: default_classifier_timeout_ms(),
            min_confidence: default_min_confidence(),
            ask_before_cloud_fallback: true,
            compare: None,
            profiles,
        }
    }
}

impl Default for DraftingConfig {
    fn default() -> Self {
        let mut profiles = BTreeMap::new();
        profiles.insert(
            "local".to_string(),
            DraftProfile {
                kind: DraftProfileKind::OpenaiCompatible,
                base_url: Some("http://127.0.0.1:11434/v1".to_string()),
                model: Some("qwen2.5:7b".to_string()),
                keychain_item: None,
            },
        );
        profiles.insert(
            "off".to_string(),
            DraftProfile {
                kind: DraftProfileKind::Off,
                base_url: None,
                model: None,
                keychain_item: None,
            },
        );

        Self {
            active: "off".to_string(),
            fallback: Vec::new(),
            timeout_ms: default_draft_timeout_ms(),
            ask_before_cloud_fallback: true,
            auto_draft_on_reply: false,
            profiles,
        }
    }
}

impl Default for NotificationsConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            accounts: Vec::new(),
            categories: default_notification_categories(),
            verification_codes: true,
            quiet_hours: QuietHoursConfig::default(),
        }
    }
}

impl Default for QuietHoursConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            start: default_quiet_start(),
            end: default_quiet_end(),
        }
    }
}

impl Default for LayoutConfig {
    fn default() -> Self {
        Self {
            split_inbox: true,
            shortcut_map: default_shortcut_map(),
            density: default_density(),
            theme: default_theme(),
            palette: ColorPalette::default(),
            dark_email_mode: DarkEmailMode::default(),
            dark_email_dim_images: false,
            dark_email_sender_prefs: BTreeMap::new(),
            appearance: AppearanceConfig::default(),
            pane_layout: PaneLayoutMode::default(),
            two_pane_email_zoom: DEFAULT_TWO_PANE_EMAIL_ZOOM,
            two_pane_after_triage: TwoPaneAfterTriage::default(),
        }
    }
}

impl Default for PrivacyConfig {
    fn default() -> Self {
        Self {
            local_only_mode: false,
            ask_before_cloud_fallback: true,
            load_remote_images_by_default: true,
        }
    }
}

fn default_classifier_timeout_ms() -> u64 {
    1500
}
fn default_draft_timeout_ms() -> u64 {
    8000
}
fn default_min_confidence() -> f64 {
    0.6
}
fn default_true() -> bool {
    true
}
fn default_notification_categories() -> Vec<String> {
    vec!["primary".to_string(), "needs-reply".to_string()]
}

/// Normalizes and migrates `notifications.categories` slugs to the simple-labels taxonomy:
/// - strips optional `cat-` prefix and lowercases
/// - maps legacy `newsletters` -> `promotions`
/// - maps legacy `important` -> `primary`
/// - preserves `needs-reply` (flag filter), all 5 top-level tabs, and all 4 Updates sub-labels
/// - deduplicates while preserving order.
pub fn normalize_notification_categories(categories: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(categories.len());
    for raw in categories {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed.is_empty() {
            continue;
        }
        let slug = trimmed.strip_prefix("cat-").unwrap_or(&trimmed);
        let mapped = match slug {
            "newsletters" => "promotions",
            "important" => "primary",
            other => other,
        };
        if !out.iter().any(|existing: &String| existing == mapped) {
            out.push(mapped.to_string());
        }
    }
    out
}
fn default_quiet_start() -> String {
    "22:00".to_string()
}
fn default_quiet_end() -> String {
    "08:00".to_string()
}
fn default_shortcut_map() -> String {
    "hearth".to_string()
}
fn default_density() -> LayoutDensity {
    LayoutDensity::Comfortable
}
fn default_theme() -> ThemeMode {
    ThemeMode::System
}

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_app_data_dir_from_env<F>(
    get_env: F,
    known_config_dir: Option<PathBuf>,
) -> Result<PathBuf>
where
    F: Fn(&str) -> Option<std::ffi::OsString>,
{
    let base = get_env("APPDATA")
        .filter(|v| !v.is_empty() && v.to_str().is_none_or(|s| !s.trim().is_empty()))
        .map(PathBuf::from)
        .or(known_config_dir)
        .ok_or_else(|| {
            HearthError::Config(
                "could not resolve Windows APPDATA / roaming config directory".to_string(),
            )
        })?;
    Ok(base.join(APP_SUPPORT_DIR_NAME))
}

/// Returns the platform application data / config directory for Hearth Mail:
/// - macOS: `~/Library/Application Support/Hearth Mail`
/// - Windows: `%APPDATA%\Hearth Mail` (never `HOME/Library/Application Support`, never `.`)
/// - Other platforms: OS config dir joined with `Hearth Mail`
pub fn app_data_dir() -> Result<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        resolve_windows_app_data_dir_from_env(|key| std::env::var_os(key), dirs::config_dir())
    }
    #[cfg(not(target_os = "windows"))]
    {
        let base = dirs::config_dir().ok_or_else(|| {
            HearthError::Config("could not resolve platform config directory".to_string())
        })?;
        Ok(base.join(APP_SUPPORT_DIR_NAME))
    }
}

/// Returns `~/Library/Application Support/Hearth Mail/config.toml` on macOS,
/// `%APPDATA%\Hearth Mail\config.toml` on Windows, or the OS equivalent config dir.
pub fn default_config_path() -> Result<PathBuf> {
    Ok(app_data_dir()?.join(CONFIG_FILE_NAME))
}

pub fn parse_config(toml_str: &str) -> Result<AppConfig> {
    let mut config: AppConfig = toml::from_str(toml_str)
        .map_err(|e| HearthError::Config(format!("failed to parse config.toml: {e}")))?;
    migrate_legacy_jev_models(&mut config);
    migrate_legacy_notification_categories(&mut config);
    validate_config(&config)?;
    Ok(config)
}

fn migrate_legacy_notification_categories(config: &mut AppConfig) {
    config.notifications.categories =
        normalize_notification_categories(&config.notifications.categories);
}

/// Rewrites Jev profiles saved with a model id TypeSafe never served (`jev-1.14`) to
/// `jev-latest`, so Settings shows what is actually sent and the next save fixes the file.
fn migrate_legacy_jev_models(config: &mut AppConfig) {
    for profile in config.classifier.profiles.values_mut() {
        if profile.kind != ClassifierProfileKind::Jev {
            continue;
        }
        if let Some(model) = profile.model.as_deref() {
            let resolved = resolve_jev_model(Some(model));
            if resolved != model {
                profile.model = Some(resolved.to_string());
            }
        }
    }
}

pub fn serialize_config(config: &AppConfig) -> Result<String> {
    validate_config(config)?;
    toml::to_string_pretty(config)
        .map_err(|e| HearthError::Config(format!("failed to serialize config.toml: {e}")))
}

pub fn load_config(path: &Path) -> Result<AppConfig> {
    let raw = fs::read_to_string(path)?;
    parse_config(&raw)
}

pub fn load_or_default_config(path: &Path) -> Result<AppConfig> {
    if !path.exists() {
        return Ok(AppConfig::default());
    }
    load_config(path)
}

pub fn save_config(path: &Path, config: &AppConfig) -> Result<()> {
    let serialized = serialize_config(config)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(path, serialized)?;
    Ok(())
}

pub fn validate_config(config: &AppConfig) -> Result<()> {
    if !(0.0..=1.0).contains(&config.classifier.min_confidence) {
        return Err(HearthError::Config(
            "classifier.min_confidence must be between 0.0 and 1.0".to_string(),
        ));
    }
    if !config.classifier.profiles.is_empty()
        && !config
            .classifier
            .profiles
            .contains_key(&config.classifier.active)
    {
        return Err(HearthError::Config(format!(
            "classifier.active '{}' not found in classifier.profiles",
            config.classifier.active
        )));
    }
    for fb in &config.classifier.fallback {
        if !config.classifier.profiles.contains_key(fb) {
            return Err(HearthError::Config(format!(
                "classifier.fallback '{}' not found in classifier.profiles",
                fb
            )));
        }
    }
    if let Some(compare) = &config.classifier.compare {
        if compare.enabled {
            if !config.classifier.profiles.contains_key(&compare.primary) {
                return Err(HearthError::Config(format!(
                    "classifier.compare.primary '{}' not found in classifier.profiles",
                    compare.primary
                )));
            }
            if !config.classifier.profiles.contains_key(&compare.secondary) {
                return Err(HearthError::Config(format!(
                    "classifier.compare.secondary '{}' not found in classifier.profiles",
                    compare.secondary
                )));
            }
        }
    }
    for (name, profile) in &config.classifier.profiles {
        if let Some(url) = &profile.base_url {
            classify_endpoint_privacy(url).map_err(|e| {
                HearthError::Config(format!("invalid base_url for classifier '{name}': {e}"))
            })?;
        } else if matches!(
            profile.kind,
            ClassifierProfileKind::JevCompatible | ClassifierProfileKind::Logprob
        ) {
            return Err(HearthError::Config(format!(
                "classifier profile '{name}' requires base_url"
            )));
        }
    }

    if !config.drafting.profiles.is_empty()
        && !config.drafting.profiles.contains_key(&config.drafting.active)
    {
        return Err(HearthError::Config(format!(
            "drafting.active '{}' not found in drafting.profiles",
            config.drafting.active
        )));
    }
    for fb in &config.drafting.fallback {
        if !config.drafting.profiles.contains_key(fb) {
            return Err(HearthError::Config(format!(
                "drafting.fallback '{}' not found in drafting.profiles",
                fb
            )));
        }
    }
    for (name, profile) in &config.drafting.profiles {
        if let Some(url) = &profile.base_url {
            classify_endpoint_privacy(url).map_err(|e| {
                HearthError::Config(format!("invalid base_url for drafting '{name}': {e}"))
            })?;
        } else if profile.kind == DraftProfileKind::OpenaiCompatible {
            return Err(HearthError::Config(format!(
                "drafting profile '{name}' requires base_url"
            )));
        }
    }
    if config.sending.delay_seconds > MAX_SEND_DELAY_SECONDS {
        return Err(HearthError::Config(format!(
            "sending.delay_seconds must be at most {MAX_SEND_DELAY_SECONDS} seconds"
        )));
    }
    if config.calendar.work_day_start_hour >= config.calendar.work_day_end_hour
        || config.calendar.work_day_end_hour > 23
    {
        return Err(HearthError::Config(
            "calendar.work_day_start_hour must be less than calendar.work_day_end_hour (<= 23)"
                .to_string(),
        ));
    }
    for acc in &config.calendar.caldav_accounts {
        if acc.id.trim().is_empty() {
            return Err(HearthError::Config(
                "calendar.caldav_accounts[].id cannot be empty".to_string(),
            ));
        }
        let expected_key = caldav_password_secret_key(&acc.id);
        if acc.keychain_item != expected_key {
            return Err(HearthError::Config(format!(
                "calendar.caldav_accounts['{}'].keychain_item must equal '{expected_key}'",
                acc.id
            )));
        }
        validate_caldav_server_url(&acc.server_url).map_err(|e| {
            HearthError::Config(format!(
                "calendar.caldav_accounts['{}'].server_url invalid: {e}",
                acc.id
            ))
        })?;
    }
    Ok(())
}

/// Validates a CalDAV server URL.
///
/// Requires `https://` for remote servers, permits `http://127.0.0.1` / `http://localhost` /
/// `http://[::1]` for local CalDAV bridges/tests, and rejects embedded credentials (`user:pass@`).
pub fn validate_caldav_server_url(raw: &str) -> Result<url::Url> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(HearthError::Config("CalDAV server URL is required".to_string()));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|e| HearthError::Config(format!("invalid CalDAV URL: {e}")))?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(HearthError::Config(
            "CalDAV server URL must not contain embedded credentials".to_string(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| HearthError::Config("CalDAV server URL must include a host".to_string()))?;
    let is_loopback = host.eq_ignore_ascii_case("localhost")
        || host == "127.0.0.1"
        || host == "[::1]"
        || host == "::1";
    match parsed.scheme() {
        "https" => Ok(parsed),
        "http" if is_loopback => Ok(parsed),
        other => Err(HearthError::Config(format!(
            "CalDAV server URL must use https:// (got '{other}')"
        ))),
    }
}

pub fn classifier_profile_effective_url(profile: &ClassifierProfile) -> Result<Option<String>> {
    let trimmed = profile
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match profile.kind {
        ClassifierProfileKind::Off => Ok(None),
        ClassifierProfileKind::Jev => Ok(Some(resolve_jev_base_url(trimmed).to_string())),
        ClassifierProfileKind::GeminiDecision => {
            Ok(Some(trimmed.unwrap_or(DEFAULT_GEMINI_BASE_URL).to_string()))
        }
        ClassifierProfileKind::OpenaiDecision => {
            Ok(Some(trimmed.unwrap_or(DEFAULT_OPENAI_BASE_URL).to_string()))
        }
        ClassifierProfileKind::JevCompatible | ClassifierProfileKind::Logprob => {
            let url = trimmed.ok_or_else(|| {
                HearthError::Config("classifier profile missing base_url".to_string())
            })?;
            Ok(Some(url.to_string()))
        }
    }
}

pub fn draft_profile_effective_url(profile: &DraftProfile) -> Result<Option<String>> {
    let trimmed = profile
        .base_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    match profile.kind {
        DraftProfileKind::Off => Ok(None),
        DraftProfileKind::Openai => {
            Ok(Some(trimmed.unwrap_or(DEFAULT_OPENAI_API_V1_BASE_URL).to_string()))
        }
        DraftProfileKind::Gemini => {
            Ok(Some(trimmed.unwrap_or(DEFAULT_GEMINI_OPENAI_BASE_URL).to_string()))
        }
        DraftProfileKind::Anthropic => {
            Ok(Some(trimmed.unwrap_or(DEFAULT_ANTHROPIC_BASE_URL).to_string()))
        }
        DraftProfileKind::OpenaiCompatible => {
            let url = trimmed.ok_or_else(|| {
                HearthError::Config("drafting profile missing base_url".to_string())
            })?;
            Ok(Some(url.to_string()))
        }
    }
}

pub fn classifier_profile_privacy_badge(profile: &ClassifierProfile) -> Result<PrivacyBadge> {
    match classifier_profile_effective_url(profile)? {
        None => Ok(offline_privacy_badge()),
        Some(url) => classify_endpoint_privacy(&url),
    }
}

pub fn draft_profile_privacy_badge(profile: &DraftProfile) -> Result<PrivacyBadge> {
    match draft_profile_effective_url(profile)? {
        None => Ok(offline_privacy_badge()),
        Some(url) => classify_endpoint_privacy(&url),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::PrivacyScope;

    #[test]
    fn fresh_config_defaults_theme_to_system() {
        assert_eq!(ThemeMode::default(), ThemeMode::System);
        assert_eq!(LayoutConfig::default().theme, ThemeMode::System);
        assert_eq!(AppConfig::default().layout.theme, ThemeMode::System);

        let parsed = parse_config("").expect("empty config.toml parses");
        assert_eq!(parsed.layout.theme, ThemeMode::System);
    }

    #[test]
    fn palette_is_independent_of_appearance_and_defaults_to_indigo() {
        let mut layout: LayoutConfig = toml::from_str("theme = 'light'").unwrap();
        assert_eq!(layout.palette, ColorPalette::Indigo);
        for palette in [ColorPalette::Hearth, ColorPalette::Pine, ColorPalette::Indigo] {
            layout.palette = palette;
            let saved = toml::to_string(&layout).unwrap();
            assert_eq!(toml::from_str::<LayoutConfig>(&saved).unwrap(), layout);
        }
    }

    #[test]
    fn legacy_palette_field_deserializes_cleanly_in_toml_and_json_ipc() {
        for (raw, expected) in [
            ("indigo", ColorPalette::Indigo),
            ("hearth", ColorPalette::Hearth),
            ("pine", ColorPalette::Pine),
            ("smoked-glass", ColorPalette::Indigo),
        ] {
            let toml_cfg = parse_config(&format!("[layout]\npalette = \"{raw}\"\n"))
                .expect("legacy palette config.toml parses cleanly");
            assert_eq!(toml_cfg.layout.theme, ThemeMode::System);
            assert_eq!(toml_cfg.layout.palette, expected);
        }

        // JSON IPC payloads from frontends omitting `palette` or sending `null` must succeed.
        let omitted: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"system"}"#,
        )
        .expect("layout JSON without palette parses");
        assert_eq!(omitted.theme, ThemeMode::System);
        assert_eq!(omitted.palette, ColorPalette::Indigo);

        let explicit_null: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"dark","palette":null}"#,
        )
        .expect("layout JSON with null palette parses");
        assert_eq!(explicit_null.theme, ThemeMode::Dark);
        assert_eq!(explicit_null.palette, ColorPalette::Indigo);

        // Unknown fields on [layout] remain strictly rejected.
        let err = parse_config("[layout]\nunknown_key = true\n")
            .expect_err("unknown layout fields must still be rejected");
        assert!(err.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn dark_email_layout_settings_default_parse_normalize_and_round_trip() {
        assert_eq!(DarkEmailMode::default(), DarkEmailMode::Needed);
        let default_layout = LayoutConfig::default();
        assert_eq!(default_layout.dark_email_mode, DarkEmailMode::Needed);
        assert!(!default_layout.dark_email_dim_images);
        assert!(default_layout.dark_email_sender_prefs.is_empty());

        // Empty TOML and legacy SPEC_TOML without dark-email fields default cleanly.
        for toml_src in ["", SPEC_TOML, "[layout]\ntheme = \"dark\"\n"] {
            let parsed = parse_config(toml_src).expect("legacy config parses");
            assert_eq!(parsed.layout.dark_email_mode, DarkEmailMode::Needed);
            assert!(!parsed.layout.dark_email_dim_images);
            assert!(parsed.layout.dark_email_sender_prefs.is_empty());
        }

        // Legacy JSON IPC payloads omitting dark-email fields or sending nulls parse cleanly.
        let omitted_json: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"dark"}"#,
        )
        .expect("layout JSON without dark-email fields parses");
        assert_eq!(omitted_json.dark_email_mode, DarkEmailMode::Needed);
        assert!(!omitted_json.dark_email_dim_images);
        assert!(omitted_json.dark_email_sender_prefs.is_empty());

        let null_json: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"dark","dark_email_mode":null,"dark_email_dim_images":null,"dark_email_sender_prefs":null}"#,
        )
        .expect("layout JSON with null dark-email fields parses");
        assert_eq!(null_json.dark_email_mode, DarkEmailMode::Needed);
        assert!(!null_json.dark_email_dim_images);
        assert!(null_json.dark_email_sender_prefs.is_empty());

        // All three modes parse and round-trip via TOML and JSON.
        for (raw, expected) in [
            ("always", DarkEmailMode::Always),
            ("needed", DarkEmailMode::Needed),
            ("off", DarkEmailMode::Off),
        ] {
            let parsed = parse_config(&format!(
                "[layout]\ndark_email_mode = \"{raw}\"\ndark_email_dim_images = true\n\n[layout.dark_email_sender_prefs]\n\"Newsletter@Example.COM\" = \"original\"\n\"  Alerts@Example.com  \" = \"dark\"\n"
            ))
            .expect("explicit dark-email TOML parses");
            assert_eq!(parsed.layout.dark_email_mode, expected);
            assert!(parsed.layout.dark_email_dim_images);
            assert_eq!(
                parsed.layout.dark_email_sender_prefs.get("newsletter@example.com"),
                Some(&DarkEmailSenderPref::Original)
            );
            assert_eq!(
                parsed.layout.dark_email_sender_prefs.get("alerts@example.com"),
                Some(&DarkEmailSenderPref::Dark)
            );
            assert_eq!(parsed.layout.dark_email_sender_prefs.len(), 2);

            let serialized_toml = serialize_config(&parsed).expect("serialize dark-email TOML");
            let reparsed_toml =
                parse_config(&serialized_toml).expect("reparse serialized dark-email TOML");
            assert_eq!(reparsed_toml.layout, parsed.layout);

            let json_str = serde_json::to_string(&parsed).expect("serialize dark-email JSON");
            let reparsed_json: AppConfig =
                serde_json::from_str(&json_str).expect("reparse serialized dark-email JSON");
            assert_eq!(reparsed_json.layout, parsed.layout);
        }

        // Disk save/load round-trip with non-empty sender prefs.
        let dir = std::env::temp_dir().join(format!(
            "hearth-dark-email-cfg-test-{}",
            uuid::Uuid::new_v4()
        ));
        let path = dir.join("config.toml");
        let mut cfg = AppConfig::default();
        cfg.layout.dark_email_mode = DarkEmailMode::Always;
        cfg.layout.dark_email_dim_images = true;
        cfg.layout
            .dark_email_sender_prefs
            .insert("billing@example.com".to_string(), DarkEmailSenderPref::Original);
        save_config(&path, &cfg).expect("save dark-email config");
        let loaded = load_config(&path).expect("load dark-email config");
        assert_eq!(loaded.layout, cfg.layout);
        let _ = fs::remove_dir_all(&dir);

        // Invalid dark_email_mode or sender pref values are rejected.
        let bad_mode = parse_config("[layout]\ndark_email_mode = \"invert\"\n")
            .expect_err("invalid dark_email_mode must be rejected");
        assert!(bad_mode.to_string().contains("failed to parse config.toml"));

        let bad_pref = parse_config(
            "[layout.dark_email_sender_prefs]\n\"sender@example.com\" = \"invert\"\n",
        )
        .expect_err("invalid sender pref must be rejected");
        assert!(bad_pref.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn appearance_config_defaults_clamps_and_round_trips() {
        let default_app = AppearanceConfig::default();
        assert_eq!(default_app.preset, "default");
        assert_eq!(default_app.frost, GlassFrost::Frosted);
        assert_eq!(default_app.blur, 50);
        assert_eq!(default_app.scrim, 45);
        assert_eq!(default_app.accent, AccentHarmony::Auto);
        assert_eq!(default_app.pane_style, PaneStyle::Seamless);
        assert!(!default_app.solar_drift);
        assert!(!default_app.daily_rotation);
        assert!(default_app.ambient_motion);
        assert!(default_app.inbox_zero_reveal);
        assert_eq!(default_app.email_paper, EmailPaper::Auto);
        assert_eq!(default_app.reading_font, ReadingFont::Sans);
        assert_eq!(default_app.reading_spacing, ReadingSpacing::Cozy);
        assert_eq!(default_app.reading_measure, ReadingMeasure::Comfortable);
        assert!(!default_app.paper_grain);
        assert!(!default_app.focus_desk);
        assert_eq!(default_app.custom_accent_hue, None);

        // Omitted or null appearance falls back cleanly.
        let omitted: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"dark"}"#,
        )
        .unwrap();
        assert_eq!(omitted.appearance, default_app);

        let null_val: LayoutConfig = serde_json::from_str(
            r#"{"split_inbox":true,"shortcut_map":"hearth","density":"comfortable","theme":"dark","appearance":null}"#,
        )
        .unwrap();
        assert_eq!(null_val.appearance, default_app);

        // Clamping, case-insensitivity, and forward-compatible unknown enum fallback.
        let parsed = parse_config(
            r#"
[layout.appearance]
preset = "  Alpine-Dusk "
frost = "CRYSTAL"
blur = 250
scrim = -10
accent = "Pine"
pane_style = "framed"
solar_drift = true
daily_rotation = true
ambient_motion = false
inbox_zero_reveal = false
email_paper = "Newsprint"
reading_font = "serif"
reading_spacing = "book"
reading_measure = "narrow"
paper_grain = true
focus_desk = true
custom_accent_hue = 380
"#,
        )
        .expect("parse appearance config");
        let a = &parsed.layout.appearance;
        assert_eq!(a.preset, "alpine-dusk");
        assert_eq!(a.frost, GlassFrost::Crystal);
        assert_eq!(a.blur, 100);
        assert_eq!(a.scrim, 0);
        assert_eq!(a.accent, AccentHarmony::Pine);
        assert_eq!(a.pane_style, PaneStyle::Framed);
        assert!(a.solar_drift);
        assert!(a.daily_rotation);
        assert!(!a.ambient_motion);
        assert!(!a.inbox_zero_reveal);
        assert_eq!(a.email_paper, EmailPaper::Newsprint);
        assert_eq!(a.reading_font, ReadingFont::Serif);
        assert_eq!(a.reading_spacing, ReadingSpacing::Book);
        assert_eq!(a.reading_measure, ReadingMeasure::Narrow);
        assert!(a.paper_grain);
        assert!(a.focus_desk);
        assert_eq!(a.custom_accent_hue, Some(20));

        // Unknown future enum variants fall back to defaults instead of failing startup.
        let future = parse_config(
            "[layout.appearance]\nfrost = \"hologram\"\nemail_paper = \"vellum\"\nfuture_field = 123\n",
        )
        .expect("forward-compatible appearance config");
        assert_eq!(future.layout.appearance.frost, GlassFrost::Frosted);
        assert_eq!(future.layout.appearance.email_paper, EmailPaper::Auto);

        // Disk round-trip preserves exact settings.
        let saved = serialize_config(&parsed).expect("serialize");
        let reloaded = parse_config(&saved).expect("re-parse");
        assert_eq!(reloaded.layout.appearance, parsed.layout.appearance);
    }

    const SPEC_TOML: &str = r#"
[classifier]
active = "strix"
fallback = ["jev"]
timeout_ms = 1500
min_confidence = 0.6
ask_before_cloud_fallback = true

[classifier.compare]
enabled = true
primary = "strix"
secondary = "local"

[classifier.profiles.jev]
kind = "jev"
model = "jev-latest"
keychain_item = "hearth.jev"

[classifier.profiles.strix]
kind = "jev_compatible"
base_url = "http://studio.local:8081"
model = "clef-flash"

[classifier.profiles.local]
kind = "jev_compatible"
base_url = "http://127.0.0.1:11434"
model = "clef-flash"

[drafting]
active = "strix"
fallback = []
timeout_ms = 8000

[drafting.profiles.strix]
kind = "openai_compatible"
base_url = "http://studio.local:8081/v1"
model = "qwen2.5-14b-instruct"

[notifications]
enabled = true
accounts = []
categories = ["important", "needs-reply"]

[notifications.quiet_hours]
enabled = false
start = "22:00"
end = "08:00"

[layout]
split_inbox = true
shortcut_map = "superhuman"
density = "compact"
theme = "dark"

[privacy]
local_only_mode = false
ask_before_cloud_fallback = true
"#;

    #[test]
    fn parses_exact_spec_config_toml_and_privacy_badges() {
        let cfg = parse_config(SPEC_TOML).expect("spec toml should parse");
        assert_eq!(cfg.classifier.active, "strix");
        assert_eq!(cfg.classifier.fallback, vec!["jev"]);
        assert_eq!(cfg.classifier.timeout_ms, 1500);
        assert!((cfg.classifier.min_confidence - 0.6).abs() < f64::EPSILON);
        assert!(cfg.classifier.ask_before_cloud_fallback);
        assert!(cfg.classifier.compare.as_ref().is_some_and(|c| c.enabled));

        let strix = &cfg.classifier.profiles["strix"];
        assert_eq!(strix.kind, ClassifierProfileKind::JevCompatible);
        let strix_badge = classifier_profile_privacy_badge(strix).unwrap();
        assert_eq!(strix_badge.scope, PrivacyScope::OnYourNetwork);
        assert_eq!(strix_badge.label, "Stays on your network");

        let local = &cfg.classifier.profiles["local"];
        let local_badge = classifier_profile_privacy_badge(local).unwrap();
        assert_eq!(local_badge.scope, PrivacyScope::OnThisMac);
        assert_eq!(local_badge.label, "Stays on this Mac");

        let jev = &cfg.classifier.profiles["jev"];
        assert_eq!(jev.keychain_item.as_deref(), Some("hearth.jev"));
        let jev_badge = classifier_profile_privacy_badge(jev).unwrap();
        assert_eq!(jev_badge.scope, PrivacyScope::ExternalHost);
        assert_eq!(jev_badge.label, "Sends email text");

        // Legacy placeholder `https://api.jev.ai` upgrades cleanly to `https://api.typesafe.ai`.
        let legacy_jev = ClassifierProfile {
            kind: ClassifierProfileKind::Jev,
            base_url: Some("https://api.jev.ai".to_string()),
            model: Some("jev-latest".to_string()),
            keychain_item: Some("hearth.jev".to_string()),
        };
        assert_eq!(
            resolve_jev_base_url(legacy_jev.base_url.as_deref()),
            DEFAULT_JEV_BASE_URL
        );
        assert_eq!(resolve_jev_model(Some("jev-1.14")), "jev-latest");
        assert_eq!(resolve_jev_model(None), "jev-latest");
        assert_eq!(resolve_jev_model(Some("jev-preview")), "jev-preview");
        let migrated = parse_config(
            "[classifier]\nactive = \"jev\"\n[classifier.profiles.jev]\nkind = \"jev\"\nmodel = \"jev-1.14\"\nkeychain_item = \"hearth.jev\"\n",
        )
        .unwrap();
        assert_eq!(
            migrated.classifier.profiles["jev"].model.as_deref(),
            Some("jev-latest")
        );
        assert_eq!(
            classifier_profile_privacy_badge(&legacy_jev).unwrap().label,
            "Sends email text"
        );
    }

    #[test]
    fn rejects_plaintext_secret_fields_in_config() {
        let bad_toml = r#"
[classifier]
active = "jev"

[classifier.profiles.jev]
kind = "jev"
model = "jev-latest"
api_key = "should-not-be-here"
"#;
        let err = parse_config(bad_toml).expect_err("unknown api_key field must be rejected");
        assert!(err.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn updates_auto_check_defaults_on_and_parses_explicit_value() {
        assert!(AppConfig::default().updates.auto_check);

        // Existing config files without an [updates] table keep automatic checks on.
        let cfg = parse_config(SPEC_TOML).expect("spec toml should parse");
        assert!(cfg.updates.auto_check);

        let cfg = parse_config("[updates]\nauto_check = false\n").expect("updates table parses");
        assert!(!cfg.updates.auto_check);
        assert!(!cfg.updates.dismiss_move_to_applications);

        let cfg = parse_config("[updates]\ndismiss_move_to_applications = true\n")
            .expect("dismiss_move_to_applications parses");
        assert!(cfg.updates.auto_check);
        assert!(cfg.updates.dismiss_move_to_applications);

        let err = parse_config("[updates]\nendpoint = \"https://example.com\"\n")
            .expect_err("unknown updates fields must be rejected");
        assert!(err.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn onboarding_completed_defaults_off_and_parses_explicit_value() {
        assert!(!AppConfig::default().onboarding.completed);

        // Existing config files without an [onboarding] table still parse.
        let cfg = parse_config(SPEC_TOML).expect("spec toml should parse");
        assert!(!cfg.onboarding.completed);

        let cfg =
            parse_config("[onboarding]\ncompleted = true\n").expect("onboarding table parses");
        assert!(cfg.onboarding.completed);
        let round_tripped = parse_config(&serialize_config(&cfg).expect("serialize"))
            .expect("serialized onboarding table parses");
        assert!(round_tripped.onboarding.completed);

        let err = parse_config("[onboarding]\nstep = 2\n")
            .expect_err("unknown onboarding fields must be rejected");
        assert!(err.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn fresh_install_defaults_ai_off_no_cloud_fallback_and_auto_suggest_off() {
        let defaults = AppConfig::default();
        assert_eq!(defaults.classifier.active, "off");
        assert!(
            defaults.classifier.fallback.is_empty(),
            "fresh install must not configure any cloud fallback"
        );
        let active_badge =
            classifier_profile_privacy_badge(&defaults.classifier.profiles["off"]).unwrap();
        assert_eq!(active_badge.scope, PrivacyScope::OnThisMac);
        assert!(!active_badge.is_cloud);

        // Optional `jev` profile stays available for explicit opt-in with the user's own API key.
        let jev = &defaults.classifier.profiles["jev"];
        assert_eq!(jev.kind, ClassifierProfileKind::Jev);
        assert_eq!(jev.keychain_item.as_deref(), Some("hearth.jev"));

        // Drafting and cloud auto-suggest are OFF by default on fresh installs.
        assert_eq!(defaults.drafting.active, "off");
        assert!(defaults.drafting.fallback.is_empty());
        assert!(!defaults.drafting.auto_draft_on_reply);
        assert!(defaults.privacy.load_remote_images_by_default);

        // Empty config.toml produces the same AI-off-by-default settings.
        let empty_cfg = parse_config("").expect("empty config.toml parses");
        assert_eq!(empty_cfg.classifier.active, "off");
        assert!(empty_cfg.classifier.fallback.is_empty());
        assert_eq!(empty_cfg.drafting.active, "off");
        assert!(!empty_cfg.drafting.auto_draft_on_reply);
        assert!(empty_cfg.privacy.load_remote_images_by_default);

        // Existing saved TOML configs preserve saved cloud classifier, fallback, and auto-suggest values.
        let saved_existing_toml = r#"
[classifier]
active = "jev"
fallback = ["local"]
timeout_ms = 2000
min_confidence = 0.65

[classifier.profiles.jev]
kind = "jev"
model = "jev-latest"
keychain_item = "hearth.jev"

[classifier.profiles.local]
kind = "jev_compatible"
base_url = "http://127.0.0.1:11434"
model = "clef-flash"

[drafting]
active = "cloud"
fallback = []
auto_draft_on_reply = true

[drafting.profiles.cloud]
kind = "openai_compatible"
base_url = "https://api.openai.com/v1"
model = "gpt-4o-mini"
keychain_item = "hearth.openai"
"#;
        let preserved =
            parse_config(saved_existing_toml).expect("existing saved config must parse");
        assert_eq!(preserved.classifier.active, "jev");
        assert_eq!(preserved.classifier.fallback, vec!["local"]);
        assert_eq!(preserved.drafting.active, "cloud");
        assert!(preserved.drafting.auto_draft_on_reply);

        let spec_cfg = parse_config(SPEC_TOML).expect("spec toml should parse");
        assert_eq!(spec_cfg.classifier.active, "strix");
        assert_eq!(spec_cfg.classifier.fallback, vec!["jev"]);
        assert!(!spec_cfg.drafting.auto_draft_on_reply);
        assert!(spec_cfg.privacy.load_remote_images_by_default);

        // Explicit true/false values parse and round-trip cleanly.
        let explicit_toml = r#"
[drafting]
active = "off"
auto_draft_on_reply = true

[drafting.profiles.off]
kind = "off"

[privacy]
local_only_mode = false
ask_before_cloud_fallback = true
load_remote_images_by_default = false
"#;
        let parsed = parse_config(explicit_toml).expect("explicit values parse");
        assert!(parsed.drafting.auto_draft_on_reply);
        assert!(!parsed.privacy.load_remote_images_by_default);

        let round_tripped = parse_config(&serialize_config(&parsed).expect("serialize"))
            .expect("round-tripped config parses");
        assert!(round_tripped.drafting.auto_draft_on_reply);
        assert!(!round_tripped.privacy.load_remote_images_by_default);

        // JSON IPC payloads omitting fields use safe defaults (auto_draft_on_reply=false, load_remote_images_by_default=true).
        let legacy_draft_json: DraftingConfig = serde_json::from_str(
            r#"{"active":"off","fallback":[],"timeout_ms":8000,"ask_before_cloud_fallback":true,"profiles":{}}"#,
        )
        .expect("legacy DraftingConfig JSON parses");
        assert!(!legacy_draft_json.auto_draft_on_reply);

        let legacy_privacy_json: PrivacyConfig = serde_json::from_str(
            r#"{"local_only_mode":false,"ask_before_cloud_fallback":true}"#,
        )
        .expect("legacy PrivacyConfig JSON parses");
        assert!(legacy_privacy_json.load_remote_images_by_default);
    }

    #[test]
    fn round_trips_default_config_to_disk() {
        let dir = std::env::temp_dir().join(format!("hearth-cfg-test-{}", uuid::Uuid::new_v4()));
        let path = dir.join("config.toml");
        let cfg = AppConfig::default();
        save_config(&path, &cfg).expect("save config");
        let loaded = load_config(&path).expect("load config");
        assert_eq!(cfg, loaded);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fresh_default_config_has_no_private_lan_ip_or_lan_profile() {
        let missing_path = std::env::temp_dir()
            .join(format!("hearth-fresh-cfg-{}", uuid::Uuid::new_v4()))
            .join("config.toml");
        let configs = [
            AppConfig::default(),
            parse_config("").expect("empty config.toml parses"),
            load_or_default_config(&missing_path).expect("missing config.toml falls back to default"),
        ];

        for cfg in &configs {
            validate_config(cfg).expect("default config validates");
            assert_eq!(cfg.classifier.active, "off");
            assert!(cfg.classifier.fallback.is_empty());
            assert_eq!(cfg.drafting.active, "off");
            assert!(cfg.drafting.fallback.is_empty());
            assert!(
                !cfg.classifier.profiles.contains_key("strix"),
                "default config must not ship a hardcoded LAN profile"
            );

            for (id, profile) in &cfg.classifier.profiles {
                let badge = classifier_profile_privacy_badge(profile).expect("privacy badge");
                assert_ne!(
                    badge.scope,
                    PrivacyScope::OnYourNetwork,
                    "default classifier profile '{id}' must not target a private LAN host"
                );
                if let Some(url) = &profile.base_url {
                    let parsed = url::Url::parse(url).expect("valid url");
                    if let Some(host) = parsed.host_str() {
                        if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
                            assert!(
                                !ip.is_private(),
                                "default classifier profile '{id}' must not contain RFC 1918 IP {ip}"
                            );
                        }
                    }
                }
            }

            for (id, profile) in &cfg.drafting.profiles {
                let badge = draft_profile_privacy_badge(profile).expect("privacy badge");
                assert_ne!(
                    badge.scope,
                    PrivacyScope::OnYourNetwork,
                    "default drafting profile '{id}' must not target a private LAN host"
                );
            }
        }
    }

    #[test]
    fn existing_saved_custom_classifier_endpoint_survives_load_and_round_trip() {
        let saved_toml = r#"
[classifier]
active = "custom-lan"
fallback = ["strix", "local"]
timeout_ms = 2000
min_confidence = 0.7

[classifier.profiles.custom-lan]
kind = "jev_compatible"
base_url = "http://192.0.2.10:8081"
model = "clef-flash"

[classifier.profiles.strix]
kind = "jev_compatible"
base_url = "http://192.0.2.20:8081"
model = "clef-flash"

[classifier.profiles.local]
kind = "jev_compatible"
base_url = "http://127.0.0.1:11434"
model = "clef-flash"

[drafting]
active = "custom-lan"
fallback = []
timeout_ms = 8000

[drafting.profiles.custom-lan]
kind = "openai_compatible"
base_url = "http://192.0.2.10:8081/v1"
model = "qwen2.5:7b"
"#;
        let dir =
            std::env::temp_dir().join(format!("hearth-custom-cfg-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("config.toml");
        fs::write(&path, saved_toml).expect("write saved config.toml");

        let loaded = load_or_default_config(&path).expect("load existing saved config");
        assert_eq!(loaded.classifier.active, "custom-lan");
        assert_eq!(loaded.classifier.fallback, vec!["strix", "local"]);
        assert_eq!(
            loaded.classifier.profiles["custom-lan"].base_url.as_deref(),
            Some("http://192.0.2.10:8081")
        );
        assert_eq!(
            loaded.classifier.profiles["strix"].base_url.as_deref(),
            Some("http://192.0.2.20:8081")
        );
        assert_eq!(
            loaded.drafting.profiles["custom-lan"].base_url.as_deref(),
            Some("http://192.0.2.10:8081/v1")
        );

        save_config(&path, &loaded).expect("re-save loaded config");
        let reloaded = load_config(&path).expect("reload re-saved config");
        assert_eq!(reloaded, loaded);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn migrates_legacy_notification_categories_and_uses_simple_label_defaults() {
        let defaults = AppConfig::default();
        assert_eq!(defaults.notifications.categories, vec!["primary", "needs-reply"]);

        // Legacy v0.11.4 SPEC_TOML had ["important", "needs-reply"] -> migrates cleanly.
        let spec_cfg = parse_config(SPEC_TOML).expect("spec toml parses");
        assert_eq!(spec_cfg.notifications.categories, vec!["primary", "needs-reply"]);

        // Legacy newsletters -> promotions (deduped), important -> primary, Updates sub-labels & needs-reply preserved.
        let legacy_toml = r#"
[notifications]
enabled = true
categories = ["important", "needs-reply", "newsletters", "promotions", "cat-security", "receipts", "shipping", "notifications"]
"#;
        let migrated = parse_config(legacy_toml).expect("legacy notification categories parse");
        assert_eq!(
            migrated.notifications.categories,
            vec![
                "primary",
                "needs-reply",
                "promotions",
                "security",
                "receipts",
                "shipping",
                "notifications",
            ]
        );
    }

    #[test]
    fn sending_delay_defaults_to_10s_on_fresh_and_legacy_configs() {
        assert_eq!(SendingConfig::default().delay_seconds, 10);
        assert_eq!(AppConfig::default().sending.delay_seconds, 10);
        assert_eq!(ALLOWED_SEND_DELAY_SECONDS, &[0, 5, 10, 30, 60, 300]);

        // Empty TOML and legacy SPEC_TOML without a [sending] section both default to 10s.
        let empty = parse_config("").expect("empty config parses");
        assert_eq!(empty.sending.delay_seconds, 10);

        let legacy = parse_config(SPEC_TOML).expect("legacy config without [sending] parses");
        assert_eq!(legacy.sending.delay_seconds, 10);

        // Empty [sending] table also defaults to 10s.
        let empty_section = parse_config("[sending]\n").expect("empty [sending] section parses");
        assert_eq!(empty_section.sending.delay_seconds, 10);

        // Legacy JSON IPC payload without `sending` or with `sending: null` defaults to 10s.
        let legacy_json: AppConfig =
            serde_json::from_str("{}").expect("legacy empty JSON AppConfig parses");
        assert_eq!(legacy_json.sending.delay_seconds, 10);

        let null_json: AppConfig = serde_json::from_str(r#"{"sending":null}"#)
            .expect("JSON AppConfig with null sending parses");
        assert_eq!(null_json.sending.delay_seconds, 10);

        // Every allowed UI preset parses, validates, and round-trips through TOML.
        for &preset in ALLOWED_SEND_DELAY_SECONDS {
            let parsed = parse_config(&format!("[sending]\ndelay_seconds = {preset}\n"))
                .expect("preset delay_seconds parses");
            assert_eq!(parsed.sending.delay_seconds, preset);
            let serialized = serialize_config(&parsed).expect("serialize config");
            let reparsed = parse_config(&serialized).expect("reparse serialized config");
            assert_eq!(reparsed.sending.delay_seconds, preset);
        }

        // Unknown fields in [sending] are strictly rejected.
        let unknown_err = parse_config("[sending]\nauto_send = true\n")
            .expect_err("unknown field in [sending] must be rejected");
        assert!(unknown_err.to_string().contains("failed to parse config.toml"));

        // Values above MAX_SEND_DELAY_SECONDS fail validation.
        let over_max = parse_config("[sending]\ndelay_seconds = 301\n")
            .expect_err("delay_seconds > 300 must be rejected");
        assert!(over_max.to_string().contains("sending.delay_seconds"));

        // Send Later background helper & notice fields default safely on fresh/legacy configs.
        assert!(SendingConfig::default().background_send_helper_enabled);
        assert!(!SendingConfig::default().scheduled_send_notice_seen);
        assert!(empty.sending.background_send_helper_enabled);
        assert!(!empty.sending.scheduled_send_notice_seen);
        assert!(legacy.sending.background_send_helper_enabled);
        assert!(!legacy.sending.scheduled_send_notice_seen);
        assert!(empty_section.sending.background_send_helper_enabled);
        assert!(!empty_section.sending.scheduled_send_notice_seen);
        assert!(legacy_json.sending.background_send_helper_enabled);
        assert!(!legacy_json.sending.scheduled_send_notice_seen);

        // Legacy [sending] with only delay_seconds keeps new defaults.
        let legacy_sending_only = parse_config("[sending]\ndelay_seconds = 30\n")
            .expect("legacy [sending] with only delay_seconds parses");
        assert_eq!(legacy_sending_only.sending.delay_seconds, 30);
        assert!(legacy_sending_only.sending.background_send_helper_enabled);
        assert!(!legacy_sending_only.sending.scheduled_send_notice_seen);

        // Explicit values parse and round-trip cleanly through TOML and JSON.
        let explicit = parse_config(
            "[sending]\ndelay_seconds = 5\nbackground_send_helper_enabled = false\nscheduled_send_notice_seen = true\n",
        )
        .expect("explicit Send Later [sending] fields parse");
        assert_eq!(explicit.sending.delay_seconds, 5);
        assert!(!explicit.sending.background_send_helper_enabled);
        assert!(explicit.sending.scheduled_send_notice_seen);

        let serialized = serialize_config(&explicit).expect("serialize explicit sending config");
        let reparsed = parse_config(&serialized).expect("reparse explicit sending config");
        assert_eq!(reparsed.sending, explicit.sending);

        let json_roundtrip: SendingConfig = serde_json::from_str(
            &serde_json::to_string(&explicit.sending).expect("serialize SendingConfig JSON"),
        )
        .expect("deserialize SendingConfig JSON");
        assert_eq!(json_roundtrip, explicit.sending);
    }

    #[test]
    fn window_keep_running_in_tray_defaults_true_and_round_trips_false() {
        assert!(WindowConfig::default().keep_running_in_tray);
        assert!(AppConfig::default().window.keep_running_in_tray);

        // Empty config and legacy config.toml without [window] default to true.
        let empty = parse_config("").expect("empty config parses");
        assert!(empty.window.keep_running_in_tray);

        let legacy = parse_config(SPEC_TOML).expect("legacy config without [window] parses");
        assert!(legacy.window.keep_running_in_tray);

        // Empty [window] table also defaults to true.
        let empty_section = parse_config("[window]\n").expect("empty [window] section parses");
        assert!(empty_section.window.keep_running_in_tray);

        // Legacy JSON IPC payload omitting `window` or sending `window: null` defaults to true.
        let legacy_json: AppConfig =
            serde_json::from_str("{}").expect("legacy empty JSON AppConfig parses");
        assert!(legacy_json.window.keep_running_in_tray);

        let null_json: AppConfig = serde_json::from_str(r#"{"window":null}"#)
            .expect("JSON AppConfig with null window parses");
        assert!(null_json.window.keep_running_in_tray);

        // Explicit `false` parses and round-trips cleanly through TOML and JSON.
        let disabled = parse_config("[window]\nkeep_running_in_tray = false\n")
            .expect("explicit keep_running_in_tray = false parses");
        assert!(!disabled.window.keep_running_in_tray);

        let serialized = serialize_config(&disabled).expect("serialize config with window");
        assert!(serialized.contains("keep_running_in_tray = false"));
        let reparsed = parse_config(&serialized).expect("reparse serialized window config");
        assert!(!reparsed.window.keep_running_in_tray);

        let json_roundtrip: AppConfig = serde_json::from_str(
            &serde_json::to_string(&disabled).expect("serialize AppConfig JSON"),
        )
        .expect("deserialize AppConfig JSON");
        assert!(!json_roundtrip.window.keep_running_in_tray);

        // Unknown fields in [window] are strictly rejected.
        let unknown_err = parse_config("[window]\nstart_minimized = true\n")
            .expect_err("unknown field in [window] must be rejected");
        assert!(unknown_err.to_string().contains("failed to parse config.toml"));
    }

    #[test]
    fn windows_app_data_dir_resolves_appdata_with_home_unset_and_never_uses_cwd() {
        use std::ffi::OsString;

        let appdata = r"C:\Users\alice\AppData\Roaming";

        // HOME unset, APPDATA set -> %APPDATA%\Hearth Mail.
        let resolved = resolve_windows_app_data_dir_from_env(
            |key| match key {
                "APPDATA" => Some(OsString::from(appdata)),
                _ => None,
            },
            None,
        )
        .expect("Windows data dir should resolve from APPDATA when HOME is unset");
        assert_eq!(
            resolved,
            PathBuf::from(appdata).join(APP_SUPPORT_DIR_NAME)
        );
        let rendered = resolved.to_string_lossy();
        assert!(!rendered.contains("Library"));
        assert!(!rendered.contains("Application Support"));
        assert_eq!(
            resolved.join(CONFIG_FILE_NAME),
            PathBuf::from(appdata)
                .join(APP_SUPPORT_DIR_NAME)
                .join(CONFIG_FILE_NAME)
        );

        // HOME set to a Unix-style home must be ignored on Windows when APPDATA is present.
        let ignores_home = resolve_windows_app_data_dir_from_env(
            |key| match key {
                "HOME" => Some(OsString::from("/Users/alice")),
                "APPDATA" => Some(OsString::from(appdata)),
                _ => None,
            },
            Some(PathBuf::from(r"C:\Users\fallback\AppData\Roaming")),
        )
        .expect("APPDATA takes precedence over known folder and ignores HOME");
        assert_eq!(
            ignores_home,
            PathBuf::from(appdata).join(APP_SUPPORT_DIR_NAME)
        );

        // Blank/unset APPDATA falls back to Known Folder (dirs::config_dir()), never HOME.
        for blank in [None, Some(""), Some("   ")] {
            let from_known = resolve_windows_app_data_dir_from_env(
                |key| match key {
                    "HOME" => Some(OsString::from("/Users/alice")),
                    "APPDATA" => blank.map(OsString::from),
                    _ => None,
                },
                Some(PathBuf::from(appdata)),
            )
            .expect("should fall back to Known Folder when APPDATA is empty/unset");
            assert_eq!(
                from_known,
                PathBuf::from(appdata).join(APP_SUPPORT_DIR_NAME)
            );
        }

        // Neither APPDATA nor Known Folder available -> error (never '.' CWD, never HOME).
        let err = resolve_windows_app_data_dir_from_env(
            |key| match key {
                "HOME" => Some(OsString::from("/Users/alice")),
                _ => None,
            },
            None,
        )
        .expect_err("must fail cleanly instead of falling back to CWD or HOME");
        assert!(matches!(err, HearthError::Config(_)));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_app_data_dir_preserves_application_support_path() {
        let dir = app_data_dir().expect("macOS app_data_dir resolves");
        assert!(dir.ends_with(Path::new("Library/Application Support/Hearth Mail")));
        assert_eq!(
            default_config_path().expect("default_config_path resolves"),
            dir.join(CONFIG_FILE_NAME)
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_runtime_app_data_dir_resolves_to_hearth_mail() {
        let dir = app_data_dir().expect("Windows app_data_dir resolves");
        assert!(dir.ends_with(APP_SUPPORT_DIR_NAME));
        assert!(!dir.to_string_lossy().contains("Application Support"));
        assert_eq!(
            default_config_path().expect("default_config_path resolves"),
            dir.join(CONFIG_FILE_NAME)
        );
    }

    #[test]
    fn pane_layout_config_defaults_and_clamps_zoom() {
        let legacy: AppConfig = toml::from_str(
            r#"
[layout]
split_inbox = true
shortcut_map = "hearth"
density = "comfortable"
theme = "dark"
"#,
        )
        .expect("legacy config without pane_layout fields should parse");
        assert_eq!(legacy.layout.pane_layout, PaneLayoutMode::ThreePane);
        assert_eq!(
            legacy.layout.two_pane_email_zoom,
            DEFAULT_TWO_PANE_EMAIL_ZOOM
        );
        assert_eq!(
            legacy.layout.two_pane_after_triage,
            TwoPaneAfterTriage::NextThread
        );

        let custom: AppConfig = toml::from_str(
            r#"
[layout]
pane_layout = "two_pane"
two_pane_email_zoom = 130
two_pane_after_triage = "return_to_list"
"#,
        )
        .expect("two_pane layout config should parse");
        assert_eq!(custom.layout.pane_layout, PaneLayoutMode::TwoPane);
        assert_eq!(custom.layout.two_pane_email_zoom, 130);
        assert_eq!(
            custom.layout.two_pane_after_triage,
            TwoPaneAfterTriage::ReturnToList
        );

        let serialized = toml::to_string(&custom).expect("serialize custom layout");
        let roundtrip: AppConfig = toml::from_str(&serialized).expect("roundtrip custom layout");
        assert_eq!(roundtrip.layout.pane_layout, PaneLayoutMode::TwoPane);
        assert_eq!(roundtrip.layout.two_pane_email_zoom, 130);
        assert_eq!(
            roundtrip.layout.two_pane_after_triage,
            TwoPaneAfterTriage::ReturnToList
        );

        let clamped_low: AppConfig = toml::from_str(
            r#"
[layout]
two_pane_email_zoom = 60
"#,
        )
        .expect("out-of-range low zoom clamps");
        assert_eq!(
            clamped_low.layout.two_pane_email_zoom,
            MIN_TWO_PANE_EMAIL_ZOOM
        );

        let clamped_high: AppConfig = toml::from_str(
            r#"
[layout]
two_pane_email_zoom = 240
"#,
        )
        .expect("out-of-range high zoom clamps");
        assert_eq!(
            clamped_high.layout.two_pane_email_zoom,
            MAX_TWO_PANE_EMAIL_ZOOM
        );
    }
}
