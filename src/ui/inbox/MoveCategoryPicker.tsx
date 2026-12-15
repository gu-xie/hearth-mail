import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AccountTabSource, Category, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import {
  SPAM_CATEGORY,
  isNeedsReplyCategory,
  isSpamCategory,
  isThreadNeedsReply,
  isUpdatesCategory,
  isUpdatesThread,
  normalizeCategorySlug,
  resolveCategories,
  resolveThreadSubCategorySlug,
  resolveUpdatesSubCategories,
} from "./inboxState";
import "./moveCategoryPicker.css";

export interface MoveCategoryPickerProps {
  open: boolean;
  targetThreads: Thread[];
  categories: Category[];
  accountTabSources?: Record<string, AccountTabSource>;
  onMove: (threads: Thread[], categoryId: string) => void;
  onToggleNeedsReply?: (threads: Thread[], needsReply: boolean) => void;
  onMarkSpam?: (threads: Thread[]) => void;
  onClose: () => void;
}

type PickerItem =
  | {
      kind: "category";
      id: string;
      category: Category;
      groupId: string;
      groupLabel: string;
      groupNote?: string;
      isCurrent: boolean;
    }
  | {
      kind: "needs_reply";
      id: string;
      label: string;
      nextNeedsReply: boolean;
      groupId: string;
      groupLabel: string;
      groupNote?: string;
      isCurrent: boolean;
    };

