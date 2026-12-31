# Hearth Mail — Phase 0 Contracts

> **Contract Change Rule:** Agents may change contracts only by editing `CONTRACTS.md` and saying so in their report.

Hearth Mail is a Mac-first desktop email client (Tauri 2 + Rust + TypeScript/React, designed for Windows later) with direct provider sync (Gmail API `history.list` and Microsoft Graph delta queries), local SQLite caching, macOS Keychain secret storage, and swappable AI classification/drafting providers.

---

## 1. Hard Rules & Invariants

1. **Never send email automatically:** Sending happens **only** when the user explicitly presses Send in the UI.
   - `OpKind` (`op_queue`) has **no** `send` variant, and the SQLite `op_queue` table enforces a `CHECK` constraint permitting only non-sending mutations.
   - `MailProvider::send_message` requires `UserInitiatedSend`, which can only be constructed via `UserInitiatedSend::from_explicit_user_action(..., user_confirmed_send = true)`.
   - `hearthApi.sendMessage` in `src/contracts/commands.ts` enforces `user_confirmed_send === true`.
   - `DraftProvider` returns suggested draft text only and has no send capability.
2. **No secrets, tokens, API keys, or real email content in repo, tests, fixtures, config, SQLite, or logs:**
   - Runtime secrets (OAuth tokens, Jev API keys, LLM API keys) live exclusively in macOS Keychain via `SecretStore` (`KeychainSecretStore` with service `com.hearthmail.app`).
   - `config.toml` only stores `keychain_item` references; `#[serde(deny_unknown_fields)]` rejects secret fields such as `api_key`.
   - Tests use `InMemorySecretStore` and synthetic fixtures only.
   - Official Hearth Mail releases embed a single official Google OAuth "Desktop app" client at build time via `HEARTH_GOOGLE_CLIENT_ID` / `HEARTH_GOOGLE_CLIENT_SECRET`. User-supplied (BYO) Google OAuth clients are no longer supported; the UI only ever sees a boolean `GmailOAuthClientStatus` (`hearth_oauth_available`, `google_calendar_oauth_enabled`). On startup, any legacy BYO accounts are flagged `reconnect_required` (preserving all local data) and the obsolete Keychain item `hearth.gmail.oauth_client` is deleted automatically once no legacy BYO accounts remain.
3. **No telemetry, analytics, or crash reporting:** Hearth Mail never phones home.
4. **Network transparency & approval:** Any network call other than the user's configured mail and AI providers requires explicit user approval, and every remote call is recorded in `network_log`. AI discovery, classification, drafting, and Gmail API and OAuth token clients do not follow HTTP redirects. The log records the configured endpoint and its 3xx response. The updater accepts HTTPS downloads from Hearth Mail’s GitHub releases and can follow redirects to GitHub’s release asset hosts. Each updater request is logged separately with its HTTP status and without query strings.
   - The built-in updater is the one approved exception: it requests only `https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json` (no templated version/target/arch, no identifiers) and the signed `.app.tar.gz` that manifest names. Every check and download is logged with `purpose: external_approved`, `user_approved: true`, `provider_id: hearth-updater`. Nothing is requested while `privacy.local_only_mode` is on. Updates install only from an explicit user click (`install_update`), never automatically.

---

## 2. Workspace Layout & Phase 1 Path Ownership

Root `Cargo.toml` pre-registers all workspace members and shared `[workspace.dependencies]` so Phase 1 agents **must not** edit root `Cargo.toml`.

| Path | Crate / Module | Phase / Owner | Scope |
|---|---|---|---|
| `crates/core` | `hearth-core` | Phase 0 (shared) | SQLite schema & migrations, domain/wire types, traits, `SecretStore`, `config.toml` loader, URL privacy badge |
| `crates/core/ops` | `hearth-ops` | Phase 1B | `op_queue` engine, optimistic local state, undo, offline retry |
| `crates/mail-gmail` | `hearth-mail-gmail` | Phase 1A | Gmail OAuth loopback + PKCE, `history.list` sync, message fetch, label/mutation sync, user-only send |
| `crates/mail-outlook` | `hearth-mail-outlook` | Phase 2 | Microsoft Graph delta sync stub implementing `MailProvider` (returns `Unsupported`) |
| `crates/classify` | `hearth-classify` | Phase 1D | `DecisionProvider` router & implementations (`jev`, `jev_compatible` for Clef/Ollama/llama.cpp, `gemini_decision`, `openai_decision`, `logprob`, `off`, fallback, compare) |
| `crates/draft` | `hearth-draft` | Phase 1F | `DraftProvider` router & implementations (`openai_compatible`, `openai`, `gemini`, `anthropic` Claude Messages API, `off`) |
| `src-tauri` | `hearth-mail` | Phase 0 + integration | Tauri 2 command handlers, `AppState`, `hearth://*` events |
| `src/contracts` | TypeScript contracts | Phase 0 (shared) | 1:1 TS mirror of Rust types, Tauri command invoke wrappers, event listeners |
| `src/ui/inbox` | Inbox UI | Phase 1C | Split inbox tabs, thread list, keyboard triage |
| `src/ui/thread` | Thread Reader UI | Phase 1C | Thread message reader, attachments, quick actions |
| `src/ui/settings` | Settings UI | Phase 1E | 1:1 mirror of `config.toml`, account management, Keychain secret entry |
| `src/ui/privacy` | Privacy & Network Log UI | Phase 1E | Privacy badges, `network_log` inspector, local-only controls |
| `src/ui/compose` | Compose & AI Draft UI | Phase 1F | Compose/reply editor, AI drafting trigger, explicit Send button |

