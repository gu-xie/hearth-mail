export type MailProviderKind = "gmail" | "outlook" | "imap";

export type ImapPreset =
  | "gmail"
  | "google_workspace"
  | "icloud"
  | "fastmail"
  | "yahoo"
  | "other";

export type ImapTlsMode = "tls" | "starttls";

export interface ImapAccountConfig {
  account_id: string;
  preset: ImapPreset;
  imap_host: string;
  imap_port: number;
  imap_tls_mode: ImapTlsMode;
  smtp_host: string;
  smtp_port: number;
  smtp_tls_mode: ImapTlsMode;
  username: string;
  reconnect_required: boolean;
  reconnect_reason?: string | null;
  failed_auth_timestamps: string[];
  updated_at: string;
}

export interface ImapConnectionParams {
  preset: ImapPreset;
  email: string;
  username?: string | null;
  display_name?: string | null;
  app_password: string;
  imap_host?: string | null;
  imap_port?: number | null;
  imap_tls_mode?: ImapTlsMode | null;
  smtp_host?: string | null;
  smtp_port?: number | null;
  smtp_tls_mode?: ImapTlsMode | null;
}

export type ImapTestStep =
  | "imap_connect"
  | "imap_auth"
  | "imap_folders"
  | "smtp_connect"
  | "smtp_auth";

export interface ImapTestStepResult {
  step: ImapTestStep;
  ok: boolean;
  latency_ms: number;
  error?: string | null;
}

export interface ImapDiscoveredFolders {
  inbox: string;
  sent?: string | null;
  trash?: string | null;
  junk?: string | null;
  all_mail?: string | null;
  drafts?: string | null;
  folder_count: number;
}

export interface ImapConnectionTestResult {
  ok: boolean;
  steps: ImapTestStepResult[];
  failed_step?: ImapTestStep | null;
  error?: string | null;
  is_google_auth_failure: boolean;
  is_auth_failure: boolean;
  supports_idle: boolean;
  is_gmail_ext: boolean;
  resolved_imap_host: string;
  resolved_imap_port: number;
  resolved_imap_tls_mode: ImapTlsMode;
  resolved_smtp_host: string;
  resolved_smtp_port: number;
  resolved_smtp_tls_mode: ImapTlsMode;
  folders?: ImapDiscoveredFolders | null;
}

export interface ConnectImapAccountResult {
  account: Account;
  imap_config: ImapAccountConfig;
  test_result: ImapConnectionTestResult;
}

export interface ReconnectImapAccountRequest {
  account_id: string;
  app_password: string;
}

export interface ReconnectImapAccountResult {
  ok: boolean;
  account: Account;
  imap_config: ImapAccountConfig;
  test_result: ImapConnectionTestResult;
}

export interface SwitchAccountToAppPasswordRequest {
  account_id: string;
  app_password: string;
  preset?: ImapPreset | null;
}

export interface SwitchAccountToAppPasswordResult {
  ok: boolean;
  account: Account;
  imap_config?: ImapAccountConfig | null;
  test_result: ImapConnectionTestResult;
}

export interface EmailAddress {
  name?: string | null;
  email: string;
}

export type SyncErrorKind =
  | "rate_limited"
  | "auth_dead_token"
  | "timeout"
  | "network"
  | "service_unavailable"
  | "other";

export type ProviderErrorKind = SyncErrorKind;

export type SyncActionReason = "auth_reconnect_required" | "retry_exhausted";

export type AccountSyncHealthState =
  | "idle"
  | "syncing"
  | "retrying"
  | "needs_action";

export type SyncTriggerReason =
  | "online"
  | "focus"
  | "visible"
  | "token_refreshed";

export interface AccountSyncHealth {
  account_id: string;
  provider: MailProviderKind;
  state: AccountSyncHealthState;
  needs_user_action: boolean;
  action_reason?: SyncActionReason | null;
  error_kind?: ProviderErrorKind | null;
  error?: string | null;
  first_failed_at?: string | null;
  next_retry_at?: string | null;
  consecutive_failures: number;
  pending_ops_count: number;
  updated_at: string;
}

export interface Account {
  id: string;
  provider: MailProviderKind;
  email: string;
  display_name?: string | null;
  avatar_url?: string | null;
  sync_cursor?: string | null;
  last_sync_at?: string | null;
  reconnect_required?: boolean;
  reconnect_reason?: string | null;
  space_id?: string | null;
  created_at: string;
  updated_at: string;
}

export const SPACE_COLOR_PRESETS = [
  "cobalt",
  "emerald",
  "amber",
  "rose",
  "violet",
  "teal",
] as const;

export type SpaceColorPreset = (typeof SPACE_COLOR_PRESETS)[number];

export interface Space {
  id: string;
  name: string;
  color_preset: SpaceColorPreset;
  sort_order: number;
  created_at: string;
  account_ids: string[];
}

export interface CreateSpaceRequest {
  name: string;
  color_preset: SpaceColorPreset;
  account_ids?: string[];
}

export interface UpdateSpaceRequest {
  id: string;
  name: string;
  color_preset: SpaceColorPreset;
  account_ids?: string[];
}

export type LabelKind = "system" | "user" | "category";

export interface Label {
  id: string;
  account_id: string;
  provider_label_id: string;
  name: string;
  kind: LabelKind;
  color?: string | null;
  created_at: string;
}

export type CategoryKind = "tab" | "view" | "sub_label" | "system" | "legacy";

export interface Category {
  id: string;
  slug: string;
  name: string;
  description?: string | null;
  sort_order: number;
  is_system: boolean;
  is_hidden?: boolean;
  parent_slug?: string | null;
  kind?: CategoryKind;
  color?: string | null;
  icon?: string | null;
}

export type AccountTabSource = "gmail" | "hearth";

export interface AccountTabSourceInfo {
  account_id: string;
  tab_source: AccountTabSource;
}

export type ClassificationSource =
  | "gmail_category"
  | "bulk_guard"
  | "manual"
  | "sender_rule"
  | "rule"
  | "model"
  | "gmail_spam"
  | "fallback"
  | "replied";

export type SenderRuleSource = "correction";

export interface SenderRule {
  id: string;
  account_id?: string | null;
  sender_key: string;
  subject_pattern?: string | null;
  category_id: string;
  source: SenderRuleSource;
  hit_count: number;
  last_used_at?: number | null;
  created_at: number;
}

export interface UpsertSenderRuleRequest {
  account_id?: string | null;
  sender_key: string;
  subject_pattern?: string | null;
  category_id: string;
  source: SenderRuleSource;
}

