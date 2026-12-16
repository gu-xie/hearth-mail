import { useEffect, useState } from "react";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";
import "./privacy.css";

export const DEFAULT_MIGRATION_MESSAGE = "Securing your mail on this device…";
export const DEFAULT_MIGRATION_DELAY_MS = 1000;

export interface StorageMigrationOverlayProps {
  /** Whether local database encryption migration is currently running. */
  active: boolean;
  /**
   * Minimum time (in ms) migration must run before showing the overlay.
   * Defaults to 1000ms so quick migrations stay invisible.
   */
  delayMs?: number;
  /**
   * When true, shows immediately without waiting `delayMs` (used when the
   * backend already waited past the 1-second threshold before emitting).
   */
  immediate?: boolean;
  /** Optional custom status text; defaults to `"Securing your mail on this device…"`. */
  message?: string | null;
}

export function StorageMigrationOverlay({
  active,
  delayMs = DEFAULT_MIGRATION_DELAY_MS,
  immediate = false,
  message,
}: StorageMigrationOverlayProps) {
  const showImmediately = active && (immediate || delayMs <= 0);
  const [delayElapsed, setDelayElapsed] = useState(showImmediately);

  useEffect(() => {
    if (!active) {
      setDelayElapsed(false);
      return;
    }
    if (immediate || delayMs <= 0) {
      setDelayElapsed(true);
      return;
    }
    setDelayElapsed(false);
    const timer = window.setTimeout(() => {
      setDelayElapsed(true);
    }, delayMs);
    return () => {
      window.clearTimeout(timer);
    };
  }, [active, delayMs, immediate]);

  if (!active || !(showImmediately || delayElapsed)) {
    return null;
  }

  const label = message?.trim() || DEFAULT_MIGRATION_MESSAGE;

  return (
    <div
      className="hearth-storage-screen hearth-storage-migration-screen"
      role="status"
      aria-live="polite"
      data-testid="storage-migration-overlay"
    >
      <div className="hearth-storage-card surface-glass">
        <div className="hearth-storage-brand">
          <HearthEmblem />
          <span className="hearth-storage-brand-name">Hearth Mail</span>
        </div>

        <div className="hearth-storage-icon-badge" aria-hidden="true">
          <Icon name="lock" size={20} />
        </div>

        <h1 className="hearth-storage-title type-heading">{label}</h1>
        <p className="hearth-storage-copy">
          Your local mail database is being encrypted on this device. This only
          runs once and will finish automatically.
        </p>

        <div
          className="hearth-storage-progress-track"
          aria-hidden="true"
        >
          <div className="hearth-storage-progress-bar hearth-skeleton-bar" />
        </div>
      </div>
    </div>
  );
}
