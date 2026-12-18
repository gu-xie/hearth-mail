import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  HEARTH_EVENTS,
  hearthApi,
  type Account,
  type AppConfig,
  type MenuAction,
} from "../contracts";
import { useMailtoHandler } from "../ui/compose/useMailtoHandler";
import { ALL_ACCOUNT_ID, type InboxTheme } from "../ui/inbox";
import type { AccountFolder } from "../ui/inbox/inboxState";
import type { SettingsTabId } from "../ui/settings";
import { isWindows } from "../ui/shared/platform";
import { useWindowsMenuBar } from "../ui/shared/useWindowsMenuBar";
import {
  createZoomActionDeduper,
  dispatchZoomActionOverride,
  isWindowsTopRowAccountDigit,
  readStoredZoomFactor,
  resolveZoomShortcut,
  stepZoomFactor,
  writeStoredZoomFactor,
  type ZoomAction,
  type ZoomEventSource,
} from "../ui/shared/zoom";
import { useWindowMetrics } from "../windowMetrics";
import {
  SETTINGS_SHORTCUT_DEDUPE_MS,
  type AppView,
  type ComposePrefillState,
} from "./appHelpers";

export interface UseWindowMenusAndZoomOptions {
  tauri: boolean;
  config: AppConfig;
  configReady: boolean;
  theme: InboxTheme;
  startupOnboardingChecked: boolean;
  view: AppView;
  showDemoData: boolean;
  accounts: Account[];
  shownAccounts: Account[];
  activeFolderRef: React.MutableRefObject<{ folder: AccountFolder; accountId: string }>;
  composeOpen: boolean;
  openSettings: (tab: SettingsTabId) => void;
  setView: React.Dispatch<React.SetStateAction<AppView>>;
  setAboutOpen: React.Dispatch<React.SetStateAction<boolean>>;
  checkForUpdatesNow: () => Promise<unknown>;
  openInstalledReleaseNotes: () => void;
  handleSyncNow: (accountId: string) => Promise<void>;
  onOpenMainCompose: (opts: {
    accountId: string;
    draftId: string;
    prefill: ComposePrefillState;
  }) => void;
}

