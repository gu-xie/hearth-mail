import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Category, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { formatShortcut } from "../shared/platform";
import {
  isNeedsReplyCategory,
  shouldMoveToInbox,
  isSpamThread,
  isThreadNeedsReply,
  isUpdatesThread,
  normalizeCategorySlug,
  resolveCategories,
  resolveThreadSubCategorySlug,
  resolveUpdatesSubCategories,
} from "./inboxState";
import "./threadContextMenu.css";

export interface ThreadContextMenuSenderBundle {
  senderKey: string;
  displayName: string;
  enabled: boolean;
}

export interface ThreadContextMenuProps {
  thread: Thread;
  targetThreads: Thread[];
  x: number;
  y: number;
  categories: Category[];
  selectedCount: number;
  senderBundle?: ThreadContextMenuSenderBundle | null;
  onToggleSenderBundle?: (
    senderKey: string,
    enabled: boolean,
    displayName?: string | null,
  ) => void;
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
  onClearSelection: () => void;
  /** Optional detected verification code for single-thread context menu 1-click copy. */
  verificationCode?: string | null;
  onCopyVerificationCode?: (thread: Thread, code: string) => void;
}

const VIEWPORT_MARGIN = 8;
const SUBMENU_GAP = 2;
const SUBMENU_TOP_ALIGN_OFFSET = 4;
const SUBMENU_CLOSE_DELAY_MS = 160;

