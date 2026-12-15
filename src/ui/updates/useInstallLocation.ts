import { useCallback, useEffect, useState } from "react";
import { hearthApi, type InstallLocationStatus } from "../../contracts";

export interface InstallLocationController {
  status: InstallLocationStatus | null;
  moving: boolean;
  error: string | null;
  moveToApplications: () => Promise<void>;
  dismiss: () => Promise<void>;
}

/**
 * Checks whether macOS launched Hearth Mail outside `/Applications` (for example from a mounted
 * DMG, `~/Downloads`, or an App Translocation path) and manages the one-click move & relaunch.
 */
export function useInstallLocation(enabled: boolean): InstallLocationController {
  const [status, setStatus] = useState<InstallLocationStatus | null>(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let active = true;

    void hearthApi
      .getInstallLocationStatus()
      .then((result) => {
        if (active) setStatus(result);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [enabled]);

  const moveToApplications = useCallback(async () => {
    if (!enabled) return;
    setMoving(true);
    setError(null);
    try {
      await hearthApi.moveToApplications();
      await hearthApi.relaunchApp();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setMoving(false);
    }
  }, [enabled]);

  const dismiss = useCallback(async () => {
    if (!enabled) return;
    setError(null);
    setStatus((prev) => (prev ? { ...prev, should_offer_move: false } : prev));
    try {
      await hearthApi.dismissMoveToApplications();
    } catch {
      // Non-fatal: keep hidden for this session even if config write fails.
    }
  }, [enabled]);

  return { status, moving, error, moveToApplications, dismiss };
}