export function useWindowMenusAndZoom({
  tauri,
  config,
  configReady,
  theme,
  startupOnboardingChecked,
  view,
  showDemoData,
  accounts,
  shownAccounts,
  activeFolderRef,
  composeOpen,
  openSettings,
  setView,
  setAboutOpen,
  checkForUpdatesNow,
  openInstalledReleaseNotes,
  handleSyncNow,
  onOpenMainCompose,
}: UseWindowMenusAndZoomOptions) {
  const lastSettingsFallbackAtRef = useRef<number | null>(null);
  const lastSettingsMenuEventAtRef = useRef<number | null>(null);
  const [zoomFactor, setZoomFactor] = useState<number>(() => readStoredZoomFactor());
  const zoomDeduperRef = useRef(createZoomActionDeduper());
  const applyZoomAction = useCallback((action: ZoomAction, source: ZoomEventSource) => {
    if (!zoomDeduperRef.current.shouldApply(source, action)) return;
    if (dispatchZoomActionOverride(action)) return;
    setZoomFactor((prev) => stepZoomFactor(prev, action));
  }, []);

  useEffect(() => {
    if (!tauri) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void getCurrentWindow()
      .listen<MenuAction>(HEARTH_EVENTS.MENU, ({ payload: action }) => {
        if (!active) return;
        if (action === "settings") {
          const now = Date.now();
          const lastFallbackAt = lastSettingsFallbackAtRef.current;
          if (
            lastFallbackAt !== null &&
            now - lastFallbackAt < SETTINGS_SHORTCUT_DEDUPE_MS
          ) {
            lastSettingsFallbackAtRef.current = null;
            return;
          }
          lastSettingsMenuEventAtRef.current = now;
          openSettings("accounts");
        } else if (action === "check_updates") {
          setAboutOpen(false);
          openSettings("updates");
          void checkForUpdatesNow();
        } else if (action === "release_notes") {
          setAboutOpen(false);
          openInstalledReleaseNotes();
        } else if (action === "about") {
          setAboutOpen(true);
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [tauri, openSettings, setAboutOpen, checkForUpdatesNow, openInstalledReleaseNotes]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    delete document.documentElement.dataset.palette;
    // Cache the authoritative config for the next startup, before React loads.
    if (configReady) {
      try {
        localStorage.setItem(
          "hearth.appearance",
          JSON.stringify({ theme: config.layout.theme }),
        );
      } catch {
        // Appearance still works when storage is unavailable.
      }
    }
  }, [theme, config.layout.theme, configReady]);

  useWindowMetrics(tauri, zoomFactor);
  useWindowsMenuBar(tauri);

  // Persist and apply zoom factor via Tauri WebviewWindow.set_zoom or CSS zoom fallback
  useEffect(() => {
    if (typeof window === "undefined") return;
    writeStoredZoomFactor(zoomFactor);
    if (tauri) {
      void hearthApi.setZoom(zoomFactor).catch(() => {});
    } else if (typeof document !== "undefined") {
      const style = document.documentElement.style as CSSStyleDeclaration & {
        zoom?: string;
      };
      style.zoom = zoomFactor === 1 ? "" : String(zoomFactor);
    }
  }, [tauri, zoomFactor]);

  // Global Cmd+, opens Settings, Cmd+R triggers sync, and zoom chords step zoom.
  // Inside Tauri, the native menu still advertises CmdOrCtrl+, (emitting hearth://menu), and on
  // macOS advertises CmdOrCtrl+= / - / 0 (emitting hearth://zoom). Capture-phase keydown listeners
  // handle zoom chords directly in the webview (required on Windows where WebView2 owns focus and
  // Win32 menu accelerators are not bound for zoom) and dedupe bidirectionally against native menu
  // events so one keypress acts once. Top-row Ctrl+0..9 stay bound to account switching.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (
        tauri &&
        !e.isComposing &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key === ","
      ) {
        e.preventDefault();
        if (e.repeat) return;
        const now = Date.now();
        const lastMenuAt = lastSettingsMenuEventAtRef.current;
        if (lastMenuAt !== null && now - lastMenuAt < SETTINGS_SHORTCUT_DEDUPE_MS) {
          lastSettingsMenuEventAtRef.current = null;
          return;
        }
        lastSettingsFallbackAtRef.current = now;
        openSettings("accounts");
        return;
      }
      const zoomAction = resolveZoomShortcut(e);
      if (zoomAction) {
        e.preventDefault();
        applyZoomAction(zoomAction, "keydown");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const win = isWindows();
      // On Windows, top-row Ctrl+0..9 are reserved for account switching and must never trigger
      // WebView2's built-in zoom reset (Ctrl+0) even when focus is outside the inbox.
      if (isWindowsTopRowAccountDigit(e)) {
        e.preventDefault();
        return;
      }
      if (
        !tauri &&
        !e.isComposing &&
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key === ","
      ) {
        e.preventDefault();
        if (e.repeat) return;
        openSettings("accounts");
      } else if (
        (e.metaKey || e.ctrlKey) &&
        !e.altKey &&
        e.key.toLowerCase() === "r"
      ) {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      } else if (
        win &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        e.key === "F5"
      ) {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tauri, handleSyncNow, openSettings, applyZoomAction]);

  const composeOpenRef = useRef(false);
  composeOpenRef.current = composeOpen;
  const { pendingMailtoCount } = useMailtoHandler({
    enabled: tauri,
    ready: configReady && startupOnboardingChecked,
    view,
    demoMode: showDemoData,
    realAccounts: accounts,
    shownAccounts,
    getSelectedSidebarAccountId: () => activeFolderRef.current.accountId,
    allAccountId: ALL_ACCOUNT_ID,
    isComposeOpen: () => composeOpenRef.current,
    onEnsureInboxVisible: () => setView("inbox"),
    onOpenMainCompose,
  });

  return {
    zoomFactor,
    setZoomFactor,
    applyZoomAction,
    pendingMailtoCount,
  };
}
