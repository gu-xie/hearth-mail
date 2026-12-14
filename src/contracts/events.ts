import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppConfig,
  NetworkLogEntry,
  OpStatus,
  ProviderHealth,
  UpdateCheckResult,
} from "./types";

export const HEARTH_EVENTS = {
  SYNC_PROGRESS: "hearth://sync-progress",
  THREAD_UPDATED: "hearth://thread-updated",
  OP_STATUS: "hearth://op-status",
  NETWORK_LOGGED: "hearth://network-logged",
  PROVIDER_HEALTH: "hearth://provider-health",
  CONFIG_UPDATED: "hearth://config-updated",
  ZOOM: "hearth://zoom",
  UPDATE_STATUS: "hearth://update-status",
} as const;

export interface SyncProgressEvent {
  account_id: string;
  phase: string;
  processed: number;
  total?: number | null;
  done: boolean;
  updated_at: string;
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

export type ZoomAction = "in" | "out" | "reset";

export interface HearthEventPayloads {
  [HEARTH_EVENTS.SYNC_PROGRESS]: SyncProgressEvent;
  [HEARTH_EVENTS.THREAD_UPDATED]: ThreadUpdatedEvent;
  [HEARTH_EVENTS.OP_STATUS]: OpStatusEvent;
  [HEARTH_EVENTS.NETWORK_LOGGED]: NetworkLoggedEvent;
  [HEARTH_EVENTS.PROVIDER_HEALTH]: ProviderHealthEvent;
  [HEARTH_EVENTS.CONFIG_UPDATED]: ConfigUpdatedEvent;
  [HEARTH_EVENTS.ZOOM]: ZoomAction;
  [HEARTH_EVENTS.UPDATE_STATUS]: UpdateCheckResult;
}

export function listenHearthEvent<K extends keyof HearthEventPayloads>(
  event: K,
  handler: (payload: HearthEventPayloads[K]) => void,
): Promise<UnlistenFn> {
  return listen<HearthEventPayloads[K]>(event, (ev) => handler(ev.payload));
}
