import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hearthApi,
  type OutboxItem,
  type StorageStatus,
  type UpdateCheckResult,
} from "../contracts";
import type { QuitWithQueuedMode } from "../ui/inbox";
import type { SettingsTabId } from "../ui/settings";
import { isWindows } from "../ui/shared/platform";
import {
  normalizeVersion,
  readIgnoredUpdateVersion,
  useInstallLocation,
  useUpdater,
  useWhatsNew,
  writeIgnoredUpdateVersion,
} from "../ui/updates";
import { readDemoUpdateParam, type AppView } from "./appHelpers";

export interface UseAppUpdaterOptions {
  tauri: boolean;
  configReady: boolean;
  startupOnboardingChecked: boolean;
  storageStatus: StorageStatus;
  view: AppView;
  outboxItems: OutboxItem[];
  setOutboxItems: React.Dispatch<React.SetStateAction<OutboxItem[]>>;
  setSentNotice: React.Dispatch<React.SetStateAction<{ message: string } | null>>;
  setQuitError: React.Dispatch<React.SetStateAction<string | null>>;
  setQuitSubmitting: React.Dispatch<React.SetStateAction<boolean>>;
  setQuitPrompt: React.Dispatch<
    React.SetStateAction<{ queuedCount: number; mode: QuitWithQueuedMode } | null>
  >;
  openSettings: (tab: SettingsTabId) => void;
}

