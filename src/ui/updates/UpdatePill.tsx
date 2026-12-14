import type { UpdateCheckResult } from "../../contracts";
import { updatePillLabel } from "./updateUtils";
import "./updates.css";

export interface UpdatePillProps {
  result: UpdateCheckResult;
  installing?: boolean;
  error?: string | null;
  /** Runs only on the user's click: download, verify, install, then relaunch. */
  onInstall: () => void;
}

export function UpdatePill({
  result,
  installing = false,
  error,
  onInstall,
}: UpdatePillProps) {
  return (
    <div className="hearth-update-pill" role="status" aria-live="polite">
      <span className="hearth-update-pill-dot" aria-hidden="true" />
      <span className="hearth-update-pill-label">
        {error ? `Update failed: ${error}` : updatePillLabel(result)}
      </span>
      <button
        type="button"
        className="hearth-update-pill-action"
        disabled={installing}
        onClick={onInstall}
      >
        {installing ? "Installing…" : error ? "Retry" : "Download & Restart"}
      </button>
    </div>
  );
}
