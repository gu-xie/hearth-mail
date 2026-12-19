import { useEffect, useRef, useState } from "react";
import type { UpdateCheckResult } from "../../contracts";
import { Icon } from "../shared/Icon";
import { formatVersion } from "./updateUtils";
import "./updates.css";

export interface SidebarUpdateButtonProps {
  result: UpdateCheckResult;
  installing?: boolean;
  error?: string | null;
  /** Incremented when the user ignores the floating alert so the button gives an immediate friendly jiggle. */
  nudgeSeq?: number;
  /** Opens the update review / install sheet (or retries on error). */
  onClick: () => void;
}

export function SidebarUpdateButton({
  result,
  installing = false,
  error = null,
  nudgeSeq = 0,
  onClick,
}: SidebarUpdateButtonProps) {
  const [nudged, setNudged] = useState(false);
  const prevNudgeSeqRef = useRef(nudgeSeq);

  useEffect(() => {
    if (installing) {
      prevNudgeSeqRef.current = nudgeSeq;
      setNudged(false);
      return;
    }
    if (nudgeSeq <= prevNudgeSeqRef.current) {
      prevNudgeSeqRef.current = nudgeSeq;
      return;
    }
    prevNudgeSeqRef.current = nudgeSeq;
    setNudged(true);
    const timer = window.setTimeout(() => setNudged(false), 960);
    return () => window.clearTimeout(timer);
  }, [nudgeSeq, installing]);

  const version = formatVersion(result.available_version ?? "");
  const btnClass = [
    "sidebar-update-btn",
    installing ? "is-installing" : "",
    error ? "is-error" : "",
    nudged && !installing ? "is-nudged" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const titleText = installing
    ? "Installing update…"
    : error
      ? "Update failed"
      : "Update ready";
  const badgeText = installing ? "…" : error ? "Retry" : version;
  const accessibleLabel = installing
    ? `Installing Hearth Mail ${version}`
    : error
      ? `Update failed: ${error}. Click to review or retry`
      : `Update available: ${version}. Click to review and install`;

  return (
    <div className="sidebar-update-wrap">
      <button
        type="button"
        className={btnClass}
        data-testid="sidebar-update-button"
        data-nudged={nudged && !installing ? "true" : undefined}
        onClick={onClick}
        title={accessibleLabel}
        aria-label={accessibleLabel}
      >
        <span className="sidebar-update-icon" aria-hidden="true">
          <Icon name="arrowUpCircle" size={14} />
          <span className="sidebar-update-dot" />
        </span>
        <span className="sidebar-update-copy">
          <span className="sidebar-update-title">{titleText}</span>
          {badgeText && (
            <span className="sidebar-update-version tabular">{badgeText}</span>
          )}
        </span>
        {installing && (
          <span className="sidebar-update-progress" aria-hidden="true" />
        )}
      </button>
    </div>
  );
}
