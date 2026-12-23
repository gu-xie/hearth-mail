import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { isWindows } from "../shared/platform";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, FetchedThread, LayoutDensity, SmartRule, Thread } from "../../contracts";
import { copyTextToClipboard } from "../shared/clipboard";
import { cleanPreviewText, formatSenderShort, formatTimestamp } from "../thread/sanitize";
import { extractVerificationCodeFromThread } from "../thread/verificationCode";
import { formatSnoozeIso } from "./snoozeTime";
import {
  createSelectionBarController,
  takeNavigationHint,
  type SelectionBarController,
} from "./navigationMotion";
import { ThreadContextMenu } from "./ThreadContextMenu";
import {
  clearTriageMotion,
  flushPendingRowShift,
  noteThreadListPointerPosition,
} from "./triageMotion";
import { isEditableEventTarget, isModalOrPopoverTarget } from "./useInboxShortcuts";
import "./navigationMotion.css";
import "./mailArrivals.css";
import "./ambientMotion.css";
import { mailArrivals } from "./mailArrivals";
import {
  archiveToggleKind,
  isSpamThread,
  isThreadNeedsReply,
  resolveThreadSubCategory,
} from "./inboxState";
import type { NotificationBundle, ThreadListItem } from "./notificationBundles";
import {
  COMPACT_ROW_HEIGHT,
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  FOCUS_ROW_HEIGHTS,
  FOCUS_ROW_MIN_WIDTH,
  LOAD_OLDER_THRESHOLD_PX,
  MAX_CONSECUTIVE_EMPTY_PAGE_LOADS,
  computeScrollTopForIndex,
  computeVirtualWindow,
  shouldLoadOlderThreads,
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
  density?: LayoutDensity;
  twoPane?: boolean;
  hidden?: boolean;
  isLoading?: boolean;
  onSelectThread: (thread: Thread) => void;
  onToggleMultiSelect?: (thread: Thread) => void;
  onRangeSelect?: (thread: Thread) => void;
  onClearSelection?: () => void;
  onPopoutThread?: (thread: Thread) => void;
  onArchiveThread: (thread: Thread) => void;
  onSnoozeThread?: (thread: Thread) => void;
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
  /** Whether keyboard context menu shortcuts (Menu key / Shift+F10 on Windows) are active. */
  keyboardContextMenuEnabled?: boolean;
  /** Optional user-defined Smart Rules for resolving matched rule badges on rows. */
  smartRules?: readonly SmartRule[];
  /** Optional click handler when a user clicks a Smart Rule pill on a row to filter by it. */
  onClickSmartRule?: (ruleId: string) => void;
  /** Optional map of already-hydrated threads for full-body verification code detection. */
  fetchedThreadsById?: Record<string, FetchedThread>;
  /** Optional callback after a detected verification code is copied from a list row or menu. */
  onCopyVerificationCode?: (thread: Thread, code: string) => void;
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
const DECODED_ENTITY_CACHE = new Map<string, string>();
const MAX_DECODED_ENTITY_CACHE = 512;

/** Decodes common HTML named and numeric character entities into plain text. */
export function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes("&")) return text;
  const cached = DECODED_ENTITY_CACHE.get(text);
  if (cached !== undefined) return cached;
  const decoded = text.replace(HTML_ENTITY_RE, (match, entity: string) => {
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
  if (DECODED_ENTITY_CACHE.size >= MAX_DECODED_ENTITY_CACHE) {
    DECODED_ENTITY_CACHE.clear();
  }
  DECODED_ENTITY_CACHE.set(text, decoded);
  return decoded;
}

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

function itemHasArrival(item: ThreadListItem, arrivals: ReadonlySet<string>): boolean {
  if (arrivals.size === 0) return false;
  if (item.kind === "thread") return arrivals.has(item.thread.id);
  return item.bundle.threads.some((thread) => arrivals.has(thread.id));
}

function collectThreadIds(
  threads: readonly Thread[],
  items: readonly ThreadListItem[],
): Set<string> {
  const ids = new Set<string>();
  for (const thread of threads) ids.add(thread.id);
  for (const item of items) {
    if (item.kind === "thread") ids.add(item.thread.id);
    else for (const thread of item.bundle.threads) ids.add(thread.id);
  }
  return ids;
}

function computeIncomingDelivered(
  baseThreads: readonly Thread[],
  nextThreads: readonly Thread[],
  nextThreadIds: ReadonlySet<string>,
  arrivalsProp: ReadonlySet<string> | undefined,
  lastArrivalsProp: ReadonlySet<string> | undefined,
): Set<string> {
  const delivered = new Set<string>();
  if (baseThreads !== nextThreads) {
    for (const id of mailArrivals(baseThreads as Thread[], nextThreads as Thread[])) {
      if (nextThreadIds.has(id)) delivered.add(id);
    }
  }
  if (arrivalsProp && arrivalsProp !== lastArrivalsProp) {
    for (const id of arrivalsProp) {
      if (nextThreadIds.has(id)) delivered.add(id);
    }
  }
  return delivered;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

export const VirtualizedThreadList = memo(function VirtualizedThreadList({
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
  dense: compact = false,
  density = compact ? "compact" : "comfortable",
  twoPane = false,
  hidden = false,
  isLoading = false,
  onSelectThread,
  onToggleMultiSelect,
  onRangeSelect,
  onClearSelection,
  onPopoutThread,
  onArchiveThread,
  onSnoozeThread,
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
  keyboardContextMenuEnabled = true,
  smartRules,
  onClickSmartRule,
  fetchedThreadsById,
  onCopyVerificationCode,
}: VirtualizedThreadListProps) {
  const [copiedOtpThreadId, setCopiedOtpThreadId] = useState<string | null>(null);
  const copiedOtpTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copiedOtpTimerRef.current !== null) {
        window.clearTimeout(copiedOtpTimerRef.current);
        copiedOtpTimerRef.current = null;
      }
    },
    [],
  );

  const handleCopyRowVerificationCode = useCallback(
    async (thread: Thread, code: string) => {
      const ok = await copyTextToClipboard(code);
      if (!ok) return;
      if (copiedOtpTimerRef.current !== null) {
        window.clearTimeout(copiedOtpTimerRef.current);
      }
      setCopiedOtpThreadId(thread.id);
      onCopyVerificationCode?.(thread, code);
      copiedOtpTimerRef.current = window.setTimeout(() => {
        copiedOtpTimerRef.current = null;
        setCopiedOtpThreadId((prev) => (prev === thread.id ? null : prev));
      }, 2000);
    },
    [onCopyVerificationCode],
  );
  const smartRuleById = useMemo(() => {
    const map = new Map<string, SmartRule>();
    if (smartRules) {
      for (const r of smartRules) map.set(r.id, r);
    }
    return map;
  }, [smartRules]);
  const incomingListItems: ThreadListItem[] = useMemo(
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
  const virtualWindowRef = useRef<HTMLDivElement | null>(null);
  const markerRef = useRef<HTMLSpanElement | null>(null);
  const selectionBarRef = useRef<SelectionBarController | null>(null);
  const getSelectionBarController = useCallback((): SelectionBarController => {
    if (!selectionBarRef.current) {
      selectionBarRef.current = createSelectionBarController();
    }
    return selectionBarRef.current;
  }, []);
  const previousSelection = useRef<{
    id: string | null;
    index: number;
    top: number;
    height: number;
    viewKey: string;
    rowHeight: number;
    viewportHeight: number;
  } | null>(null);
  const [context, setContext] = useState<{
    thread: Thread;
    bundle?: NotificationBundle;
    x: number;
    y: number;
  } | null>(null);
  const closeContext = useCallback(() => {
    pointerDown.current = false;
    setContext(null);
  }, []);
  const contextOpenRef = useRef(false);
  contextOpenRef.current = Boolean(context);

  useEffect(() => {
    onContextMenuOpenChange?.(Boolean(context));
  }, [context, onContextMenuOpenChange]);

  useEffect(() => () => {
    onContextMenuOpenChange?.(false);
  }, [onContextMenuOpenChange]);

  const [scrollTop, setScrollTop] = useState(0);
  const scrollTopRef = useRef(0);
  const lastVirtualRangeRef = useRef<{ startIndex: number; endIndex: number }>({
    startIndex: 0,
    endIndex: 0,
  });
  const [viewportHeight, setViewportHeight] = useState(600);
  const [fitsFocusRow, setFitsFocusRow] = useState(false);
  const resolvedViewKey = listViewKey ?? activeCategoryName;
  const dense = density === "compact";
  const inline = twoPane && fitsFocusRow;
  const rowHeight = inline
    ? FOCUS_ROW_HEIGHTS[density]
    : dense ? COMPACT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT;
  const rowStyle = { height: `${rowHeight}px` };
  const rowClass = [twoPane && "focus-item", inline ? "focus-row" : dense && "dense"]
    .filter(Boolean).join(" ");
  const prevViewKeyRef = useRef(resolvedViewKey);
  const viewChanged = prevViewKeyRef.current !== resolvedViewKey;
  const displayedRef = useRef<{
    threads: Thread[];
    items: ThreadListItem[] | undefined;
    listItems: ThreadListItem[];
    viewKey: string;
    rowHeight: number;
  } | null>(null);
  const isHeldRef = useRef(false);
  const heldArrivalsRef = useRef(new Set<string>());
  const lastSeenArrivalsPropRef = useRef<ReadonlySet<string> | undefined>(undefined);
  const pendingIds = useRef(new Set<string>());
  const pointerDown = useRef(false);
  const pointerHover = useRef(false);
  const loadPhaseRef = useRef<"idle" | "requested" | "loading">("idle");
  const lastLoadRequestKeyRef = useRef<string | null>(null);
  const consecutiveEmptyLoadsRef = useRef(0);
  const requestTokenRef = useRef(0);
  const loadingOlderThreadsRef = useRef(loadingOlderThreads);
  loadingOlderThreadsRef.current = loadingOlderThreads;
  const lastScrolledSelection = useRef<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [releaseTick, setReleaseTick] = useState(0);
  const [loadSettledTick, setLoadSettledTick] = useState(0);
  const [autoFillCapped, setAutoFillCapped] = useState(false);

  const incomingThreadIds = useMemo(
    () => collectThreadIds(threads, incomingListItems),
    [threads, incomingListItems],
  );

  const displayedSnapshot = displayedRef.current;
  const canHoldSnapshot =
    !isLoading &&
    !viewChanged &&
    displayedSnapshot !== null &&
    displayedSnapshot.viewKey === resolvedViewKey &&
    displayedSnapshot.threads.length > 0;

  const incomingDelivered = canHoldSnapshot
    ? computeIncomingDelivered(
        displayedSnapshot.threads,
        threads,
        incomingThreadIds,
        arrivals,
        lastSeenArrivalsPropRef.current,
      )
    : new Set<string>();

  const contextHold = Boolean(context);
  const pointerHold = pointerHover.current || pointerDown.current;
  const isHoldingThisRender =
    canHoldSnapshot &&
    ((contextHold &&
      (isHeldRef.current ||
        threads !== displayedSnapshot.threads ||
        items !== displayedSnapshot.items)) ||
      (pointerHold && (isHeldRef.current || incomingDelivered.size > 0)));

  const renderedThreads = isHoldingThisRender ? displayedSnapshot.threads : threads;
  const renderedItems = isHoldingThisRender ? displayedSnapshot.items : items;
  const listItems = isHoldingThisRender ? displayedSnapshot.listItems : incomingListItems;

  useEffect(() => {
    if (!context) return;
    if (isLoading || !renderedThreads.some((t) => t.id === context.thread.id)) {
      setContext(null);
    }
  }, [context, renderedThreads, isLoading]);

  const previousEmptyState = useRef<{ count: number; viewKey: string; loading: boolean } | null>(null);
  const celebrateZero = inboxEmpty && renderedThreads.length === 0 && !!previousEmptyState.current &&
    previousEmptyState.current.count > 0 && !previousEmptyState.current.loading &&
    previousEmptyState.current.viewKey === resolvedViewKey;
  useLayoutEffect(() => {
    previousEmptyState.current = { count: renderedThreads.length, viewKey: resolvedViewKey, loading: isLoading };
  });

  const hasThreads = listItems.length > 0;

  useEffect(() => {
    const list = containerRef.current;
    const maybeReleaseHold = () => {
      if (
        isHeldRef.current &&
        !contextOpenRef.current &&
        !pointerHover.current &&
        !pointerDown.current
      ) {
        setReleaseTick((n) => n + 1);
      }
    };
    const isInsideRow = (target: EventTarget | null): boolean =>
      Boolean(
        list &&
        target instanceof Element &&
        list.contains(target) &&
        target.closest(".thread-row"),
      );

    const onListPointerEnter = (event: Event) => {
      if (isInsideRow(event.target)) {
        pointerHover.current = true;
      }
    };
    const onListPointerOver = (event: Event) => {
      const overRow = isInsideRow(event.target);
      if (pointerHover.current !== overRow) {
        pointerHover.current = overRow;
        if (!overRow) maybeReleaseHold();
      }
    };
    const onListPointerMove = (event: Event) => {
      const pe = event as PointerEvent;
      if (typeof pe.clientX === "number" && typeof pe.clientY === "number") {
        noteThreadListPointerPosition(pe.clientX, pe.clientY);
      }
      const overRow = isInsideRow(event.target);
      if (pointerHover.current !== overRow) {
        pointerHover.current = overRow;
        if (!overRow) maybeReleaseHold();
      }
    };
    const onListPointerLeave = (event: Event) => {
      if (event.target === list) {
        if (pointerHover.current) {
          pointerHover.current = false;
          maybeReleaseHold();
        }
        return;
      }
      if (isInsideRow(event.target)) {
        const related = (event as PointerEvent).relatedTarget ?? null;
        if (!isInsideRow(related) && pointerHover.current) {
          pointerHover.current = false;
          maybeReleaseHold();
        }
      }
    };
    const onListPointerOut = (event: Event) => {
      if (isInsideRow(event.target)) {
        const related = (event as PointerEvent).relatedTarget ?? null;
        if (!isInsideRow(related) && pointerHover.current) {
          pointerHover.current = false;
          maybeReleaseHold();
        }
      }
    };
    const onPointerDown = (event: Event) => {
      const button = (event as PointerEvent).button;
      if (button !== undefined && button !== 0) return;
      if (list && event.target instanceof Node && list.contains(event.target)) {
        pointerDown.current = true;
      }
    };
    const onPointerUp = () => {
      if (pointerDown.current) {
        pointerDown.current = false;
        maybeReleaseHold();
      }
    };
    const onCancelOrBlur = () => {
      const hadHold = pointerHover.current || pointerDown.current;
      pointerHover.current = false;
      pointerDown.current = false;
      if (hadHold) maybeReleaseHold();
    };

    if (list) {
      list.addEventListener("pointerenter", onListPointerEnter, true);
      list.addEventListener("pointerover", onListPointerOver);
      list.addEventListener("pointermove", onListPointerMove);
      list.addEventListener("pointerleave", onListPointerLeave, true);
      list.addEventListener("pointerout", onListPointerOut);
      list.addEventListener("pointercancel", onCancelOrBlur);
    }
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onCancelOrBlur);
    window.addEventListener("blur", onCancelOrBlur);
    return () => {
      if (list) {
        list.removeEventListener("pointerenter", onListPointerEnter, true);
        list.removeEventListener("pointerover", onListPointerOver);
        list.removeEventListener("pointermove", onListPointerMove);
        list.removeEventListener("pointerleave", onListPointerLeave, true);
        list.removeEventListener("pointerout", onListPointerOut);
        list.removeEventListener("pointercancel", onCancelOrBlur);
      }
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onCancelOrBlur);
      window.removeEventListener("blur", onCancelOrBlur);
      pointerHover.current = false;
      pointerDown.current = false;
    };
  }, [isLoading, hasThreads]);

  useLayoutEffect(() => {
    if (prevViewKeyRef.current === resolvedViewKey) return;
    prevViewKeyRef.current = resolvedViewKey;
    const list = containerRef.current;
    if (list) {
      list.scrollTop = 0;
    }
    scrollTopRef.current = 0;
    setScrollTop(0);
    lastScrolledSelection.current = null;
    pendingIds.current.clear();
    isHeldRef.current = false;
    heldArrivalsRef.current.clear();
    setPendingCount(0);
    setContext(null);
    requestTokenRef.current += 1;
    loadPhaseRef.current = loadingOlderThreadsRef.current ? "loading" : "idle";
    lastLoadRequestKeyRef.current = null;
    consecutiveEmptyLoadsRef.current = 0;
    setAutoFillCapped(false);
    clearTriageMotion(list);
  }, [resolvedViewKey]);

  // Stream arrivals in at the top, or preserve the visible row's pixel position
  // when scrolled down, before the browser paints.
  useLayoutEffect(() => {
    const list = containerRef.current;
    const previous = displayedRef.current;

    if (isHoldingThisRender) {
      isHeldRef.current = true;
      for (const id of incomingDelivered) heldArrivalsRef.current.add(id);
      lastSeenArrivalsPropRef.current = arrivals;
      return;
    }

    const hadHeldArrivals = isHeldRef.current;
    const effectiveArrivals = new Set<string>();
    for (const id of heldArrivalsRef.current) {
      if (incomingThreadIds.has(id)) effectiveArrivals.add(id);
    }
    for (const id of incomingDelivered) {
      effectiveArrivals.add(id);
    }
    isHeldRef.current = false;
    heldArrivalsRef.current.clear();
    lastSeenArrivalsPropRef.current = arrivals;

    const nextSnapshot = isLoading
      ? null
      : {
          threads: renderedThreads,
          items: renderedItems,
          listItems,
          viewKey: resolvedViewKey,
          rowHeight,
        };
    displayedRef.current = nextSnapshot;

    if (!previous || previous.viewKey !== resolvedViewKey || isLoading) {
      pendingIds.current.clear();
      setPendingCount(0);
      return;
    }

    if (!list) return;

    if (
      !hadHeldArrivals &&
      previous.threads === renderedThreads &&
      previous.items === renderedItems
    ) {
      return;
    }
    if (previous.rowHeight !== rowHeight) return;

    // Prune any pending IDs that are no longer in the list.
    let pendingChanged = false;
    for (const id of pendingIds.current) {
      if (!incomingThreadIds.has(id)) {
        pendingIds.current.delete(id);
        pendingChanged = true;
      }
    }

    const playArrivalAnimation = () => {
      if (prefersReducedMotion() || document.hidden || effectiveArrivals.size === 0) return;
      const arrivedBundleIds = new Set<string>();
      const rowIndexById = new Map<string, number>();
      for (let i = 0; i < listItems.length; i++) {
        const item = listItems[i];
        rowIndexById.set(item.id, i);
        if (item.kind === "bundle" && itemHasArrival(item, effectiveArrivals)) {
          arrivedBundleIds.add(item.bundle.id);
        }
      }
      const bounds = list.getBoundingClientRect();
      const hasLayoutBounds = bounds.height > 0;
      const viewTop = list.scrollTop;
      const viewBottom = viewTop + (list.clientHeight || viewportHeight);
      let remaining = 3;
      for (const row of list.querySelectorAll<HTMLElement>("[data-thread-id], [data-bundle-id]")) {
        const threadId = row.dataset.threadId;
        const bundleId = row.dataset.bundleId;
        const isArrived =
          (threadId ? effectiveArrivals.has(threadId) : false) ||
          (bundleId ? arrivedBundleIds.has(bundleId) : false);
        if (!isArrived) continue;
        if (hasLayoutBounds) {
          const rect = row.getBoundingClientRect();
          if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) continue;
        } else {
          const rowId = threadId ?? bundleId ?? "";
          const rowIndex = rowIndexById.get(rowId);
          if (rowIndex === undefined) continue;
          const rowTop = rowIndex * rowHeight;
          if (rowTop + rowHeight <= viewTop || rowTop >= viewBottom) continue;
        }
        row.classList.add("mail-arrival");
        if (--remaining === 0) break;
      }
    };

    const atTop = list.scrollTop <= rowHeight;
    if (atTop) {
      const hasArrivedItem = listItems.some((item) => itemHasArrival(item, effectiveArrivals));
      if (hasArrivedItem) {
        if (list.scrollTop !== 0) {
          list.scrollTop = 0;
          scrollTopRef.current = 0;
          setScrollTop(0);
        }
        if (pendingIds.current.size > 0) {
          pendingIds.current.clear();
          pendingChanged = true;
        }
        playArrivalAnimation();
      }
      if (pendingChanged) setPendingCount(pendingIds.current.size);
      return;
    }

    // Scrolled down more than one row: anchor on a visible row that did not
    // itself receive an arrival, and count newly arrived threads above.
    const previousItems = previous.listItems;
    if (previousItems.length === 0 || effectiveArrivals.size === 0) {
      if (pendingChanged) setPendingCount(pendingIds.current.size);
      return;
    }

    const firstVisible = Math.max(
      0,
      Math.min(previousItems.length - 1, Math.floor(list.scrollTop / rowHeight)),
    );
    const height = list.clientHeight || viewportHeight;
    const lastVisible = Math.min(
      previousItems.length - 1,
      Math.floor((list.scrollTop + Math.max(rowHeight, height) - 1) / rowHeight),
    );

    const nextIndexById = new Map<string, number>();
    for (let i = 0; i < listItems.length; i++) {
      nextIndexById.set(listItems[i].id, i);
    }

    let anchorOldIndex = -1;
    let anchorNextIndex = -1;
    for (let i = firstVisible; i <= lastVisible; i++) {
      const candidate = previousItems[i];
      if (!candidate || itemHasArrival(candidate, effectiveArrivals)) continue;
      const nextIdx = nextIndexById.get(candidate.id);
      if (nextIdx !== undefined) {
        anchorOldIndex = i;
        anchorNextIndex = nextIdx;
        break;
      }
    }
    if (anchorOldIndex < 0) {
      for (let i = firstVisible; i <= lastVisible; i++) {
        const candidate = previousItems[i];
        if (!candidate) continue;
        const nextIdx = nextIndexById.get(candidate.id);
        if (nextIdx !== undefined && nextIdx >= i) {
          anchorOldIndex = i;
          anchorNextIndex = nextIdx;
          break;
        }
      }
    }

    if (anchorOldIndex < 0 || anchorNextIndex < 0) {
      if (pendingChanged) setPendingCount(pendingIds.current.size);
      return;
    }

    const offset = anchorOldIndex * rowHeight - list.scrollTop;
    const nextScrollTop = Math.max(0, anchorNextIndex * rowHeight - offset);

    const newAboveThreadIds = new Set<string>();
    for (let i = 0; i < listItems.length; i++) {
      if (i * rowHeight >= nextScrollTop) break;
      const item = listItems[i];
      if (item.kind === "thread") {
        if (effectiveArrivals.has(item.thread.id)) {
          newAboveThreadIds.add(item.thread.id);
        }
      } else {
        for (const thread of item.bundle.threads) {
          if (effectiveArrivals.has(thread.id)) {
            newAboveThreadIds.add(thread.id);
          }
        }
      }
    }

    if (newAboveThreadIds.size === 0) {
      if (pendingChanged) setPendingCount(pendingIds.current.size);
      return;
    }

    list.scrollTop = nextScrollTop;
    scrollTopRef.current = nextScrollTop;
    setScrollTop(nextScrollTop);
    for (const id of newAboveThreadIds) pendingIds.current.add(id);
    setPendingCount(pendingIds.current.size);
  }, [
    threads,
    items,
    renderedThreads,
    renderedItems,
    listItems,
    incomingThreadIds,
    isHoldingThisRender,
    arrivals,
    resolvedViewKey,
    rowHeight,
    viewportHeight,
    isLoading,
    releaseTick,
  ]);

  useLayoutEffect(() => {
    const list = containerRef.current;
    const contentHeight = Math.max(listItems.length * rowHeight, list?.scrollHeight ?? 0);
    const max = Math.max(0, contentHeight - (list?.clientHeight || viewportHeight));
    if (list && list.scrollTop > max) {
      list.scrollTop = max;
    }
    setScrollTop((prev) => (prev > max ? max : prev));
  }, [listItems.length, rowHeight, viewportHeight]);

  useLayoutEffect(() => {
    if (isLoading || isHoldingThisRender) return;
    flushPendingRowShift(containerRef.current);
  }, [listItems, rowHeight, isLoading, isHoldingThisRender]);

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

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || hidden) return;

    const updateSize = () => {
      // A hidden list reports zero dimensions while the reader or Settings is open.
      // Keep its virtual geometry until it has a real size again.
      if (el.clientHeight > 0) setViewportHeight(el.clientHeight);
      if (twoPane && el.clientWidth > 0) {
        const fits = el.clientWidth >= FOCUS_ROW_MIN_WIDTH;
        // A resize can arrive in the same frame as a scroll, before onScroll.
        if (fits !== fitsFocusRow) {
          scrollTopRef.current = el.scrollTop;
          setFitsFocusRow(fits);
        }
      }
    };
    updateSize();

    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateSize) : null;
    observer?.observe(el);
    window.addEventListener("resize", updateSize);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", updateSize);
    };
  }, [isLoading, hasThreads, twoPane, hidden, fitsFocusRow]);

  const selectedIndex = useMemo(() => {
    if (!activeFocusedId) return -1;
    return listItems.findIndex((item) => item.id === activeFocusedId);
  }, [listItems, activeFocusedId]);

  useEffect(
    () => () => {
      selectionBarRef.current?.destroy();
      selectionBarRef.current = null;
      previousSelection.current = null;
      clearTriageMotion(containerRef.current);
    },
    [],
  );

  useLayoutEffect(() => {
    const controller = getSelectionBarController();
    if (isLoading || !hasThreads) {
      controller.detach();
      previousSelection.current = null;
      return;
    }
    controller.attach(markerRef.current, rowHeight);
    return () => {
      controller.detach();
      previousSelection.current = null;
    };
  }, [getSelectionBarController, isLoading, hasThreads]);

  useLayoutEffect(() => {
    const marker = markerRef.current;
    if (marker) {
      marker.style.height = `${rowHeight}px`;
    }
    selectionBarRef.current?.updateBaseHeight(rowHeight);
  }, [rowHeight, isLoading, hasThreads]);

  const lastGeometry = useRef({ rowHeight, viewportHeight });
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (hidden) return;
    const previous = lastGeometry.current;
    lastGeometry.current = { rowHeight, viewportHeight };
    if (isLoading || !hasThreads || !el) {
      lastScrolledSelection.current = null;
      return;
    }
    const changedHeight = previous.rowHeight !== rowHeight;
    const changedSelection = lastScrolledSelection.current !== activeFocusedId;
    lastScrolledSelection.current = activeFocusedId;
    if (!changedHeight && !changedSelection && viewportHeight >= previous.viewportHeight) return;

    // Reflow around the same visible mail, even when the browser already clamped
    // scrollTop to a shorter spacer. Don't drag a manual scroll back to an offscreen selection.
    const oldTop = changedHeight ? scrollTopRef.current : el.scrollTop;
    const wasVisible = selectedIndex >= 0 &&
      selectedIndex * previous.rowHeight >= oldTop &&
      (selectedIndex + 1) * previous.rowHeight <= oldTop + previous.viewportHeight;
    let top = changedHeight ? Math.round(oldTop * rowHeight / previous.rowHeight) : el.scrollTop;
    if (changedSelection || wasVisible) {
      top = computeScrollTopForIndex({
        index: selectedIndex,
        scrollTop: top,
        viewportHeight: el.clientHeight || viewportHeight,
        itemHeight: rowHeight,
      }) ?? top;
    }
    if (changedHeight || top !== el.scrollTop) {
      el.scrollTop = top;
      scrollTopRef.current = el.scrollTop;
      setScrollTop(el.scrollTop);
    }
  }, [selectedIndex, activeFocusedId, rowHeight, viewportHeight, isLoading, hasThreads, hidden]);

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
  lastVirtualRangeRef.current = {
    startIndex: virtualWindow.startIndex,
    endIndex: virtualWindow.endIndex,
  };

  useLayoutEffect(() => {
    const list = containerRef.current;
    if (isLoading || !hasThreads || !list) {
      previousSelection.current = null;
      return;
    }

    const controller = getSelectionBarController();
    const height = list.clientHeight || viewportHeight;
    const previous = previousSelection.current;
    const viewSwitched = previous !== null && previous.viewKey !== resolvedViewKey;
    const densityChanged = previous !== null && previous.rowHeight !== rowHeight;
    const viewportResized = previous !== null && previous.viewportHeight !== height;

    if (selectedIndex < 0 || selectedIndex >= listItems.length) {
      takeNavigationHint();
      controller.setTarget(null, { snap: true });
      previousSelection.current = {
        id: null,
        index: -1,
        top: 0,
        height: 0,
        viewKey: resolvedViewKey,
        rowHeight,
        viewportHeight: height,
      };
      return;
    }

    const selectedItem = listItems[selectedIndex];
    let targetTop = selectedIndex * rowHeight;
    let targetHeight = rowHeight;
    const windowEl = virtualWindowRef.current;
    if (
      windowEl &&
      selectedIndex >= virtualWindow.startIndex &&
      selectedIndex < virtualWindow.endIndex
    ) {
      const rowEl = windowEl.children[selectedIndex - virtualWindow.startIndex] as
        | HTMLElement
        | undefined;
      const matchesSelected =
        rowEl &&
        (selectedItem.kind === "bundle"
          ? rowEl.dataset.bundleId === selectedItem.bundle.id
          : rowEl.dataset.threadId === selectedItem.thread.id);
      if (matchesSelected && rowEl.offsetHeight > 0) {
        targetTop = virtualWindow.offsetTop + rowEl.offsetTop;
        targetHeight = rowEl.offsetHeight;
      }
    }

    const targetViewportTop = list.scrollTop;
    const targetViewportBottom = targetViewportTop + height;

    const geometryOrSelectionChanged =
      previous === null ||
      previous.id !== activeFocusedId ||
      previous.index !== selectedIndex ||
      previous.top !== targetTop ||
      previous.height !== targetHeight ||
      viewSwitched ||
      densityChanged;

    if (!geometryOrSelectionChanged) {
      controller.updateViewport(targetViewportTop, targetViewportBottom);
      if (viewportResized) {
        previousSelection.current = {
          ...previous,
          viewportHeight: height,
        };
      }
      return;
    }

    const hint =
      previous !== null && (previous.id !== activeFocusedId || previous.index !== selectedIndex)
        ? takeNavigationHint()
        : null;
    const snap =
      previous === null ||
      viewSwitched ||
      densityChanged ||
      Boolean(hint?.repeat) ||
      (viewportResized && previous.id === activeFocusedId);

    controller.updateViewport(targetViewportTop, targetViewportBottom);
    controller.setTarget({ top: targetTop, height: targetHeight }, { snap });

    previousSelection.current = {
      id: activeFocusedId,
      index: selectedIndex,
      top: targetTop,
      height: targetHeight,
      viewKey: resolvedViewKey,
      rowHeight,
      viewportHeight: height,
    };
  }, [
    getSelectionBarController,
    selectedIndex,
    activeFocusedId,
    listItems,
    rowHeight,
    scrollTop,
    viewportHeight,
    isLoading,
    hasThreads,
    resolvedViewKey,
    virtualWindow.startIndex,
    virtualWindow.endIndex,
    virtualWindow.offsetTop,
  ]);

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

  const isSpamView =
    activeCategoryName === "Spam" || listViewKey?.split(":")[1] === "spam";
  const canLoadOlder = hasOlderThreads && !isSpamView;
  const tailKey = `${listItems.length}:${renderedThreads.length}:${renderedThreads[renderedThreads.length - 1]?.id ?? ""}`;

  const requestOlderThreads = useCallback(
    (manual = false): boolean => {
      if (
        !canLoadOlder ||
        loadingOlderThreads ||
        (!manual && olderThreadsError) ||
        !onLoadOlderThreads
      ) {
        return false;
      }
      if (manual) {
        consecutiveEmptyLoadsRef.current = 0;
        setAutoFillCapped(false);
      } else {
        if (loadPhaseRef.current !== "idle") return false;
        if (consecutiveEmptyLoadsRef.current >= MAX_CONSECUTIVE_EMPTY_PAGE_LOADS) {
          return false;
        }
      }
      loadPhaseRef.current = "requested";
      lastLoadRequestKeyRef.current = tailKey;
      const requestToken = ++requestTokenRef.current;
      const result = (onLoadOlderThreads as () => unknown)();
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).finally(() => {
          if (requestTokenRef.current !== requestToken) return;
          if (loadPhaseRef.current === "requested") {
            loadPhaseRef.current = "loading";
            setLoadSettledTick((n) => n + 1);
          }
        });
      }
      return true;
    },
    [canLoadOlder, loadingOlderThreads, olderThreadsError, onLoadOlderThreads, tailKey],
  );

  useEffect(() => {
    if (isLoading) return;

    if (!canLoadOlder || olderThreadsError) {
      loadPhaseRef.current = "idle";
      lastLoadRequestKeyRef.current = null;
      consecutiveEmptyLoadsRef.current = 0;
      setAutoFillCapped(false);
      return;
    }

    if (loadingOlderThreads) {
      loadPhaseRef.current = "loading";
      return;
    }

    if (isHoldingThisRender) return;

    const evaluateAutoLoad = () => {
      if (loadPhaseRef.current === "loading") {
        if (lastLoadRequestKeyRef.current === tailKey) {
          consecutiveEmptyLoadsRef.current += 1;
        } else {
          consecutiveEmptyLoadsRef.current = 0;
          setAutoFillCapped(false);
        }
        loadPhaseRef.current = "idle";
        lastLoadRequestKeyRef.current = null;
      } else if (
        loadPhaseRef.current === "requested" &&
        lastLoadRequestKeyRef.current !== tailKey
      ) {
        consecutiveEmptyLoadsRef.current = 0;
        setAutoFillCapped(false);
        loadPhaseRef.current = "idle";
        lastLoadRequestKeyRef.current = null;
      }

      if (loadPhaseRef.current !== "idle") return;

      if (consecutiveEmptyLoadsRef.current >= MAX_CONSECUTIVE_EMPTY_PAGE_LOADS) {
        setAutoFillCapped(true);
        return;
      }

      if (!onLoadOlderThreads) return;

      const el = containerRef.current;
      const effectiveViewport = el && el.clientHeight > 0 ? el.clientHeight : viewportHeight;
      const totalHeight = el
        ? Math.max(el.scrollHeight, virtualWindow.totalHeight)
        : virtualWindow.totalHeight;
      const currentScrollTop = el ? el.scrollTop : effectiveScrollTop;

      if (
        shouldLoadOlderThreads({
          totalHeight,
          scrollTop: currentScrollTop,
          viewportHeight: effectiveViewport,
          thresholdPx: LOAD_OLDER_THRESHOLD_PX,
        })
      ) {
        requestOlderThreads(false);
      }
    };

    if (loadPhaseRef.current === "loading") {
      // Defer one microtask so parent state adapters (such as SplitInboxView's
      // SET_THREADS effect) commit the newly loaded threads before evaluating
      // tailKey and remaining distance from bottom.
      let cancelled = false;
      queueMicrotask(() => {
        if (cancelled) return;
        evaluateAutoLoad();
      });
      return () => {
        cancelled = true;
      };
    }

    evaluateAutoLoad();
  }, [
    isLoading,
    canLoadOlder,
    loadingOlderThreads,
    olderThreadsError,
    isHoldingThisRender,
    tailKey,
    viewportHeight,
    virtualWindow.totalHeight,
    effectiveScrollTop,
    resolvedViewKey,
    loadSettledTick,
    onLoadOlderThreads,
    requestOlderThreads,
  ]);

  const openContextMenuForFocused = useCallback((): boolean => {
    if (isLoading || listItems.length === 0) return false;
    const focused =
      (activeFocusedId
        ? listItems.find((item) => item.id === activeFocusedId)
        : undefined) ?? listItems[0];
    if (!focused) return false;

    const listEl = containerRef.current;
    let rowEl: HTMLElement | null = null;
    if (listEl) {
      const candidates = listEl.querySelectorAll<HTMLElement>(
        focused.kind === "bundle" ? "[data-bundle-id]" : "[data-thread-id]",
      );
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i];
        if (
          focused.kind === "bundle"
            ? candidate.dataset.bundleId === focused.bundle.id
            : candidate.dataset.threadId === focused.thread.id
        ) {
          rowEl = candidate;
          break;
        }
      }
    }
    const rowRect = rowEl?.getBoundingClientRect();
    const listRect = listEl?.getBoundingClientRect();
    const hasRowRect = Boolean(rowRect && (rowRect.width > 0 || rowRect.height > 0));
    const x = hasRowRect
      ? Math.round(rowRect!.left + Math.min(rowRect!.width * 0.5, 160))
      : Math.round((listRect?.left ?? 0) + 48);
    const y = hasRowRect
      ? Math.round(rowRect!.top + rowRect!.height * 0.5)
      : Math.round((listRect?.top ?? 0) + 48);

    if (focused.kind === "bundle") {
      const primaryThread = focused.bundle.threads[0];
      if (!primaryThread) return false;
      setContext({ thread: primaryThread, bundle: focused.bundle, x, y });
      return true;
    }
    setContext({ thread: focused.thread, x, y });
    return true;
  }, [isLoading, listItems, activeFocusedId]);

  useEffect(() => {
    if (
      !keyboardContextMenuEnabled ||
      isLoading ||
      context ||
      typeof window === "undefined"
    ) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isWindows() || event.defaultPrevented || event.isComposing) return;
      const isMenuKey =
        event.key === "ContextMenu" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey;
      const isShiftF10 =
        event.key === "F10" &&
        event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey;
      if (!isMenuKey && !isShiftF10) return;
      if (
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement) ||
        isModalOrPopoverTarget(event.target) ||
        isModalOrPopoverTarget(document.activeElement)
      ) {
        return;
      }
      if (openContextMenuForFocused()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [keyboardContextMenuEnabled, isLoading, context, openContextMenuForFocused]);

  const hasMultiSelection = Boolean(selectedThreadIds && selectedThreadIds.size > 0);
  const contextTargetThreads = useMemo(() => {
    if (!context) return [];
    if (context.bundle) {
      const bundleThreadIds = new Set(context.bundle.threads.map((t) => t.id));
      const matched = renderedThreads.filter((t) => bundleThreadIds.has(t.id));
      return matched.length > 0 ? matched : context.bundle.threads;
    }
    const liveThread = renderedThreads.find((t) => t.id === context.thread.id) ?? context.thread;
    if (selectedThreadIds && selectedThreadIds.has(liveThread.id) && selectedThreadIds.size > 1) {
      const matched = renderedThreads.filter((t) => selectedThreadIds.has(t.id));
      if (matched.length > 1) return matched;
    }
    return [liveThread];
  }, [context, renderedThreads, selectedThreadIds]);

  const threadItemById = useMemo(() => {
    const map = new Map<string, Extract<ThreadListItem, { kind: "thread" }>>();
    for (const item of listItems) {
      if (item.kind === "thread") {
        map.set(item.thread.id, item);
      }
    }
    return map;
  }, [listItems]);

  const contextSenderBundle = useMemo(() => {
    if (!context || !onToggleSenderBundle) return null;
    if (context.bundle) {
      if (!context.bundle.senderKey) return null;
      return {
        senderKey: context.bundle.senderKey,
        displayName: context.bundle.displayName,
        enabled: true,
      };
    }
    if (!showBundleToggle || contextTargetThreads.length === 0) return null;

    let sharedKey: string | null = null;
    let resolvedSenderKey: string | null = null;
    let resolvedDisplayName: string | null = null;
    let resolvedEnabled: boolean | null = null;

    for (const target of contextTargetThreads) {
      const rowItem = threadItemById.get(target.id);
      if (!rowItem || rowItem.inBundleId || !rowItem.senderBundleKey) {
        return null;
      }
      const normalizedKey = rowItem.senderBundleKey.trim().toLowerCase();
      const rowEnabled = Boolean(rowItem.senderBundleEnabled);
      if (sharedKey === null) {
        sharedKey = normalizedKey;
        resolvedSenderKey = rowItem.senderBundleKey;
        const fallbackSender = target.participants[0]
          ? formatSenderShort(target.participants[0])
          : rowItem.senderBundleKey;
        resolvedDisplayName = rowItem.senderDisplayName ?? fallbackSender;
        resolvedEnabled = rowEnabled;
      } else if (normalizedKey !== sharedKey || rowEnabled !== resolvedEnabled) {
        return null;
      }
    }

    if (!resolvedSenderKey || resolvedDisplayName === null || resolvedEnabled === null) {
      return null;
    }

    return {
      senderKey: resolvedSenderKey,
      displayName: resolvedDisplayName,
      enabled: resolvedEnabled,
    };
  }, [context, onToggleSenderBundle, showBundleToggle, contextTargetThreads, threadItemById]);

  if (isLoading) {
    return (
      <div ref={containerRef} className="thread-list" aria-busy="true" data-testid="thread-list-skeleton">
        {Array.from({ length: inline ? Math.ceil(viewportHeight / rowHeight) : 7 }).map((_, idx) => (
          <div key={idx} className={`thread-row-skeleton ${rowClass}`} style={rowStyle}>
            <div className="skeleton-bar hearth-skeleton-bar w-40" />
            <div className="skeleton-bar hearth-skeleton-bar w-75" />
            {(inline || !dense) && <div className="skeleton-bar hearth-skeleton-bar w-90" />}
          </div>
        ))}
      </div>
    );
  }

  if (renderedThreads.length === 0) {
    if (loadingOlderThreads) {
      return (
        <div className="thread-list" data-testid="thread-list-empty">
          <div
            className="thread-list-loading-more"
            role="status"
            aria-live="polite"
            data-testid="thread-list-loading-more"
          >
            <span className="thread-list-spinner" aria-hidden="true" />
            <span>Loading older mail…</span>
          </div>
        </div>
      );
    }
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
              : canLoadOlder && activeCategoryName === "Inbox"
                ? "No loaded conversations"
                : `Nothing in ${activeCategoryName}`}
          </h4>
          {inboxEmpty ? (
            <p className="empty-subtitle">All caught up. Press <KeyboardHint>?</KeyboardHint> for shortcuts.</p>
          ) : canLoadOlder && activeCategoryName === "Inbox" ? (
            <p>Load older mail to see earlier conversations.</p>
          ) : activeCategoryName === "Spam" ? (
            <p>Spam messages stay quarantined out of your Inbox.</p>
          ) : (
            <p>Press <KeyboardHint>0</KeyboardHint> to see all conversations.</p>
          )}
          {canUndo && <p className="empty-undo-hint">Press <KeyboardHint>Z</KeyboardHint> to undo.</p>}
          {olderThreadsError && canLoadOlder && onLoadOlderThreads && (
            <div className="thread-list-load-error" role="status">
              <span>Couldn&apos;t load older mail.</span>
              <button
                type="button"
                className="thread-list-retry-btn"
                onClick={() => {
                  requestOlderThreads(true);
                }}
              >
                Retry
              </button>
            </div>
          )}
          {autoFillCapped && canLoadOlder && !olderThreadsError && onLoadOlderThreads && (
            <div className="thread-list-load-more" role="status" data-testid="thread-list-load-more">
              <button
                type="button"
                className="thread-list-retry-btn"
                onClick={() => {
                  requestOlderThreads(true);
                }}
              >
                Load older mail
              </button>
            </div>
          )}
        </div>
      </div>
    );
  }

  const reveal = () => {
    const list = containerRef.current;
    if (!list) return;
    pendingIds.current.clear();
    setPendingCount(0);
    list.scrollTop = 0;
    scrollTopRef.current = 0;
    setScrollTop(0);
  };

  return (
    <div className="thread-list-region">
    {context && (() => {
      const contextThread =
        threads.find((t) => t.id === context.thread.id) ?? context.thread;
      const contextOtp = extractVerificationCodeFromThread(
        contextThread,
        fetchedThreadsById?.[contextThread.id],
      );
      return (
      <ThreadContextMenu
        thread={contextThread}
        targetThreads={contextTargetThreads}
        x={context.x}
        y={context.y}
        categories={categories}
        selectedCount={selectedThreadIds?.size ?? 0}
        senderBundle={contextSenderBundle}
        onToggleSenderBundle={onToggleSenderBundle}
        onClose={closeContext}
        verificationCode={contextOtp?.code ?? null}
        onCopyVerificationCode={(t, code) => {
          void handleCopyRowVerificationCode(t, code);
        }}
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
        onClearSelection={() => onClearSelection?.()}
      />
      );
    })()}
    <div className="mail-arrival-controls">
      <span className="mail-arrival-announcement" role="status" aria-live="polite">{pendingCount > 0 ? `${pendingCount} new ${pendingCount === 1 ? "mail" : "mails"} above` : ""}</span>
      {pendingCount > 0 && <button type="button" onClick={reveal}>{pendingCount} new</button>}
    </div>
    <div
      ref={containerRef}
      className="thread-list"
      role="listbox"
      aria-multiselectable="true"
      aria-label="Thread list"
      onKeyDown={(event) => {
        if (!(event.target instanceof Element)) return;
        // Enter on an action must activate that button, never open the highlighted mail.
        if (event.key === "Enter" && event.target.closest("button, input")) {
          event.stopPropagation();
        }
      }}
      data-testid="virtualized-thread-list"
      onScroll={(e) => {
        if (hidden) return;
        const el = e.currentTarget;
        const nextScrollTop = el.scrollTop;
        scrollTopRef.current = nextScrollTop;
        const scrollViewport = el.clientHeight || viewportHeight;
        selectionBarRef.current?.updateViewport(
          nextScrollTop,
          nextScrollTop + scrollViewport,
        );
        // Only trigger a React render when the visible virtualized row range actually shifts;
        // sub-row pixel scrolling stays purely on the compositor with zero React reconciliation.
        const clampedNext = Math.min(
          Math.max(0, nextScrollTop),
          Math.max(0, listItems.length * rowHeight - scrollViewport),
        );
        const nextRange = computeVirtualWindow({
          totalCount: listItems.length,
          scrollTop: clampedNext,
          viewportHeight: scrollViewport,
          itemHeight: rowHeight,
          overscan: DEFAULT_OVERSCAN,
        });
        if (
          nextRange.startIndex !== lastVirtualRangeRef.current.startIndex ||
          nextRange.endIndex !== lastVirtualRangeRef.current.endIndex
        ) {
          setScrollTop(nextScrollTop);
        }
        if (nextScrollTop <= 1 && pendingIds.current.size > 0) {
          pendingIds.current.clear();
          setPendingCount(0);
        }
        if (
          canLoadOlder &&
          !loadingOlderThreads &&
          !olderThreadsError &&
          onLoadOlderThreads
        ) {
          const effectiveViewport = el.clientHeight > 0 ? el.clientHeight : viewportHeight;
          const totalHeight = Math.max(el.scrollHeight, virtualWindow.totalHeight);
          if (
            shouldLoadOlderThreads({
              totalHeight,
              scrollTop: nextScrollTop,
              viewportHeight: effectiveViewport,
              thresholdPx: LOAD_OLDER_THRESHOLD_PX,
            })
          ) {
            requestOlderThreads(false);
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
          ref={virtualWindowRef}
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
                  tabIndex={twoPane && isSelected ? 0 : undefined}
                  aria-expanded={isExpanded}
                  data-bundle-id={bundle.id}
                  data-sender-key={bundle.senderKey}
                  title={bundleAcctEmail}
                  onAnimationEnd={(event) => {
                    if (event.animationName === "mail-arrival-glow") {
                      event.currentTarget.classList.remove("mail-arrival");
                    }
                  }}
                  style={rowStyle}
                  className={`thread-row bundle-row ${rowClass} ${hasUnread ? "unread" : ""} ${
                    isSelected ? "selected" : ""
                  } ${isExpanded ? "is-expanded" : ""}`}
                  onClick={() => {
                    setContext(null);
                    onToggleBundleExpanded?.(bundle);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    const primaryThread = bundle.threads[0];
                    if (!primaryThread) return;
                    setContext({
                      thread: primaryThread,
                      bundle,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                >
                  <span
                    className="row-account-bar"
                    role="img"
                    aria-label={bundleAcctEmail ? `Account: ${bundleAcctEmail}` : undefined}
                    title={bundleAcctEmail}
                    data-account-id={bundleAccountId || undefined}
                    data-account-color={bundleAccountColor}
                    data-bar-state="account"
                    style={{
                      background: bundleAccountColor,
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
                      <span className="row-sender" title={bundle.displayName}>{bundle.displayName}</span>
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
                          tabIndex={twoPane ? (isSelected ? 0 : -1) : undefined}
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
            const subject = decodeHtmlEntities(thread.subject) || "(No subject)";
            const moveToInbox = archiveToggleKind(thread) !== "archive";
            const archiveLabel = moveToInbox ? "Move to Inbox" : "Archive";
            const snoozeLabel = thread.snoozed_until ? "Change Snooze" : "Snooze";
            const starLabel = thread.is_starred ? "Unstar" : "Star";
            // Explicit tab stops include buttons in WebKit's default keyboard mode.
            const actionTabIndex = twoPane ? (isSelected ? 0 : -1) : undefined;
            const trashAction = onTrashThread && (
              <button
                type="button"
                tabIndex={actionTabIndex}
                className="mini-act mini-act-danger"
                title="Trash (Delete / D)"
                aria-label={`Trash ${subject}`}
                onClick={() => onTrashThread(thread)}
              >
                <Icon name="trash" size={14} />
              </button>
            );

            return (
              <div
                key={thread.id}
                role="option"
                aria-selected={isSelected || isMultiSelected}
                tabIndex={twoPane && isSelected ? 0 : undefined}
                data-thread-id={thread.id}
                data-bundle-child={item.inBundleId || undefined}
                data-multi-selected={isMultiSelected || undefined}
                onAnimationEnd={(event) => {
                  if (event.animationName === "mail-arrival-glow") {
                    event.currentTarget.classList.remove("mail-arrival");
                  }
                }}
                style={rowStyle}
                className={`thread-row ${rowClass} ${item.inBundleId ? "bundle-child" : ""} ${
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
                  data-bar-state="account"
                  style={{
                    background: rowAccountColor,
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
                    <span className="row-sender" title={sender}>{sender}</span>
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
                      {thread.snoozed_until
                        ? formatSnoozeIso(thread.snoozed_until)
                        : formatTimestamp(thread.last_message_at)}
                    </span>
                    <div
                      className="row-actions-hover"
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        tabIndex={actionTabIndex}
                        className="mini-act"
                        title={`${archiveLabel} (E)`}
                        aria-label={`${archiveLabel} ${subject}`}
                        onClick={() => onArchiveThread(thread)}
                      >
                        <Icon name={moveToInbox ? "inbox" : "archive"} size={14} />
                      </button>
                      {!twoPane && trashAction}
                      {twoPane && onSnoozeThread && !isSpamThread(thread) && (
                        <button
                          type="button"
                          tabIndex={actionTabIndex}
                          className="mini-act"
                          title={`${snoozeLabel} (B)`}
                          aria-label={`${snoozeLabel} ${subject}`}
                          onClick={() => onSnoozeThread(thread)}
                        >
                          <Icon name="clock" size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        tabIndex={actionTabIndex}
                        className={`mini-act ${thread.is_starred ? "active-star" : ""}`}
                        title={`${starLabel} (S)`}
                        aria-label={`${starLabel} ${subject}`}
                        aria-pressed={thread.is_starred}
                        onClick={() => onToggleStarThread(thread)}
                      >
                        <Icon name="star" size={14} />
                      </button>
                      {twoPane && trashAction}
                    </div>
                  </div>
                </div>

                <div className="row-line-2">
                  <span className="row-subject" title={subject}>
                    {subject}
                  </span>
                  {thread.message_count > 1 && (
                    <span className="row-msg-count tabular">
                      [{thread.message_count}]
                    </span>
                  )}
                </div>

                <div className="row-line-3">
                  {(() => {
                    const otp = extractVerificationCodeFromThread(
                      thread,
                      fetchedThreadsById?.[thread.id],
                    );
                    if (!otp) return null;
                    const isCopied = copiedOtpThreadId === thread.id;
                    return (
                      <button
                        type="button"
                        tabIndex={actionTabIndex}
                        className={`otp-copy-chip tabular${isCopied ? " is-copied" : ""}`}
                        data-testid={`otp-copy-chip-${thread.id}`}
                        title={
                          isCopied
                            ? `Copied ${otp.code}`
                            : `Copy verification code ${otp.code}`
                        }
                        aria-label={
                          isCopied
                            ? `Copied verification code ${otp.code}`
                            : `Copy verification code ${otp.code}`
                        }
                        onDoubleClick={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCopyRowVerificationCode(thread, otp.code);
                        }}
                      >
                        <Icon name={isCopied ? "check" : "copy"} size={12} />
                        <span>{isCopied ? "Copied" : otp.code}</span>
                      </button>
                    );
                  })()}
                  <span className="row-snippet">{cleanPreviewText(thread.snippet)}</span>
                  {(() => {
                    const signals = thread.decision_signals;
                    const showPhishingBadge =
                      typeof signals?.phishing_risk === "number" && signals.phishing_risk >= 0.7;
                    const showUrgencyBadge =
                      !showPhishingBadge &&
                      typeof signals?.urgency_score === "number" &&
                      signals.urgency_score >= 3.0;
                    const showDeadlineBadge =
                      !showPhishingBadge && !showUrgencyBadge && Boolean(signals?.has_deadline);
                    const matchedSmartRules = (signals?.smart_rule_ids ?? [])
                      .map((id) => smartRuleById.get(id))
                      .filter((r): r is SmartRule => Boolean(r))
                      .slice(0, 2);
                    const hasAnyPill =
                      showNeedsReplyBadge ||
                      showPhishingBadge ||
                      showUrgencyBadge ||
                      showDeadlineBadge ||
                      matchedSmartRules.length > 0 ||
                      (showSubCategoryPills && Boolean(subCat)) ||
                      (showCategoryPills && Boolean(categoryLabel));
                    if (!hasAnyPill) return null;
                    return (
                      <div className="row-pills">
                        {showPhishingBadge && (
                          <span
                            className="signal-badge phishing-risk-badge"
                            data-testid="phishing-risk-badge"
                            title={`Possible phishing (${Math.round((signals?.phishing_risk ?? 0) * 100)}%)`}
                          >
                            Phishing risk
                          </span>
                        )}
                        {showUrgencyBadge && (
                          <span
                            className="signal-badge urgency-badge"
                            data-testid="urgency-badge"
                            title={`High urgency (${(signals?.urgency_score ?? 0).toFixed(1)}/4)`}
                          >
                            Urgent
                          </span>
                        )}
                        {showDeadlineBadge && (
                          <span
                            className="signal-badge deadline-badge"
                            data-testid="deadline-badge"
                            title="Contains a concrete deadline or scheduling request"
                          >
                            Deadline
                          </span>
                        )}
                        {showNeedsReplyBadge && (
                          <span
                            className="needs-reply-badge"
                            data-testid="needs-reply-badge"
                            title="Needs Reply"
                          >
                            Needs Reply
                          </span>
                        )}
                        {matchedSmartRules.map((rule) =>
                          onClickSmartRule ? (
                            <button
                              key={rule.id}
                              type="button"
                              tabIndex={actionTabIndex}
                              className="cat-pill smart-rule-pill clickable"
                              data-testid={`smart-rule-pill-${rule.id}`}
                              title={`Filter by Smart Rule: ${rule.name}`}
                              onDoubleClick={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation();
                                onClickSmartRule(rule.id);
                              }}
                            >
                              <span
                                className="cat-pill-dot"
                                style={{ background: rule.color }}
                              />
                              <span>{rule.name}</span>
                            </button>
                          ) : (
                            <span
                              key={rule.id}
                              className="cat-pill smart-rule-pill"
                              data-testid={`smart-rule-pill-${rule.id}`}
                              title={`Smart Rule: ${rule.name}`}
                            >
                              <span
                                className="cat-pill-dot"
                                style={{ background: rule.color }}
                              />
                              <span>{rule.name}</span>
                            </span>
                          ),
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
                    );
                  })()}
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
      {olderThreadsError && canLoadOlder && !loadingOlderThreads && (
        <div className="thread-list-load-error" role="status">
          <span>Couldn&apos;t load older mail.</span>
          {onLoadOlderThreads && (
            <button
              type="button"
              className="thread-list-retry-btn"
              onClick={() => {
                requestOlderThreads(true);
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
      {autoFillCapped && canLoadOlder && !loadingOlderThreads && !olderThreadsError && onLoadOlderThreads && (
        <div className="thread-list-load-more" role="status" data-testid="thread-list-load-more">
          <span>More older mail available.</span>
          <button
            type="button"
            className="thread-list-retry-btn"
            onClick={() => {
              requestOlderThreads(true);
            }}
          >
            Load older mail
          </button>
        </div>
      )}
      {!canLoadOlder && !loadingOlderThreads && !olderThreadsError && (
        <div
          className="thread-list-end"
          role="status"
          data-testid="thread-list-end"
        >
          <span>No older mail</span>
        </div>
      )}
    </div>
    </div>
  );
});
