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
  computeAccountUnreadCounts,
  computeCategoryCounts,
  createInitialInboxState,
  defaultInboxApi,
  filterInboxThreads,
  inboxReducer,
  resolveCategories,
  type InboxApiAdapter,
  type InboxTheme,
} from "./inboxState";
import { UndoToast } from "./UndoToast";
import { useInboxShortcuts } from "./useInboxShortcuts";
import { getAccountColor, VirtualizedThreadList } from "./VirtualizedThreadList";
import { ThreadView, type ReplySlotContext } from "../thread";
import "./inbox.css";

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
  dense?: boolean;
  isLoadingList?: boolean;
  isLoadingThread?: boolean;
  isSyncing?: boolean;
  lastSyncedAt?: string | null;
  shortcutsEnabled?: boolean;
  enableTauriEvents?: boolean;
  api?: InboxApiAdapter;
  extraPaletteItems?: CommandPaletteActionExtra[];
  onOpenSettings?: () => void;
  onCompose?: () => void;
  onReply?: (thread: Thread) => void;
  onOpenThread?: (thread: Thread) => void;
  onThemeChange?: (theme: InboxTheme) => void;
  onSyncNow?: (accountId: string) => void;
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
}

function HearthEmblem() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="hearth-emblem"
    >
      <defs>
        <linearGradient id="hearth-wing-left" x1="3" y1="7" x2="12" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#64748b" />
          <stop offset="100%" stopColor="#1e2432" />
        </linearGradient>
        <linearGradient id="hearth-wing-right" x1="21" y1="7" x2="12" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#475569" />
          <stop offset="100%" stopColor="#151922" />
        </linearGradient>
        <linearGradient id="hearth-origami-flame" x1="12" y1="2.5" x2="12" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#fb923c" />
          <stop offset="55%" stopColor="#f59e0b" />
          <stop offset="100%" stopColor="#ea580c" />
        </linearGradient>
      </defs>
      {/* Left origami obsidian wing */}
      <path
        d="M3.2 8.2 12 14.5 12 19.6 5.4 15.2Z"
        fill="url(#hearth-wing-left)"
        stroke="rgba(255,255,255,0.16)"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
      {/* Right origami obsidian wing */}
      <path
        d="M20.8 8.2 12 14.5 12 19.6 18.6 15.2Z"
        fill="url(#hearth-wing-right)"
        stroke="rgba(255,255,255,0.12)"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
      {/* Sculpted copper-amber Origami Flame ribbon */}
      <path
        d="M12.2 2.8c1.4 1.6 1.5 3.3 0 4.9-1.6 1.6-1.5 3.2.2 4.6 1.2 1 1.4 2.8-.1 4.6-.4.5-.8 1.2-.8 2.3-1.2-1.6-1.8-3.3-.6-5 .9-1.2.6-2.4-.7-3.4-1.5-1.2-1.6-3.1.1-4.8 1-1 1.7-2 1.9-3.2Z"
        fill="url(#hearth-origami-flame)"
      />
      <path
        d="M12.2 7.8c1.1 1 1.4 2.2.3 3.5"
        stroke="#fef3c7"
        strokeWidth="0.9"
        strokeLinecap="round"
        opacity="0.75"
      />
    </svg>
  );
}

function getAccountMonogram(account: Account): string {
  if (account.provider === "gmail") return "G";
  if (account.provider === "outlook") return "O";
  const label = account.display_name?.trim() || account.email;
  return label.slice(0, 1).toUpperCase();
}

