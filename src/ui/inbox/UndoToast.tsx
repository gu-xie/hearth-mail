import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useEffect } from "react";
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
  useEffect(() => {
    if (!toast || autoHideMs <= 0) return;
    const timer = setTimeout(onDismiss, autoHideMs);
    return () => clearTimeout(timer);
  }, [toast, autoHideMs, onDismiss]);

  return (
    <div
      className={`toast ${toast ? "visible" : ""}`}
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
          <span>Undo</span>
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