export interface SenderBundlePref {
  sender_key: string;
  display_name?: string | null;
  enabled: boolean;
  updated_at: number;
}

export interface ThreadDecisionSignals {
  urgency_score?: number | null;
  urgency_confidence?: number | null;
  phishing_risk?: number | null;
  has_deadline?: boolean;
  smart_rule_ids?: string[];
}

export interface SmartRule {
  id: string;
  account_id?: string | null;
  name: string;
  description: string;
  color: string;
  enabled: boolean;
  min_confidence: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CreateSmartRuleRequest {
  account_id?: string | null;
  name: string;
  description: string;
  color?: string | null;
  enabled?: boolean | null;
  min_confidence?: number | null;
}

export interface UpdateSmartRuleRequest {
  id: string;
  name?: string | null;
  description?: string | null;
  color?: string | null;
  enabled?: boolean | null;
  min_confidence?: number | null;
  sort_order?: number | null;
}

export interface SemanticSearchRerankRequest {
  query: string;
  account_id?: string | null;
  space_id?: string | null;
  folder?: string | null;
  limit?: number | null;
  profile_id?: string | null;
}

export interface SemanticSearchRerankItem {
  thread_id: string;
  score: number;
  confidence: number;
  thread?: Thread | null;
}

export interface SemanticSearchRerankResult {
  provider_id: string;
  model: string;
  latency_ms: number;
  leaves_device: boolean;
  input_tokens?: number | null;
  ranked: SemanticSearchRerankItem[];
}

export interface Thread {
  id: string;
  account_id: string;
  provider_thread_id: string;
  subject: string;
  snippet: string;
  participants: EmailAddress[];
  category_id?: string | null;
  classification_source?: ClassificationSource | string | null;
  sub_category_id?: string | null;
  sub_classification_source?: ClassificationSource | string | null;
  needs_reply?: boolean;
  needs_reply_source?: ClassificationSource | string | null;
  is_unread: boolean;
  is_starred: boolean;
  is_archived: boolean;
  is_trashed: boolean;
  snoozed_until?: string | null;
  last_message_at: string;
  message_count: number;
  label_ids: string[];
  ai_confidence?: number | null;
  ai_provider_id?: string | null;
  decision_signals?: ThreadDecisionSignals | null;
  created_at: string;
  updated_at: string;
}

export interface Message {
  id: string;
  thread_id: string;
  account_id: string;
  provider_message_id: string;
  from_addr: EmailAddress;
  to_addrs: EmailAddress[];
  cc_addrs: EmailAddress[];
  bcc_addrs: EmailAddress[];
  subject: string;
  snippet: string;
  body_text?: string | null;
  body_html?: string | null;
  sent_at: string;
  is_unread: boolean;
  is_draft: boolean;
  has_attachments: boolean;
  headers_json?: Record<string, unknown> | null;
  label_ids: string[];
  created_at: string;
}

/**
 * Non-sending mutations permitted in `op_queue`.
 * HARD RULE #1: Email sending must never be represented as a queued operation.
 */
export const ALLOWED_OP_KINDS = [
  "archive",
  "unarchive",
  "mark_read",
  "mark_unread",
  "star",
  "unstar",
  "trash",
  "untrash",
  "mark_spam",
  "unmark_spam",
  "apply_label",
  "remove_label",
  "move_category",
  "set_needs_reply",
  "snooze",
  "unsnooze",
] as const;

export type OpKind = (typeof ALLOWED_OP_KINDS)[number];

export type OpStatus =
  | "pending"
  | "in_flight"
  | "succeeded"
  | "failed"
  | "undone";

export interface Operation {
  id: string;
  account_id: string;
  thread_id: string;
  message_id?: string | null;
  kind: OpKind;
  payload_json?: Record<string, unknown> | null;
  status: OpStatus;
  attempts: number;
  max_attempts: number;
  last_error?: string | null;
  undo_of_op_id?: string | null;
  available_at: string;
  created_at: string;
  updated_at: string;
}

export interface OpQueueItem {
  op_id: string;
  account_id: string;
  thread_id: string;
  kind: OpKind;
  status: OpStatus;
  attempts: number;
  error?: string | null;
  error_kind?: SyncErrorKind | null;
  retry_after_secs?: number | null;
  available_at: string;
  updated_at: string;
}

export interface SendMessageRequest {
  account_id: string;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  body_text: string;
  body_html?: string | null;
  in_reply_to_message_id?: string | null;
  thread_id?: string | null;
  attachment_ids?: string[];
  /** Optional linked Gmail draft ID to delete on confirmed send (Phase 4). */
  gmail_draft_id?: string | null;
  /** HARD RULE #1: Must be true only when user explicitly clicks Send. */
  user_confirmed_send: true;
}

export interface SendResult {
  provider_message_id: string;
  provider_thread_id: string;
  sent_at: string;
}

/** Result of the lightweight `check_account_connection` probe (one Gmail profile request). */
export interface AccountConnectionCheck {
  account_id: string;
  email: string | null;
  latency_ms: number;
  error_kind?: SyncErrorKind | null;
  retry_after_secs?: number | null;
  reconnect_required?: boolean;
}

/** Result of disconnecting an account (`remove_account`): token revocation + local cleanup. */
export interface DisconnectAccountResult {
  account_id: string;
  revoked: boolean;
  revoke_error?: string | null;
}

export interface SyncResult {
  account_id: string;
  new_sync_cursor?: string | null;
  threads_upserted: number;
  messages_upserted: number;
  synced_at: string;
}

export interface FetchedThread {
  thread: Thread;
  messages: Message[];
  labels: Label[];
}

export type DecisionTaskKind = "choice" | "score" | "yes_no";

export interface DecisionRequest {
  request_id: string;
  task: DecisionTaskKind;
  question: string;
  input_text: string;
  labels: string[];
  context?: Record<string, unknown> | null;
}

export interface LabelScore {
  label: string;
  probability: number;
}

export interface DecisionResponse {
  request_id: string;
  provider_id: string;
  model: string;
  label?: string | null;
  confidence: number;
  scores: LabelScore[];
  raw_score?: number | null;
  latency_ms: number;
  leaves_device: boolean;
}

export type HealthStatus =
  | "healthy"
  | "degraded"
  | "unavailable"
  | "disabled";

export interface ProviderHealth {
  provider_id: string;
  status: HealthStatus;
  latency_ms?: number | null;
  message?: string | null;
  checked_at: string;
}

export type DraftTone = "concise" | "warm" | "formal" | "direct";

export type DraftReplyMode = "reply" | "reply_all" | "forward" | "compose";

export type DraftSuggestionKind =
  | "manual"
  | "initial_ghost"
  | "continuation_ghost";

export interface DraftRequest {
  request_id: string;
  account_id: string;
  thread_id?: string | null;
  prompt: string;
  thread_context?: string | null;
  tone?: DraftTone | null;
  /** Outgoing compose action (`reply` | `reply_all` | `forward` | `compose`); defaults to `reply`. */
  reply_mode?: DraftReplyMode | null;
  /** Exact outgoing `To` recipients for context-aware greetings and pronouns. */
  to?: string[] | null;
  /** Exact outgoing `Cc` recipients for group-aware replies. */
  cc?: string[] | null;
  /** Draft subject line (especially useful for forwards or edited subjects). */
  subject?: string | null;
  /** User's own account identity (`Name <email>` or `email`) for first-person voice. */
  self_address?: string | null;
  /** Thread category name or slug (e.g., `Important`, `Needs Reply`, `Newsletters`) for category-aware drafting. */
  category?: string | null;
  /** Differentiates manual drafts, initial reply ghost suggestions, and inline continuations. */
  suggestion_kind?: DraftSuggestionKind | null;
  /** Current editable text immediately preceding the cursor for inline continuations. */
  typed_prefix?: string | null;
}

export interface DraftResponse {
  request_id: string;
  provider_id: string;
  model: string;
  subject_suggestion?: string | null;
  body_text: string;
  latency_ms: number;
  leaves_device: boolean;
}

export interface QuickReplySuggestion {
  label: string;
  body: string;
}

export interface ThreadSummaryResponse {
  thread_id: string;
  summary: string;
  key_points: string[];
  action_items: string[];
  quick_replies: QuickReplySuggestion[];
  provider_id: string;
  model: string;
  latency_ms: number;
  leaves_device: boolean;
  privacy_badge: PrivacyBadge;
  cached: boolean;
}

export type NetworkLogPurpose =
  | "mail_sync"
  | "mail_mutation"
  | "mail_send"
  | "oauth"
  | "classify"
  | "draft"
  | "external_approved"
  | "calendar_sync"
  | "calendar_mutation";

export interface NetworkLogEntry {
  id: string;
  purpose: NetworkLogPurpose;
  provider_id: string;
  method: string;
  host: string;
  path: string;
  status_code?: number | null;
  bytes_sent: number;
  bytes_received: number;
  duration_ms: number;
  user_approved: boolean;
  error?: string | null;
  throttled?: boolean;
  retry_attempt?: number | null;
  repair_count?: number | null;
  created_at: string;
}

export type PrivacyScope =
  | "on_this_mac"
  | "on_your_network"
  | "external_host";

export interface PrivacyBadge {
  scope: PrivacyScope;
  host: string;
  label: string;
  leaves_device: boolean;
  is_cloud: boolean;
}

export type ClassifierProfileKind =
  | "jev"
  | "jev_compatible"
  | "gemini_decision"
  | "openai_decision"
  | "logprob"
  | "off";

export interface ClassifierProfile {
  kind: ClassifierProfileKind;
  base_url?: string | null;
  model?: string | null;
  keychain_item?: string | null;
}

export interface ClassifierCompareConfig {
  enabled: boolean;
  primary: string;
  secondary: string;
}

export interface ClassifierConfig {
  active: string;
  fallback: string[];
  timeout_ms: number;
  min_confidence: number;
  ask_before_cloud_fallback: boolean;
  compare?: ClassifierCompareConfig | null;
  profiles: Record<string, ClassifierProfile>;
}

export type DraftProfileKind =
  | "openai_compatible"
  | "openai"
  | "gemini"
  | "anthropic"
  | "off";

export interface FetchAiProviderModelsRequest {
  role: "classifier" | "drafting";
  kind: string;
  base_url?: string | null;
  keychain_item?: string | null;
  api_key?: string | null;
}

export interface FetchAiProviderModelsResult {
  ok: boolean;
  models: string[];
  latency_ms: number | null;
  message: string;
}

export interface DraftProfile {
  kind: DraftProfileKind;
  base_url?: string | null;
  model?: string | null;
  keychain_item?: string | null;
}

export interface DraftingConfig {
  active: string;
  fallback: string[];
  timeout_ms: number;
  ask_before_cloud_fallback: boolean;
  /** Automatically run AI drafting when opening Reply, Reply All, or Forward to preview a ghost completion. */
  auto_draft_on_reply: boolean;
  profiles: Record<string, DraftProfile>;
}

export interface QuietHoursConfig {
  enabled: boolean;
  start: string;
  end: string;
}

export interface NotificationsConfig {
  enabled: boolean;
  accounts: string[];
  categories: string[];
  /** Deliver native alerts with a 1-click Copy button for detected sign-in / verification codes (default true). */
  verification_codes?: boolean;
  quiet_hours: QuietHoursConfig;
}

export type LayoutDensity = "compact" | "comfortable" | "spacious";
export type ColorPalette = "indigo" | "hearth" | "pine";
export type ThemeMode = "system" | "light" | "dark";
export type DarkEmailMode = "always" | "needed" | "off";
export type DarkEmailSenderPref = "original" | "dark";
export type GlassFrost = "crystal" | "frosted" | "solid";
export type PaneStyle = "seamless" | "framed";
export type AccentHarmony =
  | "auto"
  | "neutral"
  | "pine"
  | "terracotta"
  | "slate"
  | "amber"
  | "lavender"
  | "rose";
export type EmailPaper =
  | "auto"
  | "white"
  | "newsprint"
  | "slate"
  | "match"
  | "frosted";
export type ReadingFont = "sans" | "serif" | "mono";
export type ReadingSpacing = "compact" | "cozy" | "book";
export type ReadingMeasure = "narrow" | "comfortable" | "wide";

export interface AppearanceConfig {
  preset?: string;
  frost?: GlassFrost;
  blur?: number;
  scrim?: number;
  accent?: AccentHarmony;
  pane_style?: PaneStyle;
  solar_drift?: boolean;
  daily_rotation?: boolean;
  ambient_motion?: boolean;
  inbox_zero_reveal?: boolean;
  email_paper?: EmailPaper;
  reading_font?: ReadingFont;
  reading_spacing?: ReadingSpacing;
  reading_measure?: ReadingMeasure;
  paper_grain?: boolean;
  focus_desk?: boolean;
  custom_accent_hue?: number | null;
}

export type PaneLayoutMode = "three_pane" | "two_pane";
export type TwoPaneAfterTriage = "next_thread" | "return_to_list";

export interface LayoutConfig {
  split_inbox: boolean;
  shortcut_map: string;
  density: LayoutDensity;
  theme: ThemeMode;
  palette?: ColorPalette;
  dark_email_mode?: DarkEmailMode;
  dark_email_dim_images?: boolean;
  dark_email_sender_prefs?: Record<string, DarkEmailSenderPref>;
  appearance?: AppearanceConfig;
  pane_layout?: PaneLayoutMode;
  two_pane_email_zoom?: number;
  two_pane_after_triage?: TwoPaneAfterTriage;
}

export interface PrivacyConfig {
  local_only_mode: boolean;
  ask_before_cloud_fallback: boolean;
  /** Show remote images in HTML emails by default without a per-message prompt. */
  load_remote_images_by_default: boolean;
}

export interface UpdatesConfig {
  /** Check the approved GitHub Releases endpoint in the background (default on). */
  auto_check: boolean;
  /** Set once the user declines moving Hearth Mail to `/Applications`. */
  dismiss_move_to_applications?: boolean;
}

export interface OnboardingConfig {
  /** Set once the first-run wizard is finished or skipped (`[onboarding] completed`). */
  completed: boolean;
}

export interface SendingConfig {
  /** Delay in seconds before sending queued mail (0 = Off, 5, 10, 30, 60, 300). Default: 10. */
  delay_seconds: number;
  /** Whether the OS background helper sends scheduled messages while Hearth is closed. Default: true. */
  background_send_helper_enabled?: boolean;
  /** Set once the user has seen the one-time background-sending notice on their first scheduled send. Default: false. */
  scheduled_send_notice_seen?: boolean;
}

export interface WindowConfig {
  /** Windows only: closing the main window hides Hearth Mail to the system tray instead of quitting. Default: true. */
  keep_running_in_tray: boolean;
}

export type CalendarDefaultView = "week" | "3day" | "day" | "month" | "agenda";

export type CalendarWeekStart = "monday" | "sunday";

export type CalDavPreset = "icloud" | "fastmail" | "nextcloud" | "custom";

export interface CalDavAccountConfig {
  id: string;
  preset: CalDavPreset;
  display_name: string;
  server_url: string;
  username: string;
  /** OS Keychain / Windows Credential Manager item name (never a password). */
  keychain_item: string;
  enabled: boolean;
  last_synced_at?: string | null;
  last_error?: string | null;
  /** True when new Google Calendar OAuth connections are enabled in this build. */
  can_connect?: boolean;
}

export interface CalendarConfig {
  default_view: CalendarDefaultView;
  week_starts_on: CalendarWeekStart;
  work_day_start_hour: number;
  work_day_end_hour: number;
  secondary_timezones: string[];
  default_calendar_id?: string | null;
  caldav_accounts: CalDavAccountConfig[];
}

export interface AppConfig {
  classifier: ClassifierConfig;
  drafting: DraftingConfig;
  notifications: NotificationsConfig;
  layout: LayoutConfig;
  privacy: PrivacyConfig;
  updates: UpdatesConfig;
  onboarding: OnboardingConfig;
  sending?: SendingConfig;
  window?: WindowConfig;
  calendar?: CalendarConfig;
}

export type UpdateCheckStatus =
  | "idle"
  | "up_to_date"
  | "available"
  | "disabled"
  | "error";

export interface UpdateCheckResult {
  status: UpdateCheckStatus;
  current_version: string;
  available_version?: string | null;
  notes?: string | null;
  pub_date?: string | null;
  checked_at?: string | null;
  error?: string | null;
}

export interface ReleaseNoteEntry {
  version: string;
  tag_name: string;
  name?: string | null;
  published_at?: string | null;
  body: string;
  html_url: string;
}

export type ReleaseNotesSource =
  | "github_api"
  | "latest_manifest"
  | "fallback_link"
  | "local_only";

export interface ReleaseNotesResult {
  entries: ReleaseNoteEntry[];
  source: ReleaseNotesSource;
  release_url: string;
  skipped_earlier_versions: boolean;
  rate_limited: boolean;
  error?: string | null;
}

export interface WhatsNewState {
  current_version: string;
  last_seen_version?: string | null;
}

export type InstallLocationKind =
  | "applications"
  | "user_applications"
  | "app_translocation"
  | "disk_image_volume"
  | "outside_applications"
  | "development";

export interface InstallLocationStatus {
  kind: InstallLocationKind;
  current_path: string | null;
  target_path: string;
  should_offer_move: boolean;
  read_only_location: boolean;
}

export type AiServerKind =
  | "ollama"
  | "lm_studio"
  | "llama_cpp"
  | "vllm"
  | "openai_compatible";

/** An AI server found by `discover_ai_servers` (user-initiated, this Mac or one LAN host). */
export interface DiscoveredAiServer {
  /** `http://host:port`, no path. */
  base_url: string;
  kind: AiServerKind;
  label: string;
  models: string[];
  latency_ms: number;
  badge: PrivacyBadge;
  /** `base_url` for a `jev_compatible` classifier profile (OpenAI chat format). */
  classifier_url: string;
  /** `base_url` for an `openai_compatible` drafting profile. */
  drafting_url: string;
}

export interface AiDiscoveryResult {
  host: string;
  badge: PrivacyBadge;
  /** `host:port` pairs that were tried. */
  probed: string[];
  servers: DiscoveredAiServer[];
}

export type TokenHealth =
  | "valid"
  | "refreshable"
  | "expired"
  | "missing"
  | "reconnect_required"
  | "demo"
  | "unsupported";

export type SyncHealth = "never" | "recent" | "stale";

export interface AccountHealth {
  account_id: string;
  email: string;
  provider: MailProviderKind;
  token: TokenHealth;
  token_expires_at?: string | null;
  sync: SyncHealth;
  last_sync_at?: string | null;
  /** Saved without a real mailbox address (legacy "Gmail account" placeholder). */
  address_unknown: boolean;
  needs_attention: boolean;
  detail: string;
  imap_preset?: ImapPreset | null;
  imap_host?: string | null;
  smtp_host?: string | null;
  reconnect_required: boolean;
  reconnect_reason?: string | null;
  tab_source?: AccountTabSource;
  needs_user_action?: boolean;
  action_reason?: SyncActionReason | null;
  first_failed_at?: string | null;
  pending_ops_count?: number;
}

export interface AiEndpointHealth {
  domain: "classification" | "drafting";
  profile_id: string;
  kind: string;
  base_url?: string | null;
  model?: string | null;
  badge?: PrivacyBadge | null;
  off: boolean;
  blocked_by_local_only: boolean;
  keychain_item?: string | null;
  has_secret?: boolean | null;
  needs_attention: boolean;
  detail: string;
}

/** Offline snapshot for the Accounts & Connections health bar (`get_connections_health`). */
export interface ConnectionsHealth {
  accounts: AccountHealth[];
  gmail_client: GmailOAuthClientStatus;
  classifier?: AiEndpointHealth | null;
  drafting?: AiEndpointHealth | null;
  demo_mode: boolean;
  checked_at: string;
}

/** Non-secret availability summary for Hearth Mail's official Google OAuth integration. */
export interface GmailOAuthClientStatus {
  /** True only when an official Hearth Google OAuth client was embedded at build time. */
  hearth_oauth_available: boolean;
  /** True when new Google Calendar OAuth connections are enabled in this build. */
  google_calendar_oauth_enabled?: boolean;
}

export interface OAuthLoginStart {
  provider: MailProviderKind;
  authorize_url: string;
  loopback_redirect_uri: string;
  state: string;
}

export interface ListThreadsRequest {
  account_id?: string | null;
  space_id?: string | null;
  category_id?: string | null;
  sub_category_id?: string | null;
  needs_reply?: boolean | null;
  smart_rule_id?: string | null;
  min_urgency?: number | null;
  folder?:
    | "inbox"
    | "snoozed"
    | "sent"
    | "archived"
    | "starred"
    | "all"
    | "all_mail"
    | "spam"
    | null;
  limit?: number | null;
  before?: [string, string] | null;
  text?: string | null;
  sender?: string | null;
  recipient?: string | null;
  subject?: string | null;
  is_unread?: boolean | null;
  is_starred?: boolean | null;
  after?: string | null;
  before_date?: string | null;
  has_attachments?: boolean | null;
}

export type UnsubscribeKind = "one_click_https" | "https_link" | "mailto";

export interface UnsubscribeMailto {
  to: string;
  subject?: string | null;
  body?: string | null;
}

export interface UnsubscribeInfo {
  kind: UnsubscribeKind;
  https_url?: string | null;
  host?: string | null;
  mailto?: UnsubscribeMailto | null;
}

export type UnsubscribeOutcomeStatus =
  | "unsubscribed"
  | "opened_browser"
  | "compose_mailto";

export interface UnsubscribeResult {
  status: UnsubscribeOutcomeStatus;
  kind: UnsubscribeKind;
  host?: string | null;
  mailto?: UnsubscribeMailto | null;
  http_status?: number | null;
}

export interface EnqueueOpRequest {
  account_id: string;
  thread_id: string;
  message_id?: string | null;
  kind: OpKind;
  payload_json?: Record<string, unknown> | null;
}

export interface ClassifyThreadRequest {
  thread_id: string;
  subject: string;
  body_excerpt: string;
  labels: string[];
  profile_id?: string | null;
}

export interface ClassifyBacklogRequest {
  account_id?: string | null;
  limit?: number | null;
  reclassify_all?: boolean | null;
  profile_id?: string | null;
  /** Optional explicit thread IDs to prioritize/filter (used for viewport auto-classify batches). */
  thread_ids?: string[] | null;
}

export interface ClassifyBacklogResult {
  active_profile: string;
  total_candidates: number;
  classified: number;
  categorized: number;
  left_in_other: number;
  failed: number;
  last_error?: string | null;
}

export interface AttachmentInfo {
  part_id: string;
  filename: string;
  size?: number | null;
  mime_type?: string | null;
  content_id?: string | null;
}

export type AttachmentDownloadPhase =
  | "preparing"
  | "choose_location"
  | "downloading"
  | "saving"
  | "saved";

export type AttachmentSaveResult = "saved" | "cancelled";

export type AttachmentPreviewMode = "inline" | "native_quick_look";

export type AttachmentInlineKind = "image" | "pdf" | "text";

export interface AttachmentPreviewResult {
  mode: AttachmentPreviewMode;
  inline_kind?: AttachmentInlineKind | null;
  filename: string;
  mime_type: string;
  size_bytes: number;
  data_base64?: string | null;
  text_content?: string | null;
}

export type SendIntentStatus = "pending" | "sent" | "failed" | "unknown";

export interface SendIntentRecord {
  idempotency_key: string;
  account_id: string;
  thread_id?: string | null;
  to_json: string;
  cc_json: string;
  subject: string;
  body_hash: string;
  status: SendIntentStatus;
  provider_message_id?: string | null;
  error_message?: string | null;
  created_at: string;
  updated_at: string;
}

export interface SendIntentCheckResult {
  idempotency_key: string;
  status: SendIntentStatus;
  found_in_sent: boolean;
  provider_message_id?: string | null;
  error_message?: string | null;
}

export type SendQueueKind = "new" | "reply" | "forward";

export type OutboxItemStatus =
  | "queued"
  | "sending"
  | "failed"
  | "unknown"
  | "missed";

export type OutboxStatusDetail = "waiting_connection" | "waiting_quota";

export interface QueuedSendRequest extends SendMessageRequest {
  idempotency_key?: string | null;
  draft_id?: string | null;
  kind?: SendQueueKind | null;
  /** True for Send Later scheduled sends; false or omitted for undo-window sends. */
  scheduled?: boolean;
  /** RFC 3339 UTC timestamp when a scheduled send should be dispatched. */
  send_at?: string | null;
}

/** Alias matching Rust `QueueSendRequest` wire struct naming. */
export type QueueSendRequest = QueuedSendRequest;

export interface QueueSendResult {
  id?: string | null;
  idempotency_key: string;
  status: "queued" | "sent";
  delay_seconds: number;
  send_at?: string | null;
  send_result?: SendResult | null;
  scheduled?: boolean;
}

export interface OutboxItem {
  id: string;
  idempotency_key: string;
  account_id: string;
  draft_id?: string | null;
  kind: SendQueueKind;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  thread_id?: string | null;
  in_reply_to_message_id?: string | null;
  status: OutboxItemStatus;
  status_detail?: OutboxStatusDetail | string | null;
  send_at: string;
  scheduled?: boolean;
  missed_at?: string | null;
  body_text?: string | null;
  body_html?: string | null;
  attachments?: DraftAttachmentItem[];
  attempts: number;
  last_error?: string | null;
  error_code?: string | null;
  attachment_count?: number;
  inline_image_count?: number;
  created_at: string;
  updated_at: string;
}

export interface UndoQueuedSendResult {
  id: string;
  account_id: string;
  draft_id?: string | null;
  kind: SendQueueKind;
  request: SendMessageRequest;
  attachments?: DraftAttachmentItem[];
  last_error?: string | null;
  scheduled?: boolean;
  send_at?: string | null;
}

export type BackgroundSendHelperPlatform = "macos" | "windows" | "other";

export type BackgroundSendHelperState =
  | "registered"
  | "disabled_by_user"
  | "disabled_in_os"
  | "unsupported"
  | "error";

export interface BackgroundSendHelperStatus {
  platform: BackgroundSendHelperPlatform;
  enabled: boolean;
  state: BackgroundSendHelperState;
  registered: boolean;
  os_disabled: boolean;
  detail?: string | null;
}

export interface SendQueuedNowResult {
  id: string;
  idempotency_key: string;
  status: "sent" | "failed" | "unknown" | "queued";
  send_result?: SendResult | null;
  error?: string | null;
}

export interface SendAllQueuedResult {
  attempted: number;
  sent: number;
  failed: number;
  unknown: number;
  requeued: number;
}

export type QuitWithQueuedChoice = "send_now" | "keep_queued" | "cancel";

export interface ConfirmQuitResult {
  choice: QuitWithQueuedChoice;
  exiting: boolean;
  send_summary?: SendAllQueuedResult | null;
}

export type ContactSource = "mail" | "contacts" | "people" | "carddav";

export type ContactMatchTier = "prefix" | "substring";

export interface ContactSuggestion {
  email: string;
  display_name?: string | null;
  primary_account_id: string;
  primary_account_email?: string | null;
  score: number;
  match_tier: ContactMatchTier;
  source: ContactSource;
  last_sent_to_at?: number | null;
  last_seen_at?: number | null;
}

export interface ContactSearchRequest {
  query: string;
  from_account_id: string;
  space_account_ids?: string[];
  self_aliases?: string[];
  limit?: number | null;
  now_ts?: number | null;
}

export interface ForgottenContact {
  email: string;
  display_name?: string | null;
  account_ids: string[];
  last_seen_at?: number | null;
}

export interface ContactIndexState {
  account_id: string;
  last_indexed_rowid: number;
  backfill_complete: boolean;
  indexed_message_count: number;
  updated_at: number;
}

export type MacOsContactsPermission =
  | "not_determined"
  | "authorized"
  | "denied"
  | "restricted"
  | "unsupported";

export interface MacOsContactsSourceStatus {
  /** True on macOS (false on other platforms). */
  supported: boolean;
  /** Off by default; persisted locally in SQLite app_metadata. */
  enabled: boolean;
  permission: MacOsContactsPermission;
  /** Number of distinct contact addresses currently imported from macOS Contacts. */
  synced_count: number;
  /** RFC 3339 UTC timestamp of the last completed sync, if any. */
  last_synced_at?: string | null;
  /** Human-readable status/error detail from the most recent sync or permission check. */
  last_error?: string | null;
}

export interface GooglePeopleAccountStatus {
  account_id: string;
  email: string;
  /** True for any connected Gmail account with stored OAuth tokens, independent of client_kind. */
  eligible: boolean;
  /** Only set when eligible === false. */
  ineligible_reason?: string | null;
  /** True when Google contacts is enabled for this account AND authorized === true. */
  enabled: boolean;
  /** True when https://www.googleapis.com/auth/contacts.readonly is granted. */
  authorized: boolean;
  /** True when https://www.googleapis.com/auth/contacts.readonly is granted. */
  saved_contacts_granted: boolean;
  /** Number of distinct contact addresses currently imported from Google contacts for this account. */
  synced_count: number;
  /** RFC 3339 UTC timestamp of the last completed sync, if any. */
  last_synced_at?: string | null;
  /** Human-readable status/error detail from the most recent sync or consent attempt. */
  last_error?: string | null;
}

export interface GoogleContactsReconnectAccount {
  account_id: string;
  email: string;
}

export interface GoogleContactsReconnectPrompt {
  /** True when not demo mode, not dismissed, and accounts.length > 0. */
  should_show: boolean;
  /** True once user clicked "Not now" (persisted in app_metadata). */
  dismissed: boolean;
  /** Connected Gmail accounts lacking contacts scopes (and not explicitly turned off or declined at sign-in). */
  accounts: GoogleContactsReconnectAccount[];
}

export interface ContactSourcesStatus {
  macos_contacts: MacOsContactsSourceStatus;
  google_people: GooglePeopleAccountStatus[];
  google_contacts_reconnect_prompt: GoogleContactsReconnectPrompt;
}

export interface MailtoPayload {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  truncated: boolean;
}

export interface DefaultMailAppStatus {
  supported: boolean;
  is_default: boolean;
  current_handler_name: string | null;
  current_handler_id: string | null;
}

export type StorageLifecycleState = "ready" | "migrating" | "locked";

export type StorageUnlockErrorReason =
  | "key_missing"
  | "key_store_unavailable"
  | "wrong_key";

export interface StorageStatus {
  status: StorageLifecycleState;
  encrypted: boolean;
  show_progress: boolean;
  message?: string | null;
  unlock_error_reason?: StorageUnlockErrorReason | null;
  detail?: string | null;
}

export interface ResetEncryptedMailCacheResult {
  status: StorageStatus;
  restored_accounts: number;
}

export type DraftAttachmentErrorCode =
  | "blocked_type"
  | "folder_not_supported"
  | "unreadable_file"
  | "download_failed"
  | "storage_write_failed"
  | "too_many_items"
  | "over_limit"
  | "cancelled";

export interface DraftAttachmentItem {
  id: string;
  draft_id: string;
  account_id: string;
  file_name: string;
  mime_type: string;
  size: number;
  encoded_size: number;
  sha256: string;
  is_inline: boolean;
  content_id?: string | null;
  display_width?: number | null;
  alt_text?: string | null;
  width?: number | null;
  height?: number | null;
  original_width?: number | null;
  original_height?: number | null;
  original_size?: number | null;
  use_original_size: boolean;
  is_image: boolean;
  created_at: string;
}

export interface AddDraftAttachmentResult {
  ok: boolean;
  item?: DraftAttachmentItem | null;
  preview_data_url?: string | null;
  converted_to_attachment: boolean;
  error_code?: DraftAttachmentErrorCode | null;
  error_message?: string | null;
  file_name: string;
  source_path?: string | null;
  size?: number | null;
  encoded_size?: number | null;
}

export interface AddDraftAttachmentFromPathRequest {
  request_id: string;
  account_id: string;
  draft_id: string;
  path: string;
  requested_inline: boolean;
  display_width?: number | null;
}

export interface AddDraftAttachmentFromBytesRequest {
  request_id: string;
  account_id: string;
  draft_id: string;
  file_name: string;
  mime_type?: string | null;
  data_base64: string;
  requested_inline: boolean;
  display_width?: number | null;
  alt_text?: string | null;
}

export interface ImportMessageAttachmentRequest {
  request_id: string;
  account_id: string;
  draft_id: string;
  thread_id: string;
  message_id: string;
  part_id: string;
  file_name: string;
  mime_type?: string | null;
}

export interface ImportMessageInlineImageRequest {
  request_id: string;
  account_id: string;
  draft_id: string;
  thread_id: string;
  message_id: string;
  original_content_id: string;
  alt_text?: string | null;
}

export interface UpdateDraftAttachmentRequest {
  account_id: string;
  draft_id: string;
  attachment_id: string;
  is_inline?: boolean | null;
  display_width?: number | null;
  alt_text?: string | null;
  use_original_size?: boolean | null;
}

/** Per-account draft sync preference & capability state (Phase 4). */
export interface AccountDraftSyncSetting {
  account_id: string;
  email: string;
  provider: MailProviderKind;
  supported: boolean;
  enabled: boolean;
  notice_seen: boolean;
  updated_at: string;
}

/** Snapshot of one-time disclosure status and per-account draft sync settings. */
export interface DraftSyncState {
  disclosure_shown: boolean;
  accounts: AccountDraftSyncSetting[];
}

/** Per-account toggle choice submitted when completing the one-time draft sync disclosure. */
export interface AccountDraftSyncOverride {
  account_id: string;
  enabled: boolean;
}

/** Request payload to create or update a Gmail draft via the Rust backend. */
export interface PushGmailDraftRequest {
  account_id: string;
  local_draft_id: string;
  gmail_draft_id?: string | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  body_text: string;
  body_html?: string | null;
  in_reply_to_message_id?: string | null;
  references?: string[];
  thread_id?: string | null;
  attachment_ids: string[];
}

export type PushGmailDraftErrorCode =
  | "disclosure_pending"
  | "unsupported_provider"
  | "sync_disabled"
  | "too_large"
  | "missing_attachment"
  | "offline"
  | "auth_error"
  | "rate_limited"
  | "error";

export interface PushGmailDraftResult {
  ok: boolean;
  skipped: boolean;
  gmail_draft_id?: string | null;
  gmail_message_id?: string | null;
  gmail_thread_id?: string | null;
  recreated: boolean;
  synced_at_ms?: number | null;
  encoded_size_bytes?: number | null;
  error_code?: PushGmailDraftErrorCode | null;
  error_message?: string | null;
}

/** Request payload to pull remote Gmail drafts for an account (incremental via known message IDs). */
export interface PullGmailDraftsRequest {
  account_id: string;
  known_draft_message_ids: Record<string, string>;
}

/** Remote Gmail draft returned by `pull_gmail_drafts`; attachments live in SQLCipher under `storage_draft_id`. */
export interface PulledGmailDraft {
  gmail_draft_id: string;
  gmail_message_id: string;
  gmail_thread_id?: string | null;
  local_thread_id?: string | null;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  in_reply_to?: string | null;
  references?: string[];
  body_text: string;
  body_html?: string | null;
  updated_at_ms: number;
  storage_draft_id: string;
  attachments: DraftAttachmentItem[];
}

export interface PullGmailDraftsResult {
  ok: boolean;
  skipped: boolean;
  account_id: string;
  remote_draft_ids: string[];
  updated_drafts: PulledGmailDraft[];
  error_code?: string | null;
  error_message?: string | null;
}

/** Summary of portable settings sections exported or imported (never includes secrets). */
export interface ProfilePortabilitySummary {
  profile_format_version: number;
  classifier_profiles: number;
  drafting_profiles: number;
  active_classifier: string;
  active_drafting: string;
  keychain_items_referenced: string[];
}

export interface ExportedSettingsProfile {
  filename: string;
  toml: string;
  summary: ProfilePortabilitySummary;
}

export interface ImportSettingsProfileResult {
  config: AppConfig;
  summary: ProfilePortabilitySummary;
}

/** Request payload for the ephemeral Settings -> AI Classification test area. */
export interface TestClassifySampleRequest {
  from_address: string;
  subject: string;
  body_excerpt: string;
  profile_id?: string | null;
  compare_profile_id?: string | null;
}

export interface ClassifierLabProfileResult {
  profile_id: string;
  kind: ClassifierProfileKind;
  model: string;
  category: string | null;
  sub_category?: string | null;
  raw_label?: string | null;
  confidence: number;
  latency_ms: number;
  source: string;
  privacy_badge: PrivacyBadge;
  leaves_device: boolean;
  below_min_confidence: boolean;
  scores: LabelScore[];
  error?: string | null;
}

export interface TestClassifySampleResult {
  primary: ClassifierLabProfileResult;
  secondary?: ClassifierLabProfileResult | null;
  agreed?: boolean | null;
  latency_delta_ms?: number | null;
  needs_reply: boolean;
  min_confidence: number;
  network_entries_logged: number;
}

// ---------------------------------------------------------------------------
// Local-First Calendar Contracts (0016_calendar.sql)
// ---------------------------------------------------------------------------

export type CalendarProviderKind = "local" | "caldav" | "google";
export type CalendarEventStatus = "confirmed" | "tentative" | "cancelled";
export type CalendarRsvpStatus = "accepted" | "tentative" | "declined" | "needs_action";

export interface Calendar {
  id: string;
  account_id?: string | null;
  space_id?: string | null;
  provider: CalendarProviderKind;
  provider_calendar_id?: string | null;
  name: string;
  color_preset: SpaceColorPreset;
  is_primary: boolean;
  is_visible: boolean;
  is_read_only: boolean;
  is_local_only: boolean;
  sync_token?: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface CreateCalendarRequest {
  name: string;
  color_preset: SpaceColorPreset;
  space_id?: string | null;
  account_id?: string | null;
  is_local_only?: boolean;
}

export interface UpdateCalendarRequest {
  id: string;
  name?: string;
  color_preset?: SpaceColorPreset;
  space_id?: string | null;
  is_visible?: boolean;
}

export interface CalendarAttendee {
  id?: string;
  event_id?: string;
  email: string;
  display_name?: string | null;
  rsvp_status: CalendarRsvpStatus;
  is_optional?: boolean;
  is_organizer?: boolean;
}

export interface CalendarEvent {
  id: string;
  calendar_id: string;
  uid: string;
  provider_event_id?: string | null;
  title: string;
  description: string;
  location?: string | null;
  video_url?: string | null;
  start_at: string;
  end_at: string;
  timezone: string;
  is_all_day: boolean;
  rrule?: string | null;
  status: CalendarEventStatus;
  self_rsvp: CalendarRsvpStatus;
  organizer_email?: string | null;
  organizer_name?: string | null;
  linked_thread_id?: string | null;
  is_timeblock: boolean;
  attendees: CalendarAttendee[];
  created_at: string;
  updated_at: string;
}

export interface ListCalendarEventsRequest {
  range_start?: string | null;
  range_end?: string | null;
  calendar_ids?: string[] | null;
  space_id?: string | null;
  include_hidden?: boolean;
}

export interface CreateCalendarEventRequest {
  calendar_id: string;
  title: string;
  description?: string;
  location?: string | null;
  video_url?: string | null;
  start_at: string;
  end_at: string;
  timezone?: string;
  is_all_day?: boolean;
  rrule?: string | null;
  status?: CalendarEventStatus;
  self_rsvp?: CalendarRsvpStatus;
  organizer_email?: string | null;
  organizer_name?: string | null;
  linked_thread_id?: string | null;
  is_timeblock?: boolean;
  attendees?: CalendarAttendee[];
  uid?: string | null;
}

export interface UpdateCalendarEventRequest {
  id: string;
  calendar_id?: string;
  title?: string;
  description?: string;
  location?: string | null;
  video_url?: string | null;
  start_at?: string;
  end_at?: string;
  timezone?: string;
  is_all_day?: boolean;
  rrule?: string | null;
  status?: CalendarEventStatus;
  self_rsvp?: CalendarRsvpStatus;
  linked_thread_id?: string | null;
  is_timeblock?: boolean;
  attendees?: CalendarAttendee[];
}

export interface PrivateEventNote {
  event_id: string;
  markdown: string;
  updated_at: string;
}

export interface ImportIcsRequest {
  calendar_id: string;
  ics_content: string;
  linked_thread_id?: string | null;
}

export interface ImportIcsResult {
  imported: CalendarEvent[];
  updated_count: number;
  skipped_count: number;
}

export interface TestCalDavRequest {
  preset: CalDavPreset;
  server_url: string;
  username: string;
  password: string;
}

export interface DiscoveredCalDavCalendar {
  href: string;
  display_name: string;
  ctag?: string | null;
}

export interface CalDavTestResult {
  ok: boolean;
  server_host: string;
  calendars_found: DiscoveredCalDavCalendar[];
  message: string;
}

export interface ConnectCalDavRequest {
  preset: CalDavPreset;
  display_name: string;
  server_url: string;
  username: string;
  password: string;
}

export interface CalDavAccountSummary {
  id: string;
  preset: CalDavPreset;
  display_name: string;
  server_url: string;
  username: string;
  enabled: boolean;
  has_password: boolean;
  last_synced_at?: string | null;
  last_error?: string | null;
  /** True when new Google Calendar OAuth connections are enabled in this build. */
  can_connect?: boolean;
}

export interface CalDavSyncResult {
  accounts_synced: number;
  calendars_synced: number;
  events_imported: number;
  events_updated: number;
  errors: string[];
}

export interface GoogleCalendarAccountStatus {
  account_id: string;
  email: string;
  display_name?: string | null;
  connected: boolean;
  calendar_count: number;
  last_synced_at?: string | null;
  last_error?: string | null;
  /** True when new Google Calendar OAuth connections are enabled in this build. */
  can_connect?: boolean;
}

export interface GoogleCalendarSyncResult {
  accounts_synced: number;
  calendars_synced: number;
  events_imported: number;
  events_updated: number;
  events_deleted: number;
  errors: string[];
}

export type SweepRecipe = "daily" | "weekly" | "clean_slate";

export type SweepBucketKind =
  | "expired_otp"
  | "past_invites"
  | "read_quiet"
  | "stale_promotions"
  | "stale_social"
  | "settled_updates"
  | "clean_slate";

export type SweepProtectedReason =
  | "starred"
  | "needs_reply"
  | "open_draft"
  | "snoozed"
  | "security"
  | "recent_unread_primary";

export interface SweepPlanRequest {
  recipe: SweepRecipe;
  account_id?: string | null;
  space_id?: string | null;
  category_id?: string | null;
  sub_category_id?: string | null;
  thread_ids?: string[] | null;
  extra_draft_thread_ids?: string[];
}

export interface SweepThreadPreview {
  thread_id: string;
  account_id: string;
  subject: string;
  snippet: string;
  sender_label: string;
  last_message_at: string;
  is_unread: boolean;
  category_id?: string | null;
  sub_category_id?: string | null;
  bucket_id: SweepBucketKind;
  reason: string;
}

export interface SweepBucket {
  id: SweepBucketKind;
  label: string;
  description: string;
  default_selected: boolean;
  total_count: number;
  threads: SweepThreadPreview[];
}

export interface SweepProtectedSummary {
  reason: SweepProtectedReason;
  label: string;
  count: number;
}

export interface SweepPlan {
  recipe: SweepRecipe;
  generated_at: string;
  scanned_count: number;
  total_candidate_count: number;
  default_selected_count: number;
  truncated: boolean;
  buckets: SweepBucket[];
  protected_total: number;
  protected_by_reason: SweepProtectedSummary[];
}

export interface CommitSweepItem {
  thread_id: string;
  account_id: string;
  bucket_id: SweepBucketKind;
}

export interface CommitSweepRequest {
  recipe: SweepRecipe;
  scope_label: string;
  account_id?: string | null;
  space_id?: string | null;
  category_id?: string | null;
  mark_read?: boolean;
  items: CommitSweepItem[];
}

export interface SweepRun {
  id: string;
  recipe: SweepRecipe;
  scope_label: string;
  account_id?: string | null;
  space_id?: string | null;
  category_id?: string | null;
  mark_read: boolean;
  thread_count: number;
  created_at: string;
  reverted_at?: string | null;
}

export interface CommitSweepResult {
  run: SweepRun;
  archived_count: number;
  marked_read_count: number;
  skipped_count: number;
  archived_thread_ids: string[];
}

export interface UndoSweepResult {
  run: SweepRun;
  restored_count: number;
  skipped_count: number;
  restored_thread_ids: string[];
}
