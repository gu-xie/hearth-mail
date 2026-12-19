import { useEffect, useState } from "react";
import { formatScheduledTimeLabel } from "../ui/compose/sendLaterTime";
import type { SettingsTabId } from "../ui/settings";
import { KeyboardHint } from "../ui/shared/KeyboardHint";
import { formatShortcut } from "../ui/shared/platform";
import type {
  DraftUndoToastState,
  ScheduleToastState,
  SendDelayToastState,
  SendUndoneToastState,
} from "./appHelpers";

export interface AppToastsProps {
  sendDelayToast: SendDelayToastState | null;
  renderedSendDelayToast: SendDelayToastState | null;
  onClearRenderedSendDelayToast: () => void;
  onUndoSendDelay: (queueId: string) => void;
  scheduleToast: ScheduleToastState | null;
  onClearScheduleToast: () => void;
  onUndoScheduleToast: () => void;
  onUndoScheduleCanceledToast: () => void;
  onOpenSettings: (tab: SettingsTabId) => void;
  sendUndoneToast: SendUndoneToastState | null;
  renderedSendUndoneToast: SendUndoneToastState | null;
  onClearRenderedSendUndoneToast: () => void;
  draftUndoToast: DraftUndoToastState | null;
  onUndoDraftToast: () => void;
  sentNotice: { message: string } | null;
  renderedSentNotice: { message: string } | null;
  onClearRenderedSentNotice: () => void;
}

function SendDelayCountdown({
  toastData,
  active,
}: {
  toastData: SendDelayToastState;
  active: boolean;
}) {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const tick = window.setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => {
      window.clearInterval(tick);
    };
  }, [active, toastData.queueId, toastData.sendAtMs]);

  const refNow = Math.max(nowMs, toastData.startedAtMs);
  const remaining = Math.max(
    1,
    Math.min(
      toastData.delaySeconds,
      Math.ceil(Math.max(0, toastData.sendAtMs - refNow) / 1000),
    ),
  );
  return <span className="send-delay-toast-countdown">{`${remaining}s`}</span>;
}