export function useAppUpdater({
  tauri,
  configReady,
  startupOnboardingChecked,
  storageStatus,
  view,
  outboxItems,
  setOutboxItems,
  setSentNotice,
  setQuitError,
  setQuitSubmitting,
  setQuitPrompt,
  openSettings,
}: UseAppUpdaterOptions) {
  const updater = useUpdater(tauri);
  const installLocation = useInstallLocation(tauri && !isWindows());
  const [updateSheetOpen, setUpdateSheetOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const whatsNew = useWhatsNew({
    enabled: tauri,
    ready: configReady && startupOnboardingChecked && storageStatus.status === "ready",
    isOnboarding: view === "onboarding",
  });
  const demoUpdateMode = useMemo(() => readDemoUpdateParam(tauri), [tauri]);
  const [ignoredUpdateVersion, setIgnoredUpdateVersion] = useState<string | null>(() => {
    if (!tauri && demoUpdateMode === "ignored") return "0.8.0";
    if (!tauri && demoUpdateMode) return null;
    return readIgnoredUpdateVersion();
  });
  const [updateReminderNudgeSeq, setUpdateReminderNudgeSeq] = useState(0);
  const [dismissedErrorAlert, setDismissedErrorAlert] = useState(false);
  const [demoUpdateInstalling, setDemoUpdateInstalling] = useState(
    () => demoUpdateMode === "installing",
  );
  const demoUpdateStatus = useMemo<UpdateCheckResult | null>(() => {
    if (!demoUpdateMode) return null;
    return {
      status: "available",
      current_version: "0.7.5",
      available_version: "0.8.0",
      notes: "Smoked Glass & Cast Iron craft update.",
      checked_at: "2026-12-14T12:30:00Z",
      error: demoUpdateMode === "error" ? "Signature check timed out" : null,
    };
  }, [demoUpdateMode]);
  const effectiveUpdateStatus = tauri
    ? updater.status
    : (demoUpdateStatus ?? updater.status);
  const effectiveUpdateInstalling = tauri
    ? updater.installing
    : demoUpdateMode
      ? demoUpdateInstalling
      : updater.installing;
  const effectiveUpdateError = tauri
    ? updater.installError
    : demoUpdateMode === "error"
      ? "Signature check timed out"
      : updater.installError;
  const prevEffectiveErrorRef = useRef<string | null>(effectiveUpdateError ?? null);
  useEffect(() => {
    const next = effectiveUpdateError ?? null;
    if (next !== prevEffectiveErrorRef.current) {
      prevEffectiveErrorRef.current = next;
      setDismissedErrorAlert(false);
    }
  }, [effectiveUpdateError]);
  const activeUpdateErrorAlert = dismissedErrorAlert ? null : effectiveUpdateError;
  const checkingOutboxForUpdateRef = useRef(false);

  const handleInstallUpdate = useCallback(async () => {
    setDismissedErrorAlert(false);
    if (!tauri && demoUpdateMode) {
      setDemoUpdateInstalling((prev) => !prev);
      return;
    }
    if (updater.installing || checkingOutboxForUpdateRef.current) {
      return;
    }
    checkingOutboxForUpdateRef.current = true;
    try {
      let items = outboxItems;
      if (tauri) {
        const fresh = await Promise.resolve(hearthApi.listOutbox?.()).catch(() => null);
        if (Array.isArray(fresh)) {
          items = fresh;
          setOutboxItems(fresh);
        }
      }
      if (items.some((item) => item.status === "sending")) {
        setSentNotice({
          message: "A message is currently sending — wait a moment before restarting.",
        });
        return;
      }
      const queuedCount = items.filter(
        (item) => item.status === "queued" && !item.scheduled,
      ).length;
      if (queuedCount > 0) {
        setQuitError(null);
        setQuitSubmitting(false);
        setQuitPrompt({ queuedCount, mode: "update_restart" });
        return;
      }
    } finally {
      checkingOutboxForUpdateRef.current = false;
    }
    void updater.installAndRestart();
  }, [
    tauri,
    demoUpdateMode,
    outboxItems,
    setOutboxItems,
    setSentNotice,
    setQuitError,
    setQuitSubmitting,
    setQuitPrompt,
    updater,
  ]);

  const handleIgnoreUpdateAlert = useCallback(() => {
    const version = effectiveUpdateStatus?.available_version;
    if (!version) return;
    const normalized = normalizeVersion(version);
    setIgnoredUpdateVersion(normalized);
    setDismissedErrorAlert(true);
    if (tauri) {
      writeIgnoredUpdateVersion(normalized);
    }
    setUpdateReminderNudgeSeq((seq) => seq + 1);
  }, [effectiveUpdateStatus?.available_version, tauri]);

  const updaterCheckNow = updater.checkNow;
  const checkForUpdatesNow = useCallback(async () => {
    setIgnoredUpdateVersion(null);
    setDismissedErrorAlert(false);
    if (tauri) {
      writeIgnoredUpdateVersion(null);
    }
    await updaterCheckNow();
  }, [tauri, updaterCheckNow]);
  const openWhatsNewForVersion = whatsNew.openForVersion;
  const knownInstalledVersionRef = useRef<string | null>(null);
  knownInstalledVersionRef.current =
    effectiveUpdateStatus?.current_version || whatsNew.installedVersion || null;

  const openInstalledReleaseNotes = useCallback(() => {
    const knownVersion = knownInstalledVersionRef.current;
    if (knownVersion) {
      openWhatsNewForVersion(knownVersion);
      return;
    }
    if (!tauri) {
      openSettings("updates");
      return;
    }
    void hearthApi
      .getWhatsNewState()
      .then((state) => {
        if (state.current_version) {
          openWhatsNewForVersion(state.current_version);
        } else {
          openSettings("updates");
        }
      })
      .catch(() => {
        openSettings("updates");
      });
  }, [openWhatsNewForVersion, tauri, openSettings]);

  return {
    updater,
    installLocation,
    whatsNew,
    updateSheetOpen,
    setUpdateSheetOpen,
    aboutOpen,
    setAboutOpen,
    effectiveUpdateStatus,
    effectiveUpdateInstalling,
    effectiveUpdateError,
    activeUpdateErrorAlert,
    ignoredUpdateVersion,
    updateReminderNudgeSeq,
    handleIgnoreUpdateAlert,
    handleInstallUpdate,
    checkForUpdatesNow,
    openInstalledReleaseNotes,
  };
}
