import { useEffect, useState, type KeyboardEvent } from "react";
import type { PrivacyBadge } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { enterKeyLabel } from "../shared/platform";
import { PrivacyBadgePill } from "./PrivacyBadgePill";
import type { InlineDiffSession } from "./inlineDiffExtension";

export interface InlineDiffBarProps {
  session: InlineDiffSession;
  pulseSeq?: number; // increments when Send attempted during review (AC 21)
  privacyBadge?: PrivacyBadge | null;
  aiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onStop: () => void;
  onRetry: () => void;
  onReject: () => void;
  onAccept: () => void;
}

export function InlineDiffBar({
  session,
  pulseSeq = 0,
  privacyBadge,
  aiOffline = false,
  onOpenAiSettings,
  onStop,
  onRetry,
  onReject,
  onAccept,
}: InlineDiffBarProps) {
  const [pulsing, setPulsing] = useState(false);

  useEffect(() => {
    if (pulseSeq <= 0) return;
    setPulsing(true);
    const timer = setTimeout(() => {
      setPulsing(false);
    }, 200);
    return () => clearTimeout(timer);
  }, [pulseSeq]);

  const isDraft = session.kind === "draft";
  const isStreaming = session.phase === "streaming";
  const statusLabel = isStreaming
    ? isDraft
      ? "Drafting…"
      : `${session.actionLabel} · writing suggestion…`
    : isDraft
      ? `${session.actionLabel} · review draft`
      : `${session.actionLabel} · review the change`;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (isStreaming) {
        onStop();
      } else {
        onReject();
      }
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !isStreaming
    ) {
      if (event.target instanceof HTMLButtonElement) {
        // Let focused buttons execute their own click handler naturally.
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onAccept();
    }
  };

  return (
    <div
      className={`diff-bar inline-diff-bar${pulsing ? " is-pulsing" : ""}`}
      role="region"
      aria-label="AI suggestion review"
      data-testid="inline-diff-bar"
      data-diff-kind={session.kind}
      data-diff-phase={session.phase}
      data-pulse-seq={pulseSeq}
      onKeyDown={handleKeyDown}
    >
      <span
        className={`diff-bar-spark${isStreaming ? " is-streaming" : ""}`}
        aria-hidden="true"
      >
        <Icon name="sparkle" size={14} />
      </span>

      {isStreaming ? (
        <>
          <span className="diff-bar-status" aria-live="polite" title={statusLabel}>
            {statusLabel}
          </span>
          <span className="diff-bar-spacer" />
          <PrivacyBadgePill
            badge={privacyBadge}
            compact
            offline={aiOffline}
            onOpenAiSettings={onOpenAiSettings}
          />
          <button
            type="button"
            className="diff-bar-btn"
            data-testid="diff-stop-btn"
            onClick={onStop}
          >
            <Icon name="stop" size={12} />
            <span>Stop</span>
            <KeyboardHint>Esc</KeyboardHint>
          </button>
        </>
      ) : (
        <>
          <span className="diff-bar-status" aria-live="polite" title={statusLabel}>
            {statusLabel}
          </span>
          {!isDraft && (
            <span className="diff-bar-legend" aria-hidden="true">
              <span className="diff-del">before</span>
              <span className="diff-ins">after</span>
            </span>
          )}
          <span className="diff-bar-spacer" />
          <PrivacyBadgePill
            badge={privacyBadge}
            compact
            offline={aiOffline}
            onOpenAiSettings={onOpenAiSettings}
          />
          <button
            type="button"
            className="diff-bar-btn"
            data-testid="diff-retry-btn"
            disabled={aiOffline}
            onClick={onRetry}
          >
            <Icon name="refresh" size={12} />
            <span>Try again</span>
          </button>
          <button
            type="button"
            className="diff-bar-btn"
            data-testid="diff-reject-btn"
            onClick={onReject}
          >
            <span>{isDraft ? "Discard" : "Reject"}</span>
            <KeyboardHint>Esc</KeyboardHint>
          </button>
          <button
            type="button"
            className="diff-bar-btn is-primary"
            data-testid="diff-accept-btn"
            onClick={onAccept}
          >
            <span>{isDraft ? "Keep" : "Accept"}</span>
            <KeyboardHint>{enterKeyLabel()}</KeyboardHint>
          </button>
        </>
      )}
    </div>
  );
}