export function ThreadContextMenu({
  thread,
  targetThreads,
  x,
  y,
  categories,
  selectedCount,
  senderBundle,
  onToggleSenderBundle,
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
  onClearSelection,
  verificationCode,
  onCopyVerificationCode,
}: ThreadContextMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const primaryMenuRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const moveToTriggerRef = useRef<HTMLButtonElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const submenuOpenRef = useRef(false);
  const focusSubmenuOnOpenRef = useRef(false);
  const closeTimerRef = useRef<number | null>(null);
  const submenuId = useId();

  const [position, setPosition] = useState<{ left: number; top: number; origin: string }>({
    left: x,
    top: y,
    origin: "top left",
  });
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuPos, setSubmenuPos] = useState<{
    left: number;
    top: number;
    origin: string;
    side: "left" | "right";
  }>({
    left: x,
    top: y,
    origin: "top left",
    side: "right",
  });

  const targets = targetThreads.length > 0 ? targetThreads : [thread];
  const targetCount = targets.length;
  const isBulkTarget = targetCount > 1;
  const moveToInbox = shouldMoveToInbox(targets);
  const anyUnread = targets.some((t) => t.is_unread);
  const allStarred = targets.every((t) => t.is_starred);
  const allSpam = targets.every((t) => isSpamThread(t));
  const allNeedsReply = targets.every((t) => isThreadNeedsReply(t));
  const allInUpdates = targets.every((t) => isUpdatesThread(t));
  const assignableCategories = resolveCategories(categories).filter(
    (c) => !isNeedsReplyCategory(c),
  );
  const updatesSubCategories = resolveUpdatesSubCategories(categories);
  const hasUpdatesSubSection = allInUpdates && updatesSubCategories.length > 0;
  const hasMoveSubmenu =
    assignableCategories.length > 0 || hasUpdatesSubSection || Boolean(onOpenMovePicker);
  const hasBundleToggle = Boolean(
    senderBundle && senderBundle.senderKey && onToggleSenderBundle,
  );
  const hasSpamAction = Boolean((allSpam && onUnmarkSpam) || (!allSpam && onMarkSpam));
  const hasSenderSection = hasBundleToggle || hasSpamAction;

  const clearSubmenuCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openSubmenu = useCallback(
    (focusFirst: boolean) => {
      if (!hasMoveSubmenu) return;
      clearSubmenuCloseTimer();
      if (submenuOpenRef.current) {
        if (focusFirst) {
          const first = submenuRef.current?.querySelector<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)',
          );
          first?.focus({ preventScroll: true });
        }
        return;
      }
      focusSubmenuOnOpenRef.current = focusFirst;
      submenuOpenRef.current = true;
      setSubmenuOpen(true);
    },
    [hasMoveSubmenu, clearSubmenuCloseTimer],
  );

  const closeSubmenu = useCallback(
    (refocusTrigger: boolean) => {
      clearSubmenuCloseTimer();
      focusSubmenuOnOpenRef.current = false;
      if (!submenuOpenRef.current) return;
      submenuOpenRef.current = false;
      setSubmenuOpen(false);
      if (refocusTrigger) {
        moveToTriggerRef.current?.focus({ preventScroll: true });
      }
    },
    [clearSubmenuCloseTimer],
  );

  const scheduleSubmenuClose = useCallback(() => {
    if (!submenuOpenRef.current) return;
    clearSubmenuCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null;
      submenuOpenRef.current = false;
      focusSubmenuOnOpenRef.current = false;
      setSubmenuOpen(false);
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [clearSubmenuCloseTimer]);

  useEffect(() => () => clearSubmenuCloseTimer(), [clearSubmenuCloseTimer]);

  // Reset submenu when menu reopens for a different thread or position
  useLayoutEffect(() => {
    clearSubmenuCloseTimer();
    focusSubmenuOnOpenRef.current = false;
    if (submenuOpenRef.current) {
      submenuOpenRef.current = false;
      setSubmenuOpen(false);
    }
  }, [thread.id, x, y, clearSubmenuCloseTimer]);

  useLayoutEffect(() => {
    const el = primaryMenuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - rect.width - VIEWPORT_MARGIN);
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - rect.height - VIEWPORT_MARGIN);
    const left = Math.min(Math.max(VIEWPORT_MARGIN, x), maxLeft);
    const top = Math.min(Math.max(VIEWPORT_MARGIN, y), maxTop);
    const originX = left < x ? "right" : "left";
    const originY = top < y ? "bottom" : "top";
    const origin = `${originY} ${originX}`;
    setPosition((prev) =>
      prev.left === left && prev.top === top && prev.origin === origin
        ? prev
        : { left, top, origin },
    );
  }, [x, y, targetCount, selectedCount, hasBundleToggle, hasSpamAction, hasMoveSubmenu]);

  useLayoutEffect(() => {
    if (!submenuOpen) return;
    const menuEl = primaryMenuRef.current;
    const triggerEl = moveToTriggerRef.current;
    const subEl = submenuRef.current;
    if (!menuEl || !triggerEl || !subEl) return;

    const menuRect = menuEl.getBoundingClientRect();
    const triggerRect = triggerEl.getBoundingClientRect();
    const subRect = subEl.getBoundingClientRect();

    const fitsRight =
      menuRect.right + SUBMENU_GAP + subRect.width <= window.innerWidth - VIEWPORT_MARGIN;
    const fitsLeft = menuRect.left - SUBMENU_GAP - subRect.width >= VIEWPORT_MARGIN;

    let left: number;
    let side: "left" | "right" = "right";
    if (fitsRight) {
      left = menuRect.right + SUBMENU_GAP;
    } else if (fitsLeft) {
      left = menuRect.left - subRect.width - SUBMENU_GAP;
      side = "left";
    } else {
      const spaceRight = window.innerWidth - menuRect.right;
      const spaceLeft = menuRect.left;
      if (spaceLeft > spaceRight) {
        left = Math.max(VIEWPORT_MARGIN, menuRect.left - subRect.width - SUBMENU_GAP);
        side = "left";
      } else {
        left = Math.max(VIEWPORT_MARGIN, window.innerWidth - subRect.width - VIEWPORT_MARGIN);
      }
    }

    const preferredTop = triggerRect.top - SUBMENU_TOP_ALIGN_OFFSET;
    const maxTop = Math.max(VIEWPORT_MARGIN, window.innerHeight - subRect.height - VIEWPORT_MARGIN);
    const top = Math.min(Math.max(VIEWPORT_MARGIN, preferredTop), maxTop);
    const originX = side === "left" ? "right" : "left";
    const originY = top < preferredTop ? "bottom" : "top";

    const origin = `${originY} ${originX}`;
    setSubmenuPos((prev) =>
      prev.left === left && prev.top === top && prev.origin === origin && prev.side === side
        ? prev
        : { left, top, origin, side },
    );

    if (focusSubmenuOnOpenRef.current) {
      focusSubmenuOnOpenRef.current = false;
      const first = subEl.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        subEl.focus({ preventScroll: true });
      }
    }
  }, [submenuOpen, position, assignableCategories.length, updatesSubCategories.length, allInUpdates]);

  useLayoutEffect(() => {
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const el = primaryMenuRef.current;
    const rootEl = rootRef.current;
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
      const focusInside = Boolean(focused && rootEl?.contains(focused));
      if (
        prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]") &&
        (!focused || focused === document.body || focusInside)
      ) {
        prev.focus({ preventScroll: true });
      }
      if (
        document.activeElement instanceof HTMLElement &&
        rootEl?.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
    };
  }, [thread.id, x, y]);

  useEffect(() => {
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) {
        return;
      }
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (submenuOpenRef.current) {
          closeSubmenu(true);
        } else {
          onClose();
        }
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) {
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
  }, [onClose, closeSubmenu]);

  const handleMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = primaryMenuRef.current;
    if (!el) return;
    const items = Array.from(
      el.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);
    const isOnMoveTrigger = document.activeElement === moveToTriggerRef.current;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      const next = items[(currentIndex + 1 + items.length) % items.length];
      if (submenuOpenRef.current && next !== moveToTriggerRef.current) {
        closeSubmenu(false);
      }
      next.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const prevIndex = currentIndex <= 0 ? items.length - 1 : currentIndex - 1;
      const prev = items[prevIndex];
      if (submenuOpenRef.current && prev !== moveToTriggerRef.current) {
        closeSubmenu(false);
      }
      prev.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      event.stopPropagation();
      if (submenuOpenRef.current && items[0] !== moveToTriggerRef.current) {
        closeSubmenu(false);
      }
      items[0].focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      event.stopPropagation();
      const last = items[items.length - 1];
      if (submenuOpenRef.current && last !== moveToTriggerRef.current) {
        closeSubmenu(false);
      }
      last.focus({ preventScroll: true });
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
      if (isOnMoveTrigger) {
        openSubmenu(true);
      }
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      event.stopPropagation();
      if (isOnMoveTrigger) {
        openSubmenu(true);
      } else {
        const activeItem = currentIndex >= 0 ? items[currentIndex] : items[0];
        activeItem?.click();
      }
    } else if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (submenuOpenRef.current) {
        closeSubmenu(true);
      } else {
        onClose();
      }
    }
  };

  const handleSubmenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const el = submenuRef.current;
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
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu(true);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
      event.preventDefault();
      event.stopPropagation();
      const activeItem = currentIndex >= 0 ? items[currentIndex] : items[0];
      activeItem?.click();
    } else if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSubmenu(true);
    }
  };

  const handleTopLevelOtherHover = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.currentTarget.focus({ preventScroll: true });
    if (submenuOpenRef.current) {
      scheduleSubmenuClose();
    }
  };

  const menu = (
    <div ref={rootRef} className="thread-context-menu-root">
      <div
        ref={primaryMenuRef}
        role="menu"
        aria-label="Thread actions"
        tabIndex={-1}
        className="thread-context-menu"
        style={{
          left: `${position.left}px`,
          top: `${position.top}px`,
          transformOrigin: position.origin,
        }}
        onKeyDown={handleMenuKeyDown}
        onClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {!isBulkTarget && (
          <>
            {verificationCode && onCopyVerificationCode && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="thread-context-item"
                  data-testid="context-copy-otp-item"
                  onMouseEnter={handleTopLevelOtherHover}
                  onClick={() => {
                    onCopyVerificationCode(thread, verificationCode);
                    onClose();
                  }}
                >
                  <span className="thread-context-item-left">
                    <Icon name="copy" />
                    <span className="thread-context-item-label">
                      Copy code {verificationCode}
                    </span>
                  </span>
                </button>
                <div className="thread-context-divider" role="separator" />
              </>
            )}

            <button
              type="button"
              role="menuitem"
              className="thread-context-item"
              onMouseEnter={handleTopLevelOtherHover}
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
              onMouseEnter={handleTopLevelOtherHover}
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
              onMouseEnter={handleTopLevelOtherHover}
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
                onMouseEnter={handleTopLevelOtherHover}
                onClick={() => {
                  onOpenThreadWindow(thread);
                  onClose();
                }}
              >
                <span className="thread-context-item-left">
                  <Icon name="popout" />
                  <span className="thread-context-item-label">Open in New Window</span>
                </span>
                <KeyboardHint subtle>{formatShortcut({ mod: true, shift: true, key: "O" })}</KeyboardHint>
              </button>
            )}

            <div className="thread-context-divider" role="separator" />
          </>
        )}

        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onMouseEnter={handleTopLevelOtherHover}
          onClick={() => {
            onArchive(targets);
            onClose();
          }}
        >
          <span className="thread-context-item-left">
            <Icon name={moveToInbox ? "inbox" : "archive"} />
            <span className="thread-context-item-label">
              {moveToInbox
                ? (isBulkTarget ? `Move ${targetCount} selected to Inbox` : "Move to Inbox")
                : (isBulkTarget ? `Archive ${targetCount} selected` : "Archive")}
            </span>
          </span>
          <KeyboardHint subtle>E</KeyboardHint>
        </button>

        {onTrash && (
          <button
            type="button"
            role="menuitem"
            className="thread-context-item thread-context-item-danger"
            onMouseEnter={handleTopLevelOtherHover}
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

        <button
          type="button"
          role="menuitem"
          className="thread-context-item"
          onMouseEnter={handleTopLevelOtherHover}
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
          onMouseEnter={handleTopLevelOtherHover}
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
            onMouseEnter={handleTopLevelOtherHover}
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

        {hasMoveSubmenu && (
          <button
            ref={moveToTriggerRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={submenuOpen}
            aria-controls={submenuOpen ? submenuId : undefined}
            className={`thread-context-item${submenuOpen ? " is-submenu-open" : ""}`}
            onMouseEnter={() => openSubmenu(false)}
            onMouseLeave={scheduleSubmenuClose}
            onClick={(event) => {
              event.stopPropagation();
              openSubmenu(event.detail === 0);
            }}
          >
            <span className="thread-context-item-left">
              <Icon name="folderMove" />
              <span className="thread-context-item-label">
                {isBulkTarget ? `Move ${targetCount} to` : "Move to"}
              </span>
            </span>
            <span className="thread-context-submenu-arrow" aria-hidden="true">
              <Icon name="chevronRight" />
            </span>
          </button>
        )}

        {hasSenderSection && (
          <>
            <div className="thread-context-divider" role="separator" />
            {hasBundleToggle && senderBundle && onToggleSenderBundle && (
              <button
                type="button"
                role="menuitem"
                className="thread-context-item"
                data-testid={`context-bundle-toggle-${senderBundle.senderKey}`}
                onMouseEnter={handleTopLevelOtherHover}
                onClick={() => {
                  onToggleSenderBundle(
                    senderBundle.senderKey,
                    !senderBundle.enabled,
                    senderBundle.displayName,
                  );
                  onClose();
                }}
              >
                <span className="thread-context-item-left">
                  <Icon name="layers" />
                  <span className="thread-context-item-label">
                    {senderBundle.enabled
                      ? `Stop grouping ${senderBundle.displayName}`
                      : `Group ${senderBundle.displayName} by day`}
                  </span>
                </span>
              </button>
            )}
            {allSpam && onUnmarkSpam ? (
              <button
                type="button"
                role="menuitem"
                className="thread-context-item"
                onMouseEnter={handleTopLevelOtherHover}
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
                onMouseEnter={handleTopLevelOtherHover}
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
          </>
        )}

        {selectedCount > 0 && (
          <>
            <div className="thread-context-divider" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="thread-context-item"
              onMouseEnter={handleTopLevelOtherHover}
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
          </>
        )}
      </div>

      {submenuOpen && hasMoveSubmenu && (
        <div
          id={submenuId}
          ref={submenuRef}
          role="menu"
          aria-label="Move to"
          tabIndex={-1}
          data-side={submenuPos.side}
          className="thread-context-menu thread-context-submenu"
          style={{
            left: `${submenuPos.left}px`,
            top: `${submenuPos.top}px`,
            transformOrigin: submenuPos.origin,
          }}
          onMouseEnter={clearSubmenuCloseTimer}
          onMouseLeave={scheduleSubmenuClose}
          onKeyDown={handleSubmenuKeyDown}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          {assignableCategories.length > 0 && (
            <div className="thread-context-cat-list" role="group" aria-label="Tabs">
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
                    aria-checked={isCurrent}
                    className="thread-context-item"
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
          )}

          {hasUpdatesSubSection && (
            <>
              {assignableCategories.length > 0 && (
                <div className="thread-context-divider" role="separator" />
              )}
              <div className="thread-context-section-label">Updates sub-label</div>
              <div
                className="thread-context-cat-list"
                role="group"
                aria-label="Updates sub-label"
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
                      aria-checked={isCurrent}
                      className="thread-context-item"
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

          {onOpenMovePicker && (
            <>
              {(assignableCategories.length > 0 || hasUpdatesSubSection) && (
                <div className="thread-context-divider" role="separator" />
              )}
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
                  <span className="thread-context-item-label">Other label/folder…</span>
                </span>
                <KeyboardHint subtle>V</KeyboardHint>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );

  // Portal to document.body so pane stacking contexts (e.g. backdrop-filter on
  // .list-pane under Atmospheres, or overflow: hidden in framed mode) cannot
  // trap or clip the menu behind the reading pane.
  return typeof document !== "undefined" ? createPortal(menu, document.body) : menu;
}