---

## 3. SQLite Schema & Migrations (`crates/core/migrations/0001_initial.sql`)

SQLite opens with `PRAGMA foreign_keys = ON` (and `PRAGMA journal_mode = WAL` for file databases). Applied migrations are tracked in `schema_migrations(version, name, applied_at)`.

### Tables
- `accounts(id, provider, email, display_name, avatar_url, sync_cursor, last_sync_at, space_id, created_at, updated_at)`
- `spaces(id, name, color_preset, sort_order, created_at)` — migration 15 (`0015_spaces.sql`); `accounts.space_id` references `spaces(id) ON DELETE SET NULL`. `color_preset` CHECK allows: `cobalt`, `emerald`, `amber`, `rose`, `violet`, `teal`.
- `calendars(id, account_id, space_id, provider, provider_calendar_id, name, color_preset, is_primary, is_visible, is_read_only, is_local_only, sync_token, sort_order, created_at, updated_at)`, `calendar_events(...)`, `calendar_event_attendees(...)`, and strictly local-only `private_event_notes(event_id, markdown, updated_at)` — migration 16 (`0016_calendar.sql`). Seeds default local calendar `cal-local-personal` (later removed along with all local-only calendars by migration 19, `0019_remove_local_calendars.sql`). Private notes never serialize into `.ics` exports or external sync payloads.
- `categories(id, slug, name, description, sort_order, is_system, color, icon)`
  - Seeded default split inbox categories shared across all classifier providers:
    1. `important` ("Important")
    2. `needs-reply` ("Needs Reply")
    3. `newsletters` ("Newsletters")
    4. `receipts` ("Receipts")
    5. `notifications` ("Notifications")
- `threads(id, account_id, provider_thread_id, subject, snippet, participants_json, category_id, is_unread, is_starred, is_archived, is_trashed, snoozed_until, last_message_at, message_count, ai_confidence, ai_provider_id, created_at, updated_at)`
- `messages(id, thread_id, account_id, provider_message_id, from_json, to_json, cc_json, bcc_json, subject, snippet, body_text, body_html, sent_at, is_unread, is_draft, has_attachments, headers_json, created_at)`
- `labels(id, account_id, provider_label_id, name, kind, color, created_at)`
- `thread_labels(thread_id, label_id)`
- `message_labels(message_id, label_id)`
- `op_queue(id, account_id, thread_id, message_id, op_kind, payload_json, status, attempts, max_attempts, last_error, undo_of_op_id, available_at, created_at, updated_at)`
  - `op_kind` CHECK allows only: `archive`, `unarchive`, `mark_read`, `mark_unread`, `star`, `unstar`, `trash`, `untrash`, `apply_label`, `remove_label`, `move_category`, `snooze`, `unsnooze`.
  - `status` CHECK allows: `pending`, `in_flight`, `succeeded`, `failed`, `undone`.
- `network_log(id, purpose, provider_id, method, host, path, status_code, bytes_sent, bytes_received, duration_ms, user_approved, error, created_at)`
  - `purpose` CHECK allows: `mail_sync`, `mail_mutation`, `mail_send`, `oauth`, `classify`, `draft`, `external_approved`.

---

## 4. Rust Domain & Wire Types (`crates/core/src/types.rs`)

Core structs and enums:
- `MailProviderKind` (`gmail` | `outlook`), `EmailAddress`, `Account`
- `LabelKind` (`system` | `user` | `category`), `Label`, `Category`
- `Thread`, `Message`, `FetchedThread`, `SyncResult`
- `OpKind`, `OpStatus`, `Operation`
- `UserInitiatedSend`, `SendResult`
- `DraftTone` (`concise` | `warm` | `formal` | `direct`), `DraftRequest`, `DraftResponse`
- `HealthStatus` (`healthy` | `degraded` | `unavailable` | `disabled`), `ProviderHealth`
- `NetworkLogPurpose`, `NetworkLogEntry`
- `PrivacyScope` (`on_this_mac` | `on_your_network` | `external_host`), `PrivacyBadge`

