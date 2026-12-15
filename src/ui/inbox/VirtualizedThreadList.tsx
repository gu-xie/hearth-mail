import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, Thread } from "../../contracts";
import { cleanPreviewText, formatSenderShort, formatTimestamp } from "../thread/sanitize";
import { shouldAnimateSelection, takeNavigationHint } from "./navigationMotion";
import { ThreadContextMenu } from "./ThreadContextMenu";
import { clearTriageMotion } from "./triageMotion";
import "./navigationMotion.css";
import "./mailArrivals.css";
import "./ambientMotion.css";
import { mailArrivals } from "./mailArrivals";
import {
  isSpamThread,
  isThreadNeedsReply,
  resolveThreadSubCategory,
} from "./inboxState";
import type { NotificationBundle, ThreadListItem } from "./notificationBundles";
import {
  COMPACT_ROW_HEIGHT,
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  computeScrollTopForIndex,
  computeVirtualWindow,
} from "./virtualization";

export interface VirtualizedThreadListProps {
  threads: Thread[];
  /** Optional pre-built flat rows (threads + notification bundle headers/children). */
  items?: ThreadListItem[];
  focusedItemId?: string | null;
  expandedBundleIds?: ReadonlySet<string>;
  showBundleToggle?: boolean;
  onToggleBundleExpanded?: (bundle: NotificationBundle) => void;
  onToggleSenderBundle?: (
    senderKey: string,
    enabled: boolean,
    displayName?: string | null,
  ) => void;
  arrivals?: ReadonlySet<string>;
  inboxEmpty?: boolean;
  canUndo?: boolean;
  hasOlderThreads?: boolean;
  loadingOlderThreads?: boolean;
  olderThreadsError?: boolean;
  onLoadOlderThreads?: () => void;
  categories: Category[];
  accounts: Account[];
  selectedThreadId: string | null;
  selectedThreadIds?: ReadonlySet<string>;
  activeCategoryName: string;
  listViewKey?: string;
  /** @deprecated Account email chips were replaced by the left vertical account color bar (#114). */
  showAccountChips?: boolean;
  showCategoryPills?: boolean;
  showSubCategoryPills?: boolean;
  dense?: boolean;
  isLoading?: boolean;
  onSelectThread: (thread: Thread) => void;
  onToggleMultiSelect?: (thread: Thread) => void;
  onRangeSelect?: (thread: Thread) => void;
  onSelectAll?: () => void;
  onClearSelection?: () => void;
  onPopoutThread?: (thread: Thread) => void;
  onArchiveThread: (thread: Thread) => void;
  onTrashThread?: (thread: Thread) => void;
  onToggleStarThread: (thread: Thread) => void;
  onArchiveThreads?: (threads: Thread[]) => void;
  onTrashThreads?: (threads: Thread[]) => void;
  onMarkSpamThreads?: (threads: Thread[]) => void;
  onUnmarkSpamThreads?: (threads: Thread[]) => void;
  onOpenMovePicker?: (threads: Thread[]) => void;
  onMarkThreadsUnread?: (threads: Thread[], unread: boolean) => void;
  onStarThreads?: (threads: Thread[], starred: boolean) => void;
  onToggleNeedsReplyThreads?: (threads: Thread[], needsReply: boolean) => void;
  onMoveThreadsToCategory?: (threads: Thread[], categoryId: string) => void;
  onReplyThread?: (thread: Thread) => void;
  onReplyAllThread?: (thread: Thread) => void;
  onForwardThread?: (thread: Thread) => void;
  onContextMenuOpenChange?: (open: boolean) => void;
  onVisibleThreadsChange?: (visibleThreads: Thread[]) => void;
}

/**
 * Distinct chromatic account colors used for both sidebar account avatars and
 * message-list left bars. Intentionally disjoint from category dot colors and
 * theme selection tokens (dark/light `--accent`).
 */
export const ACCOUNT_PALETTE = [
  "#0891b2",
  "#7c3aed",
  "#db2777",
  "#65a30d",
  "#c2410c",
  "#4f46e5",
  "#0f766e",
  "#b45309",
] as const;

const HIDDEN_CATEGORY_IDS = new Set([
  "__other__",
  "important",
  "cat-important",
  "spam",
  "cat-spam",
]);

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
  lsquo: "\u2018",
  rsquo: "\u2019",
  ldquo: "\u201C",
  rdquo: "\u201D",
  copy: "\u00A9",
  reg: "\u00AE",
  trade: "\u2122",
};

const HTML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g;

/** Decodes common HTML named and numeric character entities into plain text. */
export function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes("&")) return text;
  return text.replace(HTML_ENTITY_RE, (match, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return code === 0xa0 ? " " : String.fromCodePoint(code);
      }
      return match;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        return code === 0xa0 ? " " : String.fromCodePoint(code);
      }
      return match;
    }
    return NAMED_HTML_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

