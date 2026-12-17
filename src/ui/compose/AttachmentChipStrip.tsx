import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { createPortal } from "react-dom";
import type { MailProviderKind } from "../../contracts/types";
import {
  AttachmentPreviewLightbox,
  formatAttachmentSize,
} from "../shared/AttachmentPreviewLightbox";
import { Icon } from "../shared/Icon";
import {
  formatAttachmentTotalLine,
  getBlockedTypeTooltip,
  isUnsupportedInlineImage,
  middleTruncateFilename,
  type DraftAttachmentEntry,
} from "./attachmentTypes";
import type { ActiveDraftLightbox } from "./useDraftAttachments";

export interface AttachmentChipStripProps {
  chips: DraftAttachmentEntry[];
  inlineCount: number;
  totalEncodedBytes: number;
  showTotalLine: boolean;
  isWarningLimit: boolean;
  isOverLimit: boolean;
  accountProvider?: MailProviderKind | null;
  disabled?: boolean;
  liveStatus?: string;
  activeLightbox: ActiveDraftLightbox | null;
  lightboxQuickLookPending: boolean;
  lightboxQuickLookFeedback: boolean;
  onPreview: (localId: string, openNative?: boolean) => void;
  onCloseLightbox: () => void;
  onRemove: (localId: string) => void;
  onCancel: (localId: string) => void;
  onRetry: (localId: string) => void;
  onShowInBody: (localId: string) => void;
  onFocusEditor?: () => void;
}

function buildChipAriaLabel(entry: DraftAttachmentEntry): string {
  if (entry.status === "copying") {
    const pct =
      typeof entry.progress === "number" ? ` ${entry.progress}%` : "";
    return `${entry.filename}, copying${pct}`;
  }
  if (entry.status === "error") {
    const reason = (entry.errorMessage ?? "error").toLowerCase();
    return `${entry.filename}, error, ${reason}`;
  }
  return `${entry.filename}, ${formatAttachmentSize(entry.sizeBytes)}, ready`;
}

