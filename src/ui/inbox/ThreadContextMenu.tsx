import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Category, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  isNeedsReplyCategory,
  isSpamThread,
  isThreadNeedsReply,
  isUpdatesThread,
  normalizeCategorySlug,
  resolveCategories,
  resolveThreadSubCategorySlug,
  resolveUpdatesSubCategories,
} from "./inboxState";
import "./threadContextMenu.css";

export interface ThreadContextMenuProps {
  thread: Thread;
  targetThreads: Thread[];
  x: number;
  y: number;
  categories: Category[];
  isThreadSelected: boolean;
  selectedCount: number;
  onClose: () => void;
  onReply?: (thread: Thread) => void;
  onReplyAll?: (thread: Thread) => void;
  onForward?: (thread: Thread) => void;
  onOpenThreadWindow?: (thread: Thread) => void;
  onArchive: (threads: Thread[]) => void;
  onTrash?: (threads: Thread[]) => void;
  onMarkSpam?: (threads: Thread[]) => void;
  onUnmarkSpam?: (threads: Thread[]) => void;
  onOpenMovePicker?: (threads: Thread[]) => void;
  onMarkUnread: (threads: Thread[], unread: boolean) => void;
  onStar: (threads: Thread[], starred: boolean) => void;
  onToggleNeedsReply?: (threads: Thread[], needsReply: boolean) => void;
  onMoveCategory: (threads: Thread[], categoryId: string) => void;
  onToggleSelectThread: (thread: Thread) => void;
  onSelectAll: () => void;
  onClearSelection: () => void;
}

const VIEWPORT_MARGIN = 8;

