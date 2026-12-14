import { getCurrentWindow } from "@tauri-apps/api/window";
import { SplitCount, SplitTabIndicator } from "./SplitTabIndicator";
import type { ColorPalette, ListThreadsRequest } from "../../contracts";
import { MailSearch } from "./MailSearch";
import { HearthEmblem } from "../shared/HearthEmblem";
import { KeyboardHint } from "../shared/KeyboardHint";
import { Icon } from "../shared/Icon";
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  listenHearthEvent,
  type Account,
  type Category,
  type CommandPaletteActionExtra,
  type FetchedThread,
  type OpKind,
  type Thread,
} from "./inboxTypes";
import { buildCommandPaletteItems } from "./commandPaletteModel";
import { CommandPalette } from "./CommandPalette";
import {
  ALL_ACCOUNT_ID,
  ALL_CATEGORY_ID,
  OTHER_CATEGORY_ID,
  computeAccountUnreadCounts,
  computeCategoryCounts,
  createInitialInboxState,
  defaultInboxApi,
  filterInboxThreads,
  formatOpToastLabel,
  type UndoEntry,
  inboxReducer,
  resolveCategories,
  type InboxApiAdapter,
  type InboxTheme,
} from "./inboxState";
import { mailArrivals } from "./mailArrivals";
import { UndoToast } from "./UndoToast";
import { TriageOperations } from "./triageOperations";
import { openTriageChannel, triageId, type TriageMessage } from "./triageChannel";
import { animateArchive, animateUndo } from "./triageMotion";
import { useInboxShortcuts } from "./useInboxShortcuts";
import { getAccountColor, VirtualizedThreadList } from "./VirtualizedThreadList";
import { ThreadView, type ReplySlotContext } from "../thread";
import { newComposeId, savedComposeDrafts } from "../compose/localDraftStore";
import { openPopout } from "../popout/popout";
import { PaneDivider, usePaneLayout } from "./PaneLayout";
import "./inbox.css";
import "./syncFeedback.css";
import "./categoryNavigation.css";
import "./responsiveLayout.css";

export interface SplitInboxViewProps {
  categories: Category[];
  threads: Thread[];
  accounts?: Account[];
  /**
   * Optional pre-fetched full thread map (or single active fetched thread)
   * for tests and controlled hosts.
   */
  fetchedThreadsById?: Record<string, FetchedThread>;
  selectedFetchedThread?: FetchedThread | null;
  initialAccountId?: string;
  initialCategoryId?: string;
  initialTheme?: InboxTheme;
  colorPalette?: ColorPalette;
  dense?: boolean;
  isLoadingList?: boolean;
  isLoadingThread?: boolean;
  isSyncing?: boolean;
  lastSyncedAt?: string | null;
  dataIncomplete?: boolean;
  syncIncomplete?: boolean;
  syncFailures?: Record<string, boolean>;
  syncProgress?: Record<string, { phase: string; processed: number; total?: number | null }>;
  shortcutsEnabled?: boolean;
  enableTauriEvents?: boolean;
  enableWindowTriage?: boolean;
  api?: InboxApiAdapter;
  extraPaletteItems?: CommandPaletteActionExtra[];
  onOpenSettings?: () => void;
  onCompose?: (accountId: string | null) => void;
  onReply?: (thread: Thread) => void;
  onOpenThread?: (thread: Thread) => void;
  onThemeChange?: (theme: InboxTheme) => void;
  onSyncNow?: (accountId: string) => void;
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
  hasOlderThreads?: boolean;
  loadingOlderThreads?: boolean;
  olderThreadsError?: boolean;
  onLoadOlderThreads?: () => void;
  searchThreads?: (query: ListThreadsRequest) => Promise<Thread[]>;
}

function getAccountMonogram(account: Account): string {
  if (account.provider === "gmail") return "G";
  if (account.provider === "outlook") return "O";
  const label = account.display_name?.trim() || account.email;
  return label.slice(0, 1).toUpperCase();
}

function synthesizeFetchedThread(thread: Thread): FetchedThread {
  return { thread, labels: [], messages: [] };
}

