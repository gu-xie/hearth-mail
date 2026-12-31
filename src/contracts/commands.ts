import { invoke } from "@tauri-apps/api/core";
import type {
  Account,
  AccountConnectionCheck,
  AccountDraftSyncOverride,
  AccountSyncHealth,
  AccountTabSourceInfo,
  AddDraftAttachmentFromBytesRequest,
  AddDraftAttachmentFromPathRequest,
  AddDraftAttachmentResult,
  AiDiscoveryResult,
  AppConfig,
  AttachmentInfo,
  AttachmentPreviewResult,
  AttachmentSaveResult,
  BackgroundSendHelperStatus,
  Category,
  ClassifyBacklogRequest,
  ClassifyBacklogResult,
  ClassifyThreadRequest,
  CommitSweepRequest,
  CommitSweepResult,
  ConfirmQuitResult,
  ConnectImapAccountResult,
  ConnectionsHealth,
  ContactIndexState,
  ContactSearchRequest,
  ContactSourcesStatus,
  ContactSuggestion,
  CreateSpaceRequest,
  DecisionResponse,
  DefaultMailAppStatus,
  DisconnectAccountResult,
  DraftAttachmentItem,
  DraftRequest,
  DraftResponse,
  DraftSyncState,
  EnqueueOpRequest,
  ExportedSettingsProfile,
  FetchAiProviderModelsRequest,
  FetchAiProviderModelsResult,
  FetchedThread,
  ForgottenContact,
  GmailOAuthClientStatus,
  ImapAccountConfig,
  ImapConnectionParams,
  ImapConnectionTestResult,
  ImportMessageAttachmentRequest,
  ImportMessageInlineImageRequest,
  SweepPlan,
  SweepPlanRequest,
  SweepRun,
  UndoSweepResult,
  ImportSettingsProfileResult,
  InstallLocationStatus,
  ListThreadsRequest,
  MailProviderKind,
  MailtoPayload,
  NetworkLogEntry,
  OAuthLoginStart,
  Operation,
  OpQueueItem,
  OutboxItem,
  PrivacyBadge,
  ProviderHealth,
  PullGmailDraftsRequest,
  PullGmailDraftsResult,
  PushGmailDraftRequest,
  PushGmailDraftResult,
  QueuedSendRequest,
  QueueSendResult,
  QuitWithQueuedChoice,
  ReconnectImapAccountRequest,
  ReconnectImapAccountResult,
  ReleaseNotesResult,
  ResetEncryptedMailCacheResult,
  SendAllQueuedResult,
  SemanticSearchRerankRequest,
  SemanticSearchRerankResult,
  SenderBundlePref,
  SenderRule,
  SenderRuleSource,
  SmartRule,
  SendIntentCheckResult,
  SendIntentRecord,
  SendMessageRequest,
  SendQueuedNowResult,
  SendResult,
  CalDavAccountSummary,
  CalDavSyncResult,
  CalDavTestResult,
  Calendar,
  CalendarEvent,
  ConnectCalDavRequest,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  CreateSmartRuleRequest,
  GoogleCalendarAccountStatus,
  GoogleCalendarSyncResult,
  TestCalDavRequest,
  ImportIcsRequest,
  ImportIcsResult,
  ListCalendarEventsRequest,
  PrivateEventNote,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
  Space,
  StorageStatus,
  SwitchAccountToAppPasswordRequest,
  SwitchAccountToAppPasswordResult,
  SyncResult,
  SyncTriggerReason,
  TestClassifySampleRequest,
  TestClassifySampleResult,
  Thread,
  ThreadSummaryResponse,
  UndoQueuedSendResult,
  UnsubscribeResult,
  UpdateCheckResult,
  UpdateDraftAttachmentRequest,
  UpdateSmartRuleRequest,
  UpdateSpaceRequest,
  UpsertSenderRuleRequest,
  WhatsNewState,
} from "./types";
import type { NotificationOpenScheduledEvent } from "./events";