const LOAD_OLDER_THRESHOLD_PX = 300;

function hashAccountKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash >>> 0;
}

function stableAccountKey(account: Pick<Account, "id" | "email">): string {
  const id = account.id.trim();
  if (id) return id;
  return account.email.trim().toLowerCase();
}

/**
 * Computes a stable, order-independent, collision-resolved color map for all
 * accounts so sidebar avatars and message list bars always agree across restarts.
 */
export function buildAccountColorMap(accounts: readonly Account[]): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();
  const sorted = [...accounts].sort((a, b) =>
    stableAccountKey(a).localeCompare(stableAccountKey(b)),
  );
  for (const account of sorted) {
    const start = hashAccountKey(stableAccountKey(account)) % ACCOUNT_PALETTE.length;
    let chosen: string = ACCOUNT_PALETTE[start];
    for (let offset = 0; offset < ACCOUNT_PALETTE.length; offset++) {
      const candidate = ACCOUNT_PALETTE[(start + offset) % ACCOUNT_PALETTE.length];
      if (!used.has(candidate)) {
        chosen = candidate;
        break;
      }
    }
    used.add(chosen);
    map.set(account.id, chosen);
  }
  return map;
}

export function getAccountColor(account: Account | undefined, _index?: number): string {
  if (!account) return ACCOUNT_PALETTE[0];
  const hash = hashAccountKey(stableAccountKey(account));
  return ACCOUNT_PALETTE[hash % ACCOUNT_PALETTE.length];
}

function getAccountColorById(accountId: string): string {
  const key = accountId.trim();
  if (!key) return ACCOUNT_PALETTE[0];
  return ACCOUNT_PALETTE[hashAccountKey(key) % ACCOUNT_PALETTE.length];
}