export function SplitInboxView({
  categories,
  threads,
  accounts = [],
  fetchedThreadsById,
  selectedFetchedThread,
  initialAccountId,
  initialCategoryId,
  initialTheme = "dark",
  colorPalette,
  dense = false,
  isLoadingList = false,
  isLoadingThread = false,
  isSyncing = false,
  lastSyncedAt = null,
  dataIncomplete = false,
  syncIncomplete = false,
  syncFailures = {},
  syncProgress = {},
  shortcutsEnabled = true,
  enableTauriEvents = false,
  enableWindowTriage = enableTauriEvents,
  api = defaultInboxApi,
  extraPaletteItems = [],
  onOpenSettings,
  onCompose,
  onReply,
  onOpenThread,
  onThemeChange,
  onSyncNow,
  renderReplySlot,
  hasOlderThreads = false,
  loadingOlderThreads = false,
  olderThreadsError = false,
  onLoadOlderThreads,
  searchThreads,
}: SplitInboxViewProps) {
  const { layout, setLayout, sidebar, narrow, reading, setReading, listMax } = usePaneLayout();
  const nativeWindow = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  const listRef = useRef<HTMLElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchSelection, setSearchSelection] = useState<Thread | null>(null);
  useEffect(() => {
    if (!searchOpen) return;
    const back = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!readerRef.current?.contains(document.activeElement)) return;
      event.preventDefault();
      setReading(false);
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLButtonElement>('.mail-search-results button[aria-pressed="true"]')?.focus({ preventScroll: true }));
    };
    document.addEventListener("keydown", back);
    return () => document.removeEventListener("keydown", back);
  }, [searchOpen, narrow, reading, setReading]);
  useEffect(() => {
    if (!shortcutsEnabled || nativeWindow) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey && event.altKey && !event.ctrlKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        setLayout((prev) => ({ ...prev, sidebar: prev.sidebar === "expanded" ? "rail" : "expanded" }));
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [setLayout, shortcutsEnabled, nativeWindow]);
  useEffect(() => {
    if (!nativeWindow || !shortcutsEnabled) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow().listen<string>("hearth://pane", ({ payload }) => {
      if (payload === "sidebar") setLayout((prev) => ({ ...prev, sidebar: prev.sidebar === "expanded" ? "rail" : "expanded" }));
      if (payload === "list") setLayout((prev) => ({ ...prev, listHidden: !prev.listHidden }));
    }).then((stop) => { if (active) unlisten = stop; else stop(); });
    return () => { active = false; unlisten?.(); };
  }, [nativeWindow, shortcutsEnabled, setLayout]);
  const resolvedCategories = useMemo(
    () => resolveCategories(categories),
    [categories],
  );

  const [state, dispatch] = useReducer(
    inboxReducer,
    {
      threads,
      categories: resolvedCategories,
      initialAccountId,
      initialCategoryId,
      initialTheme,
    },
    createInitialInboxState,
  );

  const [loadedFetchedMap, setLoadedFetchedMap] = useState<
    Record<string, FetchedThread>
  >({});
  const [fetchingThreadId, setFetchingThreadId] = useState<string | null>(null);
  const [failedThreadIds, setFailedThreadIds] = useState<Record<string, boolean>>({});
  const fetchingIds = useRef(new Set<string>());
  const activeCategoryTabRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeCategoryTabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "instant" });
  }, [state.categoryId]);
  const triageChannelRef = useRef<BroadcastChannel | null>(null);
  const undoEntriesRef = useRef<UndoEntry[]>([]);
  const operations = useMemo(() => new TriageOperations(api), [api]);

  const lastSnapshot = useRef<Thread[] | null>(null);
  const [arrivals, setArrivals] = useState<Set<string>>(() => new Set());
  const navigationTimer = useRef<number | null>(null);
  const queuedSnapshot = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    if (navigationTimer.current !== null) window.clearTimeout(navigationTimer.current);
    navigationTimer.current = null;
    queuedSnapshot.current = null;
  }, []);

  useEffect(() => {
    const apply = () => {
      setArrivals(isLoadingList ? new Set() : mailArrivals(lastSnapshot.current, threads));
      lastSnapshot.current = isLoadingList ? null : threads;
      dispatch({ type: "SET_THREADS", threads, categories: resolvedCategories });
    };
    if (navigationTimer.current !== null && !isLoadingList) {
      queuedSnapshot.current = apply;
    } else {
      queuedSnapshot.current = null;
      apply();
    }
  }, [threads, resolvedCategories, isLoadingList]);

  // Optional Tauri event subscriptions (disabled by default in pure/test mode)
  useEffect(() => {
    if (!enableTauriEvents) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void listenHearthEvent("hearth://thread-updated", (payload) => {
      if (!active) return;
      if (payload.category_id && payload.reason !== "classified") {
        // Refresh selected thread cache if updated remotely
        setLoadedFetchedMap((prev) => {
          if (!prev[payload.thread_id]) return prev;
          const next = { ...prev };
          delete next[payload.thread_id];
          return next;
        });
      }
    }).then((unlisten) => {
      if (active) unlisteners.push(unlisten);
      else unlisten();
    });

    return () => {
      active = false;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [enableTauriEvents]);

  const visibleThreads = useMemo(
    () =>
      filterInboxThreads(state.threads, {
        accountId: state.accountId,
        categoryId: state.categoryId,
        categories: resolvedCategories,
      }),
    [state.threads, state.accountId, state.categoryId, resolvedCategories],
  );

  const selectedThread = useMemo(() => {
    if (searchOpen && searchSelection) return searchSelection;
    if (!state.selectedThreadId) return visibleThreads[0] ?? null;
    return (
      state.threads.find((t) => t.id === state.selectedThreadId && !t.is_archived && !t.is_trashed &&
        (state.accountId === ALL_ACCOUNT_ID || t.account_id === state.accountId)) ??
      visibleThreads[0] ??
      null
    );
  }, [visibleThreads, state.selectedThreadId, state.threads, state.accountId, searchOpen, searchSelection]);

  const categoryCounts = useMemo(
    () =>
      computeCategoryCounts(state.threads, resolvedCategories, state.accountId),
    [state.threads, resolvedCategories, state.accountId],
  );

  const accountUnread = useMemo(
    () => computeAccountUnreadCounts(state.threads, accounts),
    [state.threads, accounts],
  );

  // Load full thread messages when selectedThread changes and getThread is provided
  const loadThreadDetails = useCallback(
    (thread: Thread, retry = false) => {
      if (
        fetchingIds.current.has(thread.id) ||
        (!retry && failedThreadIds[thread.id]) ||
        selectedFetchedThread?.thread.id === thread.id ||
        fetchedThreadsById?.[thread.id] ||
        loadedFetchedMap[thread.id] ||
        !api.getThread
      ) {
        return;
      }
      fetchingIds.current.add(thread.id);
      setFailedThreadIds((prev) => ({ ...prev, [thread.id]: false }));
      setFetchingThreadId(thread.id);
      void api
        .getThread(thread.id)
        .then((fetched) => {
          setLoadedFetchedMap((prev) => ({ ...prev, [thread.id]: fetched }));
        })
        .catch(() => {
          setFailedThreadIds((prev) => ({ ...prev, [thread.id]: true }));
        })
        .finally(() => {
          fetchingIds.current.delete(thread.id);
          setFetchingThreadId((curr) => (curr === thread.id ? null : curr));
        });
    },
    [selectedFetchedThread, fetchedThreadsById, loadedFetchedMap, failedThreadIds, api],
  );

  useEffect(() => {
    if (selectedThread) {
      loadThreadDetails(selectedThread);
    }
  }, [selectedThread, loadThreadDetails]);

  const runOptimisticOp = useCallback(
    (thread: Thread, kind: OpKind, payload?: Record<string, unknown> | null, requestedId?: string) => {
      const localId = requestedId ?? triageId();
      triageChannelRef.current?.postMessage({ type: "started", id: localId } satisfies TriageMessage);

      if (kind === "archive") animateArchive(thread.id);
      const entry: UndoEntry = { localId, opId: null, threadId: thread.id, accountId: thread.account_id, kind, previousThread: thread, label: formatOpToastLabel(kind, thread), payload };
      undoEntriesRef.current = [entry, ...undoEntriesRef.current].slice(0, 25);
      dispatch({
        type: "OPTIMISTIC_OP",
        localId,
        threadId: thread.id,
        thread,
        kind,
        payload,
        categories: resolvedCategories,
      });

      operations.enqueue(localId, {
        account_id: thread.account_id,
        thread_id: thread.id,
        kind,
        payload_json: payload ?? null,
      }, () => {
        undoEntriesRef.current = undoEntriesRef.current.filter((item) => item.localId !== localId);
        triageChannelRef.current?.postMessage({ type: "error", id: localId } satisfies TriageMessage);
        dispatch({ type: "REVERT_LOCAL_OP", localId, errorMessage: `Failed to ${kind.replace("_", " ")} thread` });
      }, () => {
        dispatch({ type: "TRIAGE_SETTLED", localId, phase: "enqueue" });
        triageChannelRef.current?.postMessage({ type: "settled", id: localId, threadId: thread.id } satisfies TriageMessage);
      });
    },
    [operations, resolvedCategories],
  );

  const handleArchive = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, "archive");
    },
    [runOptimisticOp],
  );

  const handleToggleStar = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, thread.is_starred ? "unstar" : "star");
    },
    [runOptimisticOp],
  );

  const handleToggleUnread = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, thread.is_unread ? "mark_read" : "mark_unread");
    },
    [runOptimisticOp],
  );

  const handleUndo = useCallback((id?: string) => {
    const index = id ? undoEntriesRef.current.findIndex((entry) => entry.localId === id) : 0;
    if (index < 0) return;
    const [top] = undoEntriesRef.current.splice(index, 1);
    if (!top) return;
    triageChannelRef.current?.postMessage({ type: "removed", id: top.localId } satisfies TriageMessage);
    dispatch({ type: "APPLY_UNDO", localId: top.localId });
    if (top.kind === "archive") animateUndo(top.threadId);
    void operations.undo(top.localId).then((result) => {
      if (result !== "failed") {
        dispatch({ type: "TRIAGE_SETTLED", localId: top.localId, phase: "undo" });
        triageChannelRef.current?.postMessage({ type: "settled", id: top.localId, threadId: top.threadId } satisfies TriageMessage);
        return;
      }
      undoEntriesRef.current = [top, ...undoEntriesRef.current].slice(0, 25);
      triageChannelRef.current?.postMessage({ type: "retry", id: top.localId } satisfies TriageMessage);
      dispatch({ type: "UNDO_FAILED", entry: top });
    });
  }, [operations]);

  useEffect(() => {
    if (!enableWindowTriage) return;
    let active = true;
    let pending = Promise.resolve();
    const channel = openTriageChannel((message) => {
      // Serialize remote requests so an immediate undo waits for thread lookup,
      // but never for the backend enqueue itself.
      if (message.type === "history-request") {
        channel?.postMessage({ type: "history", latest: undoEntriesRef.current[0]?.localId ?? null } satisfies TriageMessage);
      } else if (message.type === "triage") {
        pending = pending.then(async () => {
          try {
            const fetched = await api.getThread?.(message.threadId);
            if (!active) return;
            if (!fetched) throw new Error("Thread unavailable");
            runOptimisticOp(fetched.thread, message.kind, null, message.id);
          } catch {
            channel?.postMessage({ type: "error", id: message.id } satisfies TriageMessage);
          }
        });
      } else if (message.type === "undo") {
        pending = pending.then(() => { if (active) handleUndo(message.id); });
      }
    });
    triageChannelRef.current = channel;
    channel?.postMessage({ type: "history", latest: undoEntriesRef.current[0]?.localId ?? null } satisfies TriageMessage);
    return () => { active = false; channel?.close(); if (triageChannelRef.current === channel) triageChannelRef.current = null; };
  }, [api, handleUndo, runOptimisticOp, enableWindowTriage]);

  const handleSelectThread = useCallback(
    (thread: Thread) => {
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      if (narrow) {
        setReading(true);
        requestAnimationFrame(() => readerRef.current?.focus());
      }
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails, narrow, setReading],
  );

  const handleOpenSelectedThread = useCallback(
    (thread: Thread) => {
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      if (narrow) {
        setReading(true);
        requestAnimationFrame(() => readerRef.current?.focus());
      }
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails, narrow, setReading],
  );

  const handleMoveSelection = useCallback(
    (delta: 1 | -1) => {
      // Keep the next keyboard target stable while J/K repeats.
      if (navigationTimer.current !== null) window.clearTimeout(navigationTimer.current);
      navigationTimer.current = window.setTimeout(() => {
        navigationTimer.current = null;
        queuedSnapshot.current?.();
        queuedSnapshot.current = null;
      }, 140);
      dispatch({
        type: "MOVE_SELECTION",
        delta,
        categories: resolvedCategories,
      });
    },
    [resolvedCategories],
  );

  const handleSwitchCategory = useCallback(
    (categoryId: string) => {
      dispatch({
        type: "SET_CATEGORY",
        categoryId,
        categories: resolvedCategories,
      });
    },
    [resolvedCategories],
  );

  const handleSwitchAccount = useCallback(
    (accountId: string) => {
      dispatch({
        type: "SET_ACCOUNT",
        accountId,
        categories: resolvedCategories,
      });
    },
    [resolvedCategories],
  );

  const [popoutError, setPopoutError] = useState(false);
  const [drafts, setDrafts] = useState<Awaited<ReturnType<typeof savedComposeDrafts>>>([]);
  useEffect(() => {
    if (!nativeWindow || !enableTauriEvents || !state.paletteOpen) return;
    let active = true;
    void savedComposeDrafts(accounts.map((account) => account.id))
      .then((rows) => { if (active) setDrafts(rows); })
      .catch(() => { if (active) setDrafts([]); });
    return () => { active = false; };
  }, [nativeWindow, enableTauriEvents, state.paletteOpen, accounts]);

  const handlePopout = useCallback((thread: Thread) => {
    void openPopout({ kind: "thread", id: thread.id }).catch(() => setPopoutError(true));
  }, []);
  useEffect(() => {
    if (!nativeWindow || !enableTauriEvents || !shortcutsEnabled || state.paletteOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey &&
          ["r", "c"].includes(event.key.toLowerCase()) &&
          !(event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]"))) {
        event.preventDefault();
        if (event.repeat) return;
        if (event.key.toLowerCase() === "r") {
          if (selectedThread) void openPopout({ kind: "reply", id: selectedThread.id, accountId: selectedThread.account_id })
            .catch(() => setPopoutError(true));
        } else {
          const accountId = state.accountId === ALL_ACCOUNT_ID ? accounts[0]?.id : state.accountId;
          if (accountId) void openPopout({ kind: "compose", id: newComposeId(accountId), accountId })
            .catch(() => setPopoutError(true));
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        if (event.repeat) return;
        const accountId = state.accountId === ALL_ACCOUNT_ID ? accounts[0]?.id : state.accountId;
        if (event.shiftKey && accountId) {
          void openPopout({ kind: "compose", id: newComposeId(accountId), accountId })
            .catch(() => setPopoutError(true));
        } else onCompose?.(accountId ?? null);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "o" && selectedThread && !(event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]"))) {
        event.preventDefault(); handlePopout(selectedThread);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [nativeWindow, enableTauriEvents, shortcutsEnabled, state.paletteOpen, selectedThread, handlePopout, accounts, state.accountId, onCompose]);

  const handleReply = useCallback(
    (thread: Thread) => {
      onReply?.(thread);
    },
    [onReply],
  );

  const handleCompose = useCallback(() => {
    onCompose?.(state.accountId === ALL_ACCOUNT_ID ? null : state.accountId);
  }, [onCompose, state.accountId]);

  const handleOpenSettings = useCallback(() => {
    onOpenSettings?.();
  }, [onOpenSettings]);

  const handleToggleTheme = useCallback(() => {
    if (onThemeChange) onThemeChange(initialTheme === "dark" ? "light" : "dark");
    else dispatch({ type: "TOGGLE_THEME" });
  }, [initialTheme, onThemeChange]);

  const handleSyncNow = useCallback(() => {
    onSyncNow?.(state.accountId);
  }, [onSyncNow, state.accountId]);

  useInboxShortcuts({
    enabled: shortcutsEnabled && !searchOpen,
    paletteOpen: state.paletteOpen,
    categories: resolvedCategories,
    accounts,
    selectedThread,
    onMoveSelection: handleMoveSelection,
    onOpenThread: handleOpenSelectedThread,
    onArchive: handleArchive,
    onUndo: handleUndo,
    onReply: handleReply,
    onCompose: handleCompose,
    onToggleStar: handleToggleStar,
    onToggleUnread: handleToggleUnread,
    onSwitchCategory: handleSwitchCategory,
    onSwitchAccount: handleSwitchAccount,
    onTogglePalette: () =>
      dispatch({ type: "SET_PALETTE_OPEN", open: !state.paletteOpen }),
    onClosePalette: () => dispatch({ type: "SET_PALETTE_OPEN", open: false }),
    onOpenSettings: handleOpenSettings,
    onToggleTheme: handleToggleTheme,
    onSyncNow: handleSyncNow,
    onEscape: () => {
      if (narrow && reading && !state.paletteOpen) {
        setReading(false);
        requestAnimationFrame(() => listRef.current?.focus());
      }
    },
  });

  const paletteItems = useMemo(() => {
    const builtIn = buildCommandPaletteItems({
      selectedThread,
      categories: resolvedCategories,
      accounts,
      canUndo: state.undoStack.length > 0,
      onArchive: handleArchive,
      onReply: handleReply,
      onCompose: handleCompose,
      onToggleStar: handleToggleStar,
      onToggleUnread: handleToggleUnread,
      onUndo: handleUndo,
      onSwitchCategory: handleSwitchCategory,
      onSwitchAccount: handleSwitchAccount,
      onOpenSettings: handleOpenSettings,
      onToggleTheme: handleToggleTheme,
      onSyncNow: handleSyncNow,
    });
    const windows: CommandPaletteActionExtra[] = [];
    if (nativeWindow && enableTauriEvents) {
      const accountId = state.accountId === ALL_ACCOUNT_ID ? accounts[0]?.id : state.accountId;
      windows.push({
        id: "popout-thread", label: "Open in New Window", group: "Navigation", hint: "⌘⇧O",
        disabled: !selectedThread, run: () => { if (selectedThread) handlePopout(selectedThread); },
      }, {
        id: "popout-compose", label: "New Message in New Window", group: "App", hint: "⌘⇧N",
        disabled: !accountId, run: () => {
          if (accountId) void openPopout({ kind: "compose", id: newComposeId(accountId), accountId })
            .catch(() => setPopoutError(true));
        },
      });
      for (const draft of drafts) {
        const email = accounts.find((item) => item.id === draft.accountId)?.email;
        if (!email) continue;
        windows.push({
          id: "draft-" + draft.id, group: "App", label: `Resume draft · ${draft.subject} · ${email}`,
          run: () => { void openPopout({ kind: "compose", id: draft.id, accountId: draft.accountId })
            .catch(() => setPopoutError(true)); },
        });
      }
    }
    return [...builtIn, ...windows, ...extraPaletteItems];
  }, [
    drafts,
    state.accountId,
    selectedThread,
    resolvedCategories,
    accounts,
    state.undoStack.length,
    handleArchive,
    handleReply,
    handleCompose,
    handleToggleStar,
    handleToggleUnread,
    handleUndo,
    handleSwitchCategory,
    handleSwitchAccount,
    handleOpenSettings,
    handleToggleTheme,
    handleSyncNow,
    extraPaletteItems,
    nativeWindow,
    handlePopout,
    enableTauriEvents,
  ]);

  const activeAccount = accounts.find((a) => a.id === state.accountId) ?? null;
  const activeAccountTitle = activeAccount
    ? activeAccount.display_name ?? activeAccount.email
    : "All Accounts";

  const activeCategory =
    resolvedCategories.find((c) => c.id === state.categoryId) ?? null;
  const activeCategoryName =
    state.categoryId === ALL_CATEGORY_ID
      ? "Inbox"
      : activeCategory?.name ?? "Inbox";

  const activeFetchedThread: FetchedThread | null = useMemo(() => {
    if (!selectedThread) return null;
    if (selectedFetchedThread?.thread.id === selectedThread.id) {
      return {
        ...selectedFetchedThread,
        thread: selectedThread,
      };
    }
    const fromProp = fetchedThreadsById?.[selectedThread.id];
    if (fromProp) {
      return { ...fromProp, thread: selectedThread };
    }
    const fromLoaded = loadedFetchedMap[selectedThread.id];
    if (fromLoaded) {
      return { ...fromLoaded, thread: selectedThread };
    }
    return synthesizeFetchedThread(selectedThread);
  }, [
    selectedThread,
    selectedFetchedThread,
    fetchedThreadsById,
    loadedFetchedMap,
  ]);

  const selectedThreadAccount = selectedThread
    ? accounts.find((a) => a.id === selectedThread.account_id) ?? null
    : null;

  const selectedThreadCategory = selectedThread?.category_id
    ? resolvedCategories.find(
        (c) =>
          c.id === selectedThread.category_id ||
          c.slug === selectedThread.category_id,
      ) ?? null
    : null;

  return (
    <div className="app-shell" data-theme={onThemeChange ? initialTheme : state.theme} data-palette={colorPalette}
      data-sidebar={sidebar} data-list-hidden={layout.listHidden || undefined} data-narrow={narrow || undefined} data-reading={reading || undefined}
      style={{ "--sidebar-width": `${layout.sidebarWidth}px`, "--list-width": `${layout.listWidth}px` } as React.CSSProperties}>
      {/* Left Translucent macOS Sidebar — strictly Accounts, Split Inbox, Shortcuts, and single Settings button */}
      <aside id="inbox-sidebar" className="sidebar" aria-label="Inbox Navigation" inert={sidebar === "hidden"}>
        <div className="titlebar" data-tauri-drag-region>
          <div className="brand-tag">
            <HearthEmblem />
            <span>Hearth Mail</span>
          </div>
        </div>

        <div className="sidebar-top-actions">
          <button
            type="button"
            className="btn-compose"
            onClick={handleCompose}
            title="Compose (C)"
          >
            <Icon name="mail" /><span>Compose</span>
            <KeyboardHint>C</KeyboardHint>
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={handleToggleTheme}
            title="Toggle Light / Dark Theme (L)"
            aria-label="Toggle theme"
          >
            <Icon name="sun" />
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="nav-label">Inbox</div>
          <button
            type="button"
            className={`nav-item ${
              state.categoryId === ALL_CATEGORY_ID ? "active" : ""
            }`}
            onClick={() => handleSwitchCategory(ALL_CATEGORY_ID)}
          >
            <span className="nav-item-left">
              <Icon name="inbox" />
              <span className="truncate">Inbox</span>
            </span>
            <span className="count-pill tabular">
              {categoryCounts[ALL_CATEGORY_ID] || ""}
            </span>
          </button>

          <div className="nav-label">Accounts</div>
          <button
            type="button"
            className={`nav-item ${
              state.accountId === ALL_ACCOUNT_ID ? "active" : ""
            }`}
            onClick={() => handleSwitchAccount(ALL_ACCOUNT_ID)}
            title="All Accounts (⌃0)"
          >
            <span className="nav-item-left">
              <span
                className="acct-monogram unified"
                aria-hidden="true"
              >
                <Icon name="sparkle" />
              </span>
              <span className="truncate">All Accounts</span>
            </span>
            <span className="nav-item-right">
              <KeyboardHint subtle>⌃0</KeyboardHint>
              <span className="count-pill tabular">
                {accountUnread.totalUnread || ""}
              </span>
            </span>
          </button>

          {accounts.map((account, idx) => {
            const color = getAccountColor(account, idx);
            const active = state.accountId === account.id;
            const unread = accountUnread.byAccount[account.id] ?? 0;
            const label = account.display_name ?? account.email;
            const shortcut = idx < 9 ? `⌃${idx + 1}` : null;

            return (
              <button
                key={account.id}
                type="button"
                className={`nav-item ${active ? "active" : ""}`}
                onClick={() => handleSwitchAccount(account.id)}
                title={`${label} (${account.email})${shortcut ? ` · ${shortcut}` : ""}`}
              >
                <span className="nav-item-left">
                  <span
                    className="acct-monogram"
                    style={{
                      color,
                      borderColor: `${color}55`,
                      background: `${color}1f`,
                      boxShadow: `0 0 8px ${color}26`,
                    }}
                    aria-hidden="true"
                  >
                    {getAccountMonogram(account)}
                  </span>
                  <span className="truncate">{label}</span>
                </span>
                <span className="nav-item-right">
                  {shortcut && <KeyboardHint subtle>{shortcut}</KeyboardHint>}
                  <span className="count-pill tabular">{unread || ""}</span>
                </span>
              </button>
            );
          })}

          <div className="nav-label">Shortcuts</div>
          <div className="shortcuts-legend">
            <span>Navigate</span>
            <span>
              <KeyboardHint>J</KeyboardHint> <KeyboardHint>K</KeyboardHint>
            </span>
            <span>Archive / Undo</span>
            <span>
              <KeyboardHint>E</KeyboardHint> <KeyboardHint>Z</KeyboardHint>
            </span>
            <span>Reply / Compose</span>
            <span>
              <KeyboardHint>R</KeyboardHint> <KeyboardHint>C</KeyboardHint>
            </span>
            <span>Split Jump</span>
            <span>
              <KeyboardHint>1</KeyboardHint>–<KeyboardHint>5</KeyboardHint>
            </span>
            <span>Switch Account</span>
            <span>
              <KeyboardHint>⌃0</KeyboardHint>–<KeyboardHint>⌃9</KeyboardHint>
            </span>
            <span>Command Palette</span>
            <span>
              <KeyboardHint>⌘K</KeyboardHint>
            </span>
            <span>Sync Now</span>
            <span>
              <KeyboardHint>⌘R</KeyboardHint>
            </span>
            <span>Settings</span>
            <span>
              <KeyboardHint>⌘,</KeyboardHint>
            </span>
          </div>
        </div>

        <div className="sidebar-footer">
          <button
            type="button"
            className="settings-launch-btn"
            onClick={handleOpenSettings}
            title="Open Settings (⌘,)"
          >
            <span className="nav-item-left">
              <Icon name="settings" />
              <span>Settings</span>
            </span>
            <KeyboardHint>⌘,</KeyboardHint>
          </button>
        </div>
      </aside>

      {sidebar === "expanded" && <PaneDivider label="Resize sidebar" controls="inbox-sidebar" value={layout.sidebarWidth} min={180} max={320} reset={224} onChange={(sidebarWidth) => setLayout((prev) => ({ ...prev, sidebarWidth }))} />}
      {/* Main 2-Pane Triage & Reader Area */}
      <main className="main-area">
        <section id="inbox-list" ref={listRef} tabIndex={-1} className="list-pane" aria-label="Split Inbox" hidden={narrow && (reading || layout.listHidden)} inert={layout.listHidden}>
          <div className="list-topbar" data-tauri-drag-region>
            <div className="list-title-group">
              <button type="button" className="pane-control" title="Change sidebar layout" aria-label="Change sidebar layout"
                onKeyDown={(event) => event.stopPropagation()}
                onClick={() => setLayout((prev) => ({ ...prev, sidebar: sidebar === "expanded" ? "rail" : sidebar === "rail" ? "hidden" : "expanded" }))}>☰</button>
              {sidebar === "hidden" && <select aria-label="Account" value={state.accountId} onChange={(event) => handleSwitchAccount(event.target.value)}>
                <option value={ALL_ACCOUNT_ID}>All Accounts</option>{accounts.map((account) => <option key={account.id} value={account.id}>{account.display_name ?? account.email}</option>)}
              </select>}
              <span className="list-title">{activeAccountTitle}</span>
              <span className="badge badge-neutral tabular">
                {visibleThreads.length} loaded thread
                {visibleThreads.length === 1 ? "" : "s"}
                {hasOlderThreads ? " · more available" : ""}
              </span>
            </div>
            <div className="list-topbar-actions">
              <button type="button" className="pane-control" onClick={() => setSearchOpen(true)}>Search mail</button>
              {!narrow && <button type="button" className="pane-control" aria-label="Hide thread list" title="Hide thread list" onKeyDown={(event) => event.stopPropagation()} onClick={() => { setLayout((prev) => ({ ...prev, listHidden: true })); requestAnimationFrame(() => readerRef.current?.focus()); }}>◧</button>}
              <button
                type="button"
                className={`sync-btn ${isSyncing ? "is-syncing" : ""}`}
                onClick={handleSyncNow}
                aria-label="Sync now"
                title={
                  lastSyncedAt
                    ? `Last synced ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} · Sync now (⌘R)`
                    : "Sync now (⌘R)"
                }
              >
                <Icon name="sync" />
              </button>
              <button
                type="button"
                className="cmd-trigger"
                onClick={() => dispatch({ type: "SET_PALETTE_OPEN", open: true })}
                title="Open Command Palette (⌘K)"
              >
                <span>Command</span>
                <KeyboardHint>⌘K</KeyboardHint>
              </button>
            </div>
          </div>

          {(isSyncing || dataIncomplete || Object.values(syncFailures).some(Boolean) || accounts.length > 0) && (
            <div className="sync-feedback" role="status">
              {isSyncing && <div className="sync-progress-line" aria-hidden="true" />}
              {isSyncing && Object.entries(syncProgress).map(([id, progress]) => <span key={id}>
                {accounts.find((account) => account.id === id)?.display_name ?? accounts.find((account) => account.id === id)?.email ?? id}: {progress.phase} · {progress.processed}{progress.total != null ? ` / ${progress.total}` : ""}
              </span>)}
              {isSyncing && Object.keys(syncProgress).length === 0 && <span>Syncing…</span>}
              {dataIncomplete && <span>Some inbox data could not be loaded. <button type="button" onClick={handleSyncNow}>Retry</button></span>}
              {accounts.filter((account) => state.accountId === ALL_ACCOUNT_ID || state.accountId === account.id).map((account) => <span key={account.id}>
                {account.display_name ?? account.email}: {syncFailures[account.id] ? "Sync failed · showing cached mail" : account.last_sync_at ? `Last synced ${new Date(account.last_sync_at).toLocaleString()}` : "Not synced yet"}
              </span>)}
            </div>
          )}

          <div className="category-navigation">
            <SplitTabIndicator activeId={state.categoryId}>
              <button type="button" role="tab" ref={state.categoryId === ALL_CATEGORY_ID ? activeCategoryTabRef : undefined}
                aria-selected={state.categoryId === ALL_CATEGORY_ID}
                className={`split-tab ${state.categoryId === ALL_CATEGORY_ID ? "active" : ""}`}
                onClick={() => handleSwitchCategory(ALL_CATEGORY_ID)}>
                <span className="tab-num">0</span><span>All</span>
                <SplitCount count={categoryCounts[ALL_CATEGORY_ID] ?? 0} />
              </button>
              {resolvedCategories.map((cat, idx) => {
                const count = categoryCounts[cat.id] ?? 0;
                const active = state.categoryId === cat.id;
                return <button key={cat.id} type="button" role="tab" ref={active ? activeCategoryTabRef : undefined}
                  aria-selected={active} className={`split-tab ${active ? "active" : ""}`}
                  onClick={() => handleSwitchCategory(cat.id)}>
                  {idx < 9 && <span className="tab-num">{idx + 1}</span>}
                  <span>{cat.name}</span><SplitCount count={count} />
                </button>;
              })}
            </SplitTabIndicator>
            <details className="category-more">
              <summary aria-label="More categories">More ▾</summary>
              <div className="category-more-menu">
                {[{ id: ALL_CATEGORY_ID, name: "All" }, ...resolvedCategories].map((cat) => (
                  <button key={cat.id} type="button" onClick={(event) => {
                    handleSwitchCategory(cat.id);
                    event.currentTarget.closest("details")?.removeAttribute("open");
                  }}>{cat.name}{categoryCounts[cat.id] ? ` (${categoryCounts[cat.id]})` : ""}</button>
                ))}
              </div>
            </details>
            {isLoadingList && <span className="category-loading" role="status">Loading conversations…</span>}
            {hasOlderThreads && <span className="category-loading">Counts show loaded mail</span>}
          </div>

          {popoutError && <div role="alert">Could not open a new window. <button type="button" onClick={() => setPopoutError(false)}>Dismiss</button></div>}
          {searchOpen && <MailSearch onPopout={nativeWindow && enableTauriEvents ? handlePopout : undefined} accounts={accounts} threads={threads} fetched={fetchedThreadsById} search={searchThreads} incomplete={dataIncomplete || syncIncomplete || isSyncing || Object.values(syncFailures).some(Boolean)} selectedId={searchSelection?.id ?? null} onSelect={(thread) => { setSearchSelection(thread); if (narrow) { setReading(true); requestAnimationFrame(() => readerRef.current?.focus()); } onOpenThread?.(thread); loadThreadDetails(thread); }} onClose={() => { setSearchOpen(false); setSearchSelection(null); }} />}
          <div hidden={searchOpen} style={{ display: searchOpen ? "none" : "contents" }}>
          {(dataIncomplete || syncIncomplete || Object.values(syncFailures).some(Boolean)) && visibleThreads.length === 0 && !isLoadingList ? (
            <div className="empty-state" role="status">Inbox data is incomplete. Retry sync to check for mail.</div>
          ) : isSyncing && visibleThreads.length === 0 && !isLoadingList ? (
            <div className="empty-state" role="status">Syncing conversations…</div>
          ) : <VirtualizedThreadList
            threads={visibleThreads}
            arrivals={arrivals}
            canUndo={state.undoStack.length > 0}
            hasOlderThreads={hasOlderThreads}
            inboxEmpty={!isSyncing && !hasOlderThreads && !dataIncomplete && !syncIncomplete && !Object.values(syncFailures).some(Boolean) &&
              !state.threads.some((t) => !t.is_archived && !t.is_trashed &&
                (state.accountId === ALL_ACCOUNT_ID || t.account_id === state.accountId))}
            categories={resolvedCategories}
            accounts={accounts}
            selectedThreadId={selectedThread?.id ?? null}
            activeCategoryName={activeCategoryName}
            showAccountChips={
              state.accountId === ALL_ACCOUNT_ID && accounts.length > 0
            }
            dense={dense}
            isLoading={isLoadingList}
            onSelectThread={handleSelectThread}
            onPopoutThread={nativeWindow && enableTauriEvents ? handlePopout : undefined}
            onArchiveThread={handleArchive}
            onToggleStarThread={handleToggleStar}
          />}
          {hasOlderThreads && <button type="button" disabled={loadingOlderThreads} onClick={onLoadOlderThreads}>{loadingOlderThreads ? "Loading older mail…" : olderThreadsError ? "Retry loading older mail" : "Load older mail"}</button>}
          </div>
        </section>

        {!narrow && !layout.listHidden && <PaneDivider label="Resize thread list" controls="inbox-list" value={Math.min(layout.listWidth, listMax)} min={260} max={listMax} reset={Math.min(410, listMax)} onChange={(listWidth) => setLayout((prev) => ({ ...prev, listWidth }))} />}
        <div ref={readerRef} className="reader-wrapper" tabIndex={-1} hidden={narrow && !reading && !layout.listHidden}>
          {(layout.listHidden || (narrow && reading)) && <div className="reader-layout-controls" data-tauri-drag-region>
            <button type="button" className="pane-control" onKeyDown={(event) => event.stopPropagation()} onClick={() => { setLayout((prev) => ({ ...prev, listHidden: false })); setReading(false); requestAnimationFrame(() => listRef.current?.focus()); }}>
              {narrow ? "← Inbox" : "Show thread list"}
            </button>
            {sidebar === "hidden" && <button type="button" className="pane-control" onKeyDown={(event) => event.stopPropagation()} onClick={() => setLayout((prev) => ({ ...prev, sidebar: "expanded" }))}>Show sidebar</button>}
          </div>}
        {!searchOpen && selectedThread && !visibleThreads.includes(selectedThread) && (
          <div className="classification-move" role="status">
            Conversation moved.
            <button type="button" className="btn-triage"
              onClick={() => handleSwitchCategory(selectedThreadCategory?.id ?? OTHER_CATEGORY_ID)}>
              Show in {selectedThreadCategory?.name ?? "Other"}
            </button>
          </div>
        )}
        <ThreadView
          thread={activeFetchedThread}
          account={selectedThreadAccount}
          category={selectedThreadCategory}
          isPreview={Boolean(selectedThread && !selectedFetchedThread && !fetchedThreadsById?.[selectedThread.id] && !loadedFetchedMap[selectedThread.id])}
          onRetry={selectedThread && api.getThread ? () => loadThreadDetails(selectedThread, true) : undefined}
          isLoading={
            isLoadingThread ||
            (Boolean(selectedThread) && fetchingThreadId === selectedThread?.id) ||
            Boolean(selectedThread && api.getThread && !failedThreadIds[selectedThread.id] && !selectedFetchedThread && !fetchedThreadsById?.[selectedThread.id] && !loadedFetchedMap[selectedThread.id])
          }
          onArchive={handleArchive}
          onReply={handleReply}
          onToggleStar={handleToggleStar}
          onToggleUnread={handleToggleUnread}
          renderReplySlot={renderReplySlot}
        />
        </div>
      </main>

      <CommandPalette
        open={state.paletteOpen}
        items={paletteItems}
        onClose={() => dispatch({ type: "SET_PALETTE_OPEN", open: false })}
      />

      <UndoToast
        toast={state.toast}
        onUndo={() => handleUndo(state.toast?.canUndo ? state.toast.localId : undefined)}
        onDismiss={() => dispatch({ type: "DISMISS_TOAST" })}
      />
    </div>
  );
}