### Jev / Clef DecisionRequest & DecisionResponse JSON Format

`DecisionRequest` supports `choice`, `score`, and `yes_no` tasks with a fixed `labels` list:

```json
{
  "request_id": "req-1",
  "task": "choice",
  "question": "Which inbox category fits this email?",
  "input_text": "From: billing@example.com\nSubject: Your invoice #1042",
  "labels": ["important", "needs-reply", "newsletters", "receipts", "notifications"],
  "context": null
}
```

`DecisionResponse` returns the winning `label`, `confidence`, per-label `scores` probabilities, optional `raw_score`, `latency_ms`, and `leaves_device`:

```json
{
  "request_id": "req-1",
  "provider_id": "strix",
  "model": "clef-flash",
  "label": "receipts",
  "confidence": 0.94,
  "scores": [
    { "label": "receipts", "probability": 0.94 },
    { "label": "notifications", "probability": 0.06 }
  ],
  "raw_score": null,
  "latency_ms": 18,
  "leaves_device": true
}
```

---

## 5. Traits (`crates/core/src/traits.rs`)

```rust
#[async_trait]
pub trait MailProvider: Send + Sync {
    fn id(&self) -> &str;
    fn kind(&self) -> MailProviderKind;
    async fn sync(&self, account: &Account) -> Result<SyncResult>;
    async fn fetch_thread(&self, account: &Account, provider_thread_id: &str) -> Result<FetchedThread>;
    async fn apply_op(&self, account: &Account, op: &Operation) -> Result<()>;
    async fn send_message(&self, account: &Account, req: &UserInitiatedSend) -> Result<SendResult>;
}

#[async_trait]
pub trait DecisionProvider: Send + Sync {
    fn id(&self) -> &str;
    async fn decide(&self, req: DecisionRequest) -> Result<DecisionResponse>;
    async fn health(&self) -> Result<ProviderHealth>;
    fn leaves_device(&self) -> bool;
}

#[async_trait]
pub trait DraftProvider: Send + Sync {
    fn id(&self) -> &str;
    async fn draft(&self, req: DraftRequest) -> Result<DraftResponse>;
    async fn health(&self) -> Result<ProviderHealth>;
    fn leaves_device(&self) -> bool;
}

pub trait SecretStore: Send + Sync {
    fn get_secret(&self, item_key: &str) -> Result<Option<String>>;
    fn set_secret(&self, item_key: &str, value: &str) -> Result<()>;
    fn delete_secret(&self, item_key: &str) -> Result<()>;
    fn has_secret(&self, item_key: &str) -> Result<bool>;
}
```

---

## 6. `config.toml` Schema & Strict URL Privacy Badges

Config file path on macOS: `~/Library/Application Support/Hearth Mail/config.toml`. Settings UI mirrors this file 1:1.

```toml
# Fresh installs default to `active = "off"` with only `jev`, `local`, and `off`
# classifier profiles (and `local` + `off` drafting profiles) — no hardcoded LAN IP.
[classifier]
active = "off"
fallback = []
timeout_ms = 1500
min_confidence = 0.6
ask_before_cloud_fallback = true

[classifier.compare]
enabled = false
primary = "local"
secondary = "off"

[classifier.profiles.jev]
kind = "jev"
model = "jev-latest"
keychain_item = "hearth.jev"

[classifier.profiles.local]
kind = "jev_compatible"
base_url = "http://127.0.0.1:11434"
model = "clef-flash"

[classifier.profiles.off]
kind = "off"

# Optional user-added custom LAN/remote profile example:
# [classifier.profiles.studio]
# kind = "jev_compatible"
# base_url = "http://192.0.2.10:8081"
# model = "clef-flash"

[drafting]
active = "off"
fallback = []
timeout_ms = 8000
ask_before_cloud_fallback = true

[drafting.profiles.local]
kind = "openai_compatible"
base_url = "http://127.0.0.1:11434/v1"
model = "qwen2.5:7b"

[drafting.profiles.off]
kind = "off"

[notifications]
enabled = true
accounts = []
categories = ["important", "needs-reply"]
verification_codes = true

[notifications.quiet_hours]
enabled = false
start = "22:00"
end = "08:00"

[layout]
split_inbox = true
shortcut_map = "hearth"
density = "comfortable"
theme = "system"
palette = "indigo" # indigo, hearth, or pine. Independent of theme.
pane_layout = "three_pane"        # three_pane (split) or two_pane (focus)
two_pane_email_zoom = 115         # 100..=150 email reading zoom percent in 2-panel focus mode
two_pane_after_triage = "next_thread" # next_thread or return_to_list

[layout.appearance]
preset = "default"            # default, alpine-dusk, misty-dolomites, fuji-dawn, redwood-fog, moss-fern, still-fjord, aurora-drift, warm-dune, ember-ash, pacific-gradient, topo-ink, or custom
frost = "frosted"             # crystal, frosted, or solid
blur = 50                     # 0..=100 backdrop softness
scrim = 45                    # 0..=100 readability dim (subject to contrast floor)
accent = "auto"               # auto, neutral, pine, terracotta, slate, amber, lavender, or rose
pane_style = "seamless"       # seamless or framed
solar_drift = false           # local wall-clock dawn/day/dusk/night tinting (zero GPS)
daily_rotation = false        # deterministic offline daily scene rotation
ambient_motion = true         # slow backdrop drift (paused when unfocused; honors prefers-reduced-motion)
inbox_zero_reveal = true      # reveals clear backdrop when no thread is selected
email_paper = "auto"          # auto, white, newsprint, slate, match, or frosted (local reading only)
reading_font = "sans"         # sans, serif, or mono
reading_spacing = "cozy"      # compact, cozy, or book
reading_measure = "comfortable" # narrow, comfortable, or wide
paper_grain = false           # subtle 2.5% grain texture on reading surfaces
focus_desk = false            # dims/blurs workspace behind compose modal
# custom_accent_hue = 245     # optional 0..=359 hue extracted from local custom photo (image bytes stored in localStorage, outside config.toml)

[privacy]
local_only_mode = false
ask_before_cloud_fallback = true

[updates]
auto_check = true   # background check ~15s after launch, then hourly; ignored (off) in local-only mode

[onboarding]
completed = false   # set by the first-run wizard (finish or "Skip setup"); the wizard only opens while this is false AND no account exists
```