export const HEARTH_COMMANDS = {
  OPEN_POPOUT: "open_popout",
  OPEN_MAIN_SETTINGS: "open_main_settings",
  LIST_ACCOUNTS: "list_accounts",
  LIST_SPACES: "list_spaces",
  CREATE_SPACE: "create_space",
  UPDATE_SPACE: "update_space",
  DELETE_SPACE: "delete_space",
  ASSIGN_ACCOUNT_SPACE: "assign_account_space",
  GET_ACTIVE_SPACE: "get_active_space",
  SET_ACTIVE_SPACE: "set_active_space",
  PLAN_SWEEP: "plan_sweep",
  COMMIT_SWEEP_RUN: "commit_sweep_run",
  UNDO_SWEEP_RUN: "undo_sweep_run",
  LIST_SWEEP_RUNS: "list_sweep_runs",
  LIST_CALENDARS: "list_calendars",
  CREATE_CALENDAR: "create_calendar",
  UPDATE_CALENDAR: "update_calendar",
  DELETE_CALENDAR: "delete_calendar",
  LIST_CALENDAR_EVENTS: "list_calendar_events",
  CREATE_CALENDAR_EVENT: "create_calendar_event",
  UPDATE_CALENDAR_EVENT: "update_calendar_event",
  DELETE_CALENDAR_EVENT: "delete_calendar_event",
  GET_PRIVATE_EVENT_NOTE: "get_private_event_note",
  SET_PRIVATE_EVENT_NOTE: "set_private_event_note",
  IMPORT_ICS_EVENTS: "import_ics_events",
  EXPORT_CALENDAR_ICS: "export_calendar_ics",
  TEST_CALDAV_CONNECTION: "test_caldav_connection",
  CONNECT_CALDAV_ACCOUNT: "connect_caldav_account",
  LIST_CALDAV_ACCOUNTS: "list_caldav_accounts",
  REMOVE_CALDAV_ACCOUNT: "remove_caldav_account",
  SYNC_CALDAV_CALENDARS: "sync_caldav_calendars",
  LIST_GOOGLE_CALENDAR_ACCOUNTS: "list_google_calendar_accounts",
  CONNECT_GOOGLE_CALENDAR: "connect_google_calendar",
  DISCONNECT_GOOGLE_CALENDAR: "disconnect_google_calendar",
  SYNC_GOOGLE_CALENDARS: "sync_google_calendars",
  START_OAUTH_LOGIN: "start_oauth_login",
  REMOVE_ACCOUNT: "remove_account",
  TRIGGER_SYNC: "trigger_sync",
  GET_SYNC_STATUS: "get_sync_status",
  NOTIFY_SYNC_TRIGGER: "notify_sync_trigger",
  CHECK_ACCOUNT_CONNECTION: "check_account_connection",
  LIST_CATEGORIES: "list_categories",
  LIST_THREADS: "list_threads",
  GET_THREAD: "get_thread",
  OPEN_ATTACHMENT_IN_PROVIDER: "open_attachment_in_provider",
  LIST_MESSAGE_ATTACHMENTS: "list_message_attachments",
  RESOLVE_MESSAGE_INLINE_IMAGES: "resolve_message_inline_images",
  SAVE_MESSAGE_ATTACHMENT: "save_message_attachment",
  PREVIEW_MESSAGE_ATTACHMENT: "preview_message_attachment",
  CANCEL_ATTACHMENT_DOWNLOAD: "cancel_attachment_download",
  ENQUEUE_OP: "enqueue_op",
  UNDO_OP: "undo_op",
  LIST_UNRESOLVED_OPS: "list_unresolved_ops",
  RETRY_FAILED_OPS: "retry_failed_ops",
  SEND_MESSAGE: "send_message",
  QUEUE_SEND: "queue_send",
  LIST_OUTBOX: "list_outbox",
  LIST_SCHEDULED_SENDS: "list_scheduled_sends",
  RESCHEDULE_QUEUED_SEND: "reschedule_queued_send",
  CANCEL_SCHEDULED_SEND: "cancel_scheduled_send",
  RESTORE_CANCELED_SCHEDULED_SEND: "restore_canceled_scheduled_send",
  GET_BACKGROUND_SEND_HELPER_STATUS: "get_background_send_helper_status",
  SET_BACKGROUND_SEND_HELPER_ENABLED: "set_background_send_helper_enabled",
  OPEN_BACKGROUND_HELPER_OS_SETTINGS: "open_background_helper_os_settings",
  TAKE_PENDING_SCHEDULED_NOTIFICATION: "take_pending_scheduled_notification",
  UNDO_QUEUED_SEND: "undo_queued_send",
  EDIT_QUEUED_SEND: "edit_queued_send",
  SEND_QUEUED_NOW: "send_queued_now",
  RETRY_QUEUED_SEND: "retry_queued_send",
  SEND_ALL_QUEUED_NOW: "send_all_queued_now",
  CONFIRM_QUIT_WITH_QUEUED: "confirm_quit_with_queued",
  CHECK_SEND_INTENT: "check_send_intent",
  LIST_PENDING_SEND_INTENTS: "list_pending_send_intents",
  CLASSIFY_THREAD: "classify_thread",
  CLASSIFY_BACKLOG: "classify_backlog",
  CHECK_CLASSIFIER_HEALTH: "check_classifier_health",
  TEST_CLASSIFY_SAMPLE: "test_classify_sample",
  GENERATE_DRAFT: "generate_draft",
  CANCEL_DRAFT_REQUEST: "cancel_draft_request",
  SUMMARIZE_THREAD: "summarize_thread",
  GET_CONFIG: "get_config",
  SAVE_CONFIG: "save_config",
  EXPORT_SETTINGS_PROFILE: "export_settings_profile",
  IMPORT_SETTINGS_PROFILE: "import_settings_profile",
  GET_PRIVACY_BADGE: "get_privacy_badge",
  LIST_NETWORK_LOG: "list_network_log",
  SET_PROVIDER_SECRET: "set_provider_secret",
  HAS_PROVIDER_SECRET: "has_provider_secret",
  DELETE_PROVIDER_SECRET: "delete_provider_secret",
  SET_ZOOM: "set_zoom",
  CHECK_FOR_UPDATE: "check_for_update",
  GET_UPDATE_STATUS: "get_update_status",
  GET_RELEASE_NOTES: "get_release_notes",
  GET_WHATS_NEW_STATE: "get_whats_new_state",
  SET_WHATS_NEW_LAST_SEEN_VERSION: "set_whats_new_last_seen_version",
  INSTALL_UPDATE: "install_update",
  GET_INSTALL_LOCATION_STATUS: "get_install_location_status",
  MOVE_TO_APPLICATIONS: "move_to_applications",
  DISMISS_MOVE_TO_APPLICATIONS: "dismiss_move_to_applications",
  RELAUNCH_APP: "relaunch_app",
  GET_GMAIL_OAUTH_CLIENT_STATUS: "get_gmail_oauth_client_status",
  OPEN_EXTERNAL_URL: "open_external_url",
  OPEN_EMAIL_LINK: "open_email_link",
  UNSUBSCRIBE_THREAD: "unsubscribe_thread",
  DISCOVER_AI_SERVERS: "discover_ai_servers",
  FETCH_AI_PROVIDER_MODELS: "fetch_ai_provider_models",
  GET_CONNECTIONS_HEALTH: "get_connections_health",
  LIST_SENDER_RULES: "list_sender_rules",
  UPSERT_SENDER_RULE: "upsert_sender_rule",
  DELETE_SENDER_RULE: "delete_sender_rule",
  LIST_SENDER_BUNDLE_PREFS: "list_sender_bundle_prefs",
  SET_SENDER_BUNDLE_ENABLED: "set_sender_bundle_enabled",
  LIST_SMART_RULES: "list_smart_rules",
  CREATE_SMART_RULE: "create_smart_rule",
  UPDATE_SMART_RULE: "update_smart_rule",
  DELETE_SMART_RULE: "delete_smart_rule",
  RERANK_SEARCH: "rerank_search",
  REVERT_MOVE_CATEGORY_SENDER_RULE: "revert_move_category_sender_rule",
  LIST_ACCOUNT_TAB_SOURCES: "list_account_tab_sources",
  TEST_IMAP_CONNECTION: "test_imap_connection",
  CONNECT_IMAP_ACCOUNT: "connect_imap_account",
  RECONNECT_IMAP_ACCOUNT: "reconnect_imap_account",
  SWITCH_ACCOUNT_TO_APP_PASSWORD: "switch_account_to_app_password",
  LIST_IMAP_ACCOUNT_CONFIGS: "list_imap_account_configs",
  SEARCH_CONTACTS: "search_contacts",
  FORGET_CONTACT: "forget_contact",
  RESTORE_CONTACT: "restore_contact",
  LIST_FORGOTTEN_CONTACTS: "list_forgotten_contacts",
  GET_CONTACT_INDEX_STATUS: "get_contact_index_status",
  SET_CONTACT_SELF_ALIASES: "set_contact_self_aliases",
  GET_CONTACT_SOURCES_STATUS: "get_contact_sources_status",
  SET_MACOS_CONTACTS_ENABLED: "set_macos_contacts_enabled",
  REFRESH_MACOS_CONTACTS: "refresh_macos_contacts",
  SET_GOOGLE_PEOPLE_CONTACTS_ENABLED: "set_google_people_contacts_enabled",
  REFRESH_GOOGLE_PEOPLE_CONTACTS: "refresh_google_people_contacts",
  GRANT_GOOGLE_PEOPLE_CONTACTS_ACCESS: "grant_google_people_contacts_access",
  DISMISS_GOOGLE_CONTACTS_RECONNECT_BANNER:
    "dismiss_google_contacts_reconnect_banner",
  TAKE_PENDING_MAILTO_LINKS: "take_pending_mailto_links",
  GET_DEFAULT_MAIL_APP_STATUS: "get_default_mail_app_status",
  SET_DEFAULT_MAIL_APP: "set_default_mail_app",
  GET_STORAGE_STATUS: "get_storage_status",
  RESET_ENCRYPTED_MAIL_CACHE: "reset_encrypted_mail_cache",
  RETRY_UNLOCK_STORAGE: "retry_unlock_storage",
  TOGGLE_WINDOW_MENU: "toggle_window_menu",
  SET_WINDOW_MENU_VISIBLE: "set_window_menu_visible",
  START_WINDOW_DRAG: "start_window_drag",
  PICK_DRAFT_ATTACHMENTS: "pick_draft_attachments",
  ADD_DRAFT_ATTACHMENT_FROM_PATH: "add_draft_attachment_from_path",
  ADD_DRAFT_ATTACHMENT_FROM_BYTES: "add_draft_attachment_from_bytes",
  CANCEL_DRAFT_ATTACHMENT: "cancel_draft_attachment",
  IMPORT_MESSAGE_ATTACHMENT_TO_DRAFT: "import_message_attachment_to_draft",
  IMPORT_MESSAGE_INLINE_IMAGE_TO_DRAFT: "import_message_inline_image_to_draft",
  LIST_DRAFT_ATTACHMENTS: "list_draft_attachments",
  GET_DRAFT_ATTACHMENT_DATA_URL: "get_draft_attachment_data_url",
  GET_DRAFT_ATTACHMENT_DATA_URLS_BATCH: "get_draft_attachment_data_urls_batch",
  PREVIEW_DRAFT_ATTACHMENT: "preview_draft_attachment",
  UPDATE_DRAFT_ATTACHMENT: "update_draft_attachment",
  REMOVE_DRAFT_ATTACHMENT: "remove_draft_attachment",
  RELEASE_DRAFT_ATTACHMENTS: "release_draft_attachments",
  RECONCILE_DRAFT_ATTACHMENTS: "reconcile_draft_attachments",
  SWEEP_ORPHAN_DRAFT_ATTACHMENTS: "sweep_orphan_draft_attachments",
  CLONE_DRAFT_ATTACHMENTS: "clone_draft_attachments",
  MIGRATE_DRAFT_ATTACHMENTS_ACCOUNT: "migrate_draft_attachments_account",
  GET_DRAFT_SYNC_STATE: "get_draft_sync_state",
  COMPLETE_DRAFT_SYNC_DISCLOSURE: "complete_draft_sync_disclosure",
  SET_ACCOUNT_DRAFT_SYNC: "set_account_draft_sync",
  DISMISS_ACCOUNT_DRAFT_SYNC_NOTICE: "dismiss_account_draft_sync_notice",
  PUSH_GMAIL_DRAFT: "push_gmail_draft",
  PULL_GMAIL_DRAFTS: "pull_gmail_drafts",
  DELETE_GMAIL_DRAFT: "delete_gmail_draft",
} as const;