export function MoveCategoryPicker({
  open,
  targetThreads,
  categories,
  accountTabSources,
  onMove,
  onToggleNeedsReply,
  onMarkSpam,
  onClose,
}: MoveCategoryPickerProps) {
  const [present, setPresent] = useState(open && targetThreads.length > 0);
  const [renderedThreads, setRenderedThreads] = useState<Thread[]>(targetThreads);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const isOpen = open && targetThreads.length > 0;
  if (isOpen && targetThreads !== renderedThreads) {
    setRenderedThreads(targetThreads);
  }

  const activeThreads = isOpen ? targetThreads : renderedThreads;
  const singleThread = activeThreads.length === 1 ? activeThreads[0] : null;
  const allInUpdates =
    activeThreads.length > 0 && activeThreads.every((t) => isUpdatesThread(t));
  const allNeedsReply =
    activeThreads.length > 0 && activeThreads.every((t) => isThreadNeedsReply(t));
  const allGmailTabSource =
    activeThreads.length > 0 &&
    Boolean(accountTabSources) &&
    activeThreads.every((t) => accountTabSources?.[t.account_id] === "gmail");

  const items = useMemo<PickerItem[]>(() => {
    const topLevelTabs = resolveCategories(categories).filter(
      (c) => !isNeedsReplyCategory(c),
    );
    const updatesSubs = resolveUpdatesSubCategories(categories);
    const singleCatSlug = singleThread
      ? normalizeCategorySlug(singleThread.category_id)
      : null;
    const singleSubSlug = singleThread
      ? resolveThreadSubCategorySlug(singleThread)
      : null;

    const tabsNote = allGmailTabSource
      ? "Local override only · Gmail decides this tab"
      : undefined;

    const subLabelItems: PickerItem[] = updatesSubs.map((cat) => ({
      kind: "category",
      id: `sub-${cat.id}`,
      category: cat,
      groupId: "updates-sub",
      groupLabel: "Updates sub-labels",
      groupNote: allInUpdates ? "Teaches sender rule" : "Moves to Updates & teaches sender rule",
      isCurrent: Boolean(
        singleThread &&
          isUpdatesThread(singleThread) &&
          singleSubSlug === normalizeCategorySlug(cat.slug || cat.id),
      ),
    }));

    const needsReplyItems: PickerItem[] = onToggleNeedsReply
      ? [
          {
            kind: "needs_reply",
            id: "toggle-needs-reply",
            label: allNeedsReply ? "Remove Needs Reply" : "Flag as Needs Reply",
            nextNeedsReply: !allNeedsReply,
            groupId: "flag",
            groupLabel: "Flag",
            groupNote: "Keeps thread in its current tab",
            isCurrent: allNeedsReply,
          },
        ]
      : [];

    const tabItems: PickerItem[] = topLevelTabs
      .filter((c) => !(allInUpdates && isUpdatesCategory(c)))
      .map((cat) => ({
        kind: "category",
        id: `tab-${cat.id}`,
        category: cat,
        groupId: "tabs",
        groupLabel: allInUpdates ? "Move to Tab" : "Tabs",
        groupNote: tabsNote,
        isCurrent: Boolean(
          singleThread && singleCatSlug === normalizeCategorySlug(cat.slug || cat.id),
        ),
      }));

    const spamItems: PickerItem[] = onMarkSpam
      ? [
          {
            kind: "category",
            id: `sys-${SPAM_CATEGORY.id}`,
            category: SPAM_CATEGORY,
            groupId: "spam",
            groupLabel: "Quarantine",
            isCurrent: false,
          },
        ]
      : [];

    if (allInUpdates) {
      return [...subLabelItems, ...needsReplyItems, ...tabItems, ...spamItems];
    }
    return [...tabItems, ...needsReplyItems, ...subLabelItems, ...spamItems];
  }, [
    categories,
    singleThread,
    allInUpdates,
    allNeedsReply,
    allGmailTabSource,
    onToggleNeedsReply,
    onMarkSpam,
  ]);

  const [activeIndex, setActiveIndex] = useState(0);

  const restoreFocus = () => {
    const focused = document.activeElement;
    const prev = previousFocus.current;
    previousFocus.current = null;
    const focusInOverlay = Boolean(focused && overlayRef.current?.contains(focused));
    const prevUsable = Boolean(
      prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]"),
    );
    if (prevUsable && (!focused || focused === document.body || focusInOverlay)) {
      prev!.focus({ preventScroll: true });
    }
    if (
      document.activeElement instanceof HTMLElement &&
      overlayRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  };

  useLayoutEffect(() => {
    if (isOpen && !wasOpen.current) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const currentIdx = items.findIndex((item) => item.kind === "category" && item.isCurrent);
      setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
      setPresent(true);
      dialogRef.current?.focus({ preventScroll: true });
    } else if (!isOpen && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = isOpen;
  }, [isOpen, items]);

  useLayoutEffect(() => {
    if (isOpen && present) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, present]);

  useEffect(() => {
    if (isOpen || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 220);
    return () => window.clearTimeout(timer);
  }, [isOpen, present]);

  useEffect(
    () => () => {
      if (wasOpen.current) restoreFocus();
    },
    [],
  );

  useEffect(() => {
    setActiveIndex((idx) =>
      items.length === 0 ? 0 : Math.max(0, Math.min(idx, items.length - 1)),
    );
  }, [items.length]);

  useEffect(() => {
    if (!isOpen) return;
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, activeIndex]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen && !present) return null;
  if (activeThreads.length === 0) return null;

  const commitItem = (item: PickerItem | undefined) => {
    if (!item || !isOpen) return;
    restoreFocus();
    onClose();
    if (item.kind === "needs_reply") {
      onToggleNeedsReply?.(activeThreads, item.nextNeedsReply);
      return;
    }
    if (isSpamCategory(item.category) && onMarkSpam) {
      onMarkSpam(activeThreads);
      return;
    }
    onMove(activeThreads, item.category.id);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isOpen) return;
    if (event.key === "ArrowDown" || event.key.toLowerCase() === "j") {
      event.preventDefault();
      event.stopPropagation();
      if (items.length > 0) {
        setActiveIndex((prev) => (prev + 1) % items.length);
      }
      return;
    }
    if (event.key === "ArrowUp" || event.key.toLowerCase() === "k") {
      event.preventDefault();
      event.stopPropagation();
      if (items.length > 0) {
        setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitItem(items[activeIndex]);
      return;
    }
    if (
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      event.key.toLowerCase() === "n"
    ) {
      const nrItem = items.find((i) => i.kind === "needs_reply");
      if (nrItem) {
        event.preventDefault();
        event.stopPropagation();
        commitItem(nrItem);
      }
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const idx = Number.parseInt(event.key, 10) - 1;
      if (idx >= 0 && idx < items.length) {
        event.preventDefault();
        event.stopPropagation();
        commitItem(items[idx]);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const isBulk = activeThreads.length > 1;
  const heading = isBulk
    ? `Move ${activeThreads.length} conversations`
    : allInUpdates
      ? "Move Updates Sub-label or Tab"
      : "Move to Category";

  return (
    <div
      ref={overlayRef}
      className={`overlay open move-picker-overlay ${isOpen ? "is-open" : "is-exiting"}`}
      aria-hidden={!isOpen || undefined}
      inert={!isOpen || undefined}
      onAnimationEnd={(event) => {
        if (!isOpen && event.target === event.currentTarget) {
          setPresent(false);
        }
      }}
      onClick={(event) => {
        if (isOpen && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="move-picker surface-glass"
        role="dialog"
        aria-modal="true"
        aria-label="Move to Category"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="move-picker-header">
          <div className="move-picker-title-wrap">
            <Icon name="folderMove" size={16} />
            <div className="move-picker-titles">
              <span className="move-picker-title type-heading">{heading}</span>
              {singleThread && (
                <span className="move-picker-subtitle">
                  {singleThread.subject || "(No subject)"}
                </span>
              )}
            </div>
          </div>
          <KeyboardHint>Esc</KeyboardHint>
        </div>

        <div className="move-picker-list" role="listbox" aria-label="Categories">
          {items.length === 0 ? (
            <div className="move-picker-empty">No categories available</div>
          ) : (
            items.map((item, idx) => {
              const isActive = idx === activeIndex;
              const prevGroup = idx > 0 ? items[idx - 1].groupId : null;
              const showGroupHeader = item.groupId !== prevGroup;
              const shortcutLabel = idx < 9 ? String(idx + 1) : null;

              return (
                <Fragment key={item.id}>
                  {showGroupHeader && (
                    <div
                      className="move-picker-section-header"
                      role="presentation"
                      data-testid={`move-picker-group-${item.groupId}`}
                    >
                      <span className="move-picker-section-label">{item.groupLabel}</span>
                      {item.groupNote && (
                        <span className="move-picker-section-note">{item.groupNote}</span>
                      )}
                    </div>
                  )}
                  <button
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={isActive}
                    data-testid={
                      item.kind === "needs_reply"
                        ? "move-picker-needs-reply"
                        : `move-picker-option-${item.category.slug}`
                    }
                    className={`move-picker-item ${isActive ? "active" : ""}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => commitItem(item)}
                  >
                    <span className="move-picker-item-left">
                      {item.kind === "needs_reply" ? (
                        <Icon name="reply" size={14} />
                      ) : isSpamCategory(item.category) ? (
                        <Icon name="shield" size={14} />
                      ) : (
                        <span
                          className="move-picker-dot"
                          style={{
                            background: item.category.color ?? "var(--text-muted)",
                          }}
                          aria-hidden="true"
                        />
                      )}
                      <span className="move-picker-name">
                        {item.kind === "needs_reply" ? item.label : item.category.name}
                      </span>
                      {item.isCurrent && (
                        <span className="move-picker-current" aria-label="Current category">
                          <Icon name="check" size={14} />
                        </span>
                      )}
                    </span>
                    {shortcutLabel && (
                      <KeyboardHint subtle={!isActive}>{shortcutLabel}</KeyboardHint>
                    )}
                  </button>
                </Fragment>
              );
            })
          )}
        </div>

        <div className="move-picker-footer">
          <span>
            <KeyboardHint subtle>↑</KeyboardHint> <KeyboardHint subtle>↓</KeyboardHint> navigate
          </span>
          <span>
            <KeyboardHint subtle>1</KeyboardHint>–
            <KeyboardHint subtle>{String(Math.min(9, items.length || 1))}</KeyboardHint> quick move
          </span>
          <span>
            <KeyboardHint subtle>↵</KeyboardHint> confirm
          </span>
        </div>
      </div>
    </div>
  );
}