### Privacy Badge Classification (`crates/core/src/privacy.rs`)

Computed strictly from the provider URL (never user-chosen):
- Loopback (`127.0.0.1`, `::1`, `localhost`, `*.localhost`) or `off` -> `scope: "on_this_mac"`, `label: "Stays on this Mac"`, `leaves_device: false`, `is_cloud: false`
- RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local, IPv6 ULA, or `*.local` -> `scope: "on_your_network"`, `label: "Stays on your network"`, `leaves_device: true`, `is_cloud: false`
- Any other host -> `scope: "external_host"`, `label: "Sends email text"`, `leaves_device: true`, `is_cloud: true`

---

## 7. Tauri Commands & Events (`src-tauri` <-> `src/contracts/`)

### Commands (`HEARTH_COMMANDS`)
| Command | Rust Signature (`src-tauri/src/commands.rs`) | TS Wrapper (`src/contracts/commands.ts`) |
|---|---|---|
| `list_accounts` | `() -> Vec<Account>` | `hearthApi.listAccounts()` |
| `list_spaces` | `() -> Vec<Space>` | `hearthApi.listSpaces()` |
| `create_space` | `(req: CreateSpaceRequest) -> Space` | `hearthApi.createSpace(req)` |
| `update_space` | `(req: UpdateSpaceRequest) -> Space` | `hearthApi.updateSpace(req)` |
| `delete_space` | `(space_id: String) -> ()` | `hearthApi.deleteSpace(spaceId)` |
| `assign_account_space` | `(account_id: String, space_id: Option<String>) -> ()` | `hearthApi.assignAccountSpace(accountId, spaceId)` |
| `get_active_space` | `() -> Option<String>` | `hearthApi.getActiveSpace()` |
| `set_active_space` | `(space_id: Option<String>) -> Option<String>` | `hearthApi.setActiveSpace(spaceId)` |
| `plan_sweep` | `(req: SweepPlanRequest) -> SweepPlan` (`src-tauri/src/commands/sweep.rs`, local-only, zero network/AI) | `hearthApi.planSweep(req)` |
| `commit_sweep_run` | `(req: CommitSweepRequest) -> CommitSweepResult` (enqueues `archive`/`mark_read` via `op_queue`, records `sweep_runs`) | `hearthApi.commitSweepRun(req)` |
| `undo_sweep_run` | `(run_id: String) -> UndoSweepResult` (atomically reverts persisted `sweep_runs` batch) | `hearthApi.undoSweepRun(runId)` |
| `list_sweep_runs` | `(limit: Option<usize>) -> Vec<SweepRun>` | `hearthApi.listSweepRuns(limit?)` |
| `list_calendars` | `() -> Vec<Calendar>` (`src-tauri/src/commands/calendar.rs`) | `hearthApi.listCalendars()` |
| `create_calendar` | `(req: CreateCalendarRequest) -> Calendar` (returns config error; local-only calendars are not supported) | `hearthApi.createCalendar(req)` |
| `update_calendar` | `(req: UpdateCalendarRequest) -> Calendar` | `hearthApi.updateCalendar(req)` |
| `delete_calendar` | `(calendar_id: String) -> ()` | `hearthApi.deleteCalendar(calendarId)` |
| `list_calendar_events` | `(req: Option<ListCalendarEventsRequest>) -> Vec<CalendarEvent>` | `hearthApi.listCalendarEvents(req?)` |
| `create_calendar_event` | `(req: CreateCalendarEventRequest) -> CalendarEvent` | `hearthApi.createCalendarEvent(req)` |
| `update_calendar_event` | `(req: UpdateCalendarEventRequest) -> CalendarEvent` | `hearthApi.updateCalendarEvent(req)` |
| `delete_calendar_event` | `(event_id: String) -> ()` | `hearthApi.deleteCalendarEvent(eventId)` |
| `get_private_event_note` | `(event_id: String) -> Option<PrivateEventNote>` (local-only, never exported/synced) | `hearthApi.getPrivateEventNote(eventId)` |
| `set_private_event_note` | `(event_id: String, markdown: String) -> PrivateEventNote` | `hearthApi.setPrivateEventNote(eventId, markdown)` |
| `import_ics_events` | `(req: ImportIcsRequest) -> ImportIcsResult` (pure-Rust RFC 5545 parser, UID dedup) | `hearthApi.importIcsEvents(req)` |
| `export_calendar_ics` | `(calendar_id: String) -> String` (RFC 5545 `.ics`, private notes omitted) | `hearthApi.exportCalendarIcs(calendarId)` |
| `test_caldav_connection` | `(req: TestCalDavRequest) -> CalDavTestResult` (direct CalDAV discovery, `local_only_mode`-gated, logged in `network_log` as `calendar_sync`) | `hearthApi.testCaldavConnection(req)` |
| `connect_caldav_account` | `(req: ConnectCalDavRequest) -> CalDavAccountSummary` (stores app password in OS Keychain / Credential Manager under `hearth.caldav.<id>.password`, metadata only in `[calendar]` of `config.toml`) | `hearthApi.connectCaldavAccount(req)` |
| `list_caldav_accounts` | `() -> Vec<CalDavAccountSummary>` (never returns secrets) | `hearthApi.listCaldavAccounts()` |
| `remove_caldav_account` | `(account_id: String, delete_local_calendars?: bool) -> ()` (deletes OS secret & config metadata) | `hearthApi.removeCaldavAccount(accountId, deleteLocalCalendars?)` |
| `sync_caldav_calendars` | `(account_id?: String) -> CalDavSyncResult` (direct CalDAV `PROPFIND`/`REPORT` sync, private notes never uploaded) | `hearthApi.syncCaldavCalendars(accountId?)` |
| `list_google_calendar_accounts` | `() -> Vec<GoogleCalendarAccountStatus>` (`src-tauri/src/google_calendar.rs`; Gmail accounts with Google Calendar connection status, never returns tokens) | `hearthApi.listGoogleCalendarAccounts()` |
| `connect_google_calendar` | `(account_id: String) -> GoogleCalendarAccountStatus` (reuses Calendar scopes already granted on the unified `hearth.gmail.<id>.tokens` entry and clears `user_disabled` when present; otherwise runs standalone PKCE loopback OAuth for `calendar.calendarlist.readonly` + `calendar.events` without `include_granted_scopes` and stores tokens under `hearth.gmail.<id>.calendar_tokens`; `local_only_mode`-gated and release-gated via `GOOGLE_CALENDAR_OAUTH_ENABLED_IN_RELEASE` / `HEARTH_ENABLE_GOOGLE_CALENDAR_OAUTH`) | `hearthApi.connectGoogleCalendar(accountId)` |
| `disconnect_google_calendar` | `(account_id: String, delete_local_calendars?: bool) -> ()` (deletes legacy isolated `calendar_tokens` and sets `user_disabled = true` when the unified main token carries Calendar scopes, leaving Gmail mail tokens intact) | `hearthApi.disconnectGoogleCalendar(accountId, deleteLocalCalendars?)` |
| `sync_google_calendars` | `(account_id?: String) -> GoogleCalendarSyncResult` (Google Calendar API v3 `calendarList` + incremental `syncToken` `events` sync with `410 Gone` fallback; mutations always use `sendUpdates=none`; private notes never uploaded; logged in `network_log` as `calendar_sync` / `calendar_mutation`) | `hearthApi.syncGoogleCalendars(accountId?)` |
| `start_oauth_login` | `(provider: MailProviderKind, account_id?: String) -> OAuthLoginStart` (official Hearth client only; validates expected email when `account_id` is supplied) | `hearthApi.startOAuthLogin(provider, accountId?)` |
| `remove_account` | `(account_id: String) -> ()` | `hearthApi.removeAccount(accountId)` |
| `trigger_sync` | `(account_id: String) -> SyncResult` | `hearthApi.triggerSync(accountId)` |
| `get_sync_status` | `() -> Vec<AccountSyncHealth>` (per-account background retry & `needs_user_action` state) | `hearthApi.getSyncStatus()` |
| `notify_sync_trigger` | `(reason: String) -> ()` (`"online"` \| `"focus"` \| `"visible"` \| `"token_refreshed"`; idempotent nudge to reset backoff & retry failing accounts + pending ops) | `hearthApi.notifySyncTrigger(reason)` |
| `list_categories` | `() -> Vec<Category>` | `hearthApi.listCategories()` |
| `list_threads` | `(query: ListThreadsRequest) -> Vec<Thread>` | `hearthApi.listThreads(query)` |
| `open_popout` | `(kind: String, id: String, account_id?: String) -> ()` | `openPopout(route)` |
| `open_attachment_in_provider` | `(thread_id: String, message_id: String) -> ()` | `hearthApi.openAttachmentInProvider(threadId, messageId)` |
| `list_message_attachments` | `(thread_id: String, message_id: String) -> Vec<AttachmentInfo>` (`src-tauri/src/attachments.rs`; Gmail-only, unavailable in demo mode) | `hearthApi.listMessageAttachments(threadId, messageId)` |
| `save_message_attachment` | `(thread_id: String, message_id: String, part_id: String, request_id: String) -> String` (`"saved"` \| `"cancelled"`; emits `attachment-progress`, fails on duplicate target file) | `hearthApi.saveMessageAttachment(threadId, messageId, partId, requestId)` |
| `cancel_attachment_download` | `(request_id: String) -> ()` (`src-tauri/src/attachments.rs`) | `hearthApi.cancelAttachmentDownload(requestId)` |
| `get_thread` | `(thread_id: String) -> FetchedThread` | `hearthApi.getThread(threadId)` |
| `enqueue_op` | `(req: EnqueueOpRequest) -> Operation` | `hearthApi.enqueueOp(req)` |
| `undo_op` | `(op_id: String) -> Operation` | `hearthApi.undoOp(opId)` |
| `send_message` | `(req: SendMessageRequest, idempotency_key: Option<String>) -> SendResult` | `hearthApi.sendMessage(req, idempotencyKey?)` |
| `check_send_intent` | `(idempotency_key: String) -> SendIntentCheckResult` | `hearthApi.checkSendIntent(idempotencyKey)` |
| `list_pending_send_intents` | `() -> Vec<SendIntent>` | `hearthApi.listPendingSendIntents()` |
| `classify_thread` | `(req: ClassifyThreadRequest) -> DecisionResponse` | `hearthApi.classifyThread(req)` |
| `check_classifier_health` | `(profile_id: Option<String>) -> ProviderHealth` | `hearthApi.checkClassifierHealth(profileId)` |
| `test_classify_sample` | `(req: TestClassifySampleRequest) -> TestClassifySampleResult` (`src-tauri/src/classifier_lab.rs`; ephemeral synthetic/pasted sample + side-by-side compare, zero DB mutations, logs remote calls to `network_log`) | `hearthApi.testClassifySample(req)` |
| `list_smart_rules` | `(account_id: Option<String>) -> Vec<SmartRule>` (natural-language Smart Rules evaluated via `noul` in a single Decision pass) | `hearthApi.listSmartRules(accountId?)` |
| `create_smart_rule` | `(req: CreateSmartRuleRequest) -> SmartRule` | `hearthApi.createSmartRule(req)` |
| `update_smart_rule` | `(req: UpdateSmartRuleRequest) -> SmartRule` | `hearthApi.updateSmartRule(req)` |
| `delete_smart_rule` | `(rule_id: String) -> ()` | `hearthApi.deleteSmartRule(ruleId)` |
| `rerank_search` | `(req: SemanticSearchRerankRequest) -> SemanticSearchRerankResult` (single-pass Decision 2 `score` reranking over local FTS5 candidates or recent inbox threads, returning full `Thread` summaries for natural-language search; `local_only_mode`-gated and logged to `network_log`) | `hearthApi.rerankSearch(req)` |
| `generate_draft` | `(req: DraftRequest) -> DraftResponse` | `hearthApi.generateDraft(req)` |
| `summarize_thread` | `(thread_id: String, force_refresh?: bool) -> ThreadSummaryResponse` (`src-tauri/src/thread_summary.rs`; local-first TL;DR, key points, action items, and review-only quick replies routed through `DraftRouter` with session cache and `network_log` audit) | `hearthApi.summarizeThread(threadId, forceRefresh?)` |
| `get_config` | `() -> AppConfig` | `hearthApi.getConfig()` |
| `save_config` | `(config: AppConfig) -> AppConfig` | `hearthApi.saveConfig(config)` |
| `export_settings_profile` | `() -> ExportedSettingsProfile` (`src-tauri/src/profile_portability.rs`; exports `hearth-profile.toml` without secrets, zero network calls) | `hearthApi.exportSettingsProfile()` |
| `import_settings_profile` | `(toml_content: String) -> ImportSettingsProfileResult` (`src-tauri/src/profile_portability.rs`; rejects secret fields, preserves machine-local `onboarding`/`window`/`updates`, zero network calls) | `hearthApi.importSettingsProfile(tomlContent)` |
| `get_privacy_badge` | `(url: String) -> PrivacyBadge` | `hearthApi.getPrivacyBadge(url)` |
| `list_network_log` | `(limit: Option<u32>) -> Vec<NetworkLogEntry>` | `hearthApi.listNetworkLog(limit)` |
| `set_provider_secret` | `(item_key: String, value: String) -> ()` | `hearthApi.setProviderSecret(itemKey, value)` |
| `has_provider_secret` | `(item_key: String) -> bool` | `hearthApi.hasProviderSecret(itemKey)` |
| `delete_provider_secret` | `(item_key: String) -> ()` | `hearthApi.deleteProviderSecret(itemKey)` |
| `set_zoom` | `(factor: f64) -> f64` (clamped to `0.75..=1.5`, non-finite → `1.0`) | `hearthApi.setZoom(factor)` |
| `check_for_update` | `() -> UpdateCheckResult` (`src-tauri/src/updater.rs`; status `disabled` without a request in local-only mode) | `hearthApi.checkForUpdate()` |
| `get_update_status` | `() -> UpdateCheckResult` (last result this session, or `idle`) | `hearthApi.getUpdateStatus()` |
| `install_update` | `() -> ()` (downloads, verifies and installs the update from the last check; user click only) | `hearthApi.installUpdate()`, then `hearthApi.relaunchApp()` (`@tauri-apps/plugin-process`, capability `process:allow-restart`) |