export const hearthApi = {
  openMainSettings: (): Promise<void> =>
    invoke(HEARTH_COMMANDS.OPEN_MAIN_SETTINGS),

  listAccounts: (): Promise<Account[]> =>
    invoke(HEARTH_COMMANDS.LIST_ACCOUNTS),

  startOAuthLogin: (
    provider: MailProviderKind,
    accountId?: string,
  ): Promise<OAuthLoginStart> => {
    const payload: Record<string, unknown> = { provider };
    if (accountId) payload.accountId = accountId;
    return invoke(HEARTH_COMMANDS.START_OAUTH_LOGIN, payload);
  },

  removeAccount: (accountId: string): Promise<DisconnectAccountResult> =>
    invoke(HEARTH_COMMANDS.REMOVE_ACCOUNT, { accountId }),

  triggerSync: (accountId: string): Promise<SyncResult> =>
    invoke(HEARTH_COMMANDS.TRIGGER_SYNC, { accountId }),

  getSyncStatus: (): Promise<AccountSyncHealth[]> =>
    invoke(HEARTH_COMMANDS.GET_SYNC_STATUS),

  notifySyncTrigger: (reason: SyncTriggerReason): Promise<void> =>
    invoke(HEARTH_COMMANDS.NOTIFY_SYNC_TRIGGER, { reason }),

  checkAccountConnection: (accountId: string): Promise<AccountConnectionCheck> =>
    invoke(HEARTH_COMMANDS.CHECK_ACCOUNT_CONNECTION, { accountId }),

  listCategories: (): Promise<Category[]> =>
    invoke(HEARTH_COMMANDS.LIST_CATEGORIES),

  listThreads: (query: ListThreadsRequest = {}): Promise<Thread[]> =>
    invoke(HEARTH_COMMANDS.LIST_THREADS, { query }),

  getThread: (threadId: string): Promise<FetchedThread> =>
    invoke(HEARTH_COMMANDS.GET_THREAD, { threadId }),

  openAttachmentInProvider: (threadId: string, messageId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.OPEN_ATTACHMENT_IN_PROVIDER, { threadId, messageId }),

  listMessageAttachments: (
    threadId: string,
    messageId: string,
  ): Promise<AttachmentInfo[]> =>
    invoke(HEARTH_COMMANDS.LIST_MESSAGE_ATTACHMENTS, { threadId, messageId }),

  resolveMessageInlineImages: (
    threadId: string,
    messageId: string,
    contentIds: string[],
  ): Promise<Record<string, string>> =>
    invoke(HEARTH_COMMANDS.RESOLVE_MESSAGE_INLINE_IMAGES, {
      threadId,
      messageId,
      contentIds,
    }),

  saveMessageAttachment: (
    threadId: string,
    messageId: string,
    partId: string,
    requestId: string,
  ): Promise<AttachmentSaveResult> =>
    invoke(HEARTH_COMMANDS.SAVE_MESSAGE_ATTACHMENT, {
      threadId,
      messageId,
      partId,
      requestId,
    }),

  previewMessageAttachment: (
    threadId: string,
    messageId: string,
    partId: string,
    requestId: string,
    openNative?: boolean,
  ): Promise<AttachmentPreviewResult> =>
    invoke(HEARTH_COMMANDS.PREVIEW_MESSAGE_ATTACHMENT, {
      threadId,
      messageId,
      partId,
      requestId,
      openNative: openNative ?? false,
    }),

  cancelAttachmentDownload: (requestId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.CANCEL_ATTACHMENT_DOWNLOAD, { requestId }),

  enqueueOp: (req: EnqueueOpRequest): Promise<Operation> =>
    invoke(HEARTH_COMMANDS.ENQUEUE_OP, { req }),

  undoOp: (opId: string): Promise<Operation> =>
    invoke(HEARTH_COMMANDS.UNDO_OP, { opId }),

  listUnresolvedOps: (accountId?: string | null): Promise<OpQueueItem[]> =>
    invoke(HEARTH_COMMANDS.LIST_UNRESOLVED_OPS, { accountId: accountId ?? null }),

  retryFailedOps: (
    accountId?: string | null,
    opIds?: string[] | null,
  ): Promise<number> =>
    invoke(HEARTH_COMMANDS.RETRY_FAILED_OPS, {
      accountId: accountId ?? null,
      opIds: opIds ?? null,
    }),

  /**
   * HARD RULE #1: Only call directly from an explicit user Send button click.
   */
  sendMessage: (
    req: SendMessageRequest,
    idempotencyKey?: string,
  ): Promise<SendResult> => {
    if (req.user_confirmed_send !== true) {
      return Promise.reject(
        new Error("sendMessage requires explicit user_confirmed_send === true"),
      );
    }
    return invoke(HEARTH_COMMANDS.SEND_MESSAGE, {
      req,
      idempotencyKey: idempotencyKey ?? null,
    });
  },

  checkSendIntent: (idempotencyKey: string): Promise<SendIntentCheckResult> =>
    invoke(HEARTH_COMMANDS.CHECK_SEND_INTENT, { idempotencyKey }),

  /**
   * Queues a user-confirmed send using the configured send delay (or sends immediately when delay is 0).
   */
  queueSend: (req: QueuedSendRequest): Promise<QueueSendResult> => {
    if (req.user_confirmed_send !== true) {
      return Promise.reject(
        new Error("queueSend requires explicit user_confirmed_send === true"),
      );
    }
    return invoke(HEARTH_COMMANDS.QUEUE_SEND, { req });
  },

  listOutbox: (accountId?: string | null): Promise<OutboxItem[]> =>
    invoke(HEARTH_COMMANDS.LIST_OUTBOX, { accountId: accountId ?? null }),

  listScheduledSends: (accountId?: string | null): Promise<OutboxItem[]> =>
    invoke(HEARTH_COMMANDS.LIST_SCHEDULED_SENDS, {
      accountId: accountId ?? null,
    }),

  rescheduleQueuedSend: (id: string, sendAt: string): Promise<OutboxItem> =>
    invoke(HEARTH_COMMANDS.RESCHEDULE_QUEUED_SEND, { id, sendAt }),

  cancelScheduledSend: (id: string): Promise<UndoQueuedSendResult> =>
    invoke(HEARTH_COMMANDS.CANCEL_SCHEDULED_SEND, { id }),

  restoreCanceledScheduledSend: (
    id: string,
    sendAt?: string | null,
  ): Promise<OutboxItem> =>
    invoke(HEARTH_COMMANDS.RESTORE_CANCELED_SCHEDULED_SEND, {
      id,
      sendAt: sendAt ?? null,
    }),

  getBackgroundSendHelperStatus: (): Promise<BackgroundSendHelperStatus> =>
    invoke(HEARTH_COMMANDS.GET_BACKGROUND_SEND_HELPER_STATUS),

  setBackgroundSendHelperEnabled: (
    enabled: boolean,
  ): Promise<BackgroundSendHelperStatus> =>
    invoke(HEARTH_COMMANDS.SET_BACKGROUND_SEND_HELPER_ENABLED, { enabled }),

  openBackgroundHelperOsSettings: (): Promise<void> =>
    invoke(HEARTH_COMMANDS.OPEN_BACKGROUND_HELPER_OS_SETTINGS),

  takePendingScheduledNotification:
    (): Promise<NotificationOpenScheduledEvent | null> =>
      invoke(HEARTH_COMMANDS.TAKE_PENDING_SCHEDULED_NOTIFICATION),

  undoQueuedSend: (id: string): Promise<UndoQueuedSendResult> =>
    invoke(HEARTH_COMMANDS.UNDO_QUEUED_SEND, { id }),

  editQueuedSend: (id: string): Promise<UndoQueuedSendResult> =>
    invoke(HEARTH_COMMANDS.EDIT_QUEUED_SEND, { id }),

  sendQueuedNow: (id: string): Promise<SendQueuedNowResult> =>
    invoke(HEARTH_COMMANDS.SEND_QUEUED_NOW, { id }),

  retryQueuedSend: (id: string): Promise<OutboxItem> =>
    invoke(HEARTH_COMMANDS.RETRY_QUEUED_SEND, { id }),

  sendAllQueuedNow: (): Promise<SendAllQueuedResult> =>
    invoke(HEARTH_COMMANDS.SEND_ALL_QUEUED_NOW),

  confirmQuitWithQueued: (
    choice: QuitWithQueuedChoice,
  ): Promise<ConfirmQuitResult> =>
    invoke(HEARTH_COMMANDS.CONFIRM_QUIT_WITH_QUEUED, { choice }),

  listPendingSendIntents: (): Promise<SendIntentRecord[]> =>
    invoke(HEARTH_COMMANDS.LIST_PENDING_SEND_INTENTS),

  classifyThread: (req: ClassifyThreadRequest): Promise<DecisionResponse> =>
    invoke(HEARTH_COMMANDS.CLASSIFY_THREAD, { req }),

  classifyBacklog: (
    req: ClassifyBacklogRequest = {},
  ): Promise<ClassifyBacklogResult> =>
    invoke(HEARTH_COMMANDS.CLASSIFY_BACKLOG, { req }),

  checkClassifierHealth: (profileId?: string): Promise<ProviderHealth> =>
    invoke(HEARTH_COMMANDS.CHECK_CLASSIFIER_HEALTH, {
      profileId: profileId ?? null,
    }),

  generateDraft: (req: DraftRequest): Promise<DraftResponse> =>
    invoke(HEARTH_COMMANDS.GENERATE_DRAFT, { req }),

  cancelDraftRequest: (requestId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.CANCEL_DRAFT_REQUEST, { requestId }),

  /** Generates a local-first TL;DR, key points, action items, and review-only quick replies for a thread. */
  summarizeThread: (
    threadId: string,
    forceRefresh = false,
  ): Promise<ThreadSummaryResponse> =>
    invoke(HEARTH_COMMANDS.SUMMARIZE_THREAD, { threadId, forceRefresh }),

  getConfig: (): Promise<AppConfig> => invoke(HEARTH_COMMANDS.GET_CONFIG),

  saveConfig: (config: AppConfig): Promise<AppConfig> =>
    invoke(HEARTH_COMMANDS.SAVE_CONFIG, { config }),

  getPrivacyBadge: (url: string): Promise<PrivacyBadge> =>
    invoke(HEARTH_COMMANDS.GET_PRIVACY_BADGE, { url }),

  listNetworkLog: (limit?: number): Promise<NetworkLogEntry[]> =>
    invoke(HEARTH_COMMANDS.LIST_NETWORK_LOG, { limit: limit ?? null }),

  setProviderSecret: (itemKey: string, value: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.SET_PROVIDER_SECRET, { itemKey, value }),

  hasProviderSecret: (itemKey: string): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.HAS_PROVIDER_SECRET, { itemKey }),

  deleteProviderSecret: (itemKey: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_PROVIDER_SECRET, { itemKey }),

  setZoom: (factor: number): Promise<number> =>
    invoke(HEARTH_COMMANDS.SET_ZOOM, { factor }),

  /**
   * Checks the single approved endpoint (GitHub Releases `latest.json`). Returns status
   * `disabled` without any network request while `privacy.local_only_mode` is on.
   */
  checkForUpdate: (): Promise<UpdateCheckResult> =>
    invoke(HEARTH_COMMANDS.CHECK_FOR_UPDATE),

  getUpdateStatus: (): Promise<UpdateCheckResult> =>
    invoke(HEARTH_COMMANDS.GET_UPDATE_STATUS),

  /**
   * Fetches release notes for `fromVersion < v <= toVersion` (or `v == toVersion` when
   * `fromVersion` is omitted) via the Rust updater (cached per session, logged in `network_log`,
   * gated by `privacy.local_only_mode`). Never blocks or affects installing updates.
   */
  getReleaseNotes: (
    fromVersion: string | null | undefined,
    toVersion: string,
  ): Promise<ReleaseNotesResult> =>
    invoke(HEARTH_COMMANDS.GET_RELEASE_NOTES, {
      fromVersion: fromVersion ?? null,
      toVersion,
    }),

  /** Reads the running app version and last-seen "What's new" version from SQLite `app_metadata`. */
  getWhatsNewState: (): Promise<WhatsNewState> =>
    invoke(HEARTH_COMMANDS.GET_WHATS_NEW_STATE),

  /** Persists the last-seen "What's new" version in SQLite `app_metadata`. */
  setWhatsNewLastSeenVersion: (version: string): Promise<string> =>
    invoke(HEARTH_COMMANDS.SET_WHATS_NEW_LAST_SEEN_VERSION, { version }),

  /**
   * Downloads, verifies and installs the update found by the last check. Only call from an
   * explicit user click; relaunch with `relaunchApp()` afterwards.
   */
  installUpdate: (): Promise<void> => invoke(HEARTH_COMMANDS.INSTALL_UPDATE),

  getInstallLocationStatus: (): Promise<InstallLocationStatus> =>
    invoke(HEARTH_COMMANDS.GET_INSTALL_LOCATION_STATUS),

  moveToApplications: (): Promise<void> =>
    invoke(HEARTH_COMMANDS.MOVE_TO_APPLICATIONS),

  dismissMoveToApplications: (): Promise<void> =>
    invoke(HEARTH_COMMANDS.DISMISS_MOVE_TO_APPLICATIONS),

  relaunchApp: (allowQueued?: boolean): Promise<void> =>
    allowQueued === undefined
      ? invoke(HEARTH_COMMANDS.RELAUNCH_APP)
      : invoke(HEARTH_COMMANDS.RELAUNCH_APP, { allowQueued }),

  getGmailOAuthClientStatus: (): Promise<GmailOAuthClientStatus> =>
    invoke(HEARTH_COMMANDS.GET_GMAIL_OAUTH_CLIENT_STATUS),

  /** Opens an allow-listed provider setup, sign-in, or Hearth Mail page in the browser. */
  openExternalUrl: (url: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.OPEN_EXTERNAL_URL, { url }),

  /** Opens an http(s)/mailto link clicked inside an email body in the default browser. */
  openEmailLink: (url: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.OPEN_EMAIL_LINK, { url }),

  /**
   * Scans this Mac (no host) or one LAN host for Ollama / LM Studio / llama.cpp / vLLM and lists
   * their models. Public hosts are refused; every probe is recorded in the network log.
   */
  discoverAiServers: (host?: string | null): Promise<AiDiscoveryResult> =>
    invoke(HEARTH_COMMANDS.DISCOVER_AI_SERVERS, { host: host?.trim() || null }),

  /**
   * Validates an AI provider connection (using an inline or stored API key) and fetches its
   * available model list. Respects local-only mode and logs the request without storing the key.
   */
  fetchAiProviderModels: (
    req: FetchAiProviderModelsRequest,
  ): Promise<FetchAiProviderModelsResult> =>
    invoke(HEARTH_COMMANDS.FETCH_AI_PROVIDER_MODELS, { req }),

  /** Offline snapshot of account tokens, sync freshness, the OAuth client and AI endpoints. */
  getConnectionsHealth: (): Promise<ConnectionsHealth> =>
    invoke(HEARTH_COMMANDS.GET_CONNECTIONS_HEALTH),

  listSenderRules: (
    source?: SenderRuleSource | null,
    accountId?: string | null,
  ): Promise<SenderRule[]> =>
    invoke(HEARTH_COMMANDS.LIST_SENDER_RULES, {
      source: source ?? null,
      accountId: accountId ?? null,
    }),

  upsertSenderRule: (req: UpsertSenderRuleRequest): Promise<SenderRule> =>
    invoke(HEARTH_COMMANDS.UPSERT_SENDER_RULE, { req }),

  deleteSenderRule: (ruleId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_SENDER_RULE, { ruleId }),

  listSenderBundlePrefs: (): Promise<SenderBundlePref[]> =>
    invoke(HEARTH_COMMANDS.LIST_SENDER_BUNDLE_PREFS),

  setSenderBundleEnabled: (
    senderKey: string,
    enabled: boolean,
    displayName?: string | null,
  ): Promise<SenderBundlePref> =>
    invoke(HEARTH_COMMANDS.SET_SENDER_BUNDLE_ENABLED, {
      senderKey,
      enabled,
      displayName: displayName ?? null,
    }),

  revertMoveCategorySenderRule: (opId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.REVERT_MOVE_CATEGORY_SENDER_RULE, { opId }),

  /** Lists per-account tab sources (`"gmail"` -> Tabs from Gmail, `"hearth"` -> Tabs by Hearth). */
  listAccountTabSources: (): Promise<AccountTabSourceInfo[]> =>
    invoke(HEARTH_COMMANDS.LIST_ACCOUNT_TAB_SOURCES),

  /** Tests IMAP login, folder listing, and SMTP login. Sends nothing and saves nothing. */
  testImapConnection: (
    req: ImapConnectionParams,
  ): Promise<ImapConnectionTestResult> =>
    invoke(HEARTH_COMMANDS.TEST_IMAP_CONNECTION, { req }),

  /** Tests and connects an IMAP account, storing the app password only in Keychain. */
  connectImapAccount: (
    req: ImapConnectionParams,
  ): Promise<ConnectImapAccountResult> =>
    invoke(HEARTH_COMMANDS.CONNECT_IMAP_ACCOUNT, { req }),

  /** Updates the Keychain app password for an IMAP account needing reconnect. */
  reconnectImapAccount: (
    req: ReconnectImapAccountRequest,
  ): Promise<ReconnectImapAccountResult> =>
    invoke(HEARTH_COMMANDS.RECONNECT_IMAP_ACCOUNT, { req }),

  /** Switches an existing Gmail OAuth account to IMAP + app password, preserving thread IDs. */
  switchAccountToAppPassword: (
    req: SwitchAccountToAppPasswordRequest,
  ): Promise<SwitchAccountToAppPasswordResult> =>
    invoke(HEARTH_COMMANDS.SWITCH_ACCOUNT_TO_APP_PASSWORD, { req }),

  /** Lists non-secret IMAP connection configs stored in SQLite. */
  listImapAccountConfigs: (): Promise<ImapAccountConfig[]> =>
    invoke(HEARTH_COMMANDS.LIST_IMAP_ACCOUNT_CONFIGS),

  /** Queries the local SQLite contact index for recipient autocomplete suggestions (no network). */
  searchContacts: (req: ContactSearchRequest): Promise<ContactSuggestion[]> =>
    invoke(HEARTH_COMMANDS.SEARCH_CONTACTS, { req }),

  /** Hides an email address from autocomplete suggestions across accounts. */
  forgetContact: (email: string): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.FORGET_CONTACT, { email }),

  /** Restores a previously forgotten email address so it can be suggested again. */
  restoreContact: (email: string): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.RESTORE_CONTACT, { email }),

  /** Lists all forgotten contact addresses for Settings → Contacts. */
  listForgottenContacts: (): Promise<ForgottenContact[]> =>
    invoke(HEARTH_COMMANDS.LIST_FORGOTTEN_CONTACTS),

  /** Reports local contact-index backfill cursor state per account. */
  getContactIndexStatus: (): Promise<ContactIndexState[]> =>
    invoke(HEARTH_COMMANDS.GET_CONTACT_INDEX_STATUS),

  /** Persists declared self aliases so local indexing and search exclude them. */
  setContactSelfAliases: (aliases: string[]): Promise<string[]> =>
    invoke(HEARTH_COMMANDS.SET_CONTACT_SELF_ALIASES, { aliases }),

  /** Reads contact-source status (macOS Contacts & Google contacts) with zero network calls and no OS permission prompt. */
  getContactSourcesStatus: (): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.GET_CONTACT_SOURCES_STATUS),

  /** Turns macOS Contacts on (prompting for OS permission and syncing names/emails only) or off (deleting all `contacts` rows). */
  setMacosContactsEnabled: (enabled: boolean): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.SET_MACOS_CONTACTS_ENABLED, { enabled }),

  /** Re-syncs macOS Contacts into the local index when the toggle is already enabled. */
  refreshMacosContacts: (): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.REFRESH_MACOS_CONTACTS),

  /** Turns Google contacts on (re-importing immediately when scopes are granted) or off (deleting imported rows for the account). */
  setGooglePeopleContactsEnabled: (
    accountId: string,
    enabled: boolean,
  ): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.SET_GOOGLE_PEOPLE_CONTACTS_ENABLED, {
      accountId,
      enabled,
    }),

  /** Re-syncs saved Google Contacts for an enabled Google account. */
  refreshGooglePeopleContacts: (
    accountId: string,
  ): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.REFRESH_GOOGLE_PEOPLE_CONTACTS, { accountId }),

  /** Runs incremental Google contacts consent for an existing Google account without signing it out or modifying mail tokens. */
  grantGooglePeopleContactsAccess: (
    accountId: string,
  ): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.GRANT_GOOGLE_PEOPLE_CONTACTS_ACCESS, { accountId }),

  /** Permanently dismisses the one-time Google contacts reconnect banner in app_metadata. */
  dismissGoogleContactsReconnectBanner: (): Promise<ContactSourcesStatus> =>
    invoke(HEARTH_COMMANDS.DISMISS_GOOGLE_CONTACTS_RECONNECT_BANNER),

  /** Marks the main webview ready for `hearth://mailto-open` events and returns buffered cold-start links. */
  takePendingMailtoLinks: (): Promise<MailtoPayload[]> =>
    invoke(HEARTH_COMMANDS.TAKE_PENDING_MAILTO_LINKS),

  /** Checks which app is currently the OS default handler for `mailto:` links (no OS prompt). */
  getDefaultMailAppStatus: (): Promise<DefaultMailAppStatus> =>
    invoke(HEARTH_COMMANDS.GET_DEFAULT_MAIL_APP_STATUS),

  /** Asks the OS to set Hearth Mail as the default `mailto:` handler and returns the updated status. */
  setDefaultMailApp: (): Promise<DefaultMailAppStatus> =>
    invoke(HEARTH_COMMANDS.SET_DEFAULT_MAIL_APP),

  /** Returns the current encrypted local mail storage lifecycle status (`ready` | `migrating` | `locked`). */
  getStorageStatus: (): Promise<StorageStatus> =>
    invoke(HEARTH_COMMANDS.GET_STORAGE_STATUS),

  /**
   * Explicitly wipes ONLY the locked local mail cache (+ preview cache), generates a fresh encryption key,
   * recreates the encrypted DB, restores connected accounts from the OS credential store, and starts resync.
   * Requires explicit `confirmed === true` from user confirmation.
   */
  resetEncryptedMailCache: (
    confirmed: true,
  ): Promise<ResetEncryptedMailCacheResult> => {
    if (confirmed !== true) {
      return Promise.reject(
        new Error("resetEncryptedMailCache requires explicit confirmed === true"),
      );
    }
    return invoke(HEARTH_COMMANDS.RESET_ENCRYPTED_MAIL_CACHE, { confirmed });
  },

  /** Re-attempts unlocking the local encrypted mail cache without modifying any files. */
  retryUnlockStorage: (): Promise<StorageStatus> =>
    invoke(HEARTH_COMMANDS.RETRY_UNLOCK_STORAGE),

  /** Toggles the native window menu bar visibility on Windows (no-op returning false on macOS). */
  toggleWindowMenu: (): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.TOGGLE_WINDOW_MENU),

  /** Explicitly shows or hides the native window menu bar on Windows (no-op returning false on macOS). */
  setWindowMenuVisible: (visible: boolean): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.SET_WINDOW_MENU_VISIBLE, { visible }),

  /** Starts a native window drag using the cached macOS mouse-down event (or Tauri start_dragging on Windows). */
  startWindowDrag: (): Promise<void> =>
    invoke(HEARTH_COMMANDS.START_WINDOW_DRAG),

  pickDraftAttachments: (imagesOnly?: boolean): Promise<string[]> =>
    invoke(HEARTH_COMMANDS.PICK_DRAFT_ATTACHMENTS, {
      imagesOnly: imagesOnly ?? false,
    }),

  addDraftAttachmentFromPath: (
    req: AddDraftAttachmentFromPathRequest,
  ): Promise<AddDraftAttachmentResult> =>
    invoke(HEARTH_COMMANDS.ADD_DRAFT_ATTACHMENT_FROM_PATH, { req }),

  addDraftAttachmentFromBytes: (
    req: AddDraftAttachmentFromBytesRequest,
  ): Promise<AddDraftAttachmentResult> =>
    invoke(HEARTH_COMMANDS.ADD_DRAFT_ATTACHMENT_FROM_BYTES, { req }),

  cancelDraftAttachment: (requestId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.CANCEL_DRAFT_ATTACHMENT, { requestId }),

  importMessageAttachmentToDraft: (
    req: ImportMessageAttachmentRequest,
  ): Promise<AddDraftAttachmentResult> =>
    invoke(HEARTH_COMMANDS.IMPORT_MESSAGE_ATTACHMENT_TO_DRAFT, { req }),

  importMessageInlineImageToDraft: (
    req: ImportMessageInlineImageRequest,
  ): Promise<AddDraftAttachmentResult> =>
    invoke(HEARTH_COMMANDS.IMPORT_MESSAGE_INLINE_IMAGE_TO_DRAFT, { req }),

  listDraftAttachments: (
    accountId: string,
    draftId: string,
  ): Promise<DraftAttachmentItem[]> =>
    invoke(HEARTH_COMMANDS.LIST_DRAFT_ATTACHMENTS, { accountId, draftId }),

  getDraftAttachmentDataUrl: (
    accountId: string,
    attachmentId: string,
  ): Promise<string> =>
    invoke(HEARTH_COMMANDS.GET_DRAFT_ATTACHMENT_DATA_URL, {
      accountId,
      attachmentId,
    }),

  getDraftAttachmentDataUrlsBatch: (
    accountId: string,
    attachmentIds: string[],
  ): Promise<Record<string, string>> =>
    invoke(HEARTH_COMMANDS.GET_DRAFT_ATTACHMENT_DATA_URLS_BATCH, {
      accountId,
      attachmentIds,
    }),

  previewDraftAttachment: (
    accountId: string,
    attachmentId: string,
    openNative?: boolean,
  ): Promise<AttachmentPreviewResult> =>
    invoke(HEARTH_COMMANDS.PREVIEW_DRAFT_ATTACHMENT, {
      accountId,
      attachmentId,
      openNative: openNative ?? false,
    }),

  updateDraftAttachment: (
    req: UpdateDraftAttachmentRequest,
  ): Promise<DraftAttachmentItem> =>
    invoke(HEARTH_COMMANDS.UPDATE_DRAFT_ATTACHMENT, { req }),

  removeDraftAttachment: (
    accountId: string,
    draftId: string,
    attachmentId: string,
  ): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.REMOVE_DRAFT_ATTACHMENT, {
      accountId,
      draftId,
      attachmentId,
    }),

  releaseDraftAttachments: (
    accountId: string,
    draftId: string,
  ): Promise<number> =>
    invoke(HEARTH_COMMANDS.RELEASE_DRAFT_ATTACHMENTS, { accountId, draftId }),

  reconcileDraftAttachments: (
    accountId: string,
    draftId: string,
    activeAttachmentIds: string[],
  ): Promise<number> =>
    invoke(HEARTH_COMMANDS.RECONCILE_DRAFT_ATTACHMENTS, {
      accountId,
      draftId,
      activeAttachmentIds,
    }),

  sweepOrphanDraftAttachments: (
    liveDraftIds: string[],
    graceSeconds?: number | null,
  ): Promise<number> =>
    invoke(HEARTH_COMMANDS.SWEEP_ORPHAN_DRAFT_ATTACHMENTS, {
      liveDraftIds,
      graceSeconds: graceSeconds ?? null,
    }),

  cloneDraftAttachments: (
    accountId: string,
    sourceDraftId: string,
    targetDraftId: string,
  ): Promise<DraftAttachmentItem[]> =>
    invoke(HEARTH_COMMANDS.CLONE_DRAFT_ATTACHMENTS, {
      accountId,
      sourceDraftId,
      targetDraftId,
    }),

  migrateDraftAttachmentsAccount: (
    sourceAccountId: string,
    sourceDraftId: string,
    targetAccountId: string,
    targetDraftId: string,
  ): Promise<DraftAttachmentItem[]> =>
    invoke(HEARTH_COMMANDS.MIGRATE_DRAFT_ATTACHMENTS_ACCOUNT, {
      sourceAccountId,
      sourceDraftId,
      targetAccountId,
      targetDraftId,
    }),

  /** Reads one-time draft sync disclosure status and per-account sync preferences. */
  getDraftSyncState: (): Promise<DraftSyncState> =>
    invoke(HEARTH_COMMANDS.GET_DRAFT_SYNC_STATE),

  /** Records one-time draft sync disclosure acknowledgment and optional per-account overrides. */
  completeDraftSyncDisclosure: (
    accountOverrides: AccountDraftSyncOverride[],
  ): Promise<DraftSyncState> =>
    invoke(HEARTH_COMMANDS.COMPLETE_DRAFT_SYNC_DISCLOSURE, {
      accountOverrides,
    }),

  /** Enables or disables Gmail draft sync for a single account. */
  setAccountDraftSync: (
    accountId: string,
    enabled: boolean,
  ): Promise<DraftSyncState> =>
    invoke(HEARTH_COMMANDS.SET_ACCOUNT_DRAFT_SYNC, { accountId, enabled }),

  /** Dismisses the quiet one-time notice for a newly connected Gmail account in Drafts. */
  dismissAccountDraftSyncNotice: (accountId: string): Promise<DraftSyncState> =>
    invoke(HEARTH_COMMANDS.DISMISS_ACCOUNT_DRAFT_SYNC_NOTICE, { accountId }),

  /** Creates or updates a draft in Gmail Drafts (enforcing disclosure, toggle, provider, and 25 MB limit). */
  pushGmailDraft: (req: PushGmailDraftRequest): Promise<PushGmailDraftResult> =>
    invoke(HEARTH_COMMANDS.PUSH_GMAIL_DRAFT, { req }),

  /** Pulls changed remote Gmail drafts and current remote draft IDs for a Gmail account. */
  pullGmailDrafts: (
    req: PullGmailDraftsRequest,
  ): Promise<PullGmailDraftsResult> =>
    invoke(HEARTH_COMMANDS.PULL_GMAIL_DRAFTS, { req }),

  /** Deletes a draft from Gmail Drafts (e.g. on discard or schedule). */
  deleteGmailDraft: (
    accountId: string,
    gmailDraftId: string,
  ): Promise<boolean> =>
    invoke(HEARTH_COMMANDS.DELETE_GMAIL_DRAFT, { accountId, gmailDraftId }),

  /** Lists all local Spaces in stable order, each with its assigned account IDs. */
  listSpaces: (): Promise<Space[]> => invoke(HEARTH_COMMANDS.LIST_SPACES),

  /** Creates a Space with a preset color and optional initial account assignments. */
  createSpace: (req: CreateSpaceRequest): Promise<Space> =>
    invoke(HEARTH_COMMANDS.CREATE_SPACE, {
      req: {
        name: req.name,
        color_preset: req.color_preset,
        account_ids: req.account_ids ?? [],
      },
    }),

  /** Renames a Space, updates its color preset, and optionally replaces its assigned accounts. */
  updateSpace: (req: UpdateSpaceRequest): Promise<Space> =>
    invoke(HEARTH_COMMANDS.UPDATE_SPACE, { req }),

  /** Deletes a Space, unassigning its accounts without deleting any mail. */
  deleteSpace: (spaceId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_SPACE, { spaceId }),

  /** Assigns an account to a Space (moving it out of any previous Space) or unassigns it when null. */
  assignAccountSpace: (
    accountId: string,
    spaceId: string | null,
  ): Promise<void> =>
    invoke(HEARTH_COMMANDS.ASSIGN_ACCOUNT_SPACE, {
      accountId,
      spaceId,
    }),

  /** Reads the persisted active Space ID (or null for All if unset or deleted). */
  getActiveSpace: (): Promise<string | null> =>
    invoke(HEARTH_COMMANDS.GET_ACTIVE_SPACE),

  /** Persists the active Space ID (or clears it to All when null). */
  setActiveSpace: (spaceId: string | null): Promise<string | null> =>
    invoke(HEARTH_COMMANDS.SET_ACTIVE_SPACE, { spaceId }),

  /** Lists all calendars stored in the encrypted local SQLCipher database. */
  listCalendars: (): Promise<Calendar[]> =>
    invoke(HEARTH_COMMANDS.LIST_CALENDARS),

  /** Creates a new local calendar. */
  createCalendar: (req: CreateCalendarRequest): Promise<Calendar> =>
    invoke(HEARTH_COMMANDS.CREATE_CALENDAR, { req }),

  /** Updates a calendar's name, color, Space assignment, or visibility. */
  updateCalendar: (req: UpdateCalendarRequest): Promise<Calendar> =>
    invoke(HEARTH_COMMANDS.UPDATE_CALENDAR, { req }),

  /** Deletes a non-primary calendar and its events. */
  deleteCalendar: (calendarId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_CALENDAR, { calendarId }),

  /** Lists local calendar events optionally scoped by date range, calendar IDs, or Space. */
  listCalendarEvents: (
    req?: ListCalendarEventsRequest,
  ): Promise<CalendarEvent[]> =>
    invoke(HEARTH_COMMANDS.LIST_CALENDAR_EVENTS, { req: req ?? null }),

  /** Creates a local calendar event (never sends external invitations automatically). */
  createCalendarEvent: (
    req: CreateCalendarEventRequest,
  ): Promise<CalendarEvent> =>
    invoke(HEARTH_COMMANDS.CREATE_CALENDAR_EVENT, { req }),

  /** Updates a local calendar event. */
  updateCalendarEvent: (
    req: UpdateCalendarEventRequest,
  ): Promise<CalendarEvent> =>
    invoke(HEARTH_COMMANDS.UPDATE_CALENDAR_EVENT, { req }),

  /** Deletes a local calendar event. */
  deleteCalendarEvent: (eventId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_CALENDAR_EVENT, { eventId }),

  /** Reads strictly local-only private notes for an event (never synced externally). */
  getPrivateEventNote: (eventId: string): Promise<PrivateEventNote | null> =>
    invoke(HEARTH_COMMANDS.GET_PRIVATE_EVENT_NOTE, { eventId }),

  /** Saves strictly local-only private notes for an event in SQLCipher. */
  setPrivateEventNote: (
    eventId: string,
    markdown: string,
  ): Promise<PrivateEventNote> =>
    invoke(HEARTH_COMMANDS.SET_PRIVATE_EVENT_NOTE, { eventId, markdown }),

  /** Parses an RFC 5545 .ics string and imports/updates events locally. */
  importIcsEvents: (req: ImportIcsRequest): Promise<ImportIcsResult> =>
    invoke(HEARTH_COMMANDS.IMPORT_ICS_EVENTS, { req }),

  /** Exports all events in a calendar as an RFC 5545 .ics string (private notes omitted). */
  exportCalendarIcs: (calendarId: string): Promise<string> =>
    invoke(HEARTH_COMMANDS.EXPORT_CALENDAR_ICS, { calendarId }),

  /** Tests direct CalDAV credentials & discovers calendars without saving (logged to network_log). */
  testCaldavConnection: (req: TestCalDavRequest): Promise<CalDavTestResult> =>
    invoke(HEARTH_COMMANDS.TEST_CALDAV_CONNECTION, { req }),

  /** Stores CalDAV app password in OS Keychain / Credential Manager, saves metadata, and syncs calendars. */
  connectCaldavAccount: (
    req: ConnectCalDavRequest,
  ): Promise<CalDavAccountSummary> =>
    invoke(HEARTH_COMMANDS.CONNECT_CALDAV_ACCOUNT, { req }),

  /** Lists configured CalDAV accounts without exposing secrets. */
  listCaldavAccounts: (): Promise<CalDavAccountSummary[]> =>
    invoke(HEARTH_COMMANDS.LIST_CALDAV_ACCOUNTS),

  /** Disconnects a CalDAV account and deletes its secret from OS Keychain / Credential Manager. */
  removeCaldavAccount: (
    accountId: string,
    deleteLocalCalendars = false,
  ): Promise<void> =>
    invoke(HEARTH_COMMANDS.REMOVE_CALDAV_ACCOUNT, {
      accountId,
      deleteLocalCalendars,
    }),

  /** Syncs one or all enabled CalDAV accounts directly into local SQLCipher storage. */
  syncCaldavCalendars: (accountId?: string): Promise<CalDavSyncResult> =>
    invoke(HEARTH_COMMANDS.SYNC_CALDAV_CALENDARS, {
      accountId: accountId ?? null,
    }),

  /** Lists connected Gmail accounts with their Google Calendar incremental-OAuth status. */
  listGoogleCalendarAccounts: (): Promise<GoogleCalendarAccountStatus[]> =>
    invoke(HEARTH_COMMANDS.LIST_GOOGLE_CALENDAR_ACCOUNTS),

  /** Runs incremental Google OAuth for Google Calendar (calendarlist.readonly + calendar.events) and syncs. */
  connectGoogleCalendar: (
    accountId: string,
  ): Promise<GoogleCalendarAccountStatus> =>
    invoke(HEARTH_COMMANDS.CONNECT_GOOGLE_CALENDAR, { accountId }),

  /** Disconnects Google Calendar incremental OAuth tokens without affecting Gmail mail tokens. */
  disconnectGoogleCalendar: (
    accountId: string,
    deleteLocalCalendars = false,
  ): Promise<void> =>
    invoke(HEARTH_COMMANDS.DISCONNECT_GOOGLE_CALENDAR, {
      accountId,
      deleteLocalCalendars,
    }),

  /** Syncs one or all authorized Google Calendar accounts directly via Google Calendar API v3. */
  syncGoogleCalendars: (
    accountId?: string,
  ): Promise<GoogleCalendarSyncResult> =>
    invoke(HEARTH_COMMANDS.SYNC_GOOGLE_CALENDARS, {
      accountId: accountId ?? null,
    }),

  /** Executes a user-confirmed List-Unsubscribe action (RFC 8058 POST, browser link, or compose mailto). */
  unsubscribeThread: (
    threadId: string,
    userConfirmed: boolean,
  ): Promise<UnsubscribeResult> => {
    if (userConfirmed !== true) {
      return Promise.reject(
        new Error("unsubscribeThread requires explicit userConfirmed === true"),
      );
    }
    return invoke(HEARTH_COMMANDS.UNSUBSCRIBE_THREAD, {
      threadId,
      userConfirmed: true,
    });
  },

  /** Exports portable settings as hearth-profile.toml without secrets (zero network calls). */
  exportSettingsProfile: (): Promise<ExportedSettingsProfile> =>
    invoke(HEARTH_COMMANDS.EXPORT_SETTINGS_PROFILE),

  /** Imports portable settings from hearth-profile.toml, rejecting any secret fields (zero network calls). */
  importSettingsProfile: (
    tomlContent: string,
  ): Promise<ImportSettingsProfileResult> =>
    invoke(HEARTH_COMMANDS.IMPORT_SETTINGS_PROFILE, { tomlContent }),

  /** Runs an ephemeral synthetic/pasted sample through one or two classifier profiles (never mutates inbox threads). */
  testClassifySample: (
    req: TestClassifySampleRequest,
  ): Promise<TestClassifySampleResult> =>
    invoke(HEARTH_COMMANDS.TEST_CLASSIFY_SAMPLE, { req }),

  /** Builds a deterministic, local-only Sweep preview plan (zero network or AI calls). */
  planSweep: (req: SweepPlanRequest): Promise<SweepPlan> =>
    invoke(HEARTH_COMMANDS.PLAN_SWEEP, { req }),

  /** Commits a user-confirmed Sweep batch optimistically via op_queue and persists an undoable run. */
  commitSweepRun: (req: CommitSweepRequest): Promise<CommitSweepResult> =>
    invoke(HEARTH_COMMANDS.COMMIT_SWEEP_RUN, { req }),

  /** Reverts a persisted Sweep run, restoring prior archive/unread state atomically. */
  undoSweepRun: (runId: string): Promise<UndoSweepResult> =>
    invoke(HEARTH_COMMANDS.UNDO_SWEEP_RUN, { runId }),

  /** Lists recent Sweep runs (newest first) for audit and undo across restarts. */
  listSweepRuns: (limit?: number): Promise<SweepRun[]> =>
    invoke(HEARTH_COMMANDS.LIST_SWEEP_RUNS, { limit: limit ?? null }),

  /** Lists natural-language Smart Rules evaluated in a single Decisions pass. */
  listSmartRules: (accountId?: string | null): Promise<SmartRule[]> =>
    invoke(HEARTH_COMMANDS.LIST_SMART_RULES, { accountId: accountId ?? null }),

  /** Creates a new natural-language Smart Rule. */
  createSmartRule: (req: CreateSmartRuleRequest): Promise<SmartRule> =>
    invoke(HEARTH_COMMANDS.CREATE_SMART_RULE, { req }),

  /** Updates an existing natural-language Smart Rule (name, description, color, enabled, min_confidence). */
  updateSmartRule: (req: UpdateSmartRuleRequest): Promise<SmartRule> =>
    invoke(HEARTH_COMMANDS.UPDATE_SMART_RULE, { req }),

  /** Deletes a natural-language Smart Rule by ID. */
  deleteSmartRule: (ruleId: string): Promise<void> =>
    invoke(HEARTH_COMMANDS.DELETE_SMART_RULE, { ruleId }),

  /** Reranks local FTS5 search candidates against a natural-language query in a single Decision 2 score pass. */
  rerankSearch: (
    req: SemanticSearchRerankRequest,
  ): Promise<SemanticSearchRerankResult> =>
    invoke(HEARTH_COMMANDS.RERANK_SEARCH, { req }),
};