export function AppToasts({
  sendDelayToast,
  renderedSendDelayToast,
  onClearRenderedSendDelayToast,
  onUndoSendDelay,
  scheduleToast,
  onClearScheduleToast,
  onUndoScheduleToast,
  onUndoScheduleCanceledToast,
  onOpenSettings,
  sendUndoneToast,
  renderedSendUndoneToast,
  onClearRenderedSendUndoneToast,
  draftUndoToast,
  onUndoDraftToast,
  sentNotice,
  renderedSentNotice,
  onClearRenderedSentNotice,
}: AppToastsProps) {
  return (
    <>
      {(sendDelayToast || renderedSendDelayToast) && (() => {
        const toastData = sendDelayToast ?? renderedSendDelayToast!;
        const isVisible = Boolean(sendDelayToast);
        const undoShortcut = formatShortcut({ mod: true, key: "Z" });
        return (
          <div
            className={`toast triage-toast send-delay-toast${isVisible ? " visible" : " is-exiting"}`}
            role="status"
            aria-live="polite"
            aria-hidden={!isVisible}
            data-testid={isVisible ? "send-delay-toast" : undefined}
            onTransitionEnd={(e) => {
              if (e.target === e.currentTarget && !sendDelayToast) {
                onClearRenderedSendDelayToast();
              }
            }}
          >
            <span className="toast-message">
              {"Sending in "}
              <SendDelayCountdown toastData={toastData} active={isVisible} />
            </span>
            <span className="send-delay-toast-sep" aria-hidden="true">
              {" · "}
            </span>
            <button
              type="button"
              className="btn-undo"
              data-testid={isVisible ? "send-delay-toast-undo" : undefined}
              title={`Undo send (${undoShortcut})`}
              tabIndex={isVisible ? 0 : -1}
              disabled={!isVisible || Boolean(toastData.undoing)}
              onClick={() => onUndoSendDelay(toastData.queueId)}
            >
              <span>Undo</span>{" "}
              <KeyboardHint>{undoShortcut}</KeyboardHint>
            </button>
          </div>
        );
      })()}

      {scheduleToast && (
        <div
          className={`toast triage-toast schedule-toast visible${sendDelayToast || renderedSendDelayToast ? " is-stacked" : ""}`}
          role="status"
          aria-live="polite"
          data-testid={
            scheduleToast.kind === "scheduled"
              ? "schedule-toast"
              : "schedule-canceled-toast"
          }
        >
          <div className="schedule-toast-row">
            <span className="toast-message">
              {scheduleToast.kind === "scheduled"
                ? `Scheduled for ${formatScheduledTimeLabel(scheduleToast.sendAt)}`
                : "Schedule canceled"}
            </span>
            <span className="send-delay-toast-sep" aria-hidden="true">
              {" · "}
            </span>
            <button
              type="button"
              className="btn-undo"
              data-testid={
                scheduleToast.kind === "scheduled"
                  ? "schedule-toast-undo"
                  : "schedule-canceled-toast-undo"
              }
              disabled={Boolean(scheduleToast.undoing)}
              onClick={() =>
                scheduleToast.kind === "scheduled"
                  ? onUndoScheduleToast()
                  : onUndoScheduleCanceledToast()
              }
            >
              Undo
            </button>
          </div>
          {scheduleToast.kind === "scheduled" && scheduleToast.showFirstTimeNote && (
            <div
              className="schedule-toast-note"
              data-testid="schedule-first-time-note"
            >
              {"Scheduled messages send on time even if Hearth is closed. Change this in "}
              <button
                type="button"
                className="schedule-toast-link"
                data-testid="schedule-first-time-settings-link"
                onClick={() => {
                  onClearScheduleToast();
                  onOpenSettings("sending");
                }}
              >
                Settings → Sending
              </button>
              {"."}
            </div>
          )}
        </div>
      )}

      {!sendDelayToast &&
        !renderedSendDelayToast &&
        !draftUndoToast &&
        (sendUndoneToast || renderedSendUndoneToast) &&
        (() => {
          const toastData = sendUndoneToast ?? renderedSendUndoneToast!;
          const isVisible = Boolean(sendUndoneToast);
          return (
            <div
              className={`toast triage-toast send-delay-toast send-undone-toast${isVisible ? " visible" : " is-exiting"}`}
              role="status"
              aria-live="polite"
              aria-hidden={!isVisible}
              data-testid={isVisible ? "send-undone-toast" : undefined}
              onTransitionEnd={(e) => {
                if (e.target === e.currentTarget && !sendUndoneToast) {
                  onClearRenderedSendUndoneToast();
                }
              }}
            >
              <span className="toast-message">{toastData.message}</span>
            </div>
          );
        })()}

      {!sendDelayToast && draftUndoToast && (
        <div
          className="toast triage-toast sent-notice draft-undo-toast visible"
          role="status"
          aria-live="polite"
          data-testid="draft-undo-toast"
        >
          <span className="toast-message">{draftUndoToast.message}</span>
          <span className="send-delay-toast-sep" aria-hidden="true">
            {" · "}
          </span>
          <button
            type="button"
            className="btn-undo"
            data-testid="draft-undo-toast-btn"
            title="Undo (Z)"
            onClick={onUndoDraftToast}
          >
            Undo
          </button>
        </div>
      )}

      {!sendDelayToast &&
        !sendUndoneToast &&
        !draftUndoToast &&
        (sentNotice || renderedSentNotice) && (
          <div
            className={`toast triage-toast sent-notice${sentNotice ? " visible" : ""}`}
            role="status"
            aria-hidden={!sentNotice}
            onTransitionEnd={(e) => {
              if (e.target === e.currentTarget && !sentNotice) {
                onClearRenderedSentNotice();
              }
            }}
          >
            {(sentNotice ?? renderedSentNotice)?.message}
          </div>
        )}
    </>
  );
}
