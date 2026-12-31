import { describe, expect, it } from "vitest";
import {
  ALLOWED_OP_KINDS,
  HEARTH_COMMANDS,
  HEARTH_EVENTS,
  hearthApi,
  type AccountConnectionCheck,
  type AccountDraftSyncOverride,
  type AccountDraftSyncSetting,
  type AccountHealth,
  type AccountSyncHealth,
  type SyncActionReason,
  type AppConfig,
  type AttachmentInfo,
  type AttachmentPreviewResult,
  type AttachmentProgressEvent,
  type BackgroundSendHelperState,
  type BackgroundSendHelperStatus,
  type ClassifyBacklogRequest,
  type ClassifyBacklogResult,
  type ContactSourcesStatus,
  type DarkEmailMode,
  type DarkEmailSenderPref,
  type DecisionRequest,
  type DecisionResponse,
  type DraftAttachmentErrorCode,
  type DraftAttachmentItem,
  type DraftAttachmentProgressEvent,
  type DraftReplyMode,
  type DraftRequest,
  type DraftSuggestionKind,
  type DraftSyncRequestedEvent,
  type DraftSyncState,
  type GmailOAuthClientStatus,
  type GooglePeopleAccountStatus,
  type ListThreadsRequest,
  type MacOsContactsPermission,
  type MacOsContactsSourceStatus,
  type MenuAction,
  type NetworkLogEntry,
  type NotificationOpenScheduledEvent,
  type OpQueueItem,
  type OpStatusEvent,
  type OutboxItem,
  type OutboxItemStatus,
  type PulledGmailDraft,
  type PullGmailDraftsRequest,
  type PullGmailDraftsResult,
  type PushGmailDraftErrorCode,
  type PushGmailDraftRequest,
  type PushGmailDraftResult,
  type QueuedSendRequest,
  type QueueSendRequest,
  type QueueSendResult,
  type QuitRequestedWithInFlightEvent,
  type ResetEncryptedMailCacheResult,
  type SenderBundlePref,
  type SenderRule,
  type SendingConfig,
  type SendQueueChangedEvent,
  type SendMessageRequest,
  type StorageStatus,
  type StorageUnlockErrorReason,
  type SyncErrorKind,
  type SyncProgressEvent,
  type UndoQueuedSendResult,
  type WindowConfig,
} from "../index";

import { buildSendMessageRequest } from "../../ui/compose/helpers";
import {
  savedOnDeviceLabel,
  setPlatformOverrideForTest,
} from "../../ui/shared/platform";

