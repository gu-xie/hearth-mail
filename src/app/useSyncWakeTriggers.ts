import { useEffect, useRef } from "react";
import { hearthApi, type SyncTriggerReason } from "../contracts";

export const DEFAULT_SYNC_WAKE_THROTTLE_MS = 2_000;
export const DEFAULT_SYNC_ONLINE_THROTTLE_MS = 1_000;

export interface UseSyncWakeTriggersOptions {
  /** Only active in desktop Tauri mode when real accounts are loaded (not demo/locked). */
  enabled: boolean;
  /** Minimum interval between `focus`/`visible` notifications (ms). Defaults to 2000ms. */
  throttleMs?: number;
  /** Minimum interval between `online` notifications (ms). Defaults to 1000ms. */
  onlineThrottleMs?: number;
  /** Injectable notifier for tests; defaults to `hearthApi.notifySyncTrigger`. */
  notify?: (reason: SyncTriggerReason) => Promise<void>;
}

/**
 * Complements native macOS/Windows OS sleep-wake & network observers with WebView
 * lifecycle signals (`online`, `focus`, `visibilitychange` -> visible).
 *
 * Calls `notify_sync_trigger` safely (throttled and error-swallowing) so backed-off
 * syncs and pending local mutations restart immediately without hammering healthy
 * accounts.
 */
export function useSyncWakeTriggers({
  enabled,
  throttleMs = DEFAULT_SYNC_WAKE_THROTTLE_MS,
  onlineThrottleMs = DEFAULT_SYNC_ONLINE_THROTTLE_MS,
  notify,
}: UseSyncWakeTriggersOptions) {
  const lastFocusOrVisibleAtRef = useRef<number>(-Infinity);
  const lastOnlineAtRef = useRef<number>(-Infinity);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;

  useEffect(() => {
    if (!enabled || typeof window === "undefined" || typeof document === "undefined") {
      return;
    }

    const dispatch = (reason: SyncTriggerReason) => {
      const now = Date.now();
      if (reason === "online") {
        if (now - lastOnlineAtRef.current < onlineThrottleMs) return;
        lastOnlineAtRef.current = now;
      } else {
        if (now - lastFocusOrVisibleAtRef.current < throttleMs) return;
        lastFocusOrVisibleAtRef.current = now;
      }

      const fn =
        notifyRef.current ??
        ((r: SyncTriggerReason) =>
          typeof hearthApi.notifySyncTrigger === "function"
            ? hearthApi.notifySyncTrigger(r)
            : Promise.resolve());

      void Promise.resolve()
        .then(() => fn(reason))
        .catch(() => {
          // Non-fatal in mock/non-Tauri test environments.
        });
    };

    const onOnline = () => dispatch("online");
    const onFocus = () => dispatch("focus");
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        dispatch("visible");
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled, throttleMs, onlineThrottleMs]);
}