| `get_gmail_oauth_client_status` | `() -> GmailOAuthClientStatus` (`src-tauri/src/onboarding.rs`) | `hearthApi.getGmailOAuthClientStatus()` |
| `open_external_url` | `(url: String) -> ()` (opens the default browser; `https` on allow-listed provider setup, sign-in, `hearthmail.app`, and Hearth Mail GitHub Releases pages only) | `hearthApi.openExternalUrl(url)` |
| `unsubscribe_thread` | `(thread_id: String, user_confirmed: bool) -> UnsubscribeResult` (`src-tauri/src/unsubscribe.rs`; requires explicit confirmation, reads `List-Unsubscribe` / `List-Unsubscribe-Post` from stored messages, respects local-only mode, executes RFC 8058 HTTPS POST with `redirect::Policy::none()` logged as `external_approved`, opens validated public HTTPS link, or returns review-only `mailto` payload) | `hearthApi.unsubscribeThread(threadId, true)` |
| `discover_ai_servers` | `(host: Option<String>) -> AiDiscoveryResult` (user-initiated only; no host = `127.0.0.1`; accepts `host`, `host:port` or a URL; refuses hosts outside loopback / RFC 1918 / `*.local`; probes 11434 `/api/tags` then `/v1/models`, and 1234, 8080, 8081, 8000 `/v1/models`, or only the given port; each probe is logged as `purpose = classify`, `provider_id = ai-discovery`) | `hearthApi.discoverAiServers(host)` |
| `fetch_ai_provider_models` | `(req: FetchAiProviderModelsRequest) -> FetchAiProviderModelsResult` (`src-tauri/src/ai_models.rs`; user-initiated connectivity check & model list fetch for Sorter/Drafting profiles using an optional inline or Keychain-stored API key; respects `privacy.local_only_mode`, `redirect::Policy::none()`, never logs or persists the inline key, logs request as `classify` or `draft`) | `hearthApi.fetchAiProviderModels(req)` |
| `get_connections_health` | `() -> ConnectionsHealth` (offline snapshot, no network: per account `token` = `valid` / `refreshable` / `expired` / `missing` / `reconnect_required` / `demo` / `unsupported`, `sync` = `never` / `recent` / `stale` (older than 30 min), `address_unknown` for legacy `"Gmail account"` placeholders, `needs_attention`, `needs_user_action`, `action_reason` (`"auth_reconnect_required"` \| `"retry_exhausted"`), `first_failed_at`, `pending_ops_count`, `detail`; the Gmail OAuth client status; and the active classifier / drafting profile with privacy badge, Keychain-key presence and local-only blocking) | `hearthApi.getConnectionsHealth()` |
| `get_storage_status` | `() -> StorageStatus` (`status`: `"ready"` \| `"migrating"` \| `"locked"`, `encrypted`, `show_progress`, `message?`, `unlock_error_reason?`, `detail?`) | `hearthApi.getStorageStatus()` |
| `reset_encrypted_mail_cache` | `(confirmed: bool) -> ResetEncryptedMailCacheResult` (requires explicit `confirmed === true`; wipes only local mail DB + preview cache, creates fresh encrypted DB, restores accounts from OS credential store, triggers resync) | `hearthApi.resetEncryptedMailCache(true)` |
| `retry_unlock_storage` | `() -> StorageStatus` (re-attempts unlocking local encrypted DB without touching files) | `hearthApi.retryUnlockStorage()` |