describe("Hearth Mail Phase 0 contracts", () => {
  it("never permits email sending in op_queue OpKind", () => {
    expect(ALLOWED_OP_KINDS).not.toContain("send");
    expect(ALLOWED_OP_KINDS).toContain("archive");
    expect(ALLOWED_OP_KINDS).toContain("move_category");
    expect(ALLOWED_OP_KINDS).toContain("mark_spam");
    expect(ALLOWED_OP_KINDS).toContain("unmark_spam");
    expect(ALLOWED_OP_KINDS).toContain("set_needs_reply");
  });

  it("rejects sendMessage unless user_confirmed_send is explicitly true", async () => {
    await expect(
      hearthApi.sendMessage({
        account_id: "acc-1",
        to: [{ email: "recipient@example.com" }],
        cc: [],
        bcc: [],
        subject: "Test",
        body_text: "Hello",
        user_confirmed_send: false as unknown as true,
      }),
    ).rejects.toThrow("user_confirmed_send");
  });

  it("defines unique Tauri command names and hearth:// event names", () => {
    const commandValues = Object.values(HEARTH_COMMANDS);
    expect(new Set(commandValues).size).toBe(commandValues.length);
    expect(commandValues).toContain("open_attachment_in_provider");
    expect(commandValues).toContain("list_message_attachments");
    expect(commandValues).toContain("save_message_attachment");
    expect(commandValues).toContain("preview_message_attachment");
    expect(commandValues).toContain("cancel_attachment_download");
    expect(commandValues).toContain("check_send_intent");
    expect(commandValues).toContain("list_pending_send_intents");
    expect(commandValues).toContain("open_popout");
    expect(commandValues).toContain("open_main_settings");

    const eventValues = Object.values(HEARTH_EVENTS);
    expect(new Set(eventValues).size).toBe(eventValues.length);
    for (const ev of eventValues) {
      expect(
        ev.startsWith("hearth://") || ev === HEARTH_EVENTS.ATTACHMENT_PROGRESS,
      ).toBe(true);
    }
  });

  it("exposes attachment contracts and attachment-progress event", () => {
    expect(HEARTH_COMMANDS.LIST_MESSAGE_ATTACHMENTS).toBe("list_message_attachments");
    expect(HEARTH_COMMANDS.RESOLVE_MESSAGE_INLINE_IMAGES).toBe("resolve_message_inline_images");
    expect(HEARTH_COMMANDS.SAVE_MESSAGE_ATTACHMENT).toBe("save_message_attachment");
    expect(HEARTH_COMMANDS.PREVIEW_MESSAGE_ATTACHMENT).toBe("preview_message_attachment");
    expect(HEARTH_COMMANDS.CANCEL_ATTACHMENT_DOWNLOAD).toBe("cancel_attachment_download");
    expect(HEARTH_EVENTS.ATTACHMENT_PROGRESS).toBe("attachment-progress");
    expect(typeof hearthApi.listMessageAttachments).toBe("function");
    expect(typeof hearthApi.resolveMessageInlineImages).toBe("function");
    expect(typeof hearthApi.saveMessageAttachment).toBe("function");
    expect(typeof hearthApi.previewMessageAttachment).toBe("function");
    expect(typeof hearthApi.cancelAttachmentDownload).toBe("function");

    const info: AttachmentInfo = {
      part_id: "1.2",
      filename: "report.pdf",
      size: 2048,
      mime_type: "application/pdf",
      content_id: "logo@example.com",
    };
    const previewInline: AttachmentPreviewResult = {
      mode: "inline",
      inline_kind: "pdf",
      filename: "report.pdf",
      mime_type: "application/pdf",
      size_bytes: 2048,
      data_base64: "JVBERi0xLjc=",
    };
    const previewNative: AttachmentPreviewResult = {
      mode: "native_quick_look",
      filename: "deck.pptx",
      mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      size_bytes: 16384,
    };
    const progress: AttachmentProgressEvent = {
      request_id: "req-att-1",
      phase: "downloading",
    };
    expect(info.part_id).toBe("1.2");
    expect(previewInline.mode).toBe("inline");
    expect(previewInline.inline_kind).toBe("pdf");
    expect(previewNative.mode).toBe("native_quick_look");
    expect(progress.phase).toBe("downloading");
  });

  it("exposes the built-in updater commands and update-status event", () => {
    expect(HEARTH_COMMANDS.CHECK_FOR_UPDATE).toBe("check_for_update");
    expect(HEARTH_COMMANDS.GET_UPDATE_STATUS).toBe("get_update_status");
    expect(HEARTH_COMMANDS.GET_RELEASE_NOTES).toBe("get_release_notes");
    expect(HEARTH_COMMANDS.GET_WHATS_NEW_STATE).toBe("get_whats_new_state");
    expect(HEARTH_COMMANDS.SET_WHATS_NEW_LAST_SEEN_VERSION).toBe(
      "set_whats_new_last_seen_version",
    );
    expect(HEARTH_COMMANDS.INSTALL_UPDATE).toBe("install_update");
    expect(HEARTH_COMMANDS.GET_INSTALL_LOCATION_STATUS).toBe("get_install_location_status");
    expect(HEARTH_COMMANDS.MOVE_TO_APPLICATIONS).toBe("move_to_applications");
    expect(HEARTH_COMMANDS.DISMISS_MOVE_TO_APPLICATIONS).toBe("dismiss_move_to_applications");
    expect(HEARTH_COMMANDS.RELAUNCH_APP).toBe("relaunch_app");
    expect(typeof hearthApi.getReleaseNotes).toBe("function");
    expect(typeof hearthApi.getWhatsNewState).toBe("function");
    expect(typeof hearthApi.setWhatsNewLastSeenVersion).toBe("function");
    expect(HEARTH_EVENTS.UPDATE_STATUS).toBe("hearth://update-status");
    expect(HEARTH_EVENTS.MENU).toBe("hearth://menu");
    const menuActions: MenuAction[] = ["settings", "check_updates", "release_notes", "about"];
    expect(menuActions).toEqual(["settings", "check_updates", "release_notes", "about"]);
  });

  it("models Jev-compatible DecisionRequest/DecisionResponse and AppConfig 1:1", () => {
    const req: DecisionRequest = {
      request_id: "req-1",
      task: "choice",
      question: "Which category?",
      input_text: "Invoice attached",
      labels: ["important", "receipts"],
    };
    const resp: DecisionResponse = {
      request_id: req.request_id,
      provider_id: "strix",
      model: "clef-flash",
      label: "receipts",
      confidence: 0.91,
      scores: [
        { label: "receipts", probability: 0.91 },
        { label: "important", probability: 0.09 },
      ],
      latency_ms: 14,
      leaves_device: true,
    };
    expect(resp.label).toBe("receipts");

    const cfg: AppConfig = {
      classifier: {
        active: "strix",
        fallback: ["jev"],
        timeout_ms: 1500,
        min_confidence: 0.6,
        ask_before_cloud_fallback: true,
        profiles: {
          strix: {
            kind: "jev_compatible",
            base_url: "http://192.0.2.10:8081",
            model: "clef-flash",
          },
          jev: {
            kind: "jev",
            model: "jev-latest",
            keychain_item: "hearth.jev",
          },
        },
      },
      drafting: {
        active: "off",
        fallback: [],
        timeout_ms: 8000,
        ask_before_cloud_fallback: true,
        auto_draft_on_reply: true,
        profiles: {
          off: { kind: "off" },
        },
      },
      notifications: {
        enabled: true,
        accounts: [],
        categories: ["important", "needs-reply"],
        quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
      },
      layout: {
        split_inbox: true,
        shortcut_map: "hearth",
        density: "comfortable",
        theme: "system",
      },
      privacy: {
        local_only_mode: false,
        ask_before_cloud_fallback: true,
        load_remote_images_by_default: true,
      },
      updates: {
        auto_check: true,
      },
      onboarding: {
        completed: false,
      },
    };
    expect(cfg.updates.auto_check).toBe(true);
    expect(cfg.classifier.profiles.jev.keychain_item).toBe("hearth.jev");
  });

  it("exposes classify_backlog command and ClassifyBacklogRequest/Result contracts", () => {
    expect(HEARTH_COMMANDS.CLASSIFY_BACKLOG).toBe("classify_backlog");
    expect(typeof hearthApi.classifyBacklog).toBe("function");

    const req: ClassifyBacklogRequest = {
      account_id: "acc-1",
      limit: 50,
      reclassify_all: false,
      profile_id: "jev",
      thread_ids: ["thr-1", "thr-2"],
    };
    const res: ClassifyBacklogResult = {
      active_profile: "jev",
      total_candidates: 12,
      classified: 11,
      categorized: 9,
      left_in_other: 2,
      failed: 1,
      last_error: null,
    };
    expect(req.limit).toBe(50);
    expect(req.thread_ids).toEqual(["thr-1", "thr-2"]);
    expect(res.classified).toBe(11);
  });

  it("supports backward-compatible and mode-/recipient-aware DraftRequest contracts", () => {
    expect(HEARTH_COMMANDS.GENERATE_DRAFT).toBe("generate_draft");
    expect(HEARTH_COMMANDS.CANCEL_DRAFT_REQUEST).toBe("cancel_draft_request");
    expect(typeof hearthApi.generateDraft).toBe("function");
    expect(typeof hearthApi.cancelDraftRequest).toBe("function");

    const legacyReq: DraftRequest = {
      request_id: "req-legacy",
      account_id: "acc-1",
      thread_id: "thr-1",
      prompt: "Confirm Tuesday",
      thread_context: "Can we meet Tuesday?",
      tone: "concise",
    };
    expect(legacyReq.reply_mode).toBeUndefined();
    expect(legacyReq.suggestion_kind).toBeUndefined();
    expect(legacyReq.typed_prefix).toBeUndefined();

    const modes: DraftReplyMode[] = ["reply", "reply_all", "forward", "compose"];
    expect(modes).toEqual(["reply", "reply_all", "forward", "compose"]);

    const kinds: DraftSuggestionKind[] = [
      "manual",
      "initial_ghost",
      "continuation_ghost",
    ];
    expect(kinds).toEqual(["manual", "initial_ghost", "continuation_ghost"]);

    const contextAwareReq: DraftRequest = {
      request_id: "req-context",
      account_id: "acc-1",
      thread_id: "thr-1",
      prompt: "",
      thread_context: "From: alice@example.com\nLet's review Q3 numbers.",
      tone: "concise",
      reply_mode: "reply_all",
      to: ["Alice <alice@example.com>", "Bob <bob@example.com>"],
      cc: ["Finance <finance@example.com>"],
      subject: "Re: Q3 numbers",
      self_address: "Me <me@example.com>",
      category: "Important",
      suggestion_kind: "continuation_ghost",
      typed_prefix: "Thanks for ",
    };
    expect(contextAwareReq.reply_mode).toBe("reply_all");
    expect(contextAwareReq.to).toHaveLength(2);
    expect(contextAwareReq.cc).toEqual(["Finance <finance@example.com>"]);
    expect(contextAwareReq.subject).toBe("Re: Q3 numbers");
    expect(contextAwareReq.self_address).toBe("Me <me@example.com>");
    expect(contextAwareReq.category).toBe("Important");
    expect(contextAwareReq.suggestion_kind).toBe("continuation_ghost");
    expect(contextAwareReq.typed_prefix).toBe("Thanks for ");

    const spamQuery: ListThreadsRequest = {
      account_id: "acc-1",
      folder: "spam",
      limit: 50,
    };
    expect(spamQuery.folder).toBe("spam");
  });

  it("exposes sender-rule and notification-bundling commands and contracts", () => {
    expect(HEARTH_COMMANDS.LIST_ACCOUNT_TAB_SOURCES).toBe("list_account_tab_sources");
    expect(typeof hearthApi.listAccountTabSources).toBe("function");
    expect(HEARTH_COMMANDS.LIST_SENDER_RULES).toBe("list_sender_rules");
    expect(HEARTH_COMMANDS.UPSERT_SENDER_RULE).toBe("upsert_sender_rule");
    expect(HEARTH_COMMANDS.DELETE_SENDER_RULE).toBe("delete_sender_rule");
    expect(HEARTH_COMMANDS.LIST_SENDER_BUNDLE_PREFS).toBe("list_sender_bundle_prefs");
    expect(HEARTH_COMMANDS.SET_SENDER_BUNDLE_ENABLED).toBe("set_sender_bundle_enabled");
    expect(HEARTH_COMMANDS.REVERT_MOVE_CATEGORY_SENDER_RULE).toBe(
      "revert_move_category_sender_rule",
    );
    expect(typeof hearthApi.listSenderRules).toBe("function");
    expect(typeof hearthApi.upsertSenderRule).toBe("function");
    expect(typeof hearthApi.deleteSenderRule).toBe("function");
    expect(typeof hearthApi.listSenderBundlePrefs).toBe("function");
    expect(typeof hearthApi.setSenderBundleEnabled).toBe("function");
    expect(typeof hearthApi.revertMoveCategorySenderRule).toBe("function");

    const rule: SenderRule = {
      id: "rule-1",
      account_id: "acc-1",
      sender_key: "billing@vendor-demo.example",
      subject_pattern: null,
      category_id: "cat-receipts",
      source: "correction",
      hit_count: 3,
      last_used_at: 1734200000,
      created_at: 1734100000,
    };
    const pref: SenderBundlePref = {
      sender_key: "robinhood.com",
      display_name: "Robinhood",
      enabled: true,
      updated_at: 1734200000,
    };
    expect(rule.source).toBe("correction");
    expect(pref.enabled).toBe(true);
  });

  it("exposes IMAP no-setup onboarding commands and account-auth-changed event", () => {
    expect(HEARTH_COMMANDS.TEST_IMAP_CONNECTION).toBe("test_imap_connection");
    expect(HEARTH_COMMANDS.CONNECT_IMAP_ACCOUNT).toBe("connect_imap_account");
    expect(HEARTH_COMMANDS.RECONNECT_IMAP_ACCOUNT).toBe("reconnect_imap_account");
    expect(HEARTH_COMMANDS.SWITCH_ACCOUNT_TO_APP_PASSWORD).toBe(
      "switch_account_to_app_password",
    );
    expect(HEARTH_COMMANDS.LIST_IMAP_ACCOUNT_CONFIGS).toBe("list_imap_account_configs");
    expect(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED).toBe("hearth://account-auth-changed");
    expect(HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD).toBe("hearth://notification-open-thread");
    expect(typeof hearthApi.testImapConnection).toBe("function");
    expect(typeof hearthApi.connectImapAccount).toBe("function");
    expect(typeof hearthApi.reconnectImapAccount).toBe("function");
    expect(typeof hearthApi.switchAccountToAppPassword).toBe("function");
    expect(typeof hearthApi.listImapAccountConfigs).toBe("function");
  });

  it("exposes official Hearth Google OAuth availability contracts without BYO client kinds", () => {
    const status: GmailOAuthClientStatus = {
      hearth_oauth_available: true,
      google_calendar_oauth_enabled: false,
    };
    const health: AccountHealth = {
      account_id: "acc-hearth-1",
      email: "alex@synthetic.example",
      provider: "gmail",
      token: "valid",
      sync: "recent",
      address_unknown: false,
      needs_attention: false,
      detail: "Connected and syncing.",
      reconnect_required: false,
    };
    expect(status.hearth_oauth_available).toBe(true);
    expect(status.google_calendar_oauth_enabled).toBe(false);
    expect(health.provider).toBe("gmail");
  });

  it("exposes quota/write-back commands, error kinds, op queue items, and network log telemetry", () => {
    expect(HEARTH_COMMANDS.LIST_UNRESOLVED_OPS).toBe("list_unresolved_ops");
    expect(HEARTH_COMMANDS.RETRY_FAILED_OPS).toBe("retry_failed_ops");
    expect(HEARTH_COMMANDS.GET_SYNC_STATUS).toBe("get_sync_status");
    expect(HEARTH_COMMANDS.NOTIFY_SYNC_TRIGGER).toBe("notify_sync_trigger");
    expect(HEARTH_EVENTS.SYNC_HEALTH_CHANGED).toBe("hearth://sync-health-changed");
    expect(typeof hearthApi.listUnresolvedOps).toBe("function");
    expect(typeof hearthApi.retryFailedOps).toBe("function");
    expect(typeof hearthApi.getSyncStatus).toBe("function");
    expect(typeof hearthApi.notifySyncTrigger).toBe("function");

    const errorKinds: SyncErrorKind[] = [
      "rate_limited",
      "auth_dead_token",
      "timeout",
      "network",
      "service_unavailable",
      "other",
    ];
    expect(errorKinds).toHaveLength(6);

    const actionReasons: SyncActionReason[] = [
      "auth_reconnect_required",
      "retry_exhausted",
    ];
    expect(actionReasons).toHaveLength(2);

    const syncHealth: AccountSyncHealth = {
      account_id: "acc-1",
      provider: "gmail",
      state: "retrying",
      needs_user_action: false,
      action_reason: null,
      error_kind: "service_unavailable",
      error: "503 Service Unavailable",
      first_failed_at: "2026-12-15T12:00:00Z",
      next_retry_at: "2026-12-15T12:00:10Z",
      consecutive_failures: 2,
      pending_ops_count: 1,
      updated_at: "2026-12-15T12:00:05Z",
    };
    expect(syncHealth.state).toBe("retrying");

    const progress: SyncProgressEvent = {
      account_id: "acc-1",
      phase: "rate_limited",
      processed: 20,
      total: 100,
      done: false,
      updated_at: "2026-12-15T12:00:00Z",
      error_kind: "rate_limited",
      retry_after_secs: 16,
      retry_at: "2026-12-15T12:00:16Z",
      error: "Gmail quota exceeded",
      repair_count: 3,
      retrying_silently: true,
      needs_user_action: false,
      action_reason: null,
      first_failed_at: "2026-12-15T11:59:00Z",
      consecutive_failures: 2,
    };
    const opEv: OpStatusEvent = {
      op_id: "op-1",
      account_id: "acc-1",
      thread_id: "thr-1",
      status: "pending",
      kind: "archive",
      error_kind: "rate_limited",
      retry_after_secs: 8,
      retry_at: "2026-12-15T12:00:08Z",
      reverted: false,
      retrying_silently: true,
      error: "403 quota",
    };
    const item: OpQueueItem = {
      op_id: "op-1",
      account_id: "acc-1",
      thread_id: "thr-1",
      kind: "archive",
      status: "failed",
      attempts: 5,
      error: "403 quota",
      error_kind: "rate_limited",
      retry_after_secs: 8,
      available_at: "2026-12-15T12:00:08Z",
      updated_at: "2026-12-15T12:00:00Z",
    };
    const check: AccountConnectionCheck = {
      account_id: "acc-1",
      email: "alex@synthetic.example",
      latency_ms: 42,
      error_kind: "auth_dead_token",
      retry_after_secs: null,
      reconnect_required: true,
    };
    const logEntry: NetworkLogEntry = {
      id: "log-repair",
      purpose: "mail_mutation",
      provider_id: "gmail",
      method: "REPAIR",
      host: "gmail.googleapis.com",
      path: "/repair/archive-sync",
      status_code: 200,
      bytes_sent: 0,
      bytes_received: 0,
      duration_ms: 120,
      user_approved: false,
      throttled: true,
      retry_attempt: 2,
      repair_count: 7,
      created_at: "2026-12-15T12:00:00Z",
    };
    expect(progress.error_kind).toBe("rate_limited");
    expect(opEv.kind).toBe("archive");
    expect(item.op_id).toBe("op-1");
    expect(check.reconnect_required).toBe(true);
    expect(logEntry.repair_count).toBe(7);
  });

  it("exposes optional contact-source commands and status contracts", () => {
    expect(HEARTH_COMMANDS.GET_CONTACT_SOURCES_STATUS).toBe(
      "get_contact_sources_status",
    );
    expect(HEARTH_COMMANDS.SET_MACOS_CONTACTS_ENABLED).toBe(
      "set_macos_contacts_enabled",
    );
    expect(HEARTH_COMMANDS.REFRESH_MACOS_CONTACTS).toBe("refresh_macos_contacts");
    expect(HEARTH_COMMANDS.SET_GOOGLE_PEOPLE_CONTACTS_ENABLED).toBe(
      "set_google_people_contacts_enabled",
    );
    expect(HEARTH_COMMANDS.REFRESH_GOOGLE_PEOPLE_CONTACTS).toBe(
      "refresh_google_people_contacts",
    );
    expect(HEARTH_COMMANDS.GRANT_GOOGLE_PEOPLE_CONTACTS_ACCESS).toBe(
      "grant_google_people_contacts_access",
    );
    expect(HEARTH_COMMANDS.DISMISS_GOOGLE_CONTACTS_RECONNECT_BANNER).toBe(
      "dismiss_google_contacts_reconnect_banner",
    );
    expect(HEARTH_EVENTS.CONTACT_SOURCES_UPDATED).toBe(
      "hearth://contact-sources-updated",
    );
    expect(typeof hearthApi.getContactSourcesStatus).toBe("function");
    expect(typeof hearthApi.setMacosContactsEnabled).toBe("function");
    expect(typeof hearthApi.refreshMacosContacts).toBe("function");
    expect(typeof hearthApi.setGooglePeopleContactsEnabled).toBe("function");
    expect(typeof hearthApi.refreshGooglePeopleContacts).toBe("function");
    expect(typeof hearthApi.grantGooglePeopleContactsAccess).toBe("function");
    expect(typeof hearthApi.dismissGoogleContactsReconnectBanner).toBe(
      "function",
    );

    const perms: MacOsContactsPermission[] = [
      "not_determined",
      "authorized",
      "denied",
      "restricted",
      "unsupported",
    ];
    expect(perms).toHaveLength(5);

    const macos: MacOsContactsSourceStatus = {
      supported: true,
      enabled: false,
      permission: "not_determined",
      synced_count: 0,
      last_synced_at: null,
      last_error: null,
    };
    const people: GooglePeopleAccountStatus = {
      account_id: "acc-google-1",
      email: "alex@example.com",
      eligible: true,
      ineligible_reason: null,
      enabled: false,
      authorized: false,
      saved_contacts_granted: false,
      synced_count: 0,
      last_synced_at: null,
      last_error: null,
    };
    const sources: ContactSourcesStatus = {
      macos_contacts: macos,
      google_people: [people],
      google_contacts_reconnect_prompt: {
        should_show: true,
        dismissed: false,
        accounts: [{ account_id: "acc-google-1", email: "alex@example.com" }],
      },
    };
    expect(sources.macos_contacts.enabled).toBe(false);
    expect(sources.google_people[0].eligible).toBe(true);
    expect(sources.google_people[0].saved_contacts_granted).toBe(false);
    expect(sources.google_contacts_reconnect_prompt.should_show).toBe(true);
  });

  it("exposes encrypted local storage status, recovery reset, and retry unlock contracts", async () => {
    expect(HEARTH_COMMANDS.GET_STORAGE_STATUS).toBe("get_storage_status");
    expect(HEARTH_COMMANDS.RESET_ENCRYPTED_MAIL_CACHE).toBe(
      "reset_encrypted_mail_cache",
    );
    expect(HEARTH_COMMANDS.RETRY_UNLOCK_STORAGE).toBe("retry_unlock_storage");
    expect(HEARTH_EVENTS.STORAGE_STATUS).toBe("hearth://storage-status");
    expect(typeof hearthApi.getStorageStatus).toBe("function");
    expect(typeof hearthApi.resetEncryptedMailCache).toBe("function");
    expect(typeof hearthApi.retryUnlockStorage).toBe("function");

    await expect(
      hearthApi.resetEncryptedMailCache(false as unknown as true),
    ).rejects.toThrow("confirmed");

    const reasons: StorageUnlockErrorReason[] = [
      "key_missing",
      "key_store_unavailable",
      "wrong_key",
    ];
    expect(reasons).toHaveLength(3);

    const locked: StorageStatus = {
      status: "locked",
      encrypted: true,
      show_progress: false,
      message: null,
      unlock_error_reason: "key_missing",
      detail: "Key not found in credential store",
    };
    const resetResult: ResetEncryptedMailCacheResult = {
      status: {
        status: "ready",
        encrypted: true,
        show_progress: false,
      },
      restored_accounts: 2,
    };
    expect(locked.unlock_error_reason).toBe("key_missing");
    expect(resetResult.restored_accounts).toBe(2);
    expect(resetResult.status.status).toBe("ready");
  });

  it("exposes WindowConfig and quit-requested-with-in-flight event contracts", () => {
    expect(HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT).toBe(
      "hearth://quit-requested-with-in-flight",
    );
    const windowCfg: WindowConfig = { keep_running_in_tray: true };
    const inFlightEv: QuitRequestedWithInFlightEvent = {
      in_flight_count: 2,
      message: "2 messages are still sending. Wait for delivery to finish before quitting.",
    };
    expect(windowCfg.keep_running_in_tray).toBe(true);
    expect(inFlightEv.in_flight_count).toBe(2);
    expect(inFlightEv.message).toContain("2 messages are still sending");
  });

  it("exposes all 17 draft attachment commands and progress event contracts", () => {
    expect(HEARTH_COMMANDS.PICK_DRAFT_ATTACHMENTS).toBe("pick_draft_attachments");
    expect(HEARTH_COMMANDS.ADD_DRAFT_ATTACHMENT_FROM_PATH).toBe("add_draft_attachment_from_path");
    expect(HEARTH_COMMANDS.ADD_DRAFT_ATTACHMENT_FROM_BYTES).toBe("add_draft_attachment_from_bytes");
    expect(HEARTH_COMMANDS.CANCEL_DRAFT_ATTACHMENT).toBe("cancel_draft_attachment");
    expect(HEARTH_COMMANDS.IMPORT_MESSAGE_ATTACHMENT_TO_DRAFT).toBe("import_message_attachment_to_draft");
    expect(HEARTH_COMMANDS.IMPORT_MESSAGE_INLINE_IMAGE_TO_DRAFT).toBe("import_message_inline_image_to_draft");
    expect(HEARTH_COMMANDS.LIST_DRAFT_ATTACHMENTS).toBe("list_draft_attachments");
    expect(HEARTH_COMMANDS.GET_DRAFT_ATTACHMENT_DATA_URL).toBe("get_draft_attachment_data_url");
    expect(HEARTH_COMMANDS.GET_DRAFT_ATTACHMENT_DATA_URLS_BATCH).toBe("get_draft_attachment_data_urls_batch");
    expect(HEARTH_COMMANDS.PREVIEW_DRAFT_ATTACHMENT).toBe("preview_draft_attachment");
    expect(HEARTH_COMMANDS.UPDATE_DRAFT_ATTACHMENT).toBe("update_draft_attachment");
    expect(HEARTH_COMMANDS.REMOVE_DRAFT_ATTACHMENT).toBe("remove_draft_attachment");
    expect(HEARTH_COMMANDS.RELEASE_DRAFT_ATTACHMENTS).toBe("release_draft_attachments");
    expect(HEARTH_COMMANDS.RECONCILE_DRAFT_ATTACHMENTS).toBe("reconcile_draft_attachments");
    expect(HEARTH_COMMANDS.SWEEP_ORPHAN_DRAFT_ATTACHMENTS).toBe("sweep_orphan_draft_attachments");
    expect(HEARTH_COMMANDS.CLONE_DRAFT_ATTACHMENTS).toBe("clone_draft_attachments");
    expect(HEARTH_COMMANDS.MIGRATE_DRAFT_ATTACHMENTS_ACCOUNT).toBe("migrate_draft_attachments_account");
    expect(HEARTH_EVENTS.DRAFT_ATTACHMENT_PROGRESS).toBe("hearth://draft-attachment-progress");

    expect(typeof hearthApi.pickDraftAttachments).toBe("function");
    expect(typeof hearthApi.addDraftAttachmentFromPath).toBe("function");
    expect(typeof hearthApi.addDraftAttachmentFromBytes).toBe("function");
    expect(typeof hearthApi.cancelDraftAttachment).toBe("function");
    expect(typeof hearthApi.importMessageAttachmentToDraft).toBe("function");
    expect(typeof hearthApi.importMessageInlineImageToDraft).toBe("function");
    expect(typeof hearthApi.listDraftAttachments).toBe("function");
    expect(typeof hearthApi.getDraftAttachmentDataUrl).toBe("function");
    expect(typeof hearthApi.getDraftAttachmentDataUrlsBatch).toBe("function");
    expect(typeof hearthApi.previewDraftAttachment).toBe("function");
    expect(typeof hearthApi.updateDraftAttachment).toBe("function");
    expect(typeof hearthApi.removeDraftAttachment).toBe("function");
    expect(typeof hearthApi.releaseDraftAttachments).toBe("function");
    expect(typeof hearthApi.reconcileDraftAttachments).toBe("function");
    expect(typeof hearthApi.sweepOrphanDraftAttachments).toBe("function");
    expect(typeof hearthApi.cloneDraftAttachments).toBe("function");
    expect(typeof hearthApi.migrateDraftAttachmentsAccount).toBe("function");

    const codes: DraftAttachmentErrorCode[] = [
      "blocked_type",
      "folder_not_supported",
      "unreadable_file",
      "download_failed",
      "storage_write_failed",
      "too_many_items",
      "over_limit",
      "cancelled",
    ];
    expect(codes).toHaveLength(8);

    const item: DraftAttachmentItem = {
      id: "att-1",
      draft_id: "draft-1",
      account_id: "acc-1",
      file_name: "deck.pdf",
      mime_type: "application/pdf",
      size: 4096,
      encoded_size: 5900,
      sha256: "a".repeat(64),
      is_inline: false,
      use_original_size: false,
      is_image: false,
      created_at: "2026-12-15T20:00:00Z",
    };
    const progressEv: DraftAttachmentProgressEvent = {
      request_id: "req-1",
      draft_id: "draft-1",
      file_name: "deck.pdf",
      is_inline: false,
      phase: "copying",
      percent: 62,
      bytes_processed: 2540,
      total_bytes: 4096,
    };
    expect(item.encoded_size).toBe(5900);
    expect(progressEv.percent).toBe(62);
  });

  it("exposes DarkEmailMode, DarkEmailSenderPref, and optional LayoutConfig dark-email fields", () => {
    const modes: DarkEmailMode[] = ["always", "needed", "off"];
    const prefs: DarkEmailSenderPref[] = ["original", "dark"];
    expect(modes).toEqual(["always", "needed", "off"]);
    expect(prefs).toEqual(["original", "dark"]);

    const layout: AppConfig["layout"] = {
      split_inbox: true,
      shortcut_map: "hearth",
      density: "comfortable",
      theme: "dark",
      dark_email_mode: "needed",
      dark_email_dim_images: false,
      dark_email_sender_prefs: {
        "newsletter@example.com": "original",
        "alerts@example.com": "dark",
      },
    };
    expect(layout.dark_email_mode).toBe("needed");
    expect(layout.dark_email_dim_images).toBe(false);
    expect(layout.dark_email_sender_prefs?.["newsletter@example.com"]).toBe(
      "original",
    );
  });

  it("exposes Phase 3 Send Later & background helper commands, events, and wire contracts", () => {
    expect(HEARTH_COMMANDS.LIST_SCHEDULED_SENDS).toBe("list_scheduled_sends");
    expect(HEARTH_COMMANDS.RESCHEDULE_QUEUED_SEND).toBe("reschedule_queued_send");
    expect(HEARTH_COMMANDS.CANCEL_SCHEDULED_SEND).toBe("cancel_scheduled_send");
    expect(HEARTH_COMMANDS.RESTORE_CANCELED_SCHEDULED_SEND).toBe(
      "restore_canceled_scheduled_send",
    );
    expect(HEARTH_COMMANDS.GET_BACKGROUND_SEND_HELPER_STATUS).toBe(
      "get_background_send_helper_status",
    );
    expect(HEARTH_COMMANDS.SET_BACKGROUND_SEND_HELPER_ENABLED).toBe(
      "set_background_send_helper_enabled",
    );
    expect(HEARTH_COMMANDS.OPEN_BACKGROUND_HELPER_OS_SETTINGS).toBe(
      "open_background_helper_os_settings",
    );
    expect(HEARTH_COMMANDS.TAKE_PENDING_SCHEDULED_NOTIFICATION).toBe(
      "take_pending_scheduled_notification",
    );

    expect(HEARTH_EVENTS.NOTIFICATION_OPEN_SCHEDULED).toBe(
      "hearth://notification-open-scheduled",
    );

    expect(typeof hearthApi.listScheduledSends).toBe("function");
    expect(typeof hearthApi.rescheduleQueuedSend).toBe("function");
    expect(typeof hearthApi.cancelScheduledSend).toBe("function");
    expect(typeof hearthApi.restoreCanceledScheduledSend).toBe("function");
    expect(typeof hearthApi.getBackgroundSendHelperStatus).toBe("function");
    expect(typeof hearthApi.setBackgroundSendHelperEnabled).toBe("function");
    expect(typeof hearthApi.openBackgroundHelperOsSettings).toBe("function");
    expect(typeof hearthApi.takePendingScheduledNotification).toBe("function");

    const sendingCfg: SendingConfig = {
      delay_seconds: 10,
      background_send_helper_enabled: true,
      scheduled_send_notice_seen: false,
    };
    const statuses: OutboxItemStatus[] = [
      "queued",
      "sending",
      "failed",
      "unknown",
      "missed",
    ];
    const helperStates: BackgroundSendHelperState[] = [
      "registered",
      "disabled_by_user",
      "disabled_in_os",
      "unsupported",
      "error",
    ];
    const helperStatus: BackgroundSendHelperStatus = {
      platform: "macos",
      enabled: true,
      state: "registered",
      registered: true,
      os_disabled: false,
      detail: null,
    };
    const queueReq: QueueSendRequest = {
      account_id: "acc-1",
      to: [{ email: "recipient@example.com" }],
      cc: [],
      bcc: [],
      subject: "Scheduled note",
      body_text: "See you tomorrow",
      user_confirmed_send: true,
      scheduled: true,
      send_at: "2026-12-16T14:00:00Z",
    };
    const queueReqCompat: QueuedSendRequest = queueReq;
    const queueRes: QueueSendResult = {
      id: "q-sched-1",
      idempotency_key: "idem-sched-1",
      status: "queued",
      delay_seconds: 0,
      send_at: "2026-12-16T14:00:00Z",
      scheduled: true,
    };
    const outboxItem: OutboxItem = {
      id: "q-sched-1",
      idempotency_key: "idem-sched-1",
      account_id: "acc-1",
      kind: "new",
      to: [{ email: "recipient@example.com" }],
      cc: [],
      bcc: [],
      subject: "Scheduled note",
      in_reply_to_message_id: null,
      status: "missed",
      send_at: "2026-12-16T14:00:00Z",
      scheduled: true,
      missed_at: "2026-12-17T02:05:00Z",
      body_text: "See you tomorrow",
      body_html: "<p>See you tomorrow</p>",
      attachments: [],
      attempts: 0,
      error_code: null,
      created_at: "2026-12-15T18:00:00Z",
      updated_at: "2026-12-17T02:05:00Z",
    };
    const undoRes: UndoQueuedSendResult = {
      id: "q-sched-1",
      account_id: "acc-1",
      kind: "new",
      request: queueReq,
      scheduled: true,
      send_at: "2026-12-16T14:00:00Z",
    };
    const queueEv: SendQueueChangedEvent = {
      account_id: "acc-1",
      queue_id: "q-sched-1",
      reason: "rescheduled",
      active_count: 1,
      send_at: "2026-12-16T15:00:00Z",
      scheduled: true,
    };
    const notifEv: NotificationOpenScheduledEvent = {
      queue_id: "q-sched-1",
      account_id: "acc-1",
    };

    expect(sendingCfg.background_send_helper_enabled).toBe(true);
    expect(statuses).toContain("missed");
    expect(helperStates).toHaveLength(5);
    expect(helperStatus.registered).toBe(true);
    expect(queueReqCompat.scheduled).toBe(true);
    expect(queueRes.scheduled).toBe(true);
    expect(outboxItem.missed_at).toBe("2026-12-17T02:05:00Z");
    expect(undoRes.send_at).toBe("2026-12-16T14:00:00Z");
    expect(queueEv.scheduled).toBe(true);
    expect(notifEv.queue_id).toBe("q-sched-1");
  });

  it("exposes Phase 4 Gmail draft sync commands, events, wire structs, gmail_draft_id, and savedOnDeviceLabel", () => {
    expect(HEARTH_COMMANDS.GET_DRAFT_SYNC_STATE).toBe("get_draft_sync_state");
    expect(HEARTH_COMMANDS.COMPLETE_DRAFT_SYNC_DISCLOSURE).toBe(
      "complete_draft_sync_disclosure",
    );
    expect(HEARTH_COMMANDS.SET_ACCOUNT_DRAFT_SYNC).toBe(
      "set_account_draft_sync",
    );
    expect(HEARTH_COMMANDS.DISMISS_ACCOUNT_DRAFT_SYNC_NOTICE).toBe(
      "dismiss_account_draft_sync_notice",
    );
    expect(HEARTH_COMMANDS.PUSH_GMAIL_DRAFT).toBe("push_gmail_draft");
    expect(HEARTH_COMMANDS.PULL_GMAIL_DRAFTS).toBe("pull_gmail_drafts");
    expect(HEARTH_COMMANDS.DELETE_GMAIL_DRAFT).toBe("delete_gmail_draft");

    expect(HEARTH_EVENTS.DRAFT_SYNC_REQUESTED).toBe(
      "hearth://draft-sync-requested",
    );
    expect(HEARTH_EVENTS.DRAFT_SYNC_STATE_CHANGED).toBe(
      "hearth://draft-sync-state-changed",
    );

    expect(typeof hearthApi.getDraftSyncState).toBe("function");
    expect(typeof hearthApi.completeDraftSyncDisclosure).toBe("function");
    expect(typeof hearthApi.setAccountDraftSync).toBe("function");
    expect(typeof hearthApi.dismissAccountDraftSyncNotice).toBe("function");
    expect(typeof hearthApi.pushGmailDraft).toBe("function");
    expect(typeof hearthApi.pullGmailDrafts).toBe("function");
    expect(typeof hearthApi.deleteGmailDraft).toBe("function");

    const setting: AccountDraftSyncSetting = {
      account_id: "acc-gmail-1",
      email: "alex@example.com",
      provider: "gmail",
      supported: true,
      enabled: true,
      notice_seen: false,
      updated_at: "2026-12-16T00:00:00Z",
    };
    const syncState: DraftSyncState = {
      disclosure_shown: false,
      accounts: [setting],
    };
    const override: AccountDraftSyncOverride = {
      account_id: "acc-gmail-1",
      enabled: false,
    };
    const pushReq: PushGmailDraftRequest = {
      account_id: "acc-gmail-1",
      local_draft_id: '["live","acc-gmail-1","compose","d1"]',
      gmail_draft_id: "r123",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Draft sync check",
      body_text: "Hello world",
      body_html: "<p>Hello world</p>",
      in_reply_to_message_id: null,
      references: [],
      thread_id: null,
      attachment_ids: [],
    };
    const errorCodes: PushGmailDraftErrorCode[] = [
      "disclosure_pending",
      "unsupported_provider",
      "sync_disabled",
      "too_large",
      "missing_attachment",
      "offline",
      "auth_error",
      "rate_limited",
      "error",
    ];
    const pushRes: PushGmailDraftResult = {
      ok: true,
      skipped: false,
      gmail_draft_id: "r123",
      gmail_message_id: "m456",
      gmail_thread_id: "t789",
      recreated: false,
      synced_at_ms: 1765843200000,
      encoded_size_bytes: 1200,
      error_code: null,
      error_message: null,
    };
    const pullReq: PullGmailDraftsRequest = {
      account_id: "acc-gmail-1",
      known_draft_message_ids: { r123: "m456" },
    };
    const pulled: PulledGmailDraft = {
      gmail_draft_id: "r123",
      gmail_message_id: "m457",
      gmail_thread_id: "t789",
      local_thread_id: "thr-1",
      to: [{ email: "sam@example.com" }],
      cc: [],
      bcc: [],
      subject: "Draft sync check",
      in_reply_to: null,
      references: [],
      body_text: "Updated from Gmail",
      body_html: "<p>Updated from Gmail</p>",
      updated_at_ms: 1765843260000,
      storage_draft_id: "remote:r123",
      attachments: [],
    };
    const pullRes: PullGmailDraftsResult = {
      ok: true,
      skipped: false,
      account_id: "acc-gmail-1",
      remote_draft_ids: ["r123"],
      updated_drafts: [pulled],
      error_code: null,
      error_message: null,
    };
    const reqEv: DraftSyncRequestedEvent = {
      account_id: "acc-gmail-1",
      reason: "sync_complete",
      requested_at: "2026-12-16T00:00:00Z",
    };

    const sendWithDraftId: SendMessageRequest = buildSendMessageRequest({
      accountId: "acc-gmail-1",
      to: [{ email: "sam@example.com" }],
      subject: "Hi",
      bodyText: "Body",
      gmailDraftId: "r123",
      explicitUserSendAction: true,
    });
    const sendWithoutDraftId: SendMessageRequest = buildSendMessageRequest({
      accountId: "acc-gmail-1",
      to: [{ email: "sam@example.com" }],
      subject: "Hi",
      bodyText: "Body",
      explicitUserSendAction: true,
    });

    expect(syncState.accounts[0].supported).toBe(true);
    expect(override.enabled).toBe(false);
    expect(pushReq.local_draft_id).toContain("acc-gmail-1");
    expect(errorCodes).toHaveLength(9);
    expect(pushRes.gmail_draft_id).toBe("r123");
    expect(pullReq.known_draft_message_ids.r123).toBe("m456");
    expect(pullRes.updated_drafts[0].storage_draft_id).toBe("remote:r123");
    expect(reqEv.reason).toBe("sync_complete");
    expect(sendWithDraftId.gmail_draft_id).toBe("r123");
    expect("gmail_draft_id" in sendWithoutDraftId).toBe(false);

    try {
      setPlatformOverrideForTest("macos");
      expect(savedOnDeviceLabel()).toBe("Saved on this Mac");
      setPlatformOverrideForTest("windows");
      expect(savedOnDeviceLabel()).toBe("Saved on this PC");
    } finally {
      setPlatformOverrideForTest(null);
    }
  });
});
