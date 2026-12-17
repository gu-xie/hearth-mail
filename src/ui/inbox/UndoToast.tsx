import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import "./triageMotion.css";
import type { MoveRuleToastMeta, UndoToastState } from "./inboxState";

export interface UndoToastProps {
  toast: UndoToastState | null;
  onUndo: () => void;
  onDismiss: () => void;
  onToggleAlwaysForSender?: (meta: MoveRuleToastMeta) => void;
  onToggleSubjectScope?: (meta: MoveRuleToastMeta) => void;
  onViewSweepHistory?: () => void;
  autoHideMs?: number;
}

const EXIT_FALLBACK_MS = 220;

export function UndoToast({
  toast,
  onUndo,
  onDismiss,
  onToggleAlwaysForSender,
  onToggleSubjectScope,
  onViewSweepHistory,
  autoHideMs = 5000,
}: UndoToastProps) {
  const dismiss = useRef(onDismiss);
  useEffect(() => { dismiss.current = onDismiss; }, [onDismiss]);

  const [renderedToast, setRenderedToast] = useState<UndoToastState | null>(toast);
  const [paused, setPaused] = useState(false);
  const [countTrack, setCountTrack] = useState<{
    count: number;
    direction: "increment" | "decrement" | null;
  }>(() => ({
    count: toast?.archiveCount ?? 0,
    direction: null,
  }));
  const remainingRef = useRef<number>(autoHideMs);
  const startedAtRef = useRef<number>(0);

  if (toast && toast !== renderedToast) {
    setRenderedToast(toast);
  }

  const nextArchiveCount = toast?.archiveCount ?? 0;
  if (nextArchiveCount !== countTrack.count) {
    const nextDirection: "increment" | "decrement" | null =
      nextArchiveCount > 1 && countTrack.count > 0
        ? nextArchiveCount > countTrack.count
          ? "increment"
          : "decrement"
        : null;
    setCountTrack({ count: nextArchiveCount, direction: nextDirection });
  }
  const countDirection = countTrack.direction;

  const persistent = Boolean(toast && toast.message === "Undo failed. Try again.");
  const toastKey = toast ? `${toast.localId}:${toast.message}:${toast.archiveCount ?? 0}` : null;

  // Clear rendered content only after the exit transition finishes so the pill
  // never collapses to an empty rectangle mid-fade.
  useEffect(() => {
    if (toast) return;
    setPaused(false);
    if (!renderedToast) return;
    const timer = window.setTimeout(() => setRenderedToast(null), EXIT_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [toast, renderedToast]);

  // Reset the countdown budget only when a new toast arrives (not on unrelated rerenders).
  useEffect(() => {
    remainingRef.current = autoHideMs;
  }, [toastKey, autoHideMs]);

  useEffect(() => {
    if (!toastKey || autoHideMs <= 0 || persistent) return;
    if (paused) return;
    startedAtRef.current = Date.now();
    const delay = Math.max(0, remainingRef.current);
    const timer = setTimeout(() => dismiss.current(), delay);
    return () => {
      clearTimeout(timer);
      const elapsed = Math.max(0, Date.now() - startedAtRef.current);
      remainingRef.current = Math.max(250, remainingRef.current - elapsed);
    };
  }, [toastKey, autoHideMs, persistent, paused]);

  const activeToast = toast ?? renderedToast;
  const moveRule = activeToast?.moveRule ?? null;
  const showCountdown = Boolean(toast && autoHideMs > 0 && !persistent);
  const batchArchiveCount =
    activeToast &&
    typeof activeToast.archiveCount === "number" &&
    activeToast.archiveCount > 1 &&
    activeToast.message === `Archived ${activeToast.archiveCount} conversations`
      ? activeToast.archiveCount
      : null;

  return (
    <div
      className={`toast triage-toast ${toast ? "visible" : ""}${paused ? " is-paused" : ""}`}
      role="status"
      aria-live="polite"
      aria-hidden={!toast}
      inert={!toast || undefined}
      onMouseEnter={() => { if (toast) setPaused(true); }}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => { if (toast) setPaused(true); }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setPaused(false);
        }
      }}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && !toast) {
          setRenderedToast(null);
        }
      }}
    >
      <span className="toast-message">
        {batchArchiveCount !== null ? (
          <>
            Archived{" "}
            <span
              key={batchArchiveCount}
              className={`toast-count-num tabular${countDirection ? ` is-${countDirection}` : ""}`}
              data-testid="toast-archive-count"
            >
              {batchArchiveCount}
            </span>{" "}
            conversations
          </>
        ) : (
          activeToast?.message ?? ""
        )}
      </span>
      {moveRule && onToggleAlwaysForSender && (
        <button
          type="button"
          className={`btn-toast-rule ${moveRule.ruleActive ? "active" : ""}`}
          aria-pressed={moveRule.ruleActive}
          data-testid="toast-always-sender-toggle"
          title={
            moveRule.ruleActive
              ? `Always moving mail from ${moveRule.senderKey} — click to apply only to this thread`
              : `Click to always move mail from ${moveRule.senderKey} to ${moveRule.categoryName}`
          }
          onClick={() => onToggleAlwaysForSender(moveRule)}
        >
          <span>
            {moveRule.ruleActive ? "Always for this sender" : "Only this thread"}
          </span>
        </button>
      )}
      {moveRule &&
        moveRule.ruleActive &&
        moveRule.suggestedSubjectPattern &&
        onToggleSubjectScope && (
          <button
            type="button"
            className={`btn-toast-rule ${moveRule.subjectPattern ? "active" : ""}`}
            aria-pressed={Boolean(moveRule.subjectPattern)}
            data-testid="toast-subject-scope-toggle"
            title={
              moveRule.subjectPattern
                ? `Scoped to subject "${moveRule.subjectPattern}" — click to match all mail from ${moveRule.senderKey}`
                : `Limit this rule to subjects matching "${moveRule.suggestedSubjectPattern}"`
            }
            onClick={() => onToggleSubjectScope(moveRule)}
          >
            <span>
              {moveRule.subjectPattern ? "Subject scoped" : "This subject only"}
            </span>
          </button>
        )}
      {activeToast?.sweepRunId && onViewSweepHistory && (
        <button
          type="button"
          className="btn-toast-rule"
          data-testid="toast-sweep-history"
          onClick={onViewSweepHistory}
        >
          <span>View log</span>
        </button>
      )}
      {activeToast?.canUndo && (
        <button
          type="button"
          className="btn-undo"
          onClick={onUndo}
          title="Undo last action (Z)"
        >
          <span>{activeToast.message === "Undo failed. Try again." ? "Retry" : (activeToast.archiveCount ?? 0) > 1 ? "Undo last" : "Undo"}</span>
          <KeyboardHint>Z</KeyboardHint>
        </button>
      )}
      {activeToast && (
        <button
          type="button"
          className="toast-close"
          onClick={onDismiss}
          aria-label="Dismiss notification"
        >
          <Icon name="close" />
        </button>
      )}
      {showCountdown && (
        <span
          key={toastKey}
          className="toast-countdown"
          aria-hidden="true"
          style={{ "--toast-duration": `${autoHideMs}ms` } as CSSProperties}
        />
      )}
    </div>
  );
}
