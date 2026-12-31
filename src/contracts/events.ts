import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  Account,
  AccountSyncHealth,
  AttachmentDownloadPhase,
  ContactSourcesStatus,
  DraftSyncState,
  MailProviderKind,
  MailtoPayload,
  AppConfig,
  NetworkLogEntry,
  OpKind,
  OpStatus,
  ProviderHealth,
  StorageStatus,
  SyncActionReason,
  SyncErrorKind,
  UpdateCheckResult,
} from "./types";

export const HEARTH_EVENTS = {
  SYNC_PROGRESS: "hearth://sync-progress",
  SYNC_HEALTH_CHANGED: "hearth://sync-health-changed",
  THREAD_UPDATED: "hearth://thread-updated",
  OP_STATUS: "hearth://op-status",
  NETWORK_LOGGED: "hearth://network-logged",
  PROVIDER_HEALTH: "hearth://provider-health",
  CONFIG_UPDATED: "hearth://config-updated",
  ZOOM: "hearth://zoom",
  MENU: "hearth://menu",
  PANE: "hearth://pane",
  UPDATE_STATUS: "hearth://update-status",
  OAUTH_COMPLETE: "hearth://oauth-complete",
  ACCOUNT_AUTH_CHANGED: "hearth://account-auth-changed",
  NOTIFICATION_OPEN_THREAD: "hearth://notification-open-thread",
  NOTIFICATION_OPEN_SCHEDULED: "hearth://notification-open-scheduled",
  CONTACT_SOURCES_UPDATED: "hearth://contact-sources-updated",
  ATTACHMENT_PROGRESS: "attachment-progress",
  DRAFT_ATTACHMENT_PROGRESS: "hearth://draft-attachment-progress",
  SEND_QUEUE_CHANGED: "hearth://send-queue-changed",
  QUIT_REQUESTED_WITH_QUEUED: "hearth://quit-requested-with-queued",
  QUIT_REQUESTED_WITH_IN_FLIGHT: "hearth://quit-requested-with-in-flight",
  MAILTO_OPEN: "hearth://mailto-open",
  STORAGE_STATUS: "hearth://storage-status",
  DRAFT_SYNC_REQUESTED: "hearth://draft-sync-requested",
  DRAFT_SYNC_STATE_CHANGED: "hearth://draft-sync-state-changed",
} as const;

export interface SyncProgressEvent {
  account_id: string;
  phase: string;
  processed: number;
  total?: number | null;
  done: boolean;
  updated_at: string;
  error_kind?: SyncErrorKind | null;
  retry_after_secs?: number | null;
  retry_at?: string | null;
  error?: string | null;
  repair_count?: number | null;
  retrying_silently?: boolean;
  needs_user_action?: boolean;
  action_reason?: SyncActionReason | null;
  first_failed_at?: string | null;
  consecutive_failures?: number | null;
}

export interface ThreadUpdatedEvent {
  account_id: string;
  thread_id: string;
  category_id?: string | null;
  reason: string;
}

export interface OpStatusEvent {
  op_id: string;
  account_id: string;
  thread_id: string;
  status: OpStatus;
  error?: string | null;
  kind?: OpKind | null;
  error_kind?: SyncErrorKind | null;
  retry_after_secs?: number | null;
  retry_at?: string | null;
  reverted?: boolean;
  retrying_silently?: boolean;
}

export interface NetworkLoggedEvent {
  entry: NetworkLogEntry;
}

export interface ProviderHealthEvent {
  health: ProviderHealth;
}

export interface ConfigUpdatedEvent {
  config: AppConfig;
}

export interface OAuthCompleteEvent {
  provider: MailProviderKind;
  status: "connected" | "failed";
  account?: Account | null;
  error?: string | null;
}

export interface AccountAuthChangedEvent {
  account_id: string;
  provider: MailProviderKind;
  reconnect_required: boolean;
  reason?: string | null;
  updated_at: string;
}

export interface NotificationOpenThreadEvent {
  thread_id: string;
  account_id?: string | null;
}

export interface NotificationOpenScheduledEvent {
  queue_id: string;
  account_id?: string | null;
}