export function AttachmentChipStrip({
  chips,
  inlineCount,
  totalEncodedBytes,
  showTotalLine,
  isWarningLimit,
  isOverLimit,
  accountProvider = "gmail",
  disabled = false,
  liveStatus = "",
  activeLightbox,
  lightboxQuickLookPending,
  lightboxQuickLookFeedback,
  onPreview,
  onCloseLightbox,
  onRemove,
  onCancel,
  onRetry,
  onShowInBody,
  onFocusEditor,
}: AttachmentChipStripProps) {
  const chipRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [contextMenu, setContextMenu] = useState<{
    localId: string;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    if (!contextMenu) return;
    const handlePointerDown = () => setContextMenu(null);
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextMenu(null);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKey);
    };
  }, [contextMenu]);

  const canShowInBody = useCallback(
    (entry: DraftAttachmentEntry): boolean =>
      entry.status === "ready" &&
      entry.isImage &&
      !isUnsupportedInlineImage(entry.filename, entry.mimeType),
    [],
  );

  const openChipMenuAtElement = useCallback(
    (localId: string, el: HTMLElement | null) => {
      const rect = el?.getBoundingClientRect();
      setContextMenu({
        localId,
        x: rect ? rect.left : 0,
        y: rect ? rect.bottom + 4 : 0,
      });
    },
    [],
  );

  const handleChipContextMenu = useCallback(
    (event: MouseEvent<HTMLDivElement>, entry: DraftAttachmentEntry) => {
      if (disabled || !canShowInBody(entry)) return;
      event.preventDefault();
      setContextMenu({
        localId: entry.localId,
        x: event.clientX,
        y: event.clientY,
      });
    },
    [disabled, canShowInBody],
  );

  const handleChipKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>, index: number, entry: DraftAttachmentEntry) => {
      if (event.target !== event.currentTarget) return;

      if (event.key === "ArrowRight") {
        event.preventDefault();
        const next = chipRefs.current[index + 1];
        next?.focus();
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        const prev = chipRefs.current[index - 1];
        prev?.focus();
        return;
      }

      if (event.key === " " || event.key === "Enter") {
        if (entry.status === "ready") {
          event.preventDefault();
          onPreview(entry.localId);
        }
        return;
      }

      if (event.key === "Delete" || event.key === "Backspace") {
        if (disabled) return;
        event.preventDefault();
        const nextTarget =
          chips.length > 1
            ? index < chips.length - 1
              ? index + 1
              : index - 1
            : -1;
        if (entry.status === "copying") {
          onCancel(entry.localId);
        } else {
          onRemove(entry.localId);
        }
        window.requestAnimationFrame(() => {
          if (nextTarget >= 0) {
            const targetIdx = nextTarget > index ? index : nextTarget;
            chipRefs.current[targetIdx]?.focus();
          } else {
            onFocusEditor?.();
          }
        });
        return;
      }

      if (
        ((event.shiftKey && event.key === "F10") || event.key === "ContextMenu") &&
        !disabled &&
        canShowInBody(entry)
      ) {
        event.preventDefault();
        openChipMenuAtElement(entry.localId, event.currentTarget);
      }
    },
    [
      chips.length,
      disabled,
      canShowInBody,
      onCancel,
      onFocusEditor,
      onPreview,
      onRemove,
      openChipMenuAtElement,
    ],
  );

  const activeRegularCount = chips.filter(
    (e) => e.status !== "error" || e.errorCode === "over_limit",
  ).length;

  const hasVisibleContent = chips.length > 0 || showTotalLine;
  if (!hasVisibleContent && !activeLightbox) {
    return null;
  }

  return (
    <>
      {hasVisibleContent && (
        <div className="attach-section" data-testid="attachment-chip-strip">
          <span className="sr-only" role="status" aria-live="polite">
            {liveStatus}
          </span>

          {chips.length > 0 && (
            <div
              className="attach-chips-scroll"
              role="list"
              aria-label="Attachments"
              data-testid="attachment-chips-scroll"
            >
              {chips.map((entry, index) => {
                const isCopying = entry.status === "copying";
                const isError = entry.status === "error";
                const isReady = entry.status === "ready";
                const isBlocked = entry.errorCode === "blocked_type";
                const tooltip = isBlocked
                  ? `${entry.filename} — ${getBlockedTypeTooltip(accountProvider)}`
                  : entry.filename;
                const progressPct =
                  typeof entry.progress === "number"
                    ? Math.max(0, Math.min(100, Math.round(entry.progress)))
                    : null;
                const showImageInlineOption = !disabled && canShowInBody(entry);

                return (
                  <div
                    key={entry.localId}
                    ref={(el) => {
                      chipRefs.current[index] = el;
                    }}
                    role="listitem"
                    tabIndex={0}
                    className={`attach-chip${isCopying ? " is-loading" : ""}${isError ? " is-error" : ""}${isReady ? " is-ready" : ""}`}
                    data-testid={`attach-chip-${entry.localId}`}
                    data-attachment-status={entry.status}
                    data-attachment-error={entry.errorCode ?? undefined}
                    aria-label={buildChipAriaLabel(entry)}
                    title={tooltip}
                    onClick={(event) => {
                      if ((event.target as HTMLElement).closest("button")) return;
                      if (isReady) {
                        onPreview(entry.localId);
                      }
                    }}
                    onContextMenu={(event) => handleChipContextMenu(event, entry)}
                    onKeyDown={(event) => handleChipKeyDown(event, index, entry)}
                  >
                    {isError ? (
                      <span className="attach-chip-icon is-error" aria-hidden="true">
                        <Icon name="warning" size={14} />
                      </span>
                    ) : isReady && entry.isImage && entry.thumbnailUrl ? (
                      <img
                        className="attach-img"
                        src={entry.thumbnailUrl}
                        alt=""
                        aria-hidden="true"
                      />
                    ) : !isCopying ? (
                      <span className="attach-chip-icon" aria-hidden="true">
                        <Icon name="fileText" size={14} />
                      </span>
                    ) : null}

                    <span className="attach-chip-name" title={entry.filename}>
                      {middleTruncateFilename(entry.filename, 28)}
                    </span>

                    {isCopying && (
                      <>
                        <span
                          className="attach-chip-bar"
                          aria-hidden="true"
                          data-testid="attach-chip-progress-bar"
                        >
                          <i
                            style={{
                              width: `${progressPct !== null ? progressPct : 35}%`,
                            }}
                          />
                        </span>
                        <span className="attach-chip-size">
                          {progressPct !== null
                            ? `Copying… ${progressPct}%`
                            : "Copying…"}
                        </span>
                      </>
                    )}

                    {isReady && (
                      <span className="attach-chip-size">
                        {formatAttachmentSize(entry.sizeBytes)}
                      </span>
                    )}

                    {isError && (
                      <>
                        <span
                          className="attach-chip-size is-error"
                          title={
                            isBlocked
                              ? getBlockedTypeTooltip(accountProvider)
                              : entry.errorMessage
                          }
                        >
                          {entry.errorCode === "over_limit" && entry.sizeBytes > 0
                            ? `${formatAttachmentSize(entry.sizeBytes)} · ${entry.errorMessage ?? "Over 25 MB limit"}`
                            : (entry.errorMessage ?? "Error")}
                        </span>
                        {entry.retryable && (
                          <button
                            type="button"
                            className="btn-triage attach-chip-retry"
                            data-testid={`attach-chip-retry-${entry.localId}`}
                            disabled={disabled}
                            onClick={(event) => {
                              event.stopPropagation();
                              onRetry(entry.localId);
                            }}
                          >
                            Retry
                          </button>
                        )}
                      </>
                    )}

                    {showImageInlineOption && (
                      <button
                        type="button"
                        className="attach-chip-action"
                        data-testid={`attach-chip-inline-${entry.localId}`}
                        aria-label={`Show ${entry.filename} in body`}
                        title="Show in body"
                        onClick={(event) => {
                          event.stopPropagation();
                          onShowInBody(entry.localId);
                        }}
                      >
                        Show in body
                      </button>
                    )}

                    <button
                      type="button"
                      className="btn-icon attach-chip-remove"
                      data-testid={`attach-chip-remove-${entry.localId}`}
                      aria-label={
                        isCopying
                          ? `Cancel adding ${entry.filename}`
                          : `Remove ${entry.filename}`
                      }
                      title={isCopying ? "Cancel" : "Remove"}
                      disabled={disabled}
                      onClick={(event) => {
                        event.stopPropagation();
                        if (isCopying) {
                          onCancel(entry.localId);
                        } else {
                          onRemove(entry.localId);
                        }
                      }}
                    >
                      <Icon name="close" size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {showTotalLine && (
            <div
              className={`attach-total${isOverLimit ? " is-error" : isWarningLimit ? " is-warn" : ""}`}
              data-testid="attachment-total-line"
              role="status"
            >
              {isOverLimit && (
                <span className="attach-total-icon" aria-hidden="true">
                  <Icon name="warning" size={12} />
                </span>
              )}
              <span>
                {formatAttachmentTotalLine({
                  regularCount: activeRegularCount,
                  inlineCount,
                  totalEncodedBytes,
                  isOverLimit,
                })}
              </span>
            </div>
          )}

          {contextMenu &&
            typeof document !== "undefined" &&
            createPortal(
              <div
                className="attach-context-menu"
                role="menu"
                data-testid="attach-chip-context-menu"
                style={{
                  left: Math.max(8, Math.min(contextMenu.x, window.innerWidth - 196)),
                  top: Math.max(8, Math.min(contextMenu.y, window.innerHeight - 136)),
                }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="attach-context-menu-item"
                  onClick={() => {
                    const id = contextMenu.localId;
                    setContextMenu(null);
                    onShowInBody(id);
                  }}
                >
                  Show in body
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="attach-context-menu-item"
                  onClick={() => {
                    const id = contextMenu.localId;
                    setContextMenu(null);
                    onPreview(id);
                  }}
                >
                  Preview
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="attach-context-menu-item is-danger"
                  onClick={() => {
                    const id = contextMenu.localId;
                    setContextMenu(null);
                    onRemove(id);
                  }}
                >
                  Remove
                </button>
              </div>,
              document.body,
            )}
        </div>
      )}

      {activeLightbox && (
        <AttachmentPreviewLightbox
          result={activeLightbox.result}
          quickLookPending={lightboxQuickLookPending}
          quickLookFeedback={lightboxQuickLookFeedback}
          onOpenNative={() => onPreview(activeLightbox.localId, true)}
          onClose={onCloseLightbox}
        />
      )}
    </>
  );
}
