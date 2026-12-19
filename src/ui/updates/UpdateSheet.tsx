import { useLayoutEffect, useRef } from "react";
import type { UpdateCheckResult } from "../../contracts";
import { Icon } from "../shared/Icon";
import { MODAL_LAYER_PRIORITY, useModalLayer } from "../shared/modalLayerStack";
import {
  ReleaseNotes,
  useReleaseNotes,
  type ReleaseNotesFetcher,
} from "./ReleaseNotes";
import { formatVersion, type ReleaseNotesLinkHandlers } from "./updateUtils";
import "./updates.css";

export interface UpdateSheetProps {
  open: boolean;
  result: UpdateCheckResult;
  localOnly?: boolean;
  installing?: boolean;
  error?: string | null;
  /** Runs the same install + relaunch flow as UpdatePill's "Download & Restart". */
  onInstall: () => void;
  /** Optional handler for the "Later" button (e.g. close sheet and dismiss floating alert to the bottom-left reminder). */
  onLater?: () => void;
  onClose: () => void;
  fetchReleaseNotes?: ReleaseNotesFetcher;
  linkHandlers?: ReleaseNotesLinkHandlers;
}

export function UpdateSheet({
  open,
  result,
  localOnly = false,
  installing = false,
  error = null,
  onInstall,
  onLater,
  onClose,
  fetchReleaseNotes,
  linkHandlers,
}: UpdateSheetProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const availableVersion = result.available_version ?? "";
  const isOpen = open && Boolean(availableVersion);
  const { loading, result: notesResult } = useReleaseNotes({
    enabled: isOpen,
    fromVersion: result.current_version || null,
    toVersion: availableVersion || null,
    fallbackNotes: result.notes ?? null,
    fallbackPubDate: result.pub_date ?? null,
    localOnly,
    fetchReleaseNotes,
  });

  useLayoutEffect(() => {
    if (!isOpen) return;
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
  }, [isOpen]);

  useModalLayer({
    open: isOpen,
    name: "update-sheet",
    priority: MODAL_LAYER_PRIORITY.SHEET,
    onEscape: onClose,
  });

  if (!isOpen) return null;

  const titleId = "hearth-update-sheet-title";

  return (
    <div
      className="hearth-update-sheet-overlay"
      data-modal-layer="update-sheet"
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
              Update to {formatVersion(availableVersion)}
            </h2>
            {result.current_version && (
              <p className="hearth-update-sheet-subtitle tabular">
                You currently have {formatVersion(result.current_version)}.
              </p>
            )}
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
            toVersion={availableVersion}
            loading={loading}
            result={notesResult}
            linkHandlers={linkHandlers}
          />
        </div>

        {error && (
          <div className="hearth-update-sheet-error" role="alert">
            Update failed: {error}
          </div>
        )}

        <div className="hearth-update-sheet-footer">
          <button
            type="button"
            className="hearth-btn-ghost"
            onClick={onLater ?? onClose}
          >
            Later
          </button>
          <button
            type="button"
            className="hearth-btn-primary"
            disabled={installing}
            onClick={onInstall}
          >
            {installing ? "Installing…" : "Install and restart"}
          </button>
        </div>
      </div>
    </div>
  );
}