export interface AttachmentProgressEvent {
  request_id: string;
  phase: AttachmentDownloadPhase;
}

export interface DraftAttachmentProgressEvent {
  request_id: string;
  draft_id: string;
  file_name: string;
  is_inline: boolean;
  phase: string;
  percent?: number | null;
  bytes_processed: number;
  total_bytes?: number | null;
}

export type SendQueueChangeReason =
  | "queued"
  | "sending"
  | "sent"
  | "failed"
  | "unknown"
  | "undone"
  | "requeued"
  | "missed"
  | "rescheduled"
  | "canceled"
  | "restored"
  | (string & {});

export interface SendQueueChangedEvent {
  account_id?: string | null;
  queue_id?: string | null;
  reason: SendQueueChangeReason;
  active_count: number;
  delay_seconds?: number | null;
  send_at?: string | null;
  scheduled?: boolean;
  error?: string | null;
  error_code?: string | null;
}

export interface QuitRequestedWithQueuedEvent {
  queued_count: number;
}

export interface QuitRequestedWithInFlightEvent {
  in_flight_count: number;
  message: string;
}

export interface DraftSyncRequestedEvent {
  account_id: string;
  reason: string;
  requested_at: string;
}

export type ZoomAction = "in" | "out" | "reset";

export type MenuAction = "settings" | "check_updates" | "release_notes" | "about";

export interface HearthEventPayloads {
  [HEARTH_EVENTS.SYNC_PROGRESS]: SyncProgressEvent;
  [HEARTH_EVENTS.SYNC_HEALTH_CHANGED]: AccountSyncHealth;
  [HEARTH_EVENTS.THREAD_UPDATED]: ThreadUpdatedEvent;
  [HEARTH_EVENTS.OP_STATUS]: OpStatusEvent;
  [HEARTH_EVENTS.NETWORK_LOGGED]: NetworkLoggedEvent;
  [HEARTH_EVENTS.PROVIDER_HEALTH]: ProviderHealthEvent;
  [HEARTH_EVENTS.CONFIG_UPDATED]: ConfigUpdatedEvent;
  [HEARTH_EVENTS.ZOOM]: ZoomAction;
  [HEARTH_EVENTS.MENU]: MenuAction;
  [HEARTH_EVENTS.UPDATE_STATUS]: UpdateCheckResult;
  [HEARTH_EVENTS.OAUTH_COMPLETE]: OAuthCompleteEvent;
  [HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED]: AccountAuthChangedEvent;
  [HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD]: NotificationOpenThreadEvent;
  [HEARTH_EVENTS.NOTIFICATION_OPEN_SCHEDULED]: NotificationOpenScheduledEvent;
  [HEARTH_EVENTS.CONTACT_SOURCES_UPDATED]: ContactSourcesStatus;
  [HEARTH_EVENTS.ATTACHMENT_PROGRESS]: AttachmentProgressEvent;
  [HEARTH_EVENTS.DRAFT_ATTACHMENT_PROGRESS]: DraftAttachmentProgressEvent;
  [HEARTH_EVENTS.SEND_QUEUE_CHANGED]: SendQueueChangedEvent;
  [HEARTH_EVENTS.QUIT_REQUESTED_WITH_QUEUED]: QuitRequestedWithQueuedEvent;
  [HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT]: QuitRequestedWithInFlightEvent;
  [HEARTH_EVENTS.MAILTO_OPEN]: MailtoPayload;
  [HEARTH_EVENTS.STORAGE_STATUS]: StorageStatus;
  [HEARTH_EVENTS.DRAFT_SYNC_REQUESTED]: DraftSyncRequestedEvent;
  [HEARTH_EVENTS.DRAFT_SYNC_STATE_CHANGED]: DraftSyncState;
}

export function listenHearthEvent<K extends keyof HearthEventPayloads>(
  event: K,
  handler: (payload: HearthEventPayloads[K]) => void,
): Promise<UnlistenFn> {
  return listen<HearthEventPayloads[K]>(event, (ev) => handler(ev.payload));
}
