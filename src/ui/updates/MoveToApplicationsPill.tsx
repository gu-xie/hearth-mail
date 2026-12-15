import type { InstallLocationStatus } from "../../contracts";
import "./updates.css";

export interface MoveToApplicationsPillProps {
  status: InstallLocationStatus;
  moving?: boolean;
  error?: string | null;
  /** True when UpdatePill is also visible so this pill stacks cleanly above it. */
  stackedAboveUpdate?: boolean;
  onMove: () => void;
  onDismiss: () => void;
}

export function moveToApplicationsLabel(status: InstallLocationStatus): string {
  if (status.read_only_location) {
    return "Move Hearth Mail to Applications so updates and your Dock pin keep working";
  }
  return "Move Hearth Mail to Applications to keep your Dock pin stable across updates";
}

export function MoveToApplicationsPill({
  status,
  moving = false,
  error,
  stackedAboveUpdate = false,
  onMove,
  onDismiss,
}: MoveToApplicationsPillProps) {
  const pillClass = [
    "hearth-update-pill",
    "hearth-install-pill",
    stackedAboveUpdate ? "is-stacked" : "",
    moving ? "is-installing" : "",
    error ? "is-error" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={pillClass} role="status" aria-live="polite">
      <span className="hearth-update-pill-dot" aria-hidden="true" />
      <span className="hearth-update-pill-label">
        {error ? `Could not move app: ${error}` : moveToApplicationsLabel(status)}
      </span>
      <button
        type="button"
        className="hearth-update-pill-action"
        disabled={moving}
        onClick={onMove}
      >
        {moving ? "Moving…" : error ? "Retry" : "Move to Applications"}
      </button>
      <button
        type="button"
        className="hearth-update-pill-dismiss"
        disabled={moving}
        onClick={onDismiss}
      >
        Not now
      </button>
      {moving && <span className="hearth-update-pill-progress" aria-hidden="true" />}
    </div>
  );
}