function synthesizeFetchedThread(thread: Thread): FetchedThread {
  const fromAddr = thread.participants[0] ?? {
    name: "Unknown",
    email: "unknown@example.com",
  };
  return {
    thread,
    labels: [],
    messages: [
      {
        id: `summary-${thread.id}`,
        thread_id: thread.id,
        account_id: thread.account_id,
        provider_message_id: thread.provider_thread_id,
        from_addr: fromAddr,
        to_addrs: thread.participants.slice(1),
        cc_addrs: [],
        bcc_addrs: [],
        subject: thread.subject,
        snippet: thread.snippet,
        body_text: thread.snippet,
        body_html: null,
        sent_at: thread.last_message_at,
        is_unread: thread.is_unread,
        is_draft: false,
        has_attachments: false,
        headers_json: null,
        label_ids: thread.label_ids,
        created_at: thread.created_at,
      },
    ],
  };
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
  dense = false,
  isLoadingList = false,
  isLoadingThread = false,
  isSyncing = false,
  lastSyncedAt = null,
  shortcutsEnabled = true,
  enableTauriEvents = false,
  api = defaultInboxApi,
  extraPaletteItems = [],
  onOpenSettings,
  onCompose,
  onReply,
  onOpenThread,
  onThemeChange,
  onSyncNow,
  renderReplySlot,
}: SplitInboxViewProps) {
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
  const opSeqRef = useRef(0);

  // Sync incoming threads prop
  useEffect(() => {
    dispatch({
      type: "SET_THREADS",
      threads,
      categories: resolvedCategories,
    });
  }, [threads, resolvedCategories]);

  // Reflect theme onto <html> so Direction A CSS tokens apply document-wide
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = state.theme;
    }
    onThemeChange?.(state.theme);
  }, [state.theme, onThemeChange]);

  // Optional Tauri event subscriptions (disabled by default in pure/test mode)
  useEffect(() => {
    if (!enableTauriEvents) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void listenHearthEvent("hearth://thread-updated", (payload) => {
      if (!active) return;
      if (payload.category_id) {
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
    if (!state.selectedThreadId) return visibleThreads[0] ?? null;
    return (
      visibleThreads.find((t) => t.id === state.selectedThreadId) ??
      visibleThreads[0] ??
      null
    );
  }, [visibleThreads, state.selectedThreadId]);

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
    (thread: Thread) => {
      if (
        selectedFetchedThread?.thread.id === thread.id ||
        fetchedThreadsById?.[thread.id] ||
        loadedFetchedMap[thread.id] ||
        !api.getThread
      ) {
        return;
      }
      setFetchingThreadId(thread.id);
      void api
        .getThread(thread.id)
        .then((fetched) => {
          setLoadedFetchedMap((prev) => ({ ...prev, [thread.id]: fetched }));
        })
        .catch(() => {
          // Fallback gracefully to summary thread view
        })
        .finally(() => {
          setFetchingThreadId((curr) => (curr === thread.id ? null : curr));
        });
    },
    [selectedFetchedThread, fetchedThreadsById, loadedFetchedMap, api],
  );

  useEffect(() => {
    if (selectedThread) {
      loadThreadDetails(selectedThread);
    }
  }, [selectedThread, loadThreadDetails]);

  const runOptimisticOp = useCallback(
    (thread: Thread, kind: OpKind, payload?: Record<string, unknown> | null) => {
      opSeqRef.current += 1;
      const localId = `local-op-${opSeqRef.current}`;

      dispatch({
        type: "OPTIMISTIC_OP",
        localId,
        threadId: thread.id,
        kind,
        payload,
        categories: resolvedCategories,
      });

      void api
        .enqueueOp({
          account_id: thread.account_id,
          thread_id: thread.id,
          kind,
          payload_json: payload ?? null,
        })
        .then((op) => {
          dispatch({ type: "ATTACH_OP_ID", localId, opId: op.id });
        })
        .catch(() => {
          dispatch({
            type: "REVERT_LOCAL_OP",
            localId,
            errorMessage: `Failed to ${kind.replace("_", " ")} thread`,
          });
        });
    },
    [api, resolvedCategories],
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

  const handleUndo = useCallback(() => {
    const top = state.undoStack[0];
    if (!top) return;
    dispatch({ type: "APPLY_UNDO", localId: top.localId });
    if (top.opId) {
      void api.undoOp(top.opId).catch(() => {
        // Optimistic revert already applied locally
      });
    }
  }, [state.undoStack, api]);

  const handleSelectThread = useCallback(
    (thread: Thread) => {
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails],
  );

  const handleOpenSelectedThread = useCallback(
    (thread: Thread) => {
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails],
  );

  const handleMoveSelection = useCallback(
    (delta: 1 | -1) => {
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

  const handleReply = useCallback(
    (thread: Thread) => {
      onReply?.(thread);
    },
    [onReply],
  );

  const handleCompose = useCallback(() => {
    onCompose?.();
  }, [onCompose]);

  const handleOpenSettings = useCallback(() => {
    onOpenSettings?.();
  }, [onOpenSettings]);

  const handleToggleTheme = useCallback(() => {
    dispatch({ type: "TOGGLE_THEME" });
  }, []);

  const handleSyncNow = useCallback(() => {
    onSyncNow?.(state.accountId);
  }, [onSyncNow, state.accountId]);

  useInboxShortcuts({
    enabled: shortcutsEnabled,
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
    return [...builtIn, ...extraPaletteItems];
  }, [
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
  ]);

  const activeAccount = accounts.find((a) => a.id === state.accountId) ?? null;
  const activeAccountTitle = activeAccount
    ? activeAccount.display_name ?? activeAccount.email
    : "All Accounts";

  const activeCategory =
    resolvedCategories.find((c) => c.id === state.categoryId) ?? null;
  const activeCategoryName =
    state.categoryId === ALL_CATEGORY_ID
      ? "All Split Categories"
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
    <div className="app-shell" data-theme={state.theme}>
      {/* Left Translucent macOS Sidebar — strictly Accounts, Split Inbox, Shortcuts, and single Settings button */}
      <aside className="sidebar" aria-label="Inbox Navigation">
        <div className="titlebar">
          <div className="traffic-lights" aria-hidden="true">
            <span className="tl tl-close" />
            <span className="tl tl-min" />
            <span className="tl tl-max" />
          </div>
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
            <span>Compose</span>
            <span className="kbd">C</span>
          </button>
          <button
            type="button"
            className="btn-icon"
            onClick={handleToggleTheme}
            title="Toggle Light / Dark Theme (L)"
            aria-label="Toggle theme"
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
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
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M2.5 3.5h11l1 6.5v2.5a1 1 0 0 1-1 1h-11a1 1 0 0 1-1-1V10l1-6.5Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
                <path
                  d="M1.5 10h3.7l1 1.8h3.6l1-1.8h3.7"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
              </svg>
              <span className="truncate">All Split Categories</span>
            </span>
            <span className="count-pill tabular">
              {accountUnread.totalUnread || ""}
            </span>
          </button>

          <div className="nav-label">Split Inbox</div>
          {resolvedCategories.map((cat) => {
            const count = categoryCounts[cat.id] ?? 0;
            const active = state.categoryId === cat.id;
            return (
              <button
                key={cat.id}
                type="button"
                className={`nav-item ${active ? "active" : ""}`}
                onClick={() => handleSwitchCategory(cat.id)}
              >
                <span className="nav-item-left">
                  <span
                    className="dot-acct"
                    style={{ background: cat.color ?? "#6366f1" }}
                    aria-hidden="true"
                  />
                  <span className="truncate">{cat.name}</span>
                </span>
                <span className="count-pill tabular">{count || ""}</span>
              </button>
            );
          })}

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
                ✦
              </span>
              <span className="truncate">All Accounts</span>
            </span>
            <span className="nav-item-right">
              <span className="kbd kbd-subtle">⌃0</span>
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
                  {shortcut && <span className="kbd kbd-subtle">{shortcut}</span>}
                  <span className="count-pill tabular">{unread || ""}</span>
                </span>
              </button>
            );
          })}

          <div className="nav-label">Shortcuts</div>
          <div className="shortcuts-legend">
            <span>Navigate</span>
            <span>
              <span className="kbd">J</span> <span className="kbd">K</span>
            </span>
            <span>Archive / Undo</span>
            <span>
              <span className="kbd">E</span> <span className="kbd">Z</span>
            </span>
            <span>Reply / Compose</span>
            <span>
              <span className="kbd">R</span> <span className="kbd">C</span>
            </span>
            <span>Split Jump</span>
            <span>
              <span className="kbd">1</span>–<span className="kbd">5</span>
            </span>
            <span>Switch Account</span>
            <span>
              <span className="kbd">⌃0</span>–<span className="kbd">⌃9</span>
            </span>
            <span>Command Palette</span>
            <span>
              <span className="kbd">⌘K</span>
            </span>
            <span>Sync Now</span>
            <span>
              <span className="kbd">⌘R</span>
            </span>
            <span>Settings</span>
            <span>
              <span className="kbd">⌘,</span>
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
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M8 5.2a2.8 2.8 0 1 0 0 5.6 2.8 2.8 0 0 0 0-5.6Z"
                  stroke="currentColor"
                  strokeWidth="1.35"
                />
                <path
                  d="M13.5 8c0-.4-.04-.7-.1-1l1.2-.9-1.1-2-1.4.4a5.4 5.4 0 0 0-1.6-1l-.3-1.4H7.8l-.3 1.4a5.4 5.4 0 0 0-1.6 1l-1.4-.4-1.1 2 1.2.9c-.06.3-.1.6-.1 1s.04.7.1 1l-1.2.9 1.1 2 1.4-.4c.5.4 1 .7 1.6 1l.3 1.4h2.4l.3-1.4c.6-.3 1.1-.6 1.6-1l1.4.4 1.1-2-1.2-.9c.06-.3.1-.6.1-1Z"
                  stroke="currentColor"
                  strokeWidth="1.2"
                />
              </svg>
              <span>Settings</span>
            </span>
            <span className="kbd">⌘,</span>
          </button>
        </div>
      </aside>

      {/* Main 2-Pane Triage & Reader Area */}
      <main className="main-area">
        <section className="list-pane" aria-label="Split Inbox">
          <div className="list-topbar">
            <div className="list-title-group">
              <span className="list-title">{activeAccountTitle}</span>
              <span className="badge badge-neutral tabular">
                {visibleThreads.length} thread
                {visibleThreads.length === 1 ? "" : "s"}
              </span>
            </div>
            <div className="list-topbar-actions">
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
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <path
                    d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.75v2.4h-2.4"
                    stroke="currentColor"
                    strokeWidth="1.4"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className="cmd-trigger"
                onClick={() => dispatch({ type: "SET_PALETTE_OPEN", open: true })}
                title="Open Command Palette (⌘K)"
              >
                <span>Command</span>
                <span className="kbd">⌘K</span>
              </button>
            </div>
          </div>

          <div className="split-tabs" role="tablist" aria-label="Split Inbox Categories">
            {resolvedCategories.map((cat, idx) => {
              const count = categoryCounts[cat.id] ?? 0;
              const active = state.categoryId === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`split-tab ${active ? "active" : ""}`}
                  onClick={() => handleSwitchCategory(cat.id)}
                >
                  {idx < 5 && <span className="tab-num">{idx + 1}</span>}
                  <span>{cat.name}</span>
                  <span className="tab-cnt">{count}</span>
                </button>
              );
            })}
            <button
              type="button"
              role="tab"
              aria-selected={state.categoryId === ALL_CATEGORY_ID}
              className={`split-tab ${
                state.categoryId === ALL_CATEGORY_ID ? "active" : ""
              }`}
              onClick={() => handleSwitchCategory(ALL_CATEGORY_ID)}
            >
              <span className="tab-num">0</span>
              <span>All</span>
              <span className="tab-cnt">
                {categoryCounts[ALL_CATEGORY_ID] ?? 0}
              </span>
            </button>
          </div>

          <VirtualizedThreadList
            threads={visibleThreads}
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
            onArchiveThread={handleArchive}
            onToggleStarThread={handleToggleStar}
          />
        </section>

        <ThreadView
          thread={activeFetchedThread}
          account={selectedThreadAccount}
          category={selectedThreadCategory}
          isLoading={
            isLoadingThread ||
            (Boolean(selectedThread) && fetchingThreadId === selectedThread?.id)
          }
          onArchive={handleArchive}
          onReply={handleReply}
          onToggleStar={handleToggleStar}
          onToggleUnread={handleToggleUnread}
          renderReplySlot={renderReplySlot}
        />
      </main>

      <CommandPalette
        open={state.paletteOpen}
        items={paletteItems}
        onClose={() => dispatch({ type: "SET_PALETTE_OPEN", open: false })}
      />

      <UndoToast
        toast={state.toast}
        onUndo={handleUndo}
        onDismiss={() => dispatch({ type: "DISMISS_TOAST" })}
      />
    </div>
  );
}
