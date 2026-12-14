import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useEffect, useRef } from "react";
import "./triageMotion.css";
import type { UndoToastState } from "./inboxState";

export interface UndoToastProps {
  toast: UndoToastState | null;
  onUndo: () => void;
  onDismiss: () => void;
  autoHideMs?: number;
}

export function UndoToast({
  toast,
  onUndo,
  onDismiss,
  autoHideMs = 5000,
}: UndoToastProps) {
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; }, [onDismiss]);

  useEffect(() => {
    if (!toast || autoHideMs <= 0 || toast.message === "Undo failed. Try again.") return;
    const timer = setTimeout(() => dismiss.current(), autoHideMs);
    return () => clearTimeout(timer);
  }, [toast, autoHideMs]);

  return (
    <div
      className={`toast triage-toast ${toast ? "visible" : ""}`}
      role="status"
      aria-live="polite"
      aria-hidden={!toast}
    >
      <span className="toast-message">{toast?.message ?? ""}</span>
      {toast?.canUndo && (
        <button
          type="button"
          className="btn-undo"
          onClick={onUndo}
          title="Undo last action (Z)"
        >
          <span>{toast.message === "Undo failed. Try again." ? "Retry" : (toast.archiveCount ?? 0) > 1 ? "Undo last" : "Undo"}</span>
          <KeyboardHint>Z</KeyboardHint>
        </button>
      )}
      {toast && (
        <button
          type="button"
          className="toast-close"
          onClick={onDismiss}
          aria-label="Dismiss notification"
        >
          <Icon name="close" />
        </button>
      )}
    </div>
  );
}
