import { useCallback, useEffect, useRef, useState } from "react";
import { hearthApi, type WhatsNewState } from "../../contracts";
import { compareSemver, normalizeVersion, parseSemver } from "./updateUtils";

export interface WhatsNewStorage {
  getState: () => Promise<WhatsNewState>;
  setLastSeenVersion: (version: string) => Promise<string | void>;
}

/** Default storage backed by SQLite `app_metadata` via Rust commands (survives in-place updates). */
export const defaultWhatsNewStorage: WhatsNewStorage = {
  getState: () => hearthApi.getWhatsNewState(),
  setLastSeenVersion: (version: string) => hearthApi.setWhatsNewLastSeenVersion(version),
};

export type WhatsNewLaunchDecision =
  | { show: true; fromVersion: string; toVersion: string }
  | { show: false; currentVersion: string };

/**
 * Evaluates whether to show the one-time "What's new" sheet on launch of the main window.
 *
 * - First launch / no stored version: stores the current version and returns `show: false`.
 * - Update (`stored < current`): marks the current version seen immediately (so a crash or quit
 *   while the sheet is open will not show it again) and returns `show: true` with `fromVersion`
 *   and `toVersion`.
 * - Same version (`stored === current`): returns `show: false`.
 * - Downgrade (`stored > current`) or invalid stored value: updates stored version to current
 *   and returns `show: false`.
 */
export async function evaluateWhatsNewOnLaunch(
  storage: WhatsNewStorage = defaultWhatsNewStorage,
): Promise<WhatsNewLaunchDecision> {
  const { current_version, last_seen_version } = await storage.getState();
  const current = normalizeVersion(current_version);
  if (!current || !parseSemver(current)) {
    return { show: false, currentVersion: current };
  }

  const stored = last_seen_version ? normalizeVersion(last_seen_version) : "";
  if (!stored) {
    await storage.setLastSeenVersion(current);
    return { show: false, currentVersion: current };
  }

  const cmp = compareSemver(stored, current);
  if (cmp === null) {
    await storage.setLastSeenVersion(current);
    return { show: false, currentVersion: current };
  }
  if (cmp < 0) {
    await storage.setLastSeenVersion(current);
    return { show: true, fromVersion: stored, toVersion: current };
  }
  if (cmp > 0) {
    await storage.setLastSeenVersion(current);
    return { show: false, currentVersion: current };
  }
  return { show: false, currentVersion: current };
}

export interface WhatsNewSheetRequest {
  fromVersion: string | null;
  toVersion: string;
}

export interface UseWhatsNewOptions {
  /** Only enabled in the main Tauri window (never pop-outs). */
  enabled: boolean;
  /** True once startup onboarding eligibility has been resolved. */
  ready: boolean;
  /** True while the first-run onboarding wizard is active. */
  isOnboarding: boolean;
  storage?: WhatsNewStorage;
}

/**
 * Main-window hook that triggers the one-time "What's new" sheet after an update (never during
 * onboarding, never in pop-out windows) and exposes a manual `openForVersion` helper for
 * Settings → Updates → Release notes.
 */
export function useWhatsNew({
  enabled,
  ready,
  isOnboarding,
  storage = defaultWhatsNewStorage,
}: UseWhatsNewOptions) {
  const [sheet, setSheet] = useState<WhatsNewSheetRequest | null>(null);
  const [installedVersion, setInstalledVersion] = useState<string | null>(null);
  const evaluatedRef = useRef(false);

  useEffect(() => {
    if (!enabled || !ready || isOnboarding || evaluatedRef.current) return;
    evaluatedRef.current = true;
    let active = true;

    void evaluateWhatsNewOnLaunch(storage)
      .then((decision) => {
        if (!active) return;
        if (decision.show) {
          setInstalledVersion(decision.toVersion);
          setSheet({
            fromVersion: decision.fromVersion,
            toVersion: decision.toVersion,
          });
        } else if (decision.currentVersion) {
          setInstalledVersion(decision.currentVersion);
        }
      })
      .catch(() => {
        // Never block startup or mail if reading metadata fails.
      });

    return () => {
      active = false;
    };
  }, [enabled, ready, isOnboarding, storage]);

  const openForVersion = useCallback((version: string) => {
    const clean = normalizeVersion(version);
    if (!clean) return;
    setSheet({ fromVersion: null, toVersion: clean });
  }, []);

  const close = useCallback(() => setSheet(null), []);

  return {
    sheet: isOnboarding ? null : sheet,
    installedVersion,
    openForVersion,
    close,
  };
}
