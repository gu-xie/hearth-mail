import { useLayoutEffect, useRef } from "react";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";
import { MODAL_LAYER_PRIORITY, useModalLayer } from "../shared/modalLayerStack";
import { deviceNoun } from "../shared/platform";
import { formatVersion } from "./updateUtils";
import "./updates.css";

export interface AboutDialogProps {
  open: boolean;
  version?: string | null;
  onClose: () => void;
  onCheckForUpdates?: () => void;
  onOpenReleaseNotes?: () => void;
}

export function AboutDialog({
  open,
  version = null,
  onClose,
  onCheckForUpdates,
  onOpenReleaseNotes,
}: AboutDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (!open) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus({ preventScroll: true });
      }
    };
  }, [open]);

  useModalLayer({
    open,
    name: "about-dialog",
    priority: MODAL_LAYER_PRIORITY.SHEET,
    onEscape: onClose,
  });

  if (!open) return null;

  const titleId = "hearth-about-dialog-title";

  return (
    <div
      className="hearth-update-sheet-overlay"
      data-modal-layer="about-dialog"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="hearth-update-sheet hearth-about-sheet surface-glass"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="hearth-update-sheet-header">
          <div className="hearth-update-sheet-heading hearth-about-heading">
            <HearthEmblem />
            <div>
              <h2 id={titleId} className="hearth-update-sheet-title type-heading">
                About Hearth Mail
              </h2>
              {version && (
                <p className="hearth-about-version tabular">
                  Version {formatVersion(version)}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            className="hearth-update-sheet-close"
            onClick={onClose}
            aria-label="Close"
          >
            <Icon name="close" size={14} />
          </button>
        </div>

        <div className="hearth-about-body">
          <p className="hearth-about-copy">
            Local-first email on your {deviceNoun()} with no Hearth servers,
            telemetry, or analytics.
          </p>
          <p className="hearth-about-meta">License: AGPL-3.0-only</p>
        </div>

        <div className="hearth-update-sheet-footer hearth-about-footer">
          <div className="hearth-about-actions">
            {onOpenReleaseNotes && (
              <button
                type="button"
                className="hearth-btn-ghost"
                onClick={onOpenReleaseNotes}
              >
                Release notes
              </button>
            )}
            {onCheckForUpdates && (
              <button
                type="button"
                className="hearth-btn-ghost"
                onClick={onCheckForUpdates}
              >
                Check for updates
              </button>
            )}
          </div>
          <button
            type="button"
            className="hearth-btn-primary"
            onClick={onClose}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
