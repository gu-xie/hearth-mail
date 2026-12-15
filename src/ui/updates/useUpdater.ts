import { useCallback, useEffect, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type UpdateCheckResult,
} from "../../contracts";

export interface UpdaterController {
  status: UpdateCheckResult | null;
  checking: boolean;
  installing: boolean;
  installError: string | null;
  checkNow: () => Promise<void>;
  /** Only call from an explicit user click ("Download & Restart"). */
  installAndRestart: (options?: { allowQueued?: boolean }) => Promise<void>;
}

/**
 * Tracks the backend updater. Background checks are scheduled in Rust (they respect
 * `updates.auto_check` and `privacy.local_only_mode`); this hook only mirrors their results via
 * `hearth://update-status` and exposes the manual actions.
 */
export function useUpdater(enabled: boolean): UpdaterController {
  const [status, setStatus] = useState<UpdateCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void hearthApi
      .getUpdateStatus()
      .then((result) => {
        if (active) setStatus(result);
      })
      .catch(() => {});

    void listenHearthEvent(HEARTH_EVENTS.UPDATE_STATUS, (result) => {
      if (active) setStatus(result);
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
  }, [enabled]);

  const checkNow = useCallback(async () => {
    if (!enabled) return;
    setChecking(true);
    setInstallError(null);
    try {
      setStatus(await hearthApi.checkForUpdate());
    } catch (err) {
      setStatus((prev) => ({
        status: "error",
        current_version: prev?.current_version ?? "",
        error: err instanceof Error ? err.message : String(err),
        checked_at: new Date().toISOString(),
      }));
    } finally {
      setChecking(false);
    }
  }, [enabled]);

  const installAndRestart = useCallback(
    async (options?: { allowQueued?: boolean }) => {
      if (!enabled) return;
      setInstalling(true);
      setInstallError(null);
      try {
        await hearthApi.installUpdate();
        if (options?.allowQueued !== undefined) {
          await hearthApi.relaunchApp(options.allowQueued);
        } else {
          await hearthApi.relaunchApp();
        }
      } catch (err) {
        setInstallError(err instanceof Error ? err.message : String(err));
      } finally {
        setInstalling(false);
      }
    },
    [enabled],
  );

  return { status, checking, installing, installError, checkNow, installAndRestart };
}
