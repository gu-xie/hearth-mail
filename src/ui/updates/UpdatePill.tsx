import type { UpdateCheckResult } from "../../contracts";
import { updatePillLabel } from "./updateUtils";
import "./updates.css";

export interface UpdatePillProps {
  result: UpdateCheckResult;
  installing?: boolean;
  error?: string | null;
  /** Opens the "Update to vX.Y.Z" release notes sheet. */
  onOpenNotes?: () => void;
  /** Dismisses the floating alert for this version while keeping the bottom-left reminder button. */
  onIgnore?: () => void;
  /** Runs only on the user's click: download, verify, install, then relaunch. */
  onInstall: () => void;
}

export function UpdatePill({
  result,
  installing = false,
  error,
  onOpenNotes,
  onIgnore,
  onInstall,
}: UpdatePillProps) {
  const pillClass = [
    "hearth-update-pill",
    installing ? "is-installing" : "",
    error ? "is-error" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={pillClass} role="status" aria-live="polite">
      <button
        type="button"
        className="hearth-update-pill-body"
        disabled={!onOpenNotes}
        onClick={() => onOpenNotes?.()}
      >
        <span className="hearth-update-pill-dot" aria-hidden="true" />
        <span className="hearth-update-pill-label tabular">
          {error ? `Update failed: ${error}` : updatePillLabel(result)}
        </span>
      </button>
      <button
        type="button"
        className="hearth-update-pill-notes"
        disabled={!onOpenNotes}
        onClick={() => onOpenNotes?.()}
      >
        What&apos;s new
      </button>
      {onIgnore && !installing && (
        <button
          type="button"
          className="hearth-update-pill-dismiss"
          data-testid="update-pill-ignore"
          onClick={onIgnore}
        >
          Ignore
        </button>
      )}
      <button
        type="button"
        className="hearth-update-pill-action"
        disabled={installing}
        onClick={onInstall}
      >
        {installing ? "Installing…" : error ? "Retry" : "Download & Restart"}
      </button>
      {installing && <span className="hearth-update-pill-progress" aria-hidden="true" />}
    </div>
  );
}