`GmailOAuthClientStatus`: `hearth_oauth_available` (`boolean`), `google_calendar_oauth_enabled` (`boolean`).

`start_oauth_login(gmail)` returns the authorize URL (the UI opens it with `open_external_url`) and finishes in the background: it exchanges the code, reads the mailbox address from `users/me/profile` (retried twice, after 0.4 s and 1.2 s), stores the account, and emits `hearth://oauth-complete`. If the address still can't be read, the sign-in fails with `status: "failed"`, the new tokens are deleted and no account is saved; there is no placeholder account. Signing in again with an already-connected address refreshes that account's Keychain tokens instead of adding a duplicate.

`AttachmentInfo`: `part_id`, `filename`, `size?`, `mime_type?`.

`UpdateCheckResult`: `status` (`idle` \| `up_to_date` \| `available` \| `disabled` \| `error`), `current_version`, `available_version?`, `notes?`, `pub_date?`, `checked_at?`, `error?`.

`list_threads` reads only locally stored mail. It accepts optional `before` (the prior page’s final `[last_message_at, id]` pair), `limit` (capped at 100), `text`, `sender`, `recipient`, `subject`, `account_id`, `space_id`, `category_id`, `sub_category_id`, `needs_reply`, `folder`, `is_unread`, `is_starred`, `after` (`YYYY-MM-DD` or RFC3339 inclusive lower bound), `before_date` (`YYYY-MM-DD` or RFC3339 exclusive upper bound), and `has_attachments` filters. Results are ordered by indexed last message time and thread ID, both descending. Search includes archived mail (unless `folder` restricts it) and excludes trashed mail; results reflect only messages already synced to the local store. `text` queries run against the local FTS5 index (HTML-stripped visible body text, subject, snippet, sender, and recipients) supporting multi-term AND, prefix matching, `"quoted phrases"`, `-negation`, and diacritic folding.

