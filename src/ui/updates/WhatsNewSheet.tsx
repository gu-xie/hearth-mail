import { useEffect, useLayoutEffect, useRef } from "react";
import { Icon } from "../shared/Icon";
import {
  ReleaseNotes,
  useReleaseNotes,
  type ReleaseNotesFetcher,
} from "./ReleaseNotes";
import { formatVersion, type ReleaseNotesLinkHandlers } from "./updateUtils";
import "./updates.css";

export interface WhatsNewSheetProps {
  open: boolean;
  /** Previous installed version when shown automatically after an update; null when reopened manually. */
  fromVersion?: string | null;
  /** Running version to display in the sheet title ("What's new in vX.Y.Z"). */
  toVersion: string;
  localOnly?: boolean;
  onClose: () => void;
  fetchReleaseNotes?: ReleaseNotesFetcher;
  linkHandlers?: ReleaseNotesLinkHandlers;
}

export function WhatsNewSheet({
  open,
  fromVersion = null,
  toVersion,
  localOnly = false,
  onClose,
  fetchReleaseNotes,
  linkHandlers,
}: WhatsNewSheetProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const { loading, result: notesResult } = useReleaseNotes({
    enabled: open && Boolean(toVersion),
    fromVersion,
    toVersion,
    localOnly,
    fetchReleaseNotes,
  });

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

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [open, onClose]);

  if (!open || !toVersion) return null;

  const titleId = "hearth-whats-new-sheet-title";

  return (
    <div
      className="hearth-update-sheet-overlay"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="hearth-update-sheet surface-glass"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className="hearth-update-sheet-header">
          <div className="hearth-update-sheet-heading">
            <h2 id={titleId} className="hearth-update-sheet-title type-heading tabular">
              What&apos;s new in {formatVersion(toVersion)}
            </h2>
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

        <div className="hearth-release-notes-scroll">
          <ReleaseNotes
            toVersion={toVersion}
            loading={loading}
            result={notesResult}
            linkHandlers={linkHandlers}
          />
        </div>

        <div className="hearth-update-sheet-footer">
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
