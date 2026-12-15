import { useEffect } from "react";
import type { QuitWithQueuedChoice } from "../../contracts";
import { Icon } from "../shared/Icon";

export type QuitWithQueuedMode = "quit" | "update_restart";

export interface QuitWithQueuedDialogProps {
  open: boolean;
  queuedCount: number;
  mode?: QuitWithQueuedMode;
  submitting?: boolean;
  error?: string | null;
  onChoose: (choice: QuitWithQueuedChoice) => void;
}

export function QuitWithQueuedDialog({
  open,
  queuedCount,
  mode = "quit",
  submitting = false,
  error = null,
  onChoose,
}: QuitWithQueuedDialogProps) {
  useEffect(() => {
    if (!open || submitting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onChoose("cancel");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, submitting, onChoose]);

  if (!open) return null;

  const countLabel =
    queuedCount === 1
      ? "1 message queued to send"
      : `${queuedCount} messages queued to send`;

  return (
    <div
      className="overlay open quit-queued-overlay"
      data-testid="quit-with-queued-overlay"
      onClick={(event) => {
        if (!submitting && event.target === event.currentTarget) {
          onChoose("cancel");
        }
      }}
    >
      <div
        className="quit-queued-dialog surface-glass"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="quit-queued-dialog-title"
        aria-describedby="quit-queued-dialog-desc"
        data-testid="quit-with-queued-dialog"
      >
        <div className="quit-queued-header">
          <span className="quit-queued-icon" aria-hidden="true">
            <Icon name="send" size={16} />
          </span>
          <h2 id="quit-queued-dialog-title" className="quit-queued-title type-heading">
            {countLabel}
          </h2>
        </div>

        <p id="quit-queued-dialog-desc" className="quit-queued-desc">
          {mode === "update_restart"
            ? queuedCount === 1
              ? "You have a message waiting in Outbox. Send it before restarting to install the update, or keep it queued to send after Hearth Mail restarts."
              : `You have ${queuedCount} messages waiting in Outbox. Send them before restarting to install the update, or keep them queued to send after Hearth Mail restarts.`
            : queuedCount === 1
              ? "You have a message waiting in Outbox. Send it before quitting, or keep it queued to send the next time you open Hearth Mail."
              : `You have ${queuedCount} messages waiting in Outbox. Send them before quitting, or keep them queued to send the next time you open Hearth Mail.`}
        </p>

        {error && (
          <div className="quit-queued-error" role="alert">
            {error}
          </div>
        )}

        <div className="quit-queued-actions">
          <button
            type="button"
            className="quit-queued-btn"
            data-testid="quit-dialog-cancel"
            disabled={submitting}
            onClick={() => onChoose("cancel")}
          >
            Cancel
          </button>
          <button
            type="button"
            className="quit-queued-btn"
            data-testid="quit-dialog-keep-queued"
            disabled={submitting}
            onClick={() => onChoose("keep_queued")}
          >
            Keep queued
          </button>
          <button
            type="button"
            className="quit-queued-btn quit-queued-btn-primary"
            data-testid="quit-dialog-send-now"
            disabled={submitting}
            onClick={() => onChoose("send_now")}
          >
            {submitting ? "Sending…" : "Send now"}
          </button>
        </div>
      </div>
    </div>
  );
}