### Events (`HEARTH_EVENTS`)
| Event Name | Payload Type |
|---|---|
| `hearth://sync-progress` | `SyncProgressEvent` (`account_id`, `phase`, `processed`, `total?`, `done`, `updated_at`, `error_kind?` incl. `"service_unavailable"`, `retry_after_secs?`, `retry_at?`, `retrying_silently?`, `needs_user_action?`, `action_reason?`, `first_failed_at?`, `consecutive_failures?`). Each `syncing` start ends with `done=true` and phase `complete` or `failed`. |
| `hearth://sync-health-changed` | `AccountSyncHealth` (`account_id`, `provider`, `state`: `"idle"` \| `"syncing"` \| `"retrying"` \| `"needs_action"`, `needs_user_action`, `action_reason?`: `"auth_reconnect_required"` \| `"retry_exhausted"`, `error_kind?`, `error?`, `first_failed_at?`, `next_retry_at?`, `consecutive_failures`, `pending_ops_count`, `updated_at`). |
| `hearth://thread-updated` | `ThreadUpdatedEvent` (`account_id`, `thread_id`, `category_id?`, `reason`) |
| `hearth://op-status` | `OpStatusEvent` (`op_id`, `account_id`, `thread_id`, `status`, `error?`, `retrying_silently?`). Transient op retries stay `status: "pending"`, `retrying_silently: true`, `reverted: false`. |
| `hearth://network-logged` | `NetworkLoggedEvent` (`entry: NetworkLogEntry`) |
| `hearth://provider-health` | `ProviderHealthEvent` (`health: ProviderHealth`) |
| `hearth://config-updated` | `ConfigUpdatedEvent` (`config: AppConfig`) |
| `hearth://zoom` | `ZoomAction` (`"in"` \| `"out"` \| `"reset"`), emitted by the native View menu (⌘= / ⌘- / ⌘0) |
| `hearth://update-status` | `UpdateCheckResult`, emitted after every update check (manual or automatic) |
| `hearth://oauth-complete` | `OAuthCompleteEvent` (`provider`, `status`: `"connected"` \| `"failed"`, `account?`, `error?`) |
| `attachment-progress` | `AttachmentProgressEvent` (`request_id`, `phase`: `"preparing"` \| `"choose_location"` \| `"downloading"` \| `"saving"` \| `"saved"`) |
| `hearth://storage-status` | `StorageStatus` (`status`: `"ready"` \| `"migrating"` \| `"locked"`, `encrypted`, `show_progress`, `message?`, `unlock_error_reason?`, `detail?`) |