export function VirtualizedThreadList({
  threads,
  items,
  focusedItemId,
  expandedBundleIds,
  showBundleToggle = false,
  onToggleBundleExpanded,
  onToggleSenderBundle,
  arrivals,
  inboxEmpty = false,
  canUndo = false,
  hasOlderThreads = false,
  loadingOlderThreads = false,
  olderThreadsError = false,
  onLoadOlderThreads,
  categories,
  accounts,
  selectedThreadId,
  selectedThreadIds,
  activeCategoryName,
  listViewKey,
  showAccountChips: _ignoredShowAccountChips = false,
  showCategoryPills = true,
  showSubCategoryPills = false,
  dense = false,
  isLoading = false,
  onSelectThread,
  onToggleMultiSelect,
  onRangeSelect,
  onSelectAll,
  onClearSelection,
  onPopoutThread,
  onArchiveThread,
  onTrashThread,
  onToggleStarThread,
  onArchiveThreads,
  onTrashThreads,
  onMarkSpamThreads,
  onUnmarkSpamThreads,
  onOpenMovePicker,
  onMarkThreadsUnread,
  onStarThreads,
  onToggleNeedsReplyThreads,
  onMoveThreadsToCategory,
  onReplyThread,
  onReplyAllThread,
  onForwardThread,
  onContextMenuOpenChange,
  onVisibleThreadsChange,
}: VirtualizedThreadListProps) {
  const listItems: ThreadListItem[] = useMemo(
    () =>
      items ??
      threads.map((thread) => ({
        kind: "thread" as const,
        id: thread.id,
        thread,
      })),
    [items, threads],
  );
  const activeFocusedId = focusedItemId ?? selectedThreadId;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const previousSelection = useRef<{ index: number; items: ThreadListItem[]; rowHeight: number; scrollTop: number; viewportHeight: number } | null>(null);
  const [context, setContext] = useState<{ thread: Thread; x: number; y: number } | null>(null);
  const closeContext = useCallback(() => setContext(null), []);

  useEffect(() => {
    onContextMenuOpenChange?.(Boolean(context));
  }, [context, onContextMenuOpenChange]);

  useEffect(() => () => {
    onContextMenuOpenChange?.(false);
  }, [onContextMenuOpenChange]);

  useEffect(() => {
    if (!context) return;
    if (isLoading || !threads.some((t) => t.id === context.thread.id)) {
      setContext(null);
    }
  }, [context, threads, isLoading]);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const resolvedViewKey = listViewKey ?? activeCategoryName;
  const rowHeight = dense ? COMPACT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT;
  const prevViewKeyRef = useRef(resolvedViewKey);
  const viewChanged = prevViewKeyRef.current !== resolvedViewKey;
  const previousList = useRef<{ threads: Thread[]; viewKey: string; selected: string | null; rowHeight: number } | null>(null);
  const pendingIds = useRef(new Set<string>());
  const returnAnchor = useRef<{ id: string; offset: number } | null>(null);
  const pointerDown = useRef(false);
  const pointerThread = useRef<string | null>(null);
  const keyboardUntil = useRef(0);
  const lastLoadRequestKeyRef = useRef<string | null>(null);
  const lastScrolledSelection = useRef<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [canReturn, setCanReturn] = useState(false);
  const previousEmptyState = useRef<{ count: number; viewKey: string; loading: boolean } | null>(null);
  const celebrateZero = inboxEmpty && threads.length === 0 && !!previousEmptyState.current &&
    previousEmptyState.current.count > 0 && !previousEmptyState.current.loading &&
    previousEmptyState.current.viewKey === resolvedViewKey;
  useLayoutEffect(() => {
    previousEmptyState.current = { count: threads.length, viewKey: resolvedViewKey, loading: isLoading };
  });

  useEffect(() => {
    const down = (event: PointerEvent) => {
      pointerDown.current = true;
      pointerThread.current = event.target instanceof Element
        ? event.target.closest<HTMLElement>("[data-thread-id]")?.dataset.threadId ?? null : null;
    };
    const up = () => { pointerDown.current = false; pointerThread.current = null; };
    const key = (event: KeyboardEvent) => {
      const lower = event.key.toLowerCase();
      if (lower === "j" || lower === "k" || event.key === "ArrowDown" || event.key === "ArrowUp") {
        keyboardUntil.current = Date.now() + 500;
      }
    };
    window.addEventListener("pointerdown", down);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("blur", up);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("blur", up);
      window.removeEventListener("keydown", key);
    };
  }, []);

  useLayoutEffect(() => {
    if (prevViewKeyRef.current === resolvedViewKey) return;
    prevViewKeyRef.current = resolvedViewKey;
    const list = containerRef.current;
    if (list) {
      list.scrollTop = 0;
    }
    setScrollTop(0);
    lastScrolledSelection.current = null;
    pendingIds.current.clear();
    returnAnchor.current = null;
    setPendingCount(0);
    setCanReturn(false);
    clearTriageMotion(list);
  }, [resolvedViewKey]);

  // Preserve the visible row's pixel position before the browser paints a sync.
  useLayoutEffect(() => {
    const list = containerRef.current;
    const previous = previousList.current;
    previousList.current = { threads, viewKey: resolvedViewKey, selected: selectedThreadId, rowHeight };
    if (!list || !previous || previous.viewKey !== resolvedViewKey || isLoading) {
      pendingIds.current.clear();
      returnAnchor.current = null;
      setPendingCount(0);
      setCanReturn(false);
      return;
    }
    if (previous.threads === threads || previous.rowHeight !== rowHeight) return;
    const delivered = mailArrivals(previous.threads, threads);
    for (const id of arrivals ?? []) delivered.add(id);
    const oldIndex = previous.threads.findIndex((thread) => thread.id === (pointerThread.current ?? previous.selected));
    const firstVisible = Math.min(previous.threads.length - 1, Math.floor(list.scrollTop / rowHeight));
    const index = oldIndex >= 0 && oldIndex * rowHeight >= list.scrollTop && oldIndex * rowHeight < list.scrollTop + (list.clientHeight || viewportHeight)
      ? oldIndex : firstVisible;
    const anchor = previous.threads[index];
    const nextIndex = anchor ? threads.findIndex((thread) => thread.id === anchor.id) : -1;
    const reading = list.scrollTop > 0 || previous.selected !== null || pointerDown.current || Date.now() < keyboardUntil.current;
    if (!reading || !anchor || nextIndex < 0) return;
    const oldIndices = new Map(previous.threads.map((thread, oldIndex) => [thread.id, oldIndex]));
    const newAbove = threads.slice(0, nextIndex).filter((thread) => {
      const oldPosition = oldIndices.get(thread.id);
      return delivered.has(thread.id) && (oldPosition === undefined || oldPosition >= index);
    });
    if (!newAbove.length) return;
    const offset = index * rowHeight - list.scrollTop;
    list.scrollTop = Math.max(0, nextIndex * rowHeight - offset);
    setScrollTop(list.scrollTop);
    for (const thread of newAbove) pendingIds.current.add(thread.id);
    setPendingCount(pendingIds.current.size);
  }, [threads, arrivals, selectedThreadId, resolvedViewKey, rowHeight, viewportHeight, isLoading]);

  useLayoutEffect(() => {
    const list = containerRef.current;
    const max = Math.max(0, listItems.length * rowHeight - (list?.clientHeight || viewportHeight));
    if (list && list.scrollTop > max) {
      list.scrollTop = max;
    }
    setScrollTop((prev) => (prev > max ? max : prev));
  }, [listItems.length, rowHeight, viewportHeight]);

  // Play once on mounted rows only. Scrolling, switching splits and recycling
  // virtual rows must not replay an old delivery.
  useLayoutEffect(() => {
    const list = containerRef.current;
    if (!list || !arrivals?.size || document.hidden) return;
    const bounds = list.getBoundingClientRect();
    let remaining = 3;
    for (const row of list.querySelectorAll<HTMLElement>("[data-thread-id]")) {
      if (!arrivals.has(row.dataset.threadId ?? "")) continue;
      const rect = row.getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
      row.classList.add("mail-arrival");
      if (--remaining === 0) break;
    }
  }, [arrivals]);

  const categoryById = useMemo(() => {
    const map = new Map<string, Category>();
    for (const c of categories) {
      map.set(c.id, c);
      map.set(c.slug, c);
      map.set(`cat-${c.slug}`, c);
    }
    return map;
  }, [categories]);

  const accountLookup = useMemo(() => {
    const colorMap = buildAccountColorMap(accounts);
    const map = new Map<string, { account: Account; color: string }>();
    for (const account of accounts) {
      map.set(account.id, {
        account,
        color: colorMap.get(account.id) ?? getAccountColor(account),
      });
    }
    return map;
  }, [accounts]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const updateHeight = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
    };
    updateHeight();

    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const selectedIndex = useMemo(() => {
    if (!activeFocusedId) return -1;
    return listItems.findIndex((item) => item.id === activeFocusedId);
  }, [listItems, activeFocusedId]);

  const hasThreads = listItems.length > 0;
  useLayoutEffect(() => {
    const marker = markerRef.current;
    if (marker) {
      marker.style.height = `${rowHeight}px`;
    }
  }, [rowHeight, isLoading, hasThreads]);

  useLayoutEffect(() => {
    const marker = markerRef.current;
    const list = containerRef.current;
    if (!marker || !list) {
      previousSelection.current = null;
      return;
    }
    const previous = previousSelection.current;
    const hint = selectedIndex !== previous?.index ? takeNavigationHint() : null;
    const height = list.clientHeight || viewportHeight;
    const scrollNeeded = computeScrollTopForIndex({ index: selectedIndex, scrollTop: list.scrollTop, viewportHeight: height, itemHeight: rowHeight }) !== null;
    const animate = previous && shouldAnimateSelection({
      previousIndex: previous.index, nextIndex: selectedIndex,
      sameThreads: previous.items === listItems,
      sameGeometry: previous.rowHeight === rowHeight && previous.scrollTop === list.scrollTop && previous.viewportHeight === height,
      scrollNeeded, hint,
    });
    marker.style.transition = animate ? "" : "none";
    marker.style.transform = `translateY(${Math.max(0, selectedIndex) * rowHeight}px)`;
    marker.style.visibility = selectedIndex < 0 ? "hidden" : "visible";
    previousSelection.current = { index: selectedIndex, items: listItems, rowHeight, scrollTop: list.scrollTop, viewportHeight: height };
  }, [selectedIndex, listItems, rowHeight, scrollTop, viewportHeight, isLoading]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || selectedIndex < 0) {
      lastScrolledSelection.current = activeFocusedId;
      return;
    }
    if (lastScrolledSelection.current === activeFocusedId) return;
    lastScrolledSelection.current = activeFocusedId;

    const nextScrollTop = computeScrollTopForIndex({
      index: selectedIndex,
      scrollTop: el.scrollTop,
      viewportHeight: el.clientHeight || viewportHeight,
      itemHeight: rowHeight,
    });

    if (nextScrollTop !== null) {
      el.scrollTop = nextScrollTop;
      setScrollTop(nextScrollTop);
    }
  }, [selectedIndex, activeFocusedId, rowHeight, viewportHeight]);

  const maxScrollTop = Math.max(0, listItems.length * rowHeight - viewportHeight);
  const effectiveScrollTop = viewChanged
    ? 0
    : Math.min(Math.max(0, scrollTop), maxScrollTop);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        totalCount: listItems.length,
        scrollTop: effectiveScrollTop,
        viewportHeight,
        itemHeight: rowHeight,
        overscan: DEFAULT_OVERSCAN,
      }),
    [listItems.length, effectiveScrollTop, viewportHeight, rowHeight],
  );

  const visibleItems = useMemo(
    () => listItems.slice(virtualWindow.startIndex, virtualWindow.endIndex),
    [listItems, virtualWindow.startIndex, virtualWindow.endIndex],
  );

  const visibleSlice = useMemo(() => {
    const out: Thread[] = [];
    for (const item of visibleItems) {
      if (item.kind === "thread") {
        out.push(item.thread);
      } else {
        out.push(...item.bundle.threads);
      }
    }
    return out;
  }, [visibleItems]);

  useEffect(() => {
    if (!onVisibleThreadsChange) return;
    onVisibleThreadsChange(isLoading ? [] : visibleSlice);
  }, [onVisibleThreadsChange, isLoading, visibleSlice]);

  const tailKey = `${threads.length}:${threads[threads.length - 1]?.id ?? ""}`;

  useEffect(() => {
    if (!hasOlderThreads || olderThreadsError) {
      lastLoadRequestKeyRef.current = null;
    }
  }, [hasOlderThreads, olderThreadsError]);

  const hasMultiSelection = Boolean(selectedThreadIds && selectedThreadIds.size > 0);
  const contextTargetThreads = useMemo(() => {
    if (!context) return [];
    const liveThread = threads.find((t) => t.id === context.thread.id) ?? context.thread;
    if (selectedThreadIds && selectedThreadIds.has(liveThread.id) && selectedThreadIds.size > 1) {
      const matched = threads.filter((t) => selectedThreadIds.has(t.id));
      if (matched.length > 1) return matched;
    }
    return [liveThread];
  }, [context, threads, selectedThreadIds]);

  if (isLoading) {
    return (
      <div className="thread-list" aria-busy="true" data-testid="thread-list-skeleton">
        {Array.from({ length: 7 }).map((_, idx) => (
          <div key={idx} className={`thread-row-skeleton${dense ? " dense" : ""}`}>
            <div className="skeleton-bar hearth-skeleton-bar w-40" />
            <div className="skeleton-bar hearth-skeleton-bar w-75" />
            {!dense && <div className="skeleton-bar hearth-skeleton-bar w-90" />}
          </div>
        ))}
      </div>
    );
  }

  if (threads.length === 0) {
    return (
      <div className="thread-list" data-testid="thread-list-empty">
        <div className="empty-state">
          {inboxEmpty && (
            <div className={`empty-check${celebrateZero ? " ambient-zero" : ""}`} aria-hidden="true">
              <Icon name="check" size={20} />
            </div>
          )}
          <h4 className="type-heading">
            {inboxEmpty
              ? "Inbox Zero"
              : hasOlderThreads && activeCategoryName === "Inbox"
                ? "No loaded conversations"
                : `Nothing in ${activeCategoryName}`}
          </h4>
          {inboxEmpty ? (
            <p className="empty-subtitle">All caught up. Press <KeyboardHint>?</KeyboardHint> for shortcuts.</p>
          ) : hasOlderThreads && activeCategoryName === "Inbox" ? (
            <p>Load older mail to see earlier conversations.</p>
          ) : activeCategoryName === "Spam" ? (
            <p>Spam messages stay quarantined out of your Inbox.</p>
          ) : (
            <p>Press <KeyboardHint>0</KeyboardHint> to see all conversations.</p>
          )}
          {canUndo && <p className="empty-undo-hint">Press <KeyboardHint>Z</KeyboardHint> to undo.</p>}
        </div>
      </div>
    );
  }

  const reveal = () => {
    const list = containerRef.current;
    if (!list) return;
    const selected = threads.findIndex((thread) => thread.id === selectedThreadId);
    const first = Math.min(threads.length - 1, Math.floor(list.scrollTop / rowHeight));
    const index = selected >= 0 && selected * rowHeight >= list.scrollTop && selected * rowHeight < list.scrollTop + (list.clientHeight || viewportHeight) ? selected : first;
    if (threads[index]) {
      returnAnchor.current = { id: threads[index].id, offset: index * rowHeight - list.scrollTop };
      setCanReturn(true);
    }
    pendingIds.current.clear();
    setPendingCount(0);
    list.scrollTop = 0;
    setScrollTop(0);
  };
  const goBack = () => {
    const list = containerRef.current;
    const anchor = returnAnchor.current;
    const index = anchor ? threads.findIndex((thread) => thread.id === anchor.id) : -1;
    if (list && anchor && index >= 0) {
      list.scrollTop = Math.max(0, index * rowHeight - anchor.offset);
      setScrollTop(list.scrollTop);
    }
    returnAnchor.current = null;
    setCanReturn(false);
  };

  return (
    <div className="thread-list-region">
    {context && (
      <ThreadContextMenu
        thread={threads.find((t) => t.id === context.thread.id) ?? context.thread}
        targetThreads={contextTargetThreads}
        x={context.x}
        y={context.y}
        categories={categories}
        isThreadSelected={Boolean(selectedThreadIds?.has(context.thread.id))}
        selectedCount={selectedThreadIds?.size ?? 0}
        onClose={closeContext}
        onReply={onReplyThread}
        onReplyAll={onReplyAllThread}
        onForward={onForwardThread}
        onOpenThreadWindow={onPopoutThread}
        onArchive={(targets) => {
          if (onArchiveThreads) onArchiveThreads(targets);
          else targets.forEach(onArchiveThread);
        }}
        onTrash={
          onTrashThreads || onTrashThread
            ? (targets) => {
                if (onTrashThreads) onTrashThreads(targets);
                else if (onTrashThread) targets.forEach(onTrashThread);
              }
            : undefined
        }
        onMarkSpam={onMarkSpamThreads}
        onUnmarkSpam={onUnmarkSpamThreads}
        onOpenMovePicker={onOpenMovePicker}
        onMarkUnread={(targets, unread) => {
          onMarkThreadsUnread?.(targets, unread);
        }}
        onStar={(targets, starred) => {
          if (onStarThreads) onStarThreads(targets, starred);
          else targets.forEach((t) => {
            if (t.is_starred !== starred) onToggleStarThread(t);
          });
        }}
        onToggleNeedsReply={onToggleNeedsReplyThreads}
        onMoveCategory={(targets, categoryId) => {
          onMoveThreadsToCategory?.(targets, categoryId);
        }}
        onToggleSelectThread={(target) => onToggleMultiSelect?.(target)}
        onSelectAll={() => onSelectAll?.()}
        onClearSelection={() => onClearSelection?.()}
      />
    )}
    <div className="mail-arrival-controls">
      <span className="mail-arrival-announcement" role="status" aria-live="polite">{pendingCount > 0 ? `${pendingCount} new ${pendingCount === 1 ? "mail" : "mails"} above` : ""}</span>
      {pendingCount > 0 && <button type="button" onClick={reveal}>Show {pendingCount} new above</button>}
      {canReturn && <button type="button" onClick={goBack}>Back to where I was</button>}
    </div>
    <div
      ref={containerRef}
      className="thread-list"
      role="listbox"
      aria-multiselectable="true"
      aria-label="Thread list"
      data-testid="virtualized-thread-list"
      onScroll={(e) => {
        const el = e.currentTarget;
        if (markerRef.current) markerRef.current.style.transition = "none";
        const nextScrollTop = el.scrollTop;
        setScrollTop(nextScrollTop);
        if (
          hasOlderThreads &&
          !loadingOlderThreads &&
          !olderThreadsError &&
          onLoadOlderThreads
        ) {
          const effectiveViewport = el.clientHeight || viewportHeight;
          const totalHeight = Math.max(el.scrollHeight, virtualWindow.totalHeight);
          const distanceFromBottom = totalHeight - (nextScrollTop + effectiveViewport);
          if (
            distanceFromBottom <= LOAD_OLDER_THRESHOLD_PX &&
            lastLoadRequestKeyRef.current !== tailKey
          ) {
            lastLoadRequestKeyRef.current = tailKey;
            onLoadOlderThreads();
          }
        }
      }}
    >
      <div
        className="virtual-spacer"
        style={{
          height: `${virtualWindow.totalHeight}px`,
          position: "relative",
        }}
      >
        <span ref={markerRef} className="thread-selection-marker" aria-hidden="true" />
        <div
          className="virtual-window"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            transform: `translateY(${virtualWindow.offsetTop}px)`,
          }}
        >
          {visibleItems.map((item) => {
            if (item.kind === "bundle") {
              const { bundle } = item;
              const isSelected = activeFocusedId === bundle.id;
              const isExpanded = Boolean(expandedBundleIds?.has(bundle.id));
              const hasUnread = bundle.unreadCount > 0;
              const bundleAccountId = bundle.threads[0]?.account_id ?? "";
              const bundleAcctMeta = bundleAccountId
                ? accountLookup.get(bundleAccountId)
                : undefined;
              const bundleAccountColor =
                bundleAcctMeta?.color ?? getAccountColorById(bundleAccountId);
              const bundleAcctEmail = bundleAcctMeta?.account.email;
              return (
                <div
                  key={bundle.id}
                  role="option"
                  aria-selected={isSelected}
                  aria-expanded={isExpanded}
                  data-bundle-id={bundle.id}
                  data-sender-key={bundle.senderKey}
                  title={bundleAcctEmail}
                  style={{ height: `${rowHeight}px` }}
                  className={`thread-row bundle-row ${hasUnread ? "unread" : ""} ${
                    isSelected ? "selected" : ""
                  } ${isExpanded ? "is-expanded" : ""}`}
                  onClick={() => {
                    setContext(null);
                    onToggleBundleExpanded?.(bundle);
                  }}
                >
                  <span
                    className="row-account-bar"
                    role="img"
                    aria-label={bundleAcctEmail ? `Account: ${bundleAcctEmail}` : undefined}
                    title={bundleAcctEmail}
                    data-account-id={bundleAccountId || undefined}
                    data-account-color={bundleAccountColor}
                    data-bar-state={isSelected ? "selected" : "account"}
                    style={{
                      background: isSelected ? "var(--accent)" : bundleAccountColor,
                    }}
                  />
                  <div className="row-line-1">
                    <div className="row-sender-wrap">
                      <span
                        className={`unread-dot ${hasUnread ? "" : "read"}`}
                        aria-hidden="true"
                      />
                      <span className="bundle-chevron" aria-hidden="true">
                        <Icon
                          name={isExpanded ? "chevronDown" : "chevronRight"}
                          size={14}
                        />
                      </span>
                      <span className="row-sender">{bundle.displayName}</span>
                      <span
                        className="bundle-count-pill tabular"
                        aria-label={`${bundle.count} alerts`}
                      >
                        {bundle.count}
                      </span>
                    </div>
                    <div className="row-meta-right">
                      {onToggleSenderBundle && (
                        <button
                          type="button"
                          className="btn-bundle-toggle active"
                          data-testid={`bundle-toggle-${bundle.senderKey}`}
                          aria-label={`Turn off bundling for ${bundle.displayName}`}
                          title={`Unbundle alerts from ${bundle.displayName}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleSenderBundle(
                              bundle.senderKey,
                              false,
                              bundle.displayName,
                            );
                          }}
                        >
                          <Icon name="layers" size={14} />
                          <span>Unbundle</span>
                        </button>
                      )}
                      <span className="row-time bundle-row-time tabular">
                        {formatTimestamp(bundle.latestMessageAt)}
                      </span>
                    </div>
                  </div>

                  <div className="row-line-2">
                    <span className="row-subject bundle-summary">
                      {bundle.summary}
                    </span>
                  </div>

                  <div className="row-line-3">
                    <span className="row-snippet">
                      {isExpanded
                        ? `Showing all ${bundle.count} alerts · Press Enter to collapse`
                        : `${bundle.dayKey} · Press Enter to expand ${bundle.count} alerts`}
                    </span>
                  </div>
                </div>
              );
            }

            const thread = item.thread;
            const isSelected = activeFocusedId === thread.id;
            const isMultiSelected = Boolean(selectedThreadIds?.has(thread.id));
            const sender = thread.participants[0]
              ? formatSenderShort(thread.participants[0])
              : "Unknown sender";
            const cat = thread.category_id
              ? categoryById.get(thread.category_id)
              : undefined;
            const subCat = showSubCategoryPills
              ? resolveThreadSubCategory(thread, categories)
              : null;
            const showNeedsReplyBadge =
              !isSpamThread(thread) && isThreadNeedsReply(thread);
            const rawCategoryId = thread.category_id?.trim() ?? "";
            const categoryLabel =
              cat?.name ??
              (rawCategoryId && !HIDDEN_CATEGORY_IDS.has(rawCategoryId.toLowerCase())
                ? rawCategoryId
                : null);
            const categoryDotColor = cat?.color ?? "var(--text-muted)";
            const acctMeta = accountLookup.get(thread.account_id);
            const rowAccountColor =
              acctMeta?.color ?? getAccountColorById(thread.account_id);
            const acctEmail = acctMeta?.account.email;
            const canToggleRowBundle =
              showBundleToggle &&
              !item.inBundleId &&
              Boolean(item.senderBundleKey) &&
              Boolean(onToggleSenderBundle);

            return (
              <div
                key={thread.id}
                role="option"
                aria-selected={isSelected || isMultiSelected}
                data-thread-id={thread.id}
                data-bundle-child={item.inBundleId || undefined}
                data-multi-selected={isMultiSelected || undefined}
                title={acctEmail}
                onAnimationEnd={(event) => {
                  if (event.animationName === "mail-arrival-glow") {
                    event.currentTarget.classList.remove("mail-arrival");
                  }
                }}
                style={{ height: `${rowHeight}px` }}
                className={`thread-row ${item.inBundleId ? "bundle-child" : ""} ${
                  thread.is_unread ? "unread" : ""
                } ${isSelected ? "selected" : ""} ${
                  isMultiSelected ? "multi-selected" : ""
                }`}
                onClick={(event) => {
                  setContext(null);
                  if ((event.metaKey || event.ctrlKey) && onToggleMultiSelect) {
                    event.preventDefault();
                    onToggleMultiSelect(thread);
                    return;
                  }
                  if (event.shiftKey && onRangeSelect) {
                    event.preventDefault();
                    onRangeSelect(thread);
                    return;
                  }
                  onSelectThread(thread);
                }}
                onDoubleClick={() => onPopoutThread?.(thread)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setContext({ thread, x: event.clientX, y: event.clientY });
                }}
              >
                <span
                  className="row-account-bar"
                  role="img"
                  aria-label={acctEmail ? `Account: ${acctEmail}` : undefined}
                  title={acctEmail}
                  data-account-id={thread.account_id}
                  data-account-color={rowAccountColor}
                  data-bar-state={isSelected ? "selected" : "account"}
                  style={{
                    background: isSelected ? "var(--accent)" : rowAccountColor,
                  }}
                />
                <div className="row-line-1">
                  <div className="row-sender-wrap">
                    {hasMultiSelection && (
                      <input
                        type="checkbox"
                        className="row-select-checkbox"
                        aria-label="Select conversation"
                        checked={isMultiSelected}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                        onChange={() => onToggleMultiSelect?.(thread)}
                      />
                    )}
                    <span
                      className={`unread-dot ${thread.is_unread ? "" : "read"}`}
                      aria-hidden="true"
                    />
                    <span className="row-sender">{sender}</span>
                    {thread.is_starred && (
                      <span
                        className="row-star-indicator"
                        title="Starred"
                        aria-label="Starred"
                      >
                        <Icon name="star" />
                      </span>
                    )}
                  </div>
                  <div className="row-meta-right">
                    <span className="row-time tabular">
                      {formatTimestamp(thread.last_message_at)}
                    </span>
                    <div
                      className="row-actions-hover"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {canToggleRowBundle && item.senderBundleKey && (
                        <button
                          type="button"
                          className={`btn-bundle-toggle ${item.senderBundleEnabled ? "active" : ""}`}
                          data-testid={`row-bundle-toggle-${item.senderBundleKey}`}
                          aria-label={
                            item.senderBundleEnabled
                              ? `Turn off bundling for ${item.senderDisplayName ?? sender}`
                              : `Bundle notifications from ${item.senderDisplayName ?? sender}`
                          }
                          title={
                            item.senderBundleEnabled
                              ? `Unbundle ${item.senderDisplayName ?? sender}`
                              : `Bundle ${item.senderDisplayName ?? sender} by day`
                          }
                          onClick={() =>
                            onToggleSenderBundle?.(
                              item.senderBundleKey!,
                              !item.senderBundleEnabled,
                              item.senderDisplayName ?? sender,
                            )
                          }
                        >
                          <Icon name="layers" size={14} />
                          <span>{item.senderBundleEnabled ? "Unbundle" : "Bundle"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="mini-act"
                        title="Archive (E)"
                        aria-label={`Archive ${thread.subject}`}
                        onClick={() => onArchiveThread(thread)}
                      >
                        <Icon name="archive" size={14} />
                      </button>
                      {onTrashThread && (
                        <button
                          type="button"
                          className="mini-act mini-act-danger"
                          title="Trash (Delete / D)"
                          aria-label={`Trash ${thread.subject}`}
                          onClick={() => onTrashThread(thread)}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        className={`mini-act ${thread.is_starred ? "active-star" : ""}`}
                        title="Star (S)"
                        aria-label={`${
                          thread.is_starred ? "Unstar" : "Star"
                        } ${thread.subject}`}
                        onClick={() => onToggleStarThread(thread)}
                      >
                        <Icon name="star" size={14} />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="row-line-2">
                  <span className="row-subject">
                    {decodeHtmlEntities(thread.subject) || "(No subject)"}
                  </span>
                  {thread.message_count > 1 && (
                    <span className="row-msg-count tabular">
                      [{thread.message_count}]
                    </span>
                  )}
                </div>

                <div className="row-line-3">
                  <span className="row-snippet">{cleanPreviewText(thread.snippet)}</span>
                  {(showNeedsReplyBadge ||
                    (showSubCategoryPills && subCat) ||
                    (showCategoryPills && categoryLabel)) && (
                    <div className="row-pills">
                      {showNeedsReplyBadge && (
                        <span
                          className="needs-reply-badge"
                          data-testid="needs-reply-badge"
                          title="Needs Reply"
                        >
                          Needs Reply
                        </span>
                      )}
                      {showSubCategoryPills && subCat && (
                        <span
                          className="cat-pill sub-cat-pill"
                          data-testid={`sub-cat-pill-${subCat.slug}`}
                          title={`Updates › ${subCat.name}`}
                        >
                          <span
                            className="cat-pill-dot"
                            style={{ background: subCat.color ?? "var(--accent)" }}
                          />
                          <span>{subCat.name}</span>
                        </span>
                      )}
                      {showCategoryPills && categoryLabel && (
                        <span className="cat-pill" title={`Category: ${categoryLabel}`}>
                          <span
                            className="cat-pill-dot"
                            style={{ background: categoryDotColor }}
                          />
                          <span>{categoryLabel}</span>
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      {loadingOlderThreads && (
        <div
          className="thread-list-loading-more"
          role="status"
          aria-live="polite"
          data-testid="thread-list-loading-more"
        >
          <span className="thread-list-spinner" aria-hidden="true" />
          <span>Loading older mail…</span>
        </div>
      )}
      {olderThreadsError && hasOlderThreads && !loadingOlderThreads && (
        <div className="thread-list-load-error" role="status">
          <span>Couldn&apos;t load older mail.</span>
          {onLoadOlderThreads && (
            <button
              type="button"
              className="thread-list-retry-btn"
              onClick={() => {
                lastLoadRequestKeyRef.current = tailKey;
                onLoadOlderThreads();
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
    </div>
    </div>
  );
}