export function ThreadContextMenu({
  thread,
  targetThreads,
  x,
  y,
  categories,
  isThreadSelected,
  selectedCount,
  onClose,
  onReply,
  onReplyAll,
  onForward,
  onOpenThreadWindow,
  onArchive,
  onTrash,
  onMarkSpam,
  onUnmarkSpam,
  onOpenMovePicker,
  onMarkUnread,
  onStar,
  onToggleNeedsReply,
  onMoveCategory,
  onToggleSelectThread,
  onSelectAll,
  onClearSelection,
}: ThreadContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; origin: string }>({
    left: x,
    top: y,
    origin: "top left",
  });

  const targets = targetThreads.length > 0 ? targetThreads : [thread];
  const targetCount = targets.length;
  const isBulkTarget = targetCount > 1;
  const anyUnread = targets.some((t) => t.is_unread);
  const allStarred = targets.every((t) => t.is_starred);
  const allSpam = targets.every((t) => isSpamThread(t));
  const allNeedsReply = targets.every((t) => isThreadNeedsReply(t));
  const allInUpdates = targets.every((t) => isUpdatesThread(t));
  const assignableCategories = resolveCategories(categories).filter(
    (c) => !isNeedsReplyCategory(c),
  );
  const updatesSubCategories = resolveUpdatesSubCategories(categories);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft);
    const top = Math.min(Math.max(VIEWPORT_MARGIN, y), maxTop);
    const originX = left < x ? "right" : "left";
    const originY = top < y ? "bottom" : "top";
    setPosition({ left, top, origin: `${originY} ${originX}` });
  }, [x, y, targetCount, assignableCategories.length, selectedCount]);

  useLayoutEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = menuRef.current;
    if (!el) return;
    const first = el.querySelector<HTMLElement>('[role="menuitem"]');
    if (first) {
      first.focus({ preventScroll: true });
    } else {
      el.focus({ preventScroll: true });
    }
    return () => {
      const focused = document.activeElement;
      const prev = previousFocus.current;
      previousFocus.current = null;
      if (
        prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]") &&
        (!focused || focused === document.body || el.contains(focused))
      ) {
        prev.focus({ preventScroll: true });
      }
      if (
        document.activeElement instanceof HTMLElement &&
        el.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
    };
  }, [thread.id, x, y]);

  useEffect(() => {
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menuRef.current?.contains(event.target)) {
        return;
      }
      onClose();
    };
    const onBlur = () => onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [onClose]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = menuRef.current;
    if (!el) return;
    const items = Array.from(
      el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      next.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const prevIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
      items[prevIndex].focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      items[0].focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      items[items.length - 1].focus({ preventScroll: true });
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const activeItem = currentIndex >= 0 ? items[currentIndex] : items[0];
      activeItem?.click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label="Thread actions"
      tabIndex={-1}
      className="thread-context-menu"
      style={{ left: `${position.left}px`, top: `${position.top}px`, transformOrigin: position.origin }}
      onKeyDown={handleMenuKeyDown}
      onClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {!isBulkTarget && (
        <>
          <button
            type="button"
            role="menuitem"
            className="thread-context-item"
            onClick={() => {
              onReply?.(thread);
              onClose();
            }}
          >
            <span className="thread-context-item-left">
              <Icon name="reply" />
              <span className="thread-context-item-label">Reply</span>
            </span>
            <KeyboardHint subtle>R</KeyboardHint>
          </button>

          <button
            type="button"
            role="menuitem"
            className="thread-context-item"
            onClick={() => {
              onReplyAll?.(thread);
              onClose();
            }}
          >
            <span className="thread-context-item-left">
              <Icon name="replyAll" />
              <span className="thread-context-item-label">Reply All</span>
            </span>
            <KeyboardHint subtle>A</KeyboardHint>
          </button>

          <button
            type="button"
            role="menuitem"
            className="thread-context-item"
            onClick={() => {
              onForward?.(thread);
              onClose();
            }}
          >
            <span className="thread-context-item-left">
              <Icon name="forwardMail" />
              <span className="thread-context-item-label">Forward</span>
            </span>
            <KeyboardHint subtle>F</KeyboardHint>
          </button>

          {onOpenThreadWindow && (
            <button
              type="button"
              role="menuitem"
              className="thread-context-item"
              onClick={() => {
                onOpenThreadWindow(thread);
                onClose();
              }}
            >
              <span className="thread-context-item-left">
                <Icon name="popout" />
                <span className="thread-context-item-label">Open in New Window</span>
              </span>
              <KeyboardHint subtle>⌘⇧O</KeyboardHint>
            </button>
          )}

          <div className="thread-context-divider" role="separator" />
        </>
      )}

      <button
        type="button"
        role="menuitem"
        className="thread-context-item"
        onClick={() => {
          onArchive(targets);
          onClose();
        }}
      >
        <span className="thread-context-item-left">
          <Icon name="archive" />
          <span className="thread-context-item-label">
            {isBulkTarget ? `Archive ${targetCount} selected` : "Archive"}
          </span>
        </span>
        <KeyboardHint subtle>E</KeyboardHint>
      </button>

      {onTrash && (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item thread-context-item-danger"
          onClick={() => {
            onTrash(targets);
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="trash" />
            <span className="thread-context-item-label">
              {isBulkTarget ? `Trash ${targetCount} selected` : "Trash"}
            </span>
          </span>
          <KeyboardHint subtle>Delete</KeyboardHint>
        </button>
      )}

      {allSpam && onUnmarkSpam ? (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onClick={() => {
            onUnmarkSpam(targets);
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="shield" />
            <span className="thread-context-item-label">
              {isBulkTarget ? `Not Spam (${targetCount} selected)` : "Not Spam"}
            </span>
          </span>
        </button>
      ) : !allSpam && onMarkSpam ? (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item thread-context-item-danger"
          onClick={() => {
            onMarkSpam(targets);
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="shield" />
            <span className="thread-context-item-label">
              {isBulkTarget ? `Report Spam (${targetCount} selected)` : "Report Spam"}
            </span>
          </span>
        </button>
      ) : null}

      <button
        type="button"
        role="menuitem"
        className="thread-context-item"
        onClick={() => {
          onMarkUnread(targets, !anyUnread);
          onClose();
        }}
      >
        <span className="thread-context-item-left">
          <Icon name="mail" />
          <span className="thread-context-item-label">
            {anyUnread
              ? isBulkTarget
                ? `Mark ${targetCount} as Read`
                : "Mark as Read"
              : isBulkTarget
                ? `Mark ${targetCount} as Unread`
                : "Mark as Unread"}
          </span>
        </span>
        <KeyboardHint subtle>U</KeyboardHint>
      </button>

      <button
        type="button"
        role="menuitem"
        className="thread-context-item"
        onClick={() => {
          onStar(targets, !allStarred);
          onClose();
        }}
      >
        <span className="thread-context-item-left">
          <Icon name="star" />
          <span className="thread-context-item-label">
            {allStarred
              ? isBulkTarget
                ? `Remove Star (${targetCount})`
                : "Remove Star"
              : isBulkTarget
                ? `Star ${targetCount} selected`
                : "Star"}
          </span>
        </span>
        <KeyboardHint subtle>S</KeyboardHint>
      </button>

      {onToggleNeedsReply && !allSpam && (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onClick={() => {
            onToggleNeedsReply(targets, !allNeedsReply);
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="reply" />
            <span className="thread-context-item-label">
              {allNeedsReply
                ? isBulkTarget
                  ? `Remove Needs Reply (${targetCount})`
                  : "Remove Needs Reply"
                : isBulkTarget
                  ? `Flag ${targetCount} as Needs Reply`
                  : "Flag as Needs Reply"}
            </span>
          </span>
        </button>
      )}

      {onOpenMovePicker && assignableCategories.length > 0 && (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onClick={() => {
            onClose();
            onOpenMovePicker(targets);
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="folderMove" />
            <span className="thread-context-item-label">
              {isBulkTarget ? `Move ${targetCount}…` : "Move…"}
            </span>
          </span>
          <KeyboardHint subtle>V</KeyboardHint>
        </button>
      )}

      {allInUpdates && updatesSubCategories.length > 0 && (
        <>
          <div className="thread-context-section-label">
            {isBulkTarget
              ? `Move ${targetCount} Updates Sub-label`
              : "Updates Sub-label"}
          </div>
          <div
            className="thread-context-cat-list"
            role="group"
            aria-label="Updates Sub-label"
          >
            {updatesSubCategories.map((sub) => {
              const isCurrent =
                !isBulkTarget &&
                resolveThreadSubCategorySlug(thread) ===
                  normalizeCategorySlug(sub.slug || sub.id);
              return (
                <button
                  key={sub.id}
                  type="button"
                  role="menuitem"
                  className="thread-context-item thread-context-cat-item"
                  onClick={() => {
                    onMoveCategory(targets, sub.id);
                    onClose();
                  }}
                >
                  <span className="thread-context-item-left">
                    <span
                      className="thread-context-cat-dot"
                      style={{ background: sub.color ?? "var(--text-muted)" }}
                      aria-hidden="true"
                    />
                    <span className="thread-context-item-label">{sub.name}</span>
                  </span>
                  {isCurrent && (
                    <span className="thread-context-check" aria-hidden="true">
                      <Icon name="check" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}

      {assignableCategories.length > 0 && (
        <>
          <div className="thread-context-section-label">
            {isBulkTarget ? `Move ${targetCount} to Tab` : "Move to Tab"}
          </div>
          <div className="thread-context-cat-list" role="group" aria-label="Move to Tab">
            {assignableCategories.map((cat) => {
              const isCurrent =
                !isBulkTarget &&
                normalizeCategorySlug(thread.category_id) ===
                  normalizeCategorySlug(cat.slug || cat.id);
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="menuitem"
                  className="thread-context-item thread-context-cat-item"
                  onClick={() => {
                    onMoveCategory(targets, cat.id);
                    onClose();
                  }}
                >
                  <span className="thread-context-item-left">
                    <span
                      className="thread-context-cat-dot"
                      style={{ background: cat.color ?? "var(--text-muted)" }}
                      aria-hidden="true"
                    />
                    <span className="thread-context-item-label">{cat.name}</span>
                  </span>
                  {isCurrent && (
                    <span className="thread-context-check" aria-hidden="true">
                      <Icon name="check" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </>
      )}

      <div className="thread-context-divider" role="separator" />

      <button
        type="button"
        role="menuitem"
        className="thread-context-item"
        onClick={() => {
          onToggleSelectThread(thread);
          onClose();
        }}
      >
        <span className="thread-context-item-left">
          <Icon name={isThreadSelected ? "checkSquare" : "square"} />
          <span className="thread-context-item-label">
            {isThreadSelected ? "Remove from selection" : "Select thread"}
          </span>
        </span>
        <KeyboardHint subtle>X</KeyboardHint>
      </button>

      <button
        type="button"
        role="menuitem"
        className="thread-context-item"
        onClick={() => {
          onSelectAll();
          onClose();
        }}
      >
        <span className="thread-context-item-left">
          <Icon name="sparkle" />
          <span className="thread-context-item-label">Select all in view</span>
        </span>
      </button>

      {selectedCount > 0 && (
        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onClick={() => {
            onClearSelection();
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name="close" />
            <span className="thread-context-item-label">Clear selection</span>
          </span>
          <KeyboardHint subtle>Esc</KeyboardHint>
        </button>
      )}
    </div>
  );
}
