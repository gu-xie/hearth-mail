import {
  hearthApi,
  type AccountTabSource,
  type Calendar,
  type CalendarEvent,
  type CalendarRsvpStatus,
  type ClassifierProfileKind,
  type ColorPalette,
  type DarkEmailMode,
  type DarkEmailSenderPref,
  type DraftSyncState,
  type LayoutDensity,
  type ListThreadsRequest,
  type OpQueueItem,
  type OutboxItem,
  type PaneLayoutMode,
  type PrivacyBadge,
  type SenderBundlePref,
  type SmartRule,
  type Space,
  type TwoPaneAfterTriage,
} from "../../contracts";
import {
  DEFAULT_PANE_LAYOUT,
  DEFAULT_TWO_PANE_AFTER_TRIAGE,
  DEFAULT_TWO_PANE_EMAIL_ZOOM,
  clampTwoPaneEmailZoom,
  normalizeDarkEmailSenderKey,
} from "../settings/configUtils";
import type { SettingsTabId } from "../settings/SettingsPanel";
import {
  SYNC_RETRY_EXHAUSTED_MS,
  formatNeedsActionDescription,
  formatNeedsActionTitle,
  formatNeedsActionTooltip,
  getIssueFirstFailedAtMs,
  getSyncActionReason,
  normalizeSyncIssue,
  type AccountSyncIssue,
  type SyncFailureValue,
} from "./syncErrorUtils";
import type { ReplyMode } from "../compose/helpers";
import { MailSearch } from "./MailSearch";
import { MoveCategoryPicker } from "./MoveCategoryPicker";
import { SnoozePicker } from "./SnoozePicker";
import {
  SweepModal,
  type SweepModalTab,
  type SweepScopeContext,
} from "./SweepModal";
import { OutboxSection } from "./OutboxSection";
import { ShortcutsHud } from "./ShortcutsHud";
import { HearthEmblem } from "../shared/HearthEmblem";
import { KeyboardHint } from "../shared/KeyboardHint";
import { Icon } from "../shared/Icon";
import { WorkspaceModeSwitch } from "../shared/WorkspaceModeSwitch";
import {
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../shared/windowDrag";
import {
  WindowControls,
  isWindowsCustomChromeActive,
} from "../shared/WindowControls";
import {
  WINDOWS_CTRL_HOLD_DELAY_MS,
  formatAccountShortcut,
  formatCompactAccountShortcut,
  formatCompactShortcut,
  formatShortcut,
  formatUpdatesSubShortcut,
  isWindows,
} from "../shared/platform";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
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
  ALL_SPACE_ID,
  DEFAULT_SPLIT_CATEGORIES,
  computeCategoryCounts,
  computeSpaceUnreadCounts,
  computeUpdatesSubCategoryCounts,
  createInitialInboxState,
  defaultInboxApi,
  extractPrimarySenderEmail,
  filterInboxThreads,
  formatOpToastLabel,
  formatSentRecipientsLabel,
  getCategoryShortcutDigit,
  getNextSpaceId,
  getSpaceAccounts,
  isNeedsReplyCategory,
  isSentOnlyThread,
  isSentThread,
  isSpamCategory,
  archiveToggleKind,
  shouldMoveToInbox,
  isSpamThread,
  isThreadNeedsReply,
  isTopLevelTabRef,
  isUnclassifiedInboxThread,
  isUpdatesCategory,
  isUpdatesSubCategory,
  isUpdatesThread,
  matchesAccountScope,
  normalizeCategorySlug,
  type AccountFolder,
  type MoveRuleToastMeta,
  type UndoEntry,
  inboxReducer,
  resolveCategories,
  resolveScopedAccountIds,
  resolveSpaceForAccount,
  resolveThreadCategory,
  resolveThreadSubCategory,
  resolveThreadSubCategorySlug,
  resolveUpdatesSubCategories,
  resolveVisibleTopLevelCategories,
  type InboxApiAdapter,
  type InboxTheme,
} from "./inboxState";
import {
  DEFAULT_SENDER_BUNDLE_PREFS,
  buildNotificationListRows,
  type NotificationBundle,
} from "./notificationBundles";
import { mailArrivals } from "./mailArrivals";
import { UndoToast } from "./UndoToast";
import { TriageOperations } from "./triageOperations";
import { openTriageChannel, triageId, type TriageMessage } from "./triageChannel";
import {
  GLIDE_DURATION_NORMAL_MS,
  animateArchive,
  animateUndo,
  isTriageMotionActive,
  noteTriageBurst,
  prepareUndoShift,
  resetTriageBurst,
  type TriageInputSource,
} from "./triageMotion";
import { useInboxShortcuts } from "./useInboxShortcuts";
import {
  buildAccountColorMap,
  getAccountColor,
  VirtualizedThreadList,
} from "./VirtualizedThreadList";
import {
  extractVerificationCodeFromThread,
  ThreadView,
  type ReplySlotContext,
} from "../thread";
import { copyTextToClipboard } from "../shared/clipboard";
import {
  CalendarPeekRail,
  extractInviteFromMessages,
  type ExtractedThreadInvite,
} from "../calendar";
import {
  newComposeId,
  savedComposeDrafts,
  type DraftConflictChoice,
  type LocalDraftListEntry,
} from "../compose/localDraftStore";
import { DraftsView } from "./DraftsView";
import { openPopout } from "../popout/popout";
import { PaneDivider, usePaneLayout, useSidebarToggleShortcuts } from "./PaneLayout";
import "./inbox.css";
import "./syncFeedback.css";
import "./categoryNavigation.css";
import "./responsiveLayout.css";

export interface SplitInboxViewProps {
  categories: Category[];
  threads: Thread[];
  accounts?: Account[];
  /** Configured Spaces (account groupings). When empty, sidebar and shortcuts are unchanged. */
  spaces?: readonly Space[];
  /** Controlled active Space ID (`"all"` or `null` for All, or a Space ID). */
  activeSpaceId?: string | null;
  /** Called whenever the user switches Spaces (sidebar click, Ctrl+`, Cmd+K, or fallback). */
  onActiveSpaceChange?: (spaceId: string) => void;
  /**
   * Optional pre-fetched full thread map (or single active fetched thread)
   * for tests and controlled hosts.
   */
  fetchedThreadsById?: Record<string, FetchedThread>;
  selectedFetchedThread?: FetchedThread | null;
  initialAccountId?: string;
  initialFolder?: AccountFolder;
  initialCategoryId?: string;
  initialSubCategoryId?: string | null;
  initialTheme?: InboxTheme;
  /** Per-account tab source (`"gmail"` -> Tabs from Gmail, `"hearth"` -> Tabs by Hearth). */
  accountTabSources?: Record<string, AccountTabSource>;
  /** @deprecated Legacy palette prop kept optional for backwards compatibility; ignored. */
  colorPalette?: ColorPalette;
  dense?: boolean;
  density?: LayoutDensity;
  /** The workspace stays mounted behind Settings, Calendar and onboarding. */
  workspaceHidden?: boolean;
  isLoadingList?: boolean;
  isLoadingThread?: boolean;
  isSyncing?: boolean;
  lastSyncedAt?: string | null;
  dataIncomplete?: boolean;
  syncIncomplete?: boolean;
  syncFailures?: Record<string, SyncFailureValue>;
  syncProgress?: Record<string, { phase: string; processed: number; total?: number | null }>;
  unresolvedOps?: OpQueueItem[];
  reconnectingAccountId?: string | null;
  onReconnectAccount?: (account: Account) => void;
  onRetryFailedOps?: (accountId?: string, opIds?: string[]) => void;
  onUndoFailedOp?: (op: OpQueueItem) => void;
  shortcutsEnabled?: boolean;
  enableTauriEvents?: boolean;
  enableWindowTriage?: boolean;
  api?: InboxApiAdapter;
  extraPaletteItems?: CommandPaletteActionExtra[];
  onOpenSettings?: (tab?: SettingsTabId) => void;
  /** Optional persistent bottom-left update reminder rendered in the space above the Mail/Calendar switcher. */
  updateReminder?: ReactNode;
  /** Optional handler to switch into the integrated Calendar workspace. */
  onSwitchToCalendar?: (options?: { focusEventId?: string; startShareMode?: boolean }) => void;
  /** Local calendars & events for Calendar Peek rail and inline invite conflict detection. */
  calendars?: readonly Calendar[];
  calendarEvents?: readonly CalendarEvent[];
  /** Saves an explicitly confirmed RSVP for an inline .ics invite. */
  onConfirmInviteRsvp?: (
    thread: Thread,
    invite: ExtractedThreadInvite,
    rsvp: CalendarRsvpStatus,
  ) => Promise<void> | void;
  onCompose?: (accountId: string | null) => void;
  onReply?: (thread: Thread, mode?: ReplyMode) => void;
  onOpenThread?: (thread: Thread) => void;
  onSelectedThreadChange?: (thread: Thread | null) => void;
  onOpenThreadWindow?: (thread: Thread) => void;
  onThemeChange?: (theme: InboxTheme) => void;
  onSyncNow?: (accountId: string) => void;
  onResetZoom?: () => void;
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
  /** Optional moment-of-action AI classification privacy badge (static or resolved per active thread). */
  aiPrivacyBadge?: PrivacyBadge | null;
  resolveAiPrivacyBadge?: (thread: Thread) => PrivacyBadge | null;
  /** Whether remote images load automatically in non-spam threads (always false for spam). */
  loadRemoteImagesByDefault?: boolean;
  /** Dark-mode email body adaptation mode (`"always" | "needed" | "off"`). */
  darkEmailMode?: DarkEmailMode;
  /** Slightly dim images in darkened HTML emails. */
  darkEmailDimImages?: boolean;
  /** Per-sender dark-email preference map keyed by lowercase sender email. */
  darkEmailSenderPrefs?: Record<string, DarkEmailSenderPref>;
  /** Persist or clear a per-sender dark-email preference (`null` to forget). */
  onSetDarkEmailSenderPref?: (
    senderEmail: string,
    pref: DarkEmailSenderPref | null,
  ) => void;
  /** Called when the active folder or scoped account changes (e.g., entering Spam). */
  onFolderChange?: (folder: AccountFolder, accountId: string) => void;
  hasOlderThreads?: boolean;
  loadingOlderThreads?: boolean;
  olderThreadsError?: boolean;
  onLoadOlderThreads?: () => void;
  searchThreads?: (query: ListThreadsRequest) => Promise<Thread[]>;
  activeClassifierId?: string;
  activeClassifierKind?: ClassifierProfileKind;
  isClassifying?: boolean;
  classifyNotice?: string | null;
  classifyError?: string | null;
  autoClassifyEnabled?: boolean;
  onClassifyBacklog?: (options?: {
    accountId?: string | null;
    limit?: number;
    reclassifyAll?: boolean;
    threadIds?: string[];
  }) => void;
  onDismissClassifyNotice?: () => void;
  onOpenAiSettings?: () => void;
  senderBundlePrefs?: SenderBundlePref[];
  /** Optional preloaded Smart Rules (primarily for tests/demo; live mode loads via Tauri). */
  initialSmartRules?: SmartRule[];
  onSetSenderBundleEnabled?: (
    senderKey: string,
    enabled: boolean,
    displayName?: string | null,
  ) => Promise<SenderBundlePref | void> | void;
  onSenderRulesChanged?: () => void;
  /** External request to select and open a specific thread (e.g. clicking a macOS notification). */
  openThreadRequest?: {
    threadId: string;
    accountId?: string | null;
    seq: number;
  } | null;
  /** External request to open Drafts → Scheduled focused on a specific scheduled send (AC 104). */
  openScheduledRequest?: {
    queueId: string;
    accountId?: string | null;
    seq: number;
  } | null;
  /** Active send-queue items (queued, sending, failed, unknown) for Outbox badge & Sent view. */
  outboxItems?: OutboxItem[];
  busyOutboxIds?: ReadonlySet<string>;
  onUndoOutboxItem?: (item: OutboxItem) => void;
  onEditOutboxItem?: (item: OutboxItem) => void;
  onSendOutboxItemNow?: (item: OutboxItem) => void;
  onRetryOutboxItem?: (item: OutboxItem) => void;
  /** Scheduled sends (Send Later) shown under Drafts → Scheduled. */
  scheduledSends?: OutboxItem[];
  busyScheduledIds?: ReadonlySet<string>;
  helperActive?: boolean;
  onRescheduleScheduled?: (item: OutboxItem, newSendAtIso: string) => Promise<void> | void;
  onCancelScheduled?: (
    item: OutboxItem,
    options?: { openEditor?: boolean },
  ) => Promise<void> | void;
  onSendScheduledNow?: (item: OutboxItem) => Promise<void> | void;
  /** Local drafts count & entries for Drafts sidebar row and DraftsView. */
  draftsCount?: number;
  drafts?: LocalDraftListEntry[];
  draftPrivacyBadge?: PrivacyBadge | null;
  draftAiOffline?: boolean;
  onResumeDraft?: (entry: LocalDraftListEntry) => void;
  onDeleteDraft?: (entry: LocalDraftListEntry) => void;
  onResolveDraftConflict?: (
    entry: LocalDraftListEntry,
    choice: DraftConflictChoice,
  ) => void;
  onUndoDeleteDraft?: () => void;
  canUndoDeleteDraft?: boolean;
  /** Phase 4 Gmail draft sync state & actions for DraftsView. */
  draftSyncState?: DraftSyncState | null;
  draftSyncAuthErrors?: Record<string, string>;
  onDismissAccountDraftSyncNotice?: (accountId: string) => void;
  /** User-confirmed List-Unsubscribe execution handler (RFC 8058 POST, browser link, or compose mailto). */
  onUnsubscribeThread?: (
    thread: Thread,
    info: import("../../contracts").UnsubscribeInfo,
  ) => Promise<import("../../contracts").UnsubscribeResult | null | void> | void;
  /** Local-first AI thread summary generator (TL;DR, action items, quick replies). */
  onSummarizeThread?: (
    thread: Thread,
    forceRefresh: boolean,
  ) => Promise<import("../../contracts").ThreadSummaryResponse>;
  /** Opens Reply composer pre-filled with a review-only quick reply suggestion. */
  onUseQuickReply?: (
    thread: Thread,
    suggestion: import("../../contracts").QuickReplySuggestion,
  ) => void;
  /** Whether to render Windows custom window caption controls when active (default `true`). */
  showWindowControls?: boolean;
  /** Primary inbox pane layout (`three_pane` split or `two_pane` focus). */
  paneLayout?: PaneLayoutMode;
  /** Email reading zoom percentage applied in 2-panel focus layout (`100`–`150`). */
  twoPaneEmailZoom?: number;
  /** Behavior after archiving/snoozing/trashing an open thread in 2-panel focus layout. */
  twoPaneAfterTriage?: TwoPaneAfterTriage;
  /** Called when the user switches between 3-panel and 2-panel layout. */
  onChangePaneLayout?: (mode: PaneLayoutMode) => void;
  /** Called when the user adjusts 2-panel email reading zoom from the reader toolbar or palette. */
  onChangeTwoPaneEmailZoom?: (zoom: number) => void;
}

function handlePaneButtonKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
    event.stopPropagation();
  }
}

const AUTO_CLASSIFY_BATCH_SIZE = 16;
const AUTO_CLASSIFY_DEBOUNCE_MS = 300;
const READER_BURST_SETTLE_MS = 140;
const READER_LOADING_DELAY_MS = 140;
const TRIAGE_SNAPSHOT_SETTLE_MS = GLIDE_DURATION_NORMAL_MS + 60;
const EMPTY_OUTBOX_ITEMS: OutboxItem[] = [];
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function isUrgentThread(thread: Thread): boolean {
  return (thread.decision_signals?.urgency_score ?? 0) >= 3;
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

function buildSyncButtonTooltip(options: {
  isSyncing: boolean;
  lastSyncedAt: string | null;
  accounts: Account[];
  activeAccountId: string;
}): string {
  const { isSyncing, lastSyncedAt, accounts, activeAccountId } = options;
  const syncKey = isWindows()
    ? `${formatShortcut({ mod: true, key: "R" })} / F5`
    : formatShortcut({ mod: true, key: "R" });
  if (isSyncing) return `Syncing… (${syncKey})`;
  const scopedAccounts = accounts.filter(
    (account) => activeAccountId === ALL_ACCOUNT_ID || account.id === activeAccountId,
  );
  const latestAccountSync = scopedAccounts
    .map((account) => account.last_sync_at)
    .filter((ts): ts is string => Boolean(ts))
    .sort()
    .pop();
  const effectiveSyncAt = lastSyncedAt ?? latestAccountSync ?? null;
  if (effectiveSyncAt) {
    const formatted = new Date(effectiveSyncAt).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
    return `Last synced ${formatted} · Sync now (${syncKey})`;
  }
  if (scopedAccounts.length > 0) {
    return `Not synced yet · Sync now (${syncKey})`;
  }
  return `Sync now (${syncKey})`;
}

function shouldAllowNativeContextMenu(target: EventTarget | null): boolean {
  const el =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  if (el) {
    if (el.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) {
      return true;
    }
    if (el instanceof HTMLElement && el.isContentEditable) {
      return true;
    }
    if (el.closest(".msg-body")) {
      return true;
    }
  }
  const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
  return Boolean(selection && selection.length > 0);
}

const EMPTY_SPACES: readonly Space[] = [];

export function SplitInboxView({
  categories,
  threads,
  accounts = [],
  spaces = EMPTY_SPACES,
  activeSpaceId: controlledActiveSpaceId,
  onActiveSpaceChange,
  fetchedThreadsById,
  selectedFetchedThread,
  initialAccountId,
  initialFolder,
  initialCategoryId,
  initialSubCategoryId,
  initialTheme = "dark",
  accountTabSources,
  colorPalette: _ignoredColorPalette,
  dense = false,
  density = dense ? "compact" : "comfortable",
  workspaceHidden = false,
  isLoadingList = false,
  isLoadingThread = false,
  isSyncing = false,
  lastSyncedAt = null,
  dataIncomplete = false,
  syncIncomplete = false,
  syncFailures = {},
  syncProgress = {},
  unresolvedOps: _unresolvedOps = [],
  reconnectingAccountId = null,
  onReconnectAccount,
  onRetryFailedOps: _onRetryFailedOps,
  onUndoFailedOp: _onUndoFailedOp,
  shortcutsEnabled = true,
  enableTauriEvents = false,
  enableWindowTriage = enableTauriEvents,
  api = defaultInboxApi,
  extraPaletteItems = [],
  onOpenSettings,
  updateReminder,
  onSwitchToCalendar,
  calendars = [],
  calendarEvents = [],
  onConfirmInviteRsvp,
  onCompose,
  onReply,
  onOpenThread,
  onSelectedThreadChange,
  onOpenThreadWindow,
  onThemeChange,
  onSyncNow,
  onResetZoom,
  renderReplySlot,
  aiPrivacyBadge,
  resolveAiPrivacyBadge,
  loadRemoteImagesByDefault = true,
  darkEmailMode = "needed",
  darkEmailDimImages = false,
  darkEmailSenderPrefs,
  onSetDarkEmailSenderPref,
  onFolderChange,
  hasOlderThreads = false,
  loadingOlderThreads = false,
  olderThreadsError = false,
  onLoadOlderThreads,
  searchThreads,
  activeClassifierId = "off",
  activeClassifierKind = "off",
  isClassifying = false,
  classifyNotice = null,
  classifyError = null,
  autoClassifyEnabled = true,
  onClassifyBacklog,
  onDismissClassifyNotice,
  onOpenAiSettings,
  senderBundlePrefs,
  initialSmartRules,
  onSetSenderBundleEnabled,
  onSenderRulesChanged,
  openThreadRequest = null,
  openScheduledRequest = null,
  outboxItems = EMPTY_OUTBOX_ITEMS,
  busyOutboxIds,
  onUndoOutboxItem,
  onEditOutboxItem,
  onSendOutboxItemNow,
  onRetryOutboxItem,
  scheduledSends = EMPTY_OUTBOX_ITEMS,
  busyScheduledIds,
  helperActive = true,
  onRescheduleScheduled,
  onCancelScheduled,
  onSendScheduledNow,
  draftsCount,
  drafts: localDrafts,
  draftPrivacyBadge = null,
  draftAiOffline = false,
  onResumeDraft,
  onDeleteDraft,
  onResolveDraftConflict,
  onUndoDeleteDraft,
  canUndoDeleteDraft = false,
  draftSyncState = null,
  draftSyncAuthErrors,
  onDismissAccountDraftSyncNotice,
  onUnsubscribeThread,
  onSummarizeThread,
  onUseQuickReply,
  showWindowControls = true,
  paneLayout = DEFAULT_PANE_LAYOUT,
  twoPaneEmailZoom = DEFAULT_TWO_PANE_EMAIL_ZOOM,
  twoPaneAfterTriage = DEFAULT_TWO_PANE_AFTER_TRIAGE,
  onChangePaneLayout,
  onChangeTwoPaneEmailZoom,
}: SplitInboxViewProps) {
  const { layout, setLayout, sidebar, narrow, reading, setReading, listMax } = usePaneLayout();
  const isTwoPane = paneLayout === "two_pane";
  const singleStage = narrow || isTwoPane;
  const readerOnly = (singleStage && reading) || (!isTwoPane && layout.listHidden);
  const effectiveTwoPaneEmailZoom = clampTwoPaneEmailZoom(twoPaneEmailZoom);
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const isTwoPaneRef = useRef(isTwoPane);
  isTwoPaneRef.current = isTwoPane;
  const singleStageRef = useRef(singleStage);
  singleStageRef.current = singleStage;
  const twoPaneAfterTriageRef = useRef(twoPaneAfterTriage);
  twoPaneAfterTriageRef.current = twoPaneAfterTriage;

  const prevPaneLayoutRef = useRef<PaneLayoutMode>(paneLayout);
  useEffect(() => {
    if (prevPaneLayoutRef.current !== paneLayout) {
      prevPaneLayoutRef.current = paneLayout;
      if (paneLayout === "two_pane") {
        setReading(false);
        setLayout((prev) => (prev.listHidden ? { ...prev, listHidden: false } : prev));
      } else {
        setReading(false);
      }
    }
  }, [paneLayout, setReading, setLayout]);
  const [ctrlHeld, setCtrlHeld] = useState(false);
  const toggleSidebar = useCallback(
    () => setLayout((prev) => ({ ...prev, sidebar: prev.sidebar === "expanded" ? "rail" : "expanded" })),
    [setLayout],
  );
  const nativeWindow =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  const listRef = useRef<HTMLElement>(null);
  const readerRef = useRef<HTMLDivElement>(null);
  const toggleOriginalRef = useRef<(() => boolean) | null>(null);
  const summarizeRef = useRef<(() => void) | null>(null);
  const [activeDarkEmailState, setActiveDarkEmailState] = useState<{
    canToggle: boolean;
    showingOriginal: boolean;
  }>({ canToggle: false, showingOriginal: false });
  const handleActiveDarkEmailStateChange = useCallback(
    (next: { canToggle: boolean; showingOriginal: boolean }) => {
      setActiveDarkEmailState((prev) =>
        prev.canToggle === next.canToggle &&
        prev.showingOriginal === next.showingOriginal
          ? prev
          : next,
      );
    },
    [],
  );
  const [localDarkEmailSenderPrefs, setLocalDarkEmailSenderPrefs] = useState<
    Record<string, DarkEmailSenderPref>
  >(() => darkEmailSenderPrefs ?? {});
  useEffect(() => {
    if (darkEmailSenderPrefs) {
      setLocalDarkEmailSenderPrefs(darkEmailSenderPrefs);
    }
  }, [darkEmailSenderPrefs]);
  const effectiveDarkEmailSenderPrefs =
    darkEmailSenderPrefs ?? localDarkEmailSenderPrefs;
  const handleSetDarkEmailSenderPref = useCallback(
    (senderEmail: string, pref: DarkEmailSenderPref | null) => {
      const key = normalizeDarkEmailSenderKey(senderEmail);
      if (!key) return;
      if (onSetDarkEmailSenderPref) {
        onSetDarkEmailSenderPref(key, pref);
        return;
      }
      setLocalDarkEmailSenderPrefs((prev) => {
        const next = { ...prev };
        if (pref === null) {
          delete next[key];
        } else {
          next[key] = pref;
        }
        return next;
      });
    },
    [onSetDarkEmailSenderPref],
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchSelection, setSearchSelection] = useState<Thread | null>(null);
  const focusSearchResult = useCallback(() => {
    const result = shellRef.current?.querySelector<HTMLButtonElement>(
      '.mail-search-results button[aria-pressed="true"]',
    );
    (result ?? shellRef.current?.querySelector<HTMLInputElement>(".mail-search-main-input"))
      ?.focus({ preventScroll: true });
  }, []);
  // Focus each new stage before paint. A deferred focus can steal keystrokes
  // from Search if the user presses / immediately after Enter or Escape.
  const previousReaderOnly = useRef(readerOnly);
  useLayoutEffect(() => {
    if (previousReaderOnly.current === readerOnly) return;
    previousReaderOnly.current = readerOnly;
    if (workspaceHidden) return;
    if (readerOnly) {
      readerRef.current?.focus({ preventScroll: true });
    } else if (searchOpen) {
      if (searchSelection) focusSearchResult();
    } else {
      listRef.current?.focus({ preventScroll: true });
    }
  }, [readerOnly, workspaceHidden, searchOpen, searchSelection, focusSearchResult]);

  const [selectedThreadIds, setSelectedThreadIds] = useState<Set<string>>(() => new Set());
  const selectionAnchorRef = useRef<string | null>(null);
  // A hidden list must never supply targets for commands in the reader.
  const canSelectRows = !readerOnly && !searchOpen;
  useLayoutEffect(() => {
    if (canSelectRows) return;
    selectionAnchorRef.current = null;
    setSelectedThreadIds((prev) => prev.size ? new Set() : prev);
  }, [canSelectRows]);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [movePickerTargets, setMovePickerTargets] = useState<Thread[] | null>(null);
  const [shortcutsHudOpen, setShortcutsHudOpen] = useState(false);
  const [calendarPeekOpen, setCalendarPeekOpen] = useState(false);
  const [expandedBundleIds, setExpandedBundleIds] = useState<Set<string>>(() => new Set());
  const [focusedBundleId, setFocusedBundleId] = useState<string | null>(null);
  const [localBundlePrefs, setLocalBundlePrefs] = useState<SenderBundlePref[]>(
    () => senderBundlePrefs ?? DEFAULT_SENDER_BUNDLE_PREFS,
  );
  const [smartRules, setSmartRules] = useState<SmartRule[]>(
    () => initialSmartRules ?? [],
  );
  const [activeSmartRuleId, setActiveSmartRuleId] = useState<string | null>(null);
  const [urgentOnlyFilter, setUrgentOnlyFilter] = useState(false);
  useEffect(() => {
    if (initialSmartRules) {
      setSmartRules(initialSmartRules);
    }
  }, [initialSmartRules]);
  useEffect(() => {
    if (!enableTauriEvents) return;
    let cancelled = false;
    const refresh = () => {
      hearthApi
        .listSmartRules()
        .then((rules) => {
          if (!cancelled && Array.isArray(rules)) setSmartRules(rules);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener("hearth:smart-rules-changed", refresh);
    return () => {
      cancelled = true;
      window.removeEventListener("hearth:smart-rules-changed", refresh);
    };
  }, [enableTauriEvents]);
  useEffect(() => {
    if (senderBundlePrefs) {
      setLocalBundlePrefs(senderBundlePrefs);
    }
  }, [senderBundlePrefs]);
  const effectiveBundlePrefs = senderBundlePrefs ?? localBundlePrefs;
  const movePickerOpen = movePickerTargets !== null;
  const [snoozePickerTargets, setSnoozePickerTargets] = useState<Thread[] | null>(null);
  const snoozePickerOpen = snoozePickerTargets !== null;
  const [sweepModalTab, setSweepModalTab] = useState<SweepModalTab | null>(null);
  const sweepModalOpen = sweepModalTab !== null;
  const sweepSnapshotsRef = useRef<Map<string, Map<string, { is_archived: boolean; is_unread: boolean }>>>(new Map());
  useEffect(() => {
    if (!searchOpen || !shortcutsEnabled) return;
    const back = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (singleStage ? reading : readerRef.current?.contains(document.activeElement)) {
        event.preventDefault();
        setReading(false);
        if (!singleStage) focusSearchResult();
        return;
      }
      event.preventDefault();
      setSearchOpen(false);
      setSearchSelection(null);
    };
    document.addEventListener("keydown", back);
    return () => document.removeEventListener("keydown", back);
  }, [searchOpen, shortcutsEnabled, singleStage, reading, setReading, focusSearchResult]);
  const handleOpenSearch = useCallback(() => {
    if (singleStageRef.current && readingRef.current) {
      setReading(false);
    }
    if (!isTwoPaneRef.current) {
      setLayout((prev) => (prev.listHidden ? { ...prev, listHidden: false } : prev));
    }
    setSearchOpen(true);
  }, [setReading, setLayout]);
  const toggleListPane = useCallback(() => {
    if (isTwoPaneRef.current) {
      if (readingRef.current) {
        setReading(false);
      } else if (selectedThreadIdRef.current) {
        setReading(true);
      }
      return;
    }
    setLayout((prev) => ({ ...prev, listHidden: !prev.listHidden }));
  }, [setLayout, setReading]);
  useSidebarToggleShortcuts(toggleSidebar, {
    enabled: shortcutsEnabled,
    nativeWindow,
    onToggleList: toggleListPane,
    onSetPaneLayout: onChangePaneLayout,
  });
  const allCategories = useMemo(
    () => (categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES),
    [categories],
  );
  const resolvedCategories = useMemo(
    () => resolveCategories(allCategories),
    [allCategories],
  );
  const updatesSubCategories = useMemo(
    () => resolveUpdatesSubCategories(allCategories),
    [allCategories],
  );
  const updatesSubTabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [updatesSidebarExpanded, setUpdatesSidebarExpanded] = useState(false);

  const [internalSpaceId, setInternalSpaceId] = useState<string>(
    () => controlledActiveSpaceId ?? ALL_SPACE_ID,
  );
  const [spaceAnnouncement, setSpaceAnnouncement] = useState("");
  const rawActiveSpaceId =
    controlledActiveSpaceId !== undefined
      ? (controlledActiveSpaceId ?? ALL_SPACE_ID)
      : internalSpaceId;
  const activeSpace = useMemo(
    () =>
      rawActiveSpaceId && rawActiveSpaceId !== ALL_SPACE_ID
        ? spaces.find((s) => s.id === rawActiveSpaceId) ?? null
        : null,
    [rawActiveSpaceId, spaces],
  );
  const resolvedActiveSpaceId = activeSpace ? activeSpace.id : ALL_SPACE_ID;
  const spaceAccounts = useMemo(
    () => (activeSpace ? getSpaceAccounts(activeSpace, accounts) : accounts),
    [activeSpace, accounts],
  );
  const spaceAccountIdsList = useMemo(
    () => (activeSpace ? spaceAccounts.map((a) => a.id) : null),
    [activeSpace, spaceAccounts],
  );
  const scopedAccountIds = useMemo(
    () => resolveScopedAccountIds(resolvedActiveSpaceId, spaces, accounts),
    [resolvedActiveSpaceId, spaces, accounts],
  );
  const scopedAccountIdsKey = useMemo(
    () => (scopedAccountIds ? Array.from(scopedAccountIds).sort().join("\0") : "__all__"),
    [scopedAccountIds],
  );

  // If the previously active Space was deleted, notify controlled host to fall back to All.
  useEffect(() => {
    if (
      rawActiveSpaceId &&
      rawActiveSpaceId !== ALL_SPACE_ID &&
      !activeSpace
    ) {
      if (controlledActiveSpaceId === undefined) {
        setInternalSpaceId(ALL_SPACE_ID);
      }
      onActiveSpaceChange?.(ALL_SPACE_ID);
      setSpaceAnnouncement("Switched to All");
    }
  }, [rawActiveSpaceId, activeSpace, controlledActiveSpaceId, onActiveSpaceChange]);

  const [state, dispatch] = useReducer(
    inboxReducer,
    {
      threads,
      categories: allCategories,
      initialAccountId,
      initialScopedAccountIds: scopedAccountIds,
      initialFolder,
      initialCategoryId,
      initialSubCategoryId,
      initialTheme,
    },
    createInitialInboxState,
  );

  // Keep reducer Space scope in sync whenever Spaces or account memberships change.
  const prevScopedKeyRef = useRef<string>(scopedAccountIdsKey);
  useEffect(() => {
    if (prevScopedKeyRef.current === scopedAccountIdsKey) return;
    prevScopedKeyRef.current = scopedAccountIdsKey;
    dispatch({
      type: "SET_SPACE_SCOPE",
      scopedAccountIds,
      categories: allCategories,
    });
  }, [scopedAccountIdsKey, scopedAccountIds, allCategories]);

  const [loadedFetchedMap, setLoadedFetchedMap] = useState<
    Record<string, FetchedThread>
  >({});
  const lastFetchedSigRef = useRef<Record<string, string>>({});
  const [fetchingThreadId, setFetchingThreadId] = useState<string | null>(null);
  const [failedThreadIds, setFailedThreadIds] = useState<Record<string, boolean>>({});
  const fetchingIds = useRef(new Set<string>());
  const inFlightAutoReadRef = useRef(new Set<string>());
  const manuallyMarkedUnreadRef = useRef<string | null>(null);
  const autoAdvanceId = useRef<string | null>(null);
  const stateThreadsRef = useRef<Thread[]>(state.threads);
  stateThreadsRef.current = state.threads;
  const visibleThreadsRef = useRef<Thread[]>([]);
  const inTurnRemovedIdsRef = useRef<Set<string>>(new Set());
  const selectedThreadIdRef = useRef<string | null>(null);
  const [heldReaderThread, setHeldReaderThread] = useState<Thread | null>(null);
  const [readerBurstTransition, setReaderBurstTransition] = useState(false);
  const [loadingFallbackThreadId, setLoadingFallbackThreadId] = useState<string | null>(null);
  const lastReadyReaderRef = useRef<{
    folder: AccountFolder;
    thread: Thread;
    fetched: FetchedThread;
  } | null>(null);
  const readerBurstTimerRef = useRef<number | null>(null);
  const displayedReaderThreadRef = useRef<Thread | null>(null);
  const triageChannelRef = useRef<BroadcastChannel | null>(null);
  const undoEntriesRef = useRef<UndoEntry[]>([]);
  const createdRuleIdByLocalIdRef = useRef<Map<string, string>>(new Map());
  const resolvedSenderKeyByLocalIdRef = useRef<Map<string, string>>(new Map());
  const ruleOverrideByLocalIdRef = useRef<Map<string, "reverted" | "replaced">>(new Map());
  const operations = useMemo(() => new TriageOperations(api), [api]);
  const selfEmails = useMemo(
    () => accounts.map((a) => a.email.trim().toLowerCase()).filter(Boolean),
    [accounts],
  );

  const lastSnapshot = useRef<Thread[] | null>(null);
  const [arrivals, setArrivals] = useState<Set<string>>(() => new Set());
  const [renderedVisibleThreads, setRenderedVisibleThreads] = useState<Thread[]>([]);
  const attemptedAutoClassifyRef = useRef<Set<string>>(new Set());
  const navigationTimer = useRef<number | null>(null);
  const triageTransitionTimer = useRef<number | null>(null);
  const queuedSnapshot = useRef<(() => void) | null>(null);
  const flushQueuedSnapshotIfIdle = useCallback(() => {
    if (navigationTimer.current !== null || triageTransitionTimer.current !== null) return;
    const pending = queuedSnapshot.current;
    queuedSnapshot.current = null;
    pending?.();
  }, []);
  const deferSnapshotsForTriageMotion = useCallback(() => {
    if (!isTriageMotionActive() || typeof window === "undefined") return;
    if (triageTransitionTimer.current !== null) window.clearTimeout(triageTransitionTimer.current);
    triageTransitionTimer.current = window.setTimeout(() => {
      triageTransitionTimer.current = null;
      flushQueuedSnapshotIfIdle();
    }, TRIAGE_SNAPSHOT_SETTLE_MS);
  }, [flushQueuedSnapshotIfIdle]);
  useEffect(() => () => {
    if (navigationTimer.current !== null) window.clearTimeout(navigationTimer.current);
    navigationTimer.current = null;
    if (triageTransitionTimer.current !== null) window.clearTimeout(triageTransitionTimer.current);
    triageTransitionTimer.current = null;
    queuedSnapshot.current = null;
    if (readerBurstTimerRef.current !== null) window.clearTimeout(readerBurstTimerRef.current);
    readerBurstTimerRef.current = null;
  }, []);

  const flushReaderBurst = useCallback((resetTransition = true) => {
    if (readerBurstTimerRef.current !== null) {
      window.clearTimeout(readerBurstTimerRef.current);
      readerBurstTimerRef.current = null;
    }
    setHeldReaderThread(null);
    if (resetTransition) {
      setReaderBurstTransition(false);
    }
  }, []);

  useEffect(() => {
    const apply = () => {
      setArrivals(isLoadingList ? new Set() : mailArrivals(lastSnapshot.current, threads));
      lastSnapshot.current = isLoadingList ? null : threads;
      dispatch({ type: "SET_THREADS", threads, categories: resolvedCategories });
    };
    if (
      (navigationTimer.current !== null || triageTransitionTimer.current !== null) &&
      !isLoadingList
    ) {
      queuedSnapshot.current = apply;
    } else {
      if (isLoadingList && triageTransitionTimer.current !== null) {
        window.clearTimeout(triageTransitionTimer.current);
        triageTransitionTimer.current = null;
      }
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
      if (payload.reason !== "classified") {
        // Refresh cached thread details whenever sync, sent backfill, or remote ops update it
        delete lastFetchedSigRef.current[payload.thread_id];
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

  const baseVisibleThreads = useMemo(
    () =>
      filterInboxThreads(state.threads, {
        accountId: state.accountId,
        scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
        categories: allCategories,
        folder: state.folder,
      }),
    [
      state.threads,
      state.accountId,
      scopedAccountIds,
      state.categoryId,
      state.subCategoryId,
      allCategories,
      state.folder,
    ],
  );
  const enabledSmartRules = useMemo(
    () => smartRules.filter((r) => r.enabled),
    [smartRules],
  );
  useEffect(() => {
    if (activeSmartRuleId && !enabledSmartRules.some((rule) => rule.id === activeSmartRuleId)) {
      setActiveSmartRuleId(null);
    }
  }, [activeSmartRuleId, enabledSmartRules]);
  const urgentThreadCount = useMemo(
    () => baseVisibleThreads.filter(isUrgentThread).length,
    [baseVisibleThreads],
  );
  const smartRuleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of baseVisibleThreads) {
      for (const id of t.decision_signals?.smart_rule_ids ?? []) {
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  }, [baseVisibleThreads]);
  // The chip strip belongs to Inbox. A hidden filter must never hide another
  // folder's messages or leave keyboard actions pointing outside the results.
  const filteringInbox = state.folder === "inbox" && (urgentOnlyFilter || Boolean(activeSmartRuleId));
  const visibleThreads = useMemo(() => {
    if (!filteringInbox) return baseVisibleThreads;
    return baseVisibleThreads.filter((t) => {
      if (urgentOnlyFilter && !isUrgentThread(t)) return false;
      if (
        activeSmartRuleId &&
        !(t.decision_signals?.smart_rule_ids ?? []).includes(activeSmartRuleId)
      ) {
        return false;
      }
      return true;
    });
  }, [baseVisibleThreads, filteringInbox, urgentOnlyFilter, activeSmartRuleId]);
  visibleThreadsRef.current = visibleThreads;
  inTurnRemovedIdsRef.current.clear();

  useEffect(() => {
    setSelectedThreadIds((prev) => {
      if (prev.size === 0) return prev;
      const visibleSet = new Set(visibleThreads.map((t) => t.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (visibleSet.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [visibleThreads]);

  const selectedThread = useMemo(() => {
    if (searchOpen && searchSelection) {
      // Search can also return older mail outside the paginated folder.
      return state.threads.find((t) => t.id === searchSelection.id) ?? searchSelection;
    }
    if (filteringInbox) {
      return visibleThreads.find((t) => t.id === state.selectedThreadId) ?? visibleThreads[0] ?? null;
    }
    if (!state.selectedThreadId) return visibleThreads[0] ?? null;
    return (
      state.threads.find((t) => {
        if (t.id !== state.selectedThreadId || t.is_trashed) return false;
        if (!matchesAccountScope(t.account_id, state.accountId, scopedAccountIds)) {
          return false;
        }
        if (state.folder === "spam") {
          return isSpamThread(t);
        }
        if (isSpamThread(t)) return false;
        if (state.folder === "inbox" && (t.is_archived || t.snoozed_until)) return false;
        if (state.folder === "snoozed" && !t.snoozed_until) return false;
        if (state.folder === "sent" && !isSentThread(t)) return false;
        if (state.folder === "archived" && (!t.is_archived || Boolean(t.snoozed_until) || isSentOnlyThread(t))) return false;
        if (state.folder === "starred" && !t.is_starred) return false;
        return true;
      }) ??
      visibleThreads[0] ??
      null
    );
  }, [
    visibleThreads,
    filteringInbox,
    state.selectedThreadId,
    state.threads,
    state.accountId,
    scopedAccountIds,
    state.folder,
    searchOpen,
    searchSelection,
  ]);
  selectedThreadIdRef.current = selectedThread?.id ?? null;
  const onSelectedThreadChangeRef = useRef(onSelectedThreadChange);
  onSelectedThreadChangeRef.current = onSelectedThreadChange;
  const lastNotifiedThreadKeyRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const key = selectedThread ? `${selectedThread.account_id}:${selectedThread.id}` : null;
    if (lastNotifiedThreadKeyRef.current === key) return;
    lastNotifiedThreadKeyRef.current = key;
    onSelectedThreadChangeRef.current?.(selectedThread);
  }, [selectedThread]);

  const categoryCounts = useMemo(
    () =>
      computeCategoryCounts(
        state.threads,
        allCategories,
        state.accountId,
        scopedAccountIds,
      ),
    [state.threads, allCategories, state.accountId, scopedAccountIds],
  );

  const visibleTopLevelCategories = useMemo(
    () =>
      resolveVisibleTopLevelCategories(
        allCategories,
        state.threads,
        state.accountId,
        scopedAccountIds,
      ),
    [allCategories, state.threads, state.accountId, scopedAccountIds],
  );

  const sidebarCategories = useMemo(
    () =>
      visibleTopLevelCategories.map((cat, idx) => ({
        cat,
        shortcut: getCategoryShortcutDigit(cat, idx),
      })),
    [visibleTopLevelCategories],
  );

  const cycleCategoryIds = useMemo(
    () => [ALL_CATEGORY_ID, ...sidebarCategories.map(({ cat }) => cat.id)],
    [sidebarCategories],
  );

  const isUpdatesView =
    state.folder === "inbox" && isUpdatesCategory(state.categoryId);

  useEffect(() => {
    if (isUpdatesView) {
      setUpdatesSidebarExpanded(true);
    }
  }, [isUpdatesView]);

  const updatesSubCounts = useMemo(
    () =>
      computeUpdatesSubCategoryCounts(
        state.threads,
        allCategories,
        state.accountId,
        scopedAccountIds,
      ),
    [state.threads, allCategories, state.accountId, scopedAccountIds],
  );

  const updatesSubCycleIds = useMemo(
    () => [ALL_CATEGORY_ID, ...updatesSubCategories.map((c) => c.id)],
    [updatesSubCategories],
  );

  const isNotificationsCategory =
    isUpdatesView &&
    (!state.subCategoryId ||
      state.subCategoryId === ALL_CATEGORY_ID ||
      normalizeCategorySlug(state.subCategoryId) === "notifications");

  const listItems = useMemo(
    () =>
      buildNotificationListRows(visibleThreads, {
        bundlingActive: isNotificationsCategory,
        prefs: effectiveBundlePrefs,
        expandedBundleIds,
        fetchedThreadsById: fetchedThreadsById ?? loadedFetchedMap,
        shouldBundleThread: (thread) =>
          resolveThreadSubCategorySlug(thread) === "notifications",
      }),
    [
      visibleThreads,
      isNotificationsCategory,
      effectiveBundlePrefs,
      expandedBundleIds,
      fetchedThreadsById,
      loadedFetchedMap,
    ],
  );

  const focusedItemId = useMemo(() => {
    if (isNotificationsCategory && focusedBundleId) {
      if (listItems.some((item) => item.id === focusedBundleId)) {
        return focusedBundleId;
      }
    }
    const selId = selectedThread?.id ?? null;
    if (selId && listItems.some((item) => item.id === selId)) {
      return selId;
    }
    if (selId && isNotificationsCategory) {
      const parentBundle = listItems.find(
        (item) =>
          item.kind === "bundle" &&
          item.bundle.threads.some((t) => t.id === selId),
      );
      if (parentBundle) return parentBundle.id;
    }
    return listItems[0]?.id ?? selId;
  }, [isNotificationsCategory, focusedBundleId, listItems, selectedThread]);

  const focusedItem = useMemo(
    () => listItems.find((item) => item.id === focusedItemId) ?? null,
    [listItems, focusedItemId],
  );

  useEffect(() => {
    if (!isNotificationsCategory) {
      setFocusedBundleId(null);
    }
  }, [isNotificationsCategory]);

  const accountColorMap = useMemo(
    () => buildAccountColorMap(accounts),
    [accounts],
  );

  const accountShortcutIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    accounts.forEach((acc, idx) => map.set(acc.id, idx));
    return map;
  }, [accounts]);

  const accountUnread = useMemo(
    () => computeSpaceUnreadCounts(state.threads, accounts, spaces),
    [state.threads, accounts, spaces],
  );

  // Load full thread messages when selectedThread changes and getThread is provided
  const loadThreadDetails = useCallback(
    (thread: Thread, retry = false) => {
      const fetchSig = `${thread.message_count}:${thread.last_message_at}`;
      const cached = loadedFetchedMap[thread.id];
      const cachedIsFresh = Boolean(
        cached && !retry && lastFetchedSigRef.current[thread.id] === fetchSig,
      );
      if (
        fetchingIds.current.has(thread.id) ||
        (!retry && failedThreadIds[thread.id]) ||
        selectedFetchedThread?.thread.id === thread.id ||
        fetchedThreadsById?.[thread.id] ||
        cachedIsFresh ||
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
          lastFetchedSigRef.current[thread.id] = fetchSig;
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

  const isSelectedThreadResolved = Boolean(
    selectedThread &&
      (!api.getThread ||
        Boolean(failedThreadIds[selectedThread.id]) ||
        selectedFetchedThread?.thread.id === selectedThread.id ||
        Boolean(fetchedThreadsById?.[selectedThread.id]) ||
        Boolean(loadedFetchedMap[selectedThread.id])),
  );
  const prevReadyReader = lastReadyReaderRef.current;
  const isHoldingForFastLoad = Boolean(
    !isLoadingThread &&
      !heldReaderThread &&
      selectedThread &&
      !isSelectedThreadResolved &&
      prevReadyReader &&
      prevReadyReader.folder === state.folder &&
      prevReadyReader.thread.id !== selectedThread.id &&
      loadingFallbackThreadId !== selectedThread.id,
  );

  const readerThread = useMemo(() => {
    if (!selectedThread) return null;
    if (heldReaderThread) return heldReaderThread;
    if (isHoldingForFastLoad && prevReadyReader) return prevReadyReader.thread;
    return selectedThread;
  }, [selectedThread, heldReaderThread, isHoldingForFastLoad, prevReadyReader]);
  displayedReaderThreadRef.current = readerThread;
  const readerBurstSettling = Boolean(
    heldReaderThread && selectedThread && heldReaderThread.id !== selectedThread.id,
  );
  const readerSettling = readerBurstSettling || isHoldingForFastLoad;

  useEffect(() => {
    if (!isHoldingForFastLoad || !selectedThread) return;
    const targetId = selectedThread.id;
    const timer = window.setTimeout(() => {
      setLoadingFallbackThreadId(targetId);
    }, READER_LOADING_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [isHoldingForFastLoad, selectedThread]);

  useEffect(() => {
    if (
      loadingFallbackThreadId &&
      (!selectedThread ||
        selectedThread.id !== loadingFallbackThreadId ||
        isSelectedThreadResolved)
    ) {
      setLoadingFallbackThreadId(null);
    }
  }, [loadingFallbackThreadId, selectedThread, isSelectedThreadResolved]);

  useEffect(() => {
    if (!selectedThread && heldReaderThread !== null) {
      flushReaderBurst(true);
    }
  }, [selectedThread, heldReaderThread, flushReaderBurst]);

  useEffect(() => {
    if (selectedThread && !readerBurstSettling) {
      loadThreadDetails(selectedThread);
    }
  }, [selectedThread, readerBurstSettling, loadThreadDetails]);

  // Gently prefetch adjacent threads (+1, -1) into `loadedFetchedMap` once the active thread
  // settles in the Tauri desktop runtime, so next/previous triage (`j`/`k` or Archive) renders
  // with zero IPC wait.
  const prefetchingIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (
      typeof window === "undefined" ||
      !("__TAURI_INTERNALS__" in window) ||
      !api.getThread ||
      !selectedThread ||
      readerSettling ||
      !isSelectedThreadResolved
    ) {
      return;
    }
    const idx = visibleThreads.findIndex((t) => t.id === selectedThread.id);
    if (idx < 0) return;
    const candidates = [visibleThreads[idx + 1], visibleThreads[idx - 1]].filter(
      (t): t is Thread => Boolean(t),
    );
    if (candidates.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || !api.getThread) return;
      for (const candidate of candidates) {
        const sig = `${candidate.message_count}:${candidate.last_message_at}`;
        if (
          fetchingIds.current.has(candidate.id) ||
          prefetchingIdsRef.current.has(candidate.id) ||
          failedThreadIds[candidate.id] ||
          fetchedThreadsById?.[candidate.id] ||
          (loadedFetchedMap[candidate.id] && lastFetchedSigRef.current[candidate.id] === sig)
        ) {
          continue;
        }
        prefetchingIdsRef.current.add(candidate.id);
        void api
          .getThread(candidate.id)
          .then((fetched) => {
            lastFetchedSigRef.current[candidate.id] = sig;
            setLoadedFetchedMap((prev) =>
              prev[candidate.id] ? prev : { ...prev, [candidate.id]: fetched },
            );
          })
          .catch(() => {
            // Silent best-effort prefetch; foreground click retries normally.
          })
          .finally(() => {
            prefetchingIdsRef.current.delete(candidate.id);
          });
      }
    }, 280);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    api,
    selectedThread,
    readerSettling,
    isSelectedThreadResolved,
    visibleThreads,
    loadedFetchedMap,
    fetchedThreadsById,
    failedThreadIds,
  ]);

  const resolveLiveSelectedThread = useCallback((fallback: Thread | null): Thread | null => {
    const liveVisible = visibleThreadsRef.current.filter(
      (t) => !inTurnRemovedIdsRef.current.has(t.id),
    );
    const liveId = selectedThreadIdRef.current;
    if (liveId) {
      const match = liveVisible.find((t) => t.id === liveId);
      if (match) return match;
    }
    if (fallback && !inTurnRemovedIdsRef.current.has(fallback.id)) {
      const match = liveVisible.find((t) => t.id === fallback.id);
      if (match) return match;
    }
    return liveVisible[0] ?? null;
  }, []);

  const runOptimisticOp = useCallback(
    (
      thread: Thread,
      kind: OpKind,
      payload?: Record<string, unknown> | null,
      requestedId?: string,
      options?: { source?: TriageInputSource; batch?: boolean },
    ) => {
      const liveThread = stateThreadsRef.current.find((t) => t.id === thread.id) ?? thread;
      // Guard against duplicate or stale rapid inputs targeting an already-transitioned thread.
      if (
        (kind === "archive" && (liveThread.is_archived || inTurnRemovedIdsRef.current.has(liveThread.id))) ||
        (kind === "unarchive" && (!liveThread.is_archived || inTurnRemovedIdsRef.current.has(liveThread.id))) ||
        (kind === "unsnooze" && (!liveThread.snoozed_until || inTurnRemovedIdsRef.current.has(liveThread.id))) ||
        (kind === "trash" && (liveThread.is_trashed || inTurnRemovedIdsRef.current.has(liveThread.id)))
      ) {
        return;
      }

      const localId = requestedId ?? triageId();
      triageChannelRef.current?.postMessage({ type: "started", id: localId } satisfies TriageMessage);

      const removesFromCurrentView =
        (kind === "archive" && state.folder === "inbox") ||
        kind === "trash" ||
        (kind === "mark_spam" && state.folder !== "spam") ||
        (kind === "unmark_spam" && state.folder === "spam") ||
        (kind === "snooze" && state.folder !== "snoozed") ||
        (kind === "unsnooze" && state.folder === "snoozed") ||
        (kind === "unarchive" && state.folder === "archived") ||
        (kind === "unstar" && state.folder === "starred") ||
        (kind === "set_needs_reply" &&
          state.folder === "inbox" &&
          isNeedsReplyCategory(state.categoryId) &&
          payload?.needs_reply === false) ||
        (kind === "move_category" &&
          state.folder === "inbox" &&
          state.categoryId !== ALL_CATEGORY_ID &&
          payload?.category_id !== state.categoryId);

      let filteredNextId: string | null | undefined;
      // Search has its own ordering. Never advance into the inbox behind it.
      const actingOnSearch = searchOpen && searchSelection?.id === liveThread.id;
      if (actingOnSearch && (removesFromCurrentView || kind === "archive" ||
          kind === "unarchive" || kind === "snooze" || kind === "unsnooze")) {
        autoAdvanceId.current = null;
        flushReaderBurst(true);
        if (singleStageRef.current) setReading(false);
      } else if (removesFromCurrentView) {
        const burst = noteTriageBurst({ batch: options?.batch });
        const liveVisible = visibleThreadsRef.current.filter(
          (t) => !inTurnRemovedIdsRef.current.has(t.id),
        );
        const removedIdx = liveVisible.findIndex((t) => t.id === liveThread.id);
        const wasSelected = selectedThreadIdRef.current === liveThread.id;
        let nextLiveId: string | null = selectedThreadIdRef.current;
        if (wasSelected) {
          if (removedIdx !== -1) {
            nextLiveId =
              liveVisible[removedIdx + 1]?.id ??
              liveVisible[removedIdx - 1]?.id ??
              null;
          } else {
            nextLiveId = liveVisible.find((t) => t.id !== liveThread.id)?.id ?? null;
          }
        }
        inTurnRemovedIdsRef.current.add(liveThread.id);
        if (wasSelected) {
          selectedThreadIdRef.current = nextLiveId;
          if (filteringInbox) filteredNextId = nextLiveId;
        }

        animateArchive(liveThread.id, {
          source: options?.source ?? "keyboard",
          burst,
        });
        deferSnapshotsForTriageMotion();

        // Rapid-burst coalescing for the reading pane: on consecutive removals within
        // < 150ms, keep the current reader view calm instead of strobing through
        // intermediate threads, then land cleanly on the final selected thread.
        if (burst.rapid && !options?.batch && nextLiveId !== null) {
          const anchor = displayedReaderThreadRef.current ?? liveThread;
          setHeldReaderThread((prev) => prev ?? anchor);
          if (readerBurstTimerRef.current !== null) {
            window.clearTimeout(readerBurstTimerRef.current);
          }
          readerBurstTimerRef.current = window.setTimeout(() => {
            readerBurstTimerRef.current = null;
            setHeldReaderThread(null);
            setReaderBurstTransition(true);
          }, READER_BURST_SETTLE_MS);
        } else {
          flushReaderBurst(true);
        }

        if (wasSelected && isTwoPaneRef.current && readingRef.current) {
          if (twoPaneAfterTriageRef.current === "return_to_list" || nextLiveId === null) {
            autoAdvanceId.current = null;
            setReading(false);
          } else {
            autoAdvanceId.current = nextLiveId;
          }
        }
      }

      const entry: UndoEntry = { localId, opId: null, threadId: liveThread.id, accountId: liveThread.account_id, kind, previousThread: liveThread, label: formatOpToastLabel(kind, liveThread), payload };
      undoEntriesRef.current = [entry, ...undoEntriesRef.current].slice(0, 25);
      dispatch({
        type: "OPTIMISTIC_OP",
        localId,
        threadId: liveThread.id,
        thread: liveThread,
        kind,
        payload,
        categories: allCategories,
        selfEmails,
        accountTabSources,
      });
      // The reducer knows about folders and categories, while these filters
      // live in the view. Keep auto-advance on the next matching conversation.
      if (filteredNextId !== undefined) {
        dispatch({ type: "SELECT_THREAD", threadId: filteredNextId });
      }

      operations.enqueue(localId, {
        account_id: liveThread.account_id,
        thread_id: liveThread.id,
        kind,
        payload_json: payload ?? null,
      }, () => {
        undoEntriesRef.current = undoEntriesRef.current.filter((item) => item.localId !== localId);
        createdRuleIdByLocalIdRef.current.delete(localId);
        resolvedSenderKeyByLocalIdRef.current.delete(localId);
        ruleOverrideByLocalIdRef.current.delete(localId);
        triageChannelRef.current?.postMessage({ type: "error", id: localId } satisfies TriageMessage);
        dispatch({ type: "REVERT_LOCAL_OP", localId, errorMessage: `Failed to ${kind.replace("_", " ")} thread` });
      }, (op) => {
        dispatch({ type: "ATTACH_OP_ID", localId, opId: op.id });
        const createdRule =
          op.payload_json && typeof op.payload_json === "object"
            ? (op.payload_json as Record<string, unknown>).created_sender_rule
            : null;
        if (
          createdRule &&
          typeof createdRule === "object" &&
          typeof (createdRule as Record<string, unknown>).id === "string"
        ) {
          const ruleObj = createdRule as Record<string, unknown>;
          const ruleId = ruleObj.id as string;
          const senderKey =
            typeof ruleObj.sender_key === "string" && ruleObj.sender_key.trim()
              ? ruleObj.sender_key.trim().toLowerCase()
              : undefined;
          createdRuleIdByLocalIdRef.current.set(localId, ruleId);
          if (createdRuleIdByLocalIdRef.current.size > 50) {
            const oldest = createdRuleIdByLocalIdRef.current.keys().next().value;
            if (oldest !== undefined) createdRuleIdByLocalIdRef.current.delete(oldest);
          }
          if (senderKey) {
            resolvedSenderKeyByLocalIdRef.current.set(localId, senderKey);
            if (resolvedSenderKeyByLocalIdRef.current.size > 50) {
              const oldest = resolvedSenderKeyByLocalIdRef.current.keys().next().value;
              if (oldest !== undefined) resolvedSenderKeyByLocalIdRef.current.delete(oldest);
            }
          }
          if (!ruleOverrideByLocalIdRef.current.has(localId)) {
            undoEntriesRef.current = undoEntriesRef.current.map((item) =>
              item.localId === localId ? { ...item, createdRuleId: ruleId } : item,
            );
            dispatch({ type: "ATTACH_CREATED_RULE_ID", localId, ruleId, senderKey });
          }
          onSenderRulesChanged?.();
        } else if (kind === "move_category") {
          onSenderRulesChanged?.();
        }
        dispatch({ type: "TRIAGE_SETTLED", localId, phase: "enqueue" });
        triageChannelRef.current?.postMessage({ type: "settled", id: localId, threadId: liveThread.id } satisfies TriageMessage);
      });
    },
    [operations, allCategories, selfEmails, accountTabSources, state.folder, state.categoryId, filteringInbox, searchOpen, searchSelection, setReading, onSenderRulesChanged, flushReaderBurst, deferSnapshotsForTriageMotion],
  );

  const handleArchive = useCallback(
    (thread: Thread, source: TriageInputSource = "pointer") => {
      runOptimisticOp(thread, archiveToggleKind(thread), null, undefined, { source });
    },
    [runOptimisticOp],
  );

  const handleTrash = useCallback(
    (thread: Thread, source: TriageInputSource = "pointer") => {
      runOptimisticOp(thread, "trash", null, undefined, { source });
    },
    [runOptimisticOp],
  );

  const handleMarkSpam = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, "mark_spam");
    },
    [runOptimisticOp],
  );

  const handleUnmarkSpam = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, "unmark_spam");
    },
    [runOptimisticOp],
  );

  const handleToggleStar = useCallback(
    (thread: Thread) => {
      runOptimisticOp(thread, thread.is_starred ? "unstar" : "star");
    },
    [runOptimisticOp],
  );

  const autoMarkThreadRead = useCallback(
    (thread: Thread) => {
      const liveThread =
        stateThreadsRef.current.find((t) => t.id === thread.id) ?? thread;
      if (!liveThread.is_unread) return;
      if (manuallyMarkedUnreadRef.current === liveThread.id) return;
      if (inFlightAutoReadRef.current.has(liveThread.id)) return;

      inFlightAutoReadRef.current.add(liveThread.id);
      const localId = triageId();
      dispatch({
        type: "OPTIMISTIC_OP",
        localId,
        threadId: liveThread.id,
        thread: liveThread,
        kind: "mark_read",
        categories: resolvedCategories,
        silent: true,
      });
      setSearchSelection((prev) =>
        prev && prev.id === liveThread.id ? { ...prev, is_unread: false } : prev,
      );

      const onSettled = () => {
        inFlightAutoReadRef.current.delete(liveThread.id);
        dispatch({ type: "TRIAGE_SETTLED", localId, phase: "enqueue" });
      };
      const onFailed = () => {
        inFlightAutoReadRef.current.delete(liveThread.id);
        dispatch({
          type: "REVERT_LOCAL_OP",
          localId,
          preserveSelection: true,
        });
      };

      try {
        Promise.resolve(
          api.enqueueOp({
            account_id: liveThread.account_id,
            thread_id: liveThread.id,
            kind: "mark_read",
            payload_json: null,
          }),
        ).then(onSettled, onFailed);
      } catch {
        onFailed();
      }
    },
    [api, resolvedCategories],
  );

  // "Open next thread" is a deliberate reader navigation. Only mark a
  // successfully displayed destination, never a passive refresh or skipped row.
  useEffect(() => {
    const id = autoAdvanceId.current;
    if (!id) return;
    if (!isTwoPane || !reading || selectedThread?.id !== id || !selectedThread.is_unread ||
        failedThreadIds[id]) {
      autoAdvanceId.current = null;
      return;
    }
    if (workspaceHidden || isLoadingThread || readerSettling || !isSelectedThreadResolved) return;
    const timer = window.setTimeout(() => {
      if (autoAdvanceId.current !== id) return;
      autoAdvanceId.current = null;
      autoMarkThreadRead(selectedThread);
    }, READER_BURST_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [isTwoPane, reading, selectedThread, failedThreadIds, workspaceHidden,
    isLoadingThread, readerSettling, isSelectedThreadResolved, autoMarkThreadRead]);

  const handleToggleUnread = useCallback(
    (thread: Thread) => {
      if (thread.is_unread) {
        if (manuallyMarkedUnreadRef.current === thread.id) {
          manuallyMarkedUnreadRef.current = null;
        }
        runOptimisticOp(thread, "mark_read");
      } else {
        manuallyMarkedUnreadRef.current = thread.id;
        runOptimisticOp(thread, "mark_unread");
      }
    },
    [runOptimisticOp],
  );

  const threadsRef = useRef(state.threads);
  threadsRef.current = state.threads;
  const toastRef = useRef(state.toast);
  toastRef.current = state.toast;

  const applySweepUndoResult = useCallback((runId: string, restoredIds: string[]) => {
    const restoredSet = new Set(restoredIds);
    const snap = sweepSnapshotsRef.current.get(runId);
    sweepSnapshotsRef.current.delete(runId);
    if (restoredSet.size > 0) {
      dispatch({
        type: "SET_THREADS",
        threads: threadsRef.current.map((thread) => {
          if (!restoredSet.has(thread.id)) return thread;
          const prev = snap?.get(thread.id);
          return {
            ...thread,
            is_archived: prev ? prev.is_archived : false,
            is_unread: prev ? prev.is_unread : thread.is_unread,
          };
        }),
        categories: allCategories,
      });
    }
    dispatch({
      type: "SHOW_TOAST",
      toast: {
        localId: `sweep-undone-${runId}`,
        message:
          restoredIds.length === 1
            ? "Restored 1 swept thread"
            : `Restored ${restoredIds.length} swept threads`,
        canUndo: false,
      },
    });
  }, [allCategories]);

  const handleUndoSweepRun = useCallback(
    async (runId: string) => {
      if (!api.undoSweepRun) return;
      try {
        const result = await api.undoSweepRun(runId);
        applySweepUndoResult(runId, result.restored_thread_ids);
      } catch {
        dispatch({
          type: "SHOW_TOAST",
          toast: {
            localId: `sweep-${runId}`,
            message: "Undo failed. Try again.",
            canUndo: true,
            sweepRunId: runId,
          },
        });
      }
    },
    [api, applySweepUndoResult],
  );

  const handleUndo = useCallback((id?: string) => {
    const activeToast = toastRef.current;
    if (
      activeToast?.sweepRunId &&
      activeToast.canUndo &&
      (id === undefined || id === activeToast.localId)
    ) {
      void handleUndoSweepRun(activeToast.sweepRunId);
      return;
    }
    const index = id ? undoEntriesRef.current.findIndex((entry) => entry.localId === id) : 0;
    if (index < 0) return;
    const [top] = undoEntriesRef.current.splice(index, 1);
    if (!top) return;
    flushReaderBurst(true);
    resetTriageBurst();
    inTurnRemovedIdsRef.current.delete(top.threadId);
    selectedThreadIdRef.current = top.threadId;
    if (top.kind === "mark_read") {
      manuallyMarkedUnreadRef.current = top.threadId;
    } else if (top.kind === "mark_unread" && manuallyMarkedUnreadRef.current === top.threadId) {
      manuallyMarkedUnreadRef.current = null;
    }
    const restoresRowToList =
      top.kind === "archive" ||
      top.kind === "trash" ||
      top.kind === "mark_spam" ||
      top.kind === "unmark_spam" ||
      top.kind === "snooze" ||
      top.kind === "unsnooze" ||
      top.kind === "unarchive" ||
      top.kind === "unstar" ||
      top.kind === "move_category";
    if (restoresRowToList) {
      prepareUndoShift();
      deferSnapshotsForTriageMotion();
    }
    triageChannelRef.current?.postMessage({ type: "removed", id: top.localId } satisfies TriageMessage);
    dispatch({ type: "APPLY_UNDO", localId: top.localId });
    if (restoresRowToList) {
      animateUndo(top.threadId);
    }
    void operations.undo(top.localId).then((result) => {
      if (result !== "failed") {
        if (top.kind === "move_category") {
          const shouldDeleteExtraRule =
            Boolean(top.createdRuleId) &&
            Boolean(api.deleteSenderRule) &&
            (Boolean(top.ruleReplacedViaToast) || !api.revertMoveCategorySenderRule);
          if (shouldDeleteExtraRule && top.createdRuleId && api.deleteSenderRule) {
            void Promise.resolve(api.deleteSenderRule(top.createdRuleId)).catch(() => {});
          }
          createdRuleIdByLocalIdRef.current.delete(top.localId);
          resolvedSenderKeyByLocalIdRef.current.delete(top.localId);
          ruleOverrideByLocalIdRef.current.delete(top.localId);
          onSenderRulesChanged?.();
        }
        dispatch({ type: "TRIAGE_SETTLED", localId: top.localId, phase: "undo" });
        triageChannelRef.current?.postMessage({ type: "settled", id: top.localId, threadId: top.threadId } satisfies TriageMessage);
        return;
      }
      undoEntriesRef.current = [top, ...undoEntriesRef.current].slice(0, 25);
      triageChannelRef.current?.postMessage({ type: "retry", id: top.localId } satisfies TriageMessage);
      dispatch({ type: "UNDO_FAILED", entry: top });
    });
  }, [operations, api, onSenderRulesChanged, flushReaderBurst, handleUndoSweepRun, deferSnapshotsForTriageMotion]);

  const handleToggleAlwaysForSender = useCallback(
    (meta: MoveRuleToastMeta) => {
      if (meta.ruleActive) {
        ruleOverrideByLocalIdRef.current.set(meta.opLocalId, "reverted");
        undoEntriesRef.current = undoEntriesRef.current.map((entry) =>
          entry.localId === meta.opLocalId
            ? { ...entry, createdRuleId: null, ruleReplacedViaToast: false }
            : entry,
        );
        dispatch({
          type: "UPDATE_MOVE_RULE_TOAST",
          localId: meta.opLocalId,
          ruleActive: false,
          ruleId: null,
          ruleFromInitialMove: false,
        });
        const revertRule = async () => {
          if (meta.ruleFromInitialMove) {
            const reverted = await operations.revertMoveCategorySenderRule(meta.opLocalId);
            if (!reverted) {
              await operations.waitForOpId(meta.opLocalId);
              const fallbackRuleId =
                meta.ruleId ?? createdRuleIdByLocalIdRef.current.get(meta.opLocalId) ?? null;
              if (fallbackRuleId && api.deleteSenderRule) {
                await api.deleteSenderRule(fallbackRuleId);
              }
            }
          } else if (meta.ruleId && api.deleteSenderRule) {
            await api.deleteSenderRule(meta.ruleId);
          }
          onSenderRulesChanged?.();
        };
        void revertRule().catch(() => {});
      } else {
        ruleOverrideByLocalIdRef.current.set(meta.opLocalId, "replaced");
        dispatch({
          type: "UPDATE_MOVE_RULE_TOAST",
          localId: meta.opLocalId,
          ruleActive: true,
          ruleFromInitialMove: false,
        });
        if (api.upsertSenderRule) {
          const senderKey =
            resolvedSenderKeyByLocalIdRef.current.get(meta.opLocalId) ?? meta.senderKey;
          void Promise.resolve(
            api.upsertSenderRule({
              account_id: meta.accountId,
              sender_key: senderKey,
              subject_pattern: meta.subjectPattern,
              category_id: meta.categoryId,
              source: "correction",
            }),
          )
            .then((created) => {
              undoEntriesRef.current = undoEntriesRef.current.map((entry) =>
                entry.localId === meta.opLocalId
                  ? { ...entry, createdRuleId: created.id, ruleReplacedViaToast: true }
                  : entry,
              );
              dispatch({
                type: "ATTACH_CREATED_RULE_ID",
                localId: meta.opLocalId,
                ruleId: created.id,
                senderKey,
              });
              onSenderRulesChanged?.();
            })
            .catch(() => {});
        }
      }
    },
    [api, operations, onSenderRulesChanged],
  );

  const handleToggleSubjectScope = useCallback(
    (meta: MoveRuleToastMeta) => {
      const nextPattern = meta.subjectPattern ? null : meta.suggestedSubjectPattern;
      ruleOverrideByLocalIdRef.current.set(meta.opLocalId, "replaced");
      dispatch({
        type: "UPDATE_MOVE_RULE_TOAST",
        localId: meta.opLocalId,
        ruleActive: true,
        subjectPattern: nextPattern,
        ruleFromInitialMove: false,
      });
      const replaceRule = async () => {
        if (meta.ruleFromInitialMove) {
          const reverted = await operations.revertMoveCategorySenderRule(meta.opLocalId);
          if (!reverted) {
            await operations.waitForOpId(meta.opLocalId);
            const fallbackRuleId =
              meta.ruleId ?? createdRuleIdByLocalIdRef.current.get(meta.opLocalId) ?? null;
            if (fallbackRuleId && api.deleteSenderRule) {
              await Promise.resolve(api.deleteSenderRule(fallbackRuleId)).catch(() => {});
            }
          }
        } else if (meta.ruleId && api.deleteSenderRule) {
          await Promise.resolve(api.deleteSenderRule(meta.ruleId)).catch(() => {});
        }
        const senderKey =
          resolvedSenderKeyByLocalIdRef.current.get(meta.opLocalId) ?? meta.senderKey;
        if (api.upsertSenderRule) {
          const created = await api.upsertSenderRule({
            account_id: meta.accountId,
            sender_key: senderKey,
            subject_pattern: nextPattern,
            category_id: meta.categoryId,
            source: "correction",
          });
          undoEntriesRef.current = undoEntriesRef.current.map((entry) =>
            entry.localId === meta.opLocalId
              ? { ...entry, createdRuleId: created.id, ruleReplacedViaToast: true }
              : entry,
          );
          dispatch({
            type: "ATTACH_CREATED_RULE_ID",
            localId: meta.opLocalId,
            ruleId: created.id,
            senderKey,
          });
        }
        onSenderRulesChanged?.();
      };
      void replaceRule().catch(() => {});
    },
    [api, operations, onSenderRulesChanged],
  );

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
      flushReaderBurst(true);
      setFocusedBundleId(null);
      setSelectedThreadIds((prev) => (prev.size > 0 ? new Set() : prev));
      selectionAnchorRef.current = thread.id;
      selectedThreadIdRef.current = thread.id;
      if (
        manuallyMarkedUnreadRef.current &&
        manuallyMarkedUnreadRef.current !== thread.id
      ) {
        manuallyMarkedUnreadRef.current = null;
      }
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      autoMarkThreadRead(thread);
      if (singleStage) setReading(true);
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails, singleStage, setReading, autoMarkThreadRead, flushReaderBurst],
  );

  const lastHandledScheduledSeqRef = useRef<number>(0);
  useEffect(() => {
    if (
      !openScheduledRequest ||
      openScheduledRequest.seq === lastHandledScheduledSeqRef.current
    ) {
      return;
    }
    lastHandledScheduledSeqRef.current = openScheduledRequest.seq;
    const target = scheduledSends.find((item) => item.id === openScheduledRequest.queueId);
    const targetAccountId = target?.account_id ?? openScheduledRequest.accountId ?? null;
    const nextAccountId =
      state.accountId !== ALL_ACCOUNT_ID &&
      (!targetAccountId || state.accountId !== targetAccountId)
        ? ALL_ACCOUNT_ID
        : state.accountId;
    if (state.folder !== "drafts" || nextAccountId !== state.accountId) {
      dispatch({
        type: "SET_ACCOUNT_FOLDER",
        accountId: nextAccountId,
        folder: "drafts",
        categories: allCategories,
      });
      onFolderChange?.("drafts", nextAccountId);
    }
    setSearchOpen(false);
    setSearchSelection(null);
  }, [
    openScheduledRequest,
    scheduledSends,
    state.folder,
    state.accountId,
    allCategories,
    onFolderChange,
  ]);

  const lastHandledOpenSeqRef = useRef<number>(0);
  useEffect(() => {
    if (!openThreadRequest || openThreadRequest.seq === lastHandledOpenSeqRef.current) {
      return;
    }
    const target = state.threads.find((t) => t.id === openThreadRequest.threadId);
    if (!target || target.is_trashed) return;
    lastHandledOpenSeqRef.current = openThreadRequest.seq;
    // External opens (notifications and calendar links) take precedence over
    // an earlier search result or filter that would hide the requested mail.
    setSearchOpen(false);
    setSearchSelection(null);
    if (!isUrgentThread(target)) setUrgentOnlyFilter(false);
    if (activeSmartRuleId && !target.decision_signals?.smart_rule_ids?.includes(activeSmartRuleId)) {
      setActiveSmartRuleId(null);
    }
    let effectiveScoped = scopedAccountIds;
    if (scopedAccountIds !== null && !scopedAccountIds.has(target.account_id)) {
      const owningSpaceId = resolveSpaceForAccount(target.account_id, spaces, accounts);
      effectiveScoped = resolveScopedAccountIds(owningSpaceId, spaces, accounts);
      if (controlledActiveSpaceId === undefined) {
        setInternalSpaceId(owningSpaceId);
      }
      onActiveSpaceChange?.(owningSpaceId);
      prevScopedKeyRef.current = effectiveScoped
        ? Array.from(effectiveScoped).sort().join("\0")
        : "__all__";
      dispatch({
        type: "SET_SPACE_SCOPE",
        scopedAccountIds: effectiveScoped,
        accountId: ALL_ACCOUNT_ID,
        categories: allCategories,
      });
    }
    const targetFolder: AccountFolder = isSpamThread(target)
      ? "spam"
      : target.snoozed_until
        ? "snoozed"
        : target.is_archived
          ? (isSentOnlyThread(target) ? "sent" : "archived")
          : "inbox";
    const needsAccountOrFolderSwitch =
      state.folder !== targetFolder ||
      (state.accountId !== ALL_ACCOUNT_ID && state.accountId !== target.account_id);
    const nextAccountId =
      state.accountId !== ALL_ACCOUNT_ID && state.accountId !== target.account_id
        ? ALL_ACCOUNT_ID
        : state.accountId;
    if (needsAccountOrFolderSwitch) {
      dispatch({
        type: "SET_ACCOUNT_FOLDER",
        accountId: nextAccountId,
        folder: targetFolder,
        categories: allCategories,
      });
      onFolderChange?.(targetFolder, nextAccountId);
    }
    if (targetFolder === "inbox") {
      const visibleInCurrentCategory =
        state.folder === "inbox" &&
        filterInboxThreads([target], {
          accountId: nextAccountId,
          scopedAccountIds: effectiveScoped,
          categoryId: state.categoryId,
          subCategoryId: state.subCategoryId,
          categories: allCategories,
          folder: "inbox",
        }).length > 0;
      if (!visibleInCurrentCategory) {
        dispatch({
          type: "SET_CATEGORY",
          categoryId: target.category_id ?? ALL_CATEGORY_ID,
          subCategoryId: null,
          categories: allCategories,
        });
      }
    }
    handleSelectThread(target);
  }, [
    openThreadRequest,
    activeSmartRuleId,
    state.threads,
    state.folder,
    state.accountId,
    state.categoryId,
    state.subCategoryId,
    allCategories,
    handleSelectThread,
  ]);

  const handleToggleMultiSelect = useCallback((thread: Thread) => {
    selectionAnchorRef.current = thread.id;
    setSelectedThreadIds((prev) => {
      const next = new Set(prev);
      if (next.has(thread.id)) next.delete(thread.id);
      else next.add(thread.id);
      return next;
    });
  }, []);

  const handleRangeSelect = useCallback(
    (thread: Thread) => {
      const anchorId =
        selectionAnchorRef.current ??
        selectedThread?.id ??
        visibleThreads[0]?.id ??
        thread.id;
      if (!selectionAnchorRef.current) {
        selectionAnchorRef.current = anchorId;
      }
      const anchorIdx = visibleThreads.findIndex((t) => t.id === anchorId);
      const targetIdx = visibleThreads.findIndex((t) => t.id === thread.id);
      if (anchorIdx < 0 || targetIdx < 0) {
        setSelectedThreadIds(new Set([thread.id]));
        return;
      }
      const start = Math.min(anchorIdx, targetIdx);
      const end = Math.max(anchorIdx, targetIdx);
      setSelectedThreadIds(
        new Set(visibleThreads.slice(start, end + 1).map((t) => t.id)),
      );
    },
    [visibleThreads, selectedThread],
  );

  const handleSelectAllVisible = useCallback(() => {
    setSelectedThreadIds(new Set(visibleThreads.map((t) => t.id)));
  }, [visibleThreads]);

  const handleClearSelection = useCallback(() => {
    selectionAnchorRef.current = null;
    setSelectedThreadIds(new Set());
  }, []);

  const selectedThreadsForBulk = useMemo(
    () => canSelectRows ? visibleThreads.filter((t) => selectedThreadIds.has(t.id)) : [],
    [canSelectRows, visibleThreads, selectedThreadIds],
  );
  const bulkAnyUnread = useMemo(
    () => selectedThreadsForBulk.some((t) => t.is_unread),
    [selectedThreadsForBulk],
  );
  const bulkAllStarred = useMemo(
    () =>
      selectedThreadsForBulk.length > 0 &&
      selectedThreadsForBulk.every((t) => t.is_starred),
    [selectedThreadsForBulk],
  );
  const bulkAllArchived = useMemo(
    () => shouldMoveToInbox(selectedThreadsForBulk),
    [selectedThreadsForBulk],
  );
  const bulkAllSpam = useMemo(
    () =>
      selectedThreadsForBulk.length > 0 &&
      selectedThreadsForBulk.every((t) => isSpamThread(t)),
    [selectedThreadsForBulk],
  );

  const handleBulkArchive = useCallback(
    (targets: Thread[], source: TriageInputSource = "pointer") => {
      if (targets.length === 0) return;
      const allArchived = shouldMoveToInbox(targets);
      for (const thread of targets) {
        const kind = archiveToggleKind(thread);
        if (allArchived || kind === "archive") {
          runOptimisticOp(thread, kind, null, undefined, { source, batch: true });
        }
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [runOptimisticOp],
  );

  const handleBulkTrash = useCallback(
    (targets: Thread[], source: TriageInputSource = "pointer") => {
      if (targets.length === 0) return;
      for (const thread of targets) {
        runOptimisticOp(thread, "trash", null, undefined, { source, batch: true });
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [runOptimisticOp],
  );

  const handleBulkMarkSpam = useCallback(
    (targets: Thread[]) => {
      if (targets.length === 0) return;
      for (const thread of targets) {
        if (!isSpamThread(thread)) {
          runOptimisticOp(thread, "mark_spam");
        }
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [runOptimisticOp],
  );

  const handleBulkUnmarkSpam = useCallback(
    (targets: Thread[]) => {
      if (targets.length === 0) return;
      for (const thread of targets) {
        if (isSpamThread(thread)) {
          runOptimisticOp(thread, "unmark_spam");
        }
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [runOptimisticOp],
  );

  const handleBulkMarkUnread = useCallback(
    (targets: Thread[], unread: boolean) => {
      for (const thread of targets) {
        if (unread) {
          if (selectedThreadIdRef.current === thread.id) {
            manuallyMarkedUnreadRef.current = thread.id;
          }
        } else if (manuallyMarkedUnreadRef.current === thread.id) {
          manuallyMarkedUnreadRef.current = null;
        }
        if (thread.is_unread !== unread) {
          runOptimisticOp(thread, unread ? "mark_unread" : "mark_read");
        }
      }
    },
    [runOptimisticOp],
  );

  const handleBulkStar = useCallback(
    (targets: Thread[], starred: boolean) => {
      for (const thread of targets) {
        if (thread.is_starred !== starred) {
          runOptimisticOp(thread, starred ? "star" : "unstar");
        }
      }
    },
    [runOptimisticOp],
  );

  const handleBulkToggleNeedsReply = useCallback(
    (targets: Thread[], needsReply: boolean) => {
      if (targets.length === 0) return;
      const changedIds = new Set<string>();
      for (const thread of targets) {
        if (isThreadNeedsReply(thread) !== needsReply) {
          runOptimisticOp(thread, "set_needs_reply", { needs_reply: needsReply });
          changedIds.add(thread.id);
        }
      }
      if (changedIds.size > 0 && isNeedsReplyCategory(state.categoryId) && !needsReply) {
        setSelectedThreadIds((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set(prev);
          for (const id of changedIds) next.delete(id);
          return next;
        });
      }
    },
    [runOptimisticOp, state.categoryId],
  );

  const handleBulkMoveCategory = useCallback(
    (targets: Thread[], categoryId: string) => {
      if (isSpamCategory({ id: categoryId, slug: categoryId })) {
        handleBulkMarkSpam(targets);
        return;
      }
      if (isNeedsReplyCategory(categoryId)) {
        handleBulkToggleNeedsReply(targets, true);
        return;
      }
      const targetIsSubLabel = isUpdatesSubCategory(categoryId);
      const targetIsTopLevel = isTopLevelTabRef(categoryId);
      const targetSlug = normalizeCategorySlug(categoryId);
      const movedIds = new Set<string>();
      for (const thread of targets) {
        const alreadyMatches = targetIsSubLabel
          ? isUpdatesThread(thread) && resolveThreadSubCategorySlug(thread) === targetSlug
          : normalizeCategorySlug(thread.category_id) === targetSlug;
        if (!alreadyMatches) {
          const senderKey = extractPrimarySenderEmail(thread, selfEmails);
          const tabSource = accountTabSources?.[thread.account_id] ?? "hearth";
          const isGmailLocalOnly = targetIsTopLevel && tabSource === "gmail";
          runOptimisticOp(thread, "move_category", {
            category_id: categoryId,
            ...(isGmailLocalOnly
              ? {
                  create_sender_rule: false,
                  refile_siblings: false,
                }
              : senderKey
                ? {
                    create_sender_rule: true,
                    sender_key: senderKey,
                    subject_pattern: null,
                    refile_siblings: true,
                  }
                : {}),
          });
          movedIds.add(thread.id);
        }
      }
      if (movedIds.size > 0 && state.categoryId !== ALL_CATEGORY_ID) {
        setSelectedThreadIds((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set(prev);
          for (const id of movedIds) next.delete(id);
          return next;
        });
      }
    },
    [
      runOptimisticOp,
      handleBulkMarkSpam,
      handleBulkToggleNeedsReply,
      selfEmails,
      accountTabSources,
      state.categoryId,
    ],
  );

  const handleToggleBundleExpanded = useCallback((bundle: NotificationBundle) => {
    setFocusedBundleId(bundle.id);
    setExpandedBundleIds((prev) => {
      const next = new Set(prev);
      if (next.has(bundle.id)) next.delete(bundle.id);
      else next.add(bundle.id);
      return next;
    });
  }, []);

  const handleToggleSenderBundle = useCallback(
    (senderKey: string, enabled: boolean, displayName?: string | null) => {
      const normalized = senderKey.trim().toLowerCase();
      setLocalBundlePrefs((prev) => {
        const exists = prev.some(
          (p) => p.sender_key.trim().toLowerCase() === normalized,
        );
        const now = Math.floor(Date.now() / 1000);
        if (exists) {
          return prev.map((p) =>
            p.sender_key.trim().toLowerCase() === normalized
              ? {
                  ...p,
                  enabled,
                  display_name: displayName ?? p.display_name,
                  updated_at: now,
                }
              : p,
          );
        }
        return [
          ...prev,
          {
            sender_key: normalized,
            display_name: displayName ?? null,
            enabled,
            updated_at: now,
          },
        ];
      });
      if (!enabled) {
        setFocusedBundleId((curr) =>
          curr?.startsWith(`bundle:${normalized}:`) ? null : curr,
        );
      }
      if (onSetSenderBundleEnabled) {
        void Promise.resolve(
          onSetSenderBundleEnabled(normalized, enabled, displayName ?? null),
        ).catch(() => {});
      }
    },
    [onSetSenderBundleEnabled],
  );

  const handleActivateFocused = useCallback((): boolean => {
    if (isNotificationsCategory && focusedItem?.kind === "bundle") {
      handleToggleBundleExpanded(focusedItem.bundle);
      return true;
    }
    return false;
  }, [isNotificationsCategory, focusedItem, handleToggleBundleExpanded]);

  const handleOpenSelectedThread = useCallback(
    (thread: Thread) => {
      selectionAnchorRef.current = thread.id;
      selectedThreadIdRef.current = thread.id;
      if (
        manuallyMarkedUnreadRef.current &&
        manuallyMarkedUnreadRef.current !== thread.id
      ) {
        manuallyMarkedUnreadRef.current = null;
      }
      dispatch({ type: "SELECT_THREAD", threadId: thread.id });
      autoMarkThreadRead(thread);
      if (singleStage) setReading(true);
      onOpenThread?.(thread);
      loadThreadDetails(thread);
    },
    [onOpenThread, loadThreadDetails, singleStage, setReading, autoMarkThreadRead],
  );

  const handleMoveSelection = useCallback(
    (delta: 1 | -1) => {
      // After J/K or an arrow, Enter belongs to the new selection. Until
      // then, Enter on a focused filter or action still activates that button.
      if (document.activeElement?.closest(".smart-filter-strip, .thread-row, .reader-toolbar")) {
        const pane = singleStageRef.current && readingRef.current ? readerRef : listRef;
        pane.current?.focus({ preventScroll: true });
      }
      flushReaderBurst(true);
      selectionAnchorRef.current = null;
      // Keep the next keyboard target stable while J/K repeats.
      if (navigationTimer.current !== null) window.clearTimeout(navigationTimer.current);
      navigationTimer.current = window.setTimeout(() => {
        navigationTimer.current = null;
        flushQueuedSnapshotIfIdle();
      }, 140);
      const hasBundleRows =
        isNotificationsCategory &&
        listItems.some((item) => item.kind === "bundle");
      if (hasBundleRows && listItems.length > 0) {
        const currentIdx = listItems.findIndex((item) => item.id === focusedItemId);
        const nextIdx =
          currentIdx === -1
            ? 0
            : Math.max(0, Math.min(listItems.length - 1, currentIdx + delta));
        const nextItem = listItems[nextIdx];
        if (nextItem) {
          if (nextItem.kind === "bundle") {
            setFocusedBundleId(nextItem.id);
            const lead = nextItem.bundle.threads[0];
            if (lead) {
              selectedThreadIdRef.current = lead.id;
              dispatch({ type: "SELECT_THREAD", threadId: lead.id });
            }
          } else {
            setFocusedBundleId(null);
            if (nextItem.thread.id !== selectedThreadIdRef.current) {
              selectedThreadIdRef.current = nextItem.thread.id;
              if (
                manuallyMarkedUnreadRef.current &&
                manuallyMarkedUnreadRef.current !== nextItem.thread.id
              ) {
                manuallyMarkedUnreadRef.current = null;
              }
              if (!singleStageRef.current || readingRef.current) {
                autoMarkThreadRead(nextItem.thread);
              }
            }
            dispatch({ type: "SELECT_THREAD", threadId: nextItem.thread.id });
          }
        }
        return;
      }
      const currentId = selectedThreadIdRef.current;
      if (visibleThreads.length > 0) {
        const currentIdx = visibleThreads.findIndex((t) => t.id === currentId);
        const nextIdx =
          currentIdx === -1
            ? 0
            : Math.max(0, Math.min(visibleThreads.length - 1, currentIdx + delta));
        const nextThread = visibleThreads[nextIdx];
        if (nextThread && nextThread.id !== currentId) {
          selectedThreadIdRef.current = nextThread.id;
          if (
            manuallyMarkedUnreadRef.current &&
            manuallyMarkedUnreadRef.current !== nextThread.id
          ) {
            manuallyMarkedUnreadRef.current = null;
          }
          if (!singleStageRef.current || readingRef.current) {
            autoMarkThreadRead(nextThread);
          }
        }
        if (filteringInbox) {
          dispatch({ type: "SELECT_THREAD", threadId: nextThread.id });
          return;
        }
      }
      if (filteringInbox) return;
      dispatch({
        type: "MOVE_SELECTION",
        delta,
        categories: resolvedCategories,
      });
    },
    [
      resolvedCategories,
      visibleThreads,
      filteringInbox,
      autoMarkThreadRead,
      isNotificationsCategory,
      listItems,
      focusedItemId,
      flushReaderBurst,
      flushQueuedSnapshotIfIdle,
    ],
  );

  const handleExtendSelection = useCallback(
    (delta: 1 | -1) => {
      if (visibleThreads.length === 0) return;
      const currentIdx = Math.max(
        0,
        visibleThreads.findIndex((t) => t.id === selectedThread?.id),
      );
      let anchorId = selectionAnchorRef.current;
      if (!anchorId || !visibleThreads.some((t) => t.id === anchorId)) {
        anchorId = visibleThreads[currentIdx].id;
        selectionAnchorRef.current = anchorId;
      }
      const anchorIdx = visibleThreads.findIndex((t) => t.id === anchorId);
      const nextIdx = Math.max(0, Math.min(visibleThreads.length - 1, currentIdx + delta));
      const start = Math.min(anchorIdx, nextIdx);
      const end = Math.max(anchorIdx, nextIdx);
      setSelectedThreadIds(
        new Set(visibleThreads.slice(start, end + 1).map((t) => t.id)),
      );
      dispatch({ type: "SELECT_THREAD", threadId: visibleThreads[nextIdx].id });
    },
    [visibleThreads, selectedThread],
  );

  const handleScrollReader = useCallback((direction: 1 | -1) => {
    const scroller = readerRef.current?.querySelector<HTMLElement>(".reader-scroll");
    if (!scroller) return;
    const step = Math.max(120, Math.round((scroller.clientHeight || 400) * 0.8));
    if (typeof scroller.scrollBy === "function") {
      scroller.scrollBy({ top: direction * step, behavior: "smooth" });
    } else {
      scroller.scrollTop += direction * step;
    }
  }, []);

  const handleOpenMovePicker = useCallback(
    (targets?: Thread[]) => {
      const resolved =
        targets && targets.length > 0
          ? targets
          : selectedThreadsForBulk.length > 0
            ? selectedThreadsForBulk
            : selectedThread
              ? [selectedThread]
              : [];
      if (resolved.length > 0) {
        setMovePickerTargets(resolved);
      }
    },
    [selectedThreadsForBulk, selectedThread],
  );

  const handleOpenSnoozePicker = useCallback(
    (targets?: Thread[]) => {
      const resolved =
        targets && targets.length > 0
          ? targets
          : selectedThreadsForBulk.length > 0
            ? selectedThreadsForBulk
            : selectedThread
              ? [selectedThread]
              : [];
      if (resolved.length > 0) {
        setSnoozePickerTargets(resolved);
      }
    },
    [selectedThreadsForBulk, selectedThread],
  );

  const handleSnoozeTargets = useCallback(
    (snoozedUntilIso: string) => {
      const targets = snoozePickerTargets ?? [];
      setSnoozePickerTargets(null);
      if (targets.length === 0) return;
      for (const thread of targets) {
        runOptimisticOp(thread, "snooze", { snoozed_until: snoozedUntilIso });
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [snoozePickerTargets, runOptimisticOp],
  );

  const handleUnsnoozeTargets = useCallback(
    (targets: Thread[]) => {
      setSnoozePickerTargets(null);
      if (targets.length === 0) return;
      for (const thread of targets) {
        runOptimisticOp(thread, "unsnooze", null);
      }
      setSelectedThreadIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const thread of targets) next.delete(thread.id);
        return next;
      });
    },
    [runOptimisticOp],
  );

  const handleThreadUnsubscribe = useCallback(
    async (
      thread: Thread,
      info: import("../../contracts").UnsubscribeInfo,
      alsoArchive: boolean,
    ) => {
      if (!onUnsubscribeThread) return null;
      const res = await onUnsubscribeThread(thread, info);
      if (alsoArchive && !thread.is_archived) {
        runOptimisticOp(thread, "archive");
      }
      return res;
    },
    [onUnsubscribeThread, runOptimisticOp],
  );

  const handleSwitchCategory = useCallback(
    (categoryId: string) => {
      flushReaderBurst(true);
      manuallyMarkedUnreadRef.current = null;
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      if (isSpamCategory({ id: categoryId, slug: categoryId })) {
        dispatch({
          type: "SET_ACCOUNT_FOLDER",
          accountId: state.accountId,
          folder: "spam",
          categories: resolvedCategories,
        });
        onFolderChange?.("spam", state.accountId);
        return;
      }
      dispatch({
        type: "SET_CATEGORY",
        categoryId,
        categories: resolvedCategories,
      });
      if (state.folder !== "inbox") {
        onFolderChange?.("inbox", state.accountId);
      }
    },
    [resolvedCategories, state.folder, state.accountId, onFolderChange, flushReaderBurst],
  );

  const handleCycleCategory = useCallback(
    (delta: 1 | -1) => {
      if (cycleCategoryIds.length === 0) return;
      flushReaderBurst(true);
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      let nextCategoryId: string;
      if (state.folder !== "inbox") {
        nextCategoryId =
          delta > 0
            ? cycleCategoryIds[0]
            : cycleCategoryIds[cycleCategoryIds.length - 1];
      } else {
        const currentIdx = cycleCategoryIds.findIndex(
          (id) =>
            id === state.categoryId ||
            (id !== ALL_CATEGORY_ID &&
              state.categoryId !== ALL_CATEGORY_ID &&
              normalizeCategorySlug(id) === normalizeCategorySlug(state.categoryId)),
        );
        const baseIdx = currentIdx >= 0 ? currentIdx : 0;
        const nextIdx =
          (baseIdx + delta + cycleCategoryIds.length) % cycleCategoryIds.length;
        nextCategoryId = cycleCategoryIds[nextIdx];
      }
      manuallyMarkedUnreadRef.current = null;
      dispatch({
        type: "SET_CATEGORY",
        categoryId: nextCategoryId,
        categories: resolvedCategories,
      });
      if (state.folder !== "inbox") {
        onFolderChange?.("inbox", state.accountId);
      }
    },
    [cycleCategoryIds, state.folder, state.categoryId, state.accountId, resolvedCategories, onFolderChange, flushReaderBurst],
  );

  const handlePrevCategory = useCallback(() => handleCycleCategory(-1), [handleCycleCategory]);
  const handleNextCategory = useCallback(() => handleCycleCategory(1), [handleCycleCategory]);

  const handleSwitchUpdatesSubCategory = useCallback(
    (subCategoryId: string) => {
      flushReaderBurst(true);
      manuallyMarkedUnreadRef.current = null;
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      dispatch({
        type: "SET_SUB_CATEGORY",
        subCategoryId: subCategoryId === ALL_CATEGORY_ID ? null : subCategoryId,
        categories: allCategories,
      });
      if (state.folder !== "inbox") {
        onFolderChange?.("inbox", state.accountId);
      }
    },
    [allCategories, state.folder, state.accountId, onFolderChange, flushReaderBurst],
  );

  const handleCycleUpdatesSubCategory = useCallback(
    (delta: 1 | -1) => {
      if (updatesSubCycleIds.length === 0) return;
      const currentKey = state.subCategoryId ?? ALL_CATEGORY_ID;
      const currentIdx = updatesSubCycleIds.findIndex(
        (id) =>
          id === currentKey ||
          (id !== ALL_CATEGORY_ID &&
            normalizeCategorySlug(id) === normalizeCategorySlug(currentKey)),
      );
      const baseIdx = currentIdx >= 0 ? currentIdx : 0;
      const nextIdx =
        (baseIdx + delta + updatesSubCycleIds.length) % updatesSubCycleIds.length;
      const nextId = updatesSubCycleIds[nextIdx];
      handleSwitchUpdatesSubCategory(nextId);
    },
    [updatesSubCycleIds, state.subCategoryId, handleSwitchUpdatesSubCategory],
  );

  const handlePrevUpdatesSubCategory = useCallback(
    () => handleCycleUpdatesSubCategory(-1),
    [handleCycleUpdatesSubCategory],
  );
  const handleNextUpdatesSubCategory = useCallback(
    () => handleCycleUpdatesSubCategory(1),
    [handleCycleUpdatesSubCategory],
  );

  const handleSwitchSpace = useCallback(
    (nextSpaceId: string) => {
      const targetSpace =
        nextSpaceId !== ALL_SPACE_ID
          ? spaces.find((s) => s.id === nextSpaceId) ?? null
          : null;
      const targetId = targetSpace ? targetSpace.id : ALL_SPACE_ID;
      const nextScoped = resolveScopedAccountIds(targetId, spaces, accounts);
      flushReaderBurst(true);
      manuallyMarkedUnreadRef.current = null;
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      if (controlledActiveSpaceId === undefined) {
        setInternalSpaceId(targetId);
      }
      onActiveSpaceChange?.(targetId);
      prevScopedKeyRef.current = nextScoped
        ? Array.from(nextScoped).sort().join("\0")
        : "__all__";
      dispatch({
        type: "SET_SPACE_SCOPE",
        scopedAccountIds: nextScoped,
        accountId: ALL_ACCOUNT_ID,
        categories: resolvedCategories,
      });
      setSpaceAnnouncement(
        targetSpace ? `Switched to ${targetSpace.name} space` : "Switched to All",
      );
      onFolderChange?.(state.folder, ALL_ACCOUNT_ID);
    },
    [
      spaces,
      accounts,
      controlledActiveSpaceId,
      onActiveSpaceChange,
      resolvedCategories,
      state.folder,
      onFolderChange,
      flushReaderBurst,
    ],
  );

  const handleCycleSpace = useCallback(() => {
    if (spaces.length === 0) return;
    handleSwitchSpace(getNextSpaceId(resolvedActiveSpaceId, spaces));
  }, [spaces, resolvedActiveSpaceId, handleSwitchSpace]);

  const handleSwitchAccount = useCallback(
    (accountId: string) => {
      flushReaderBurst(true);
      manuallyMarkedUnreadRef.current = null;
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      if (
        accountId !== ALL_ACCOUNT_ID &&
        scopedAccountIds !== null &&
        !scopedAccountIds.has(accountId)
      ) {
        const owningSpaceId = resolveSpaceForAccount(accountId, spaces, accounts);
        const nextScoped = resolveScopedAccountIds(owningSpaceId, spaces, accounts);
        if (controlledActiveSpaceId === undefined) {
          setInternalSpaceId(owningSpaceId);
        }
        onActiveSpaceChange?.(owningSpaceId);
        prevScopedKeyRef.current = nextScoped
          ? Array.from(nextScoped).sort().join("\0")
          : "__all__";
        dispatch({
          type: "SET_SPACE_SCOPE",
          scopedAccountIds: nextScoped,
          accountId,
          categories: resolvedCategories,
        });
        const owningSpace =
          owningSpaceId !== ALL_SPACE_ID
            ? spaces.find((s) => s.id === owningSpaceId) ?? null
            : null;
        setSpaceAnnouncement(
          owningSpace ? `Switched to ${owningSpace.name} space` : "Switched to All",
        );
        onFolderChange?.(state.folder, accountId);
        return;
      }
      dispatch({
        type: "SET_ACCOUNT",
        accountId,
        categories: resolvedCategories,
      });
      onFolderChange?.(state.folder, accountId);
    },
    [
      scopedAccountIds,
      spaces,
      accounts,
      controlledActiveSpaceId,
      onActiveSpaceChange,
      resolvedCategories,
      state.folder,
      onFolderChange,
      flushReaderBurst,
    ],
  );

  const handleSelectFolder = useCallback(
    (folder: AccountFolder) => {
      flushReaderBurst(true);
      manuallyMarkedUnreadRef.current = null;
      if (isTwoPaneRef.current && readingRef.current) {
        setReading(false);
      }
      dispatch({
        type: "SET_ACCOUNT_FOLDER",
        accountId: state.accountId,
        folder,
        categories: resolvedCategories,
      });
      onFolderChange?.(folder, state.accountId);
    },
    [resolvedCategories, state.accountId, onFolderChange, flushReaderBurst],
  );

  useEffect(() => {
    if (
      !shortcutsEnabled ||
      state.paletteOpen ||
      searchOpen ||
      movePickerOpen ||
      snoozePickerOpen ||
      sweepModalOpen ||
      shortcutsHudOpen
    ) {
      setCtrlHeld(false);
      return;
    }
    const win = isWindows();
    let holdTimer: number | null = null;
    let cancelled = false;
    let revealed = false;

    const clearHoldTimer = () => {
      if (holdTimer !== null) {
        window.clearTimeout(holdTimer);
        holdTimer = null;
      }
    };

    const resetCtrlHold = (resetCancelled = true) => {
      clearHoldTimer();
      revealed = false;
      if (resetCancelled) {
        cancelled = false;
      }
      setCtrlHeld(false);
    };

    const isEditableCtrlTarget = (target: HTMLElement | null) =>
      Boolean(
        target &&
          (target.isContentEditable ||
            target.closest(
              'input, textarea, select, [contenteditable="true"], [contenteditable=""]',
            )),
      );

    const onKeyDown = (event: KeyboardEvent) => {
      if (!win) {
        if (event.key !== "Control" || event.metaKey || event.altKey) return;
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (isEditableCtrlTarget(target)) {
          return;
        }
        setCtrlHeld(true);
        return;
      }

      if (event.key === "Control") {
        if (event.metaKey || event.altKey || event.shiftKey) {
          cancelled = true;
          resetCtrlHold(false);
          return;
        }
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (isEditableCtrlTarget(target)) {
          cancelled = true;
          resetCtrlHold(false);
          return;
        }
        if (cancelled || revealed || holdTimer !== null) {
          return;
        }
        holdTimer = window.setTimeout(() => {
          holdTimer = null;
          revealed = true;
          setCtrlHeld(true);
        }, WINDOWS_CTRL_HOLD_DELAY_MS);
        return;
      }

      // Any other key pressed while Ctrl is held or pending cancels the overlay so
      // normal Windows Ctrl+key shortcuts never flash sidebar chips.
      if (holdTimer !== null || revealed || event.ctrlKey) {
        cancelled = true;
        resetCtrlHold(false);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Control" || !event.ctrlKey) {
        resetCtrlHold(true);
      }
    };
    const clear = () => resetCtrlHold(true);
    const onVisibilityChange = () => {
      if (document.hidden) resetCtrlHold(true);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      clearHoldTimer();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [
    shortcutsEnabled,
    state.paletteOpen,
    searchOpen,
    movePickerOpen,
    snoozePickerOpen,
    sweepModalOpen,
    shortcutsHudOpen,
  ]);

  const [popoutError, setPopoutError] = useState(false);
  const [drafts, setDrafts] = useState<Awaited<ReturnType<typeof savedComposeDrafts>>>([]);
  useEffect(() => {
    if (!nativeWindow || !enableTauriEvents || (!state.paletteOpen && !sweepModalOpen)) return;
    let active = true;
    void savedComposeDrafts(accounts.map((account) => account.id))
      .then((rows) => { if (active) setDrafts(rows); })
      .catch(() => { if (active) setDrafts([]); });
    return () => { active = false; };
  }, [nativeWindow, enableTauriEvents, state.paletteOpen, sweepModalOpen, accounts]);

  const sweepExtraDraftThreadIds = useMemo(() => {
    const ids: string[] = [];
    for (const draft of drafts) {
      try {
        const parsed: unknown = JSON.parse(draft.id);
        if (
          Array.isArray(parsed) &&
          parsed[2] === "reply" &&
          typeof parsed[3] === "string" &&
          parsed[3].trim().length > 0
        ) {
          ids.push(parsed[3]);
        }
      } catch {
        // Ignore non-JSON draft IDs.
      }
    }
    return ids;
  }, [drafts]);

  const defaultComposeAccountId = useMemo(() => {
    if (state.accountId !== ALL_ACCOUNT_ID) return state.accountId;
    if (activeSpace) return spaceAccounts[0]?.id ?? null;
    return null;
  }, [state.accountId, activeSpace, spaceAccounts]);

  const handlePopout = useCallback((thread: Thread) => {
    void openPopout({ kind: "thread", id: thread.id }).catch(() => setPopoutError(true));
  }, []);
  useEffect(() => {
    if (!nativeWindow || !enableTauriEvents || !shortcutsEnabled || state.paletteOpen || searchOpen || movePickerOpen || sweepModalOpen || shortcutsHudOpen) return;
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
          const accountId = defaultComposeAccountId ?? accounts[0]?.id;
          if (accountId) void openPopout({ kind: "compose", id: newComposeId(accountId), accountId })
            .catch(() => setPopoutError(true));
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        if (event.repeat) return;
        const accountId = defaultComposeAccountId ?? accounts[0]?.id;
        if (event.shiftKey && accountId) {
          void openPopout({ kind: "compose", id: newComposeId(accountId), accountId })
            .catch(() => setPopoutError(true));
        } else onCompose?.(defaultComposeAccountId);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "o" && selectedThread && !(event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable=true]"))) {
        event.preventDefault(); handlePopout(selectedThread);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [nativeWindow, enableTauriEvents, shortcutsEnabled, state.paletteOpen, searchOpen, movePickerOpen, shortcutsHudOpen, selectedThread, handlePopout, accounts, defaultComposeAccountId, onCompose]);

  const selectThreadForReply = useCallback(
    (thread: Thread) => {
      if (selectedThreadIdRef.current !== thread.id) {
        selectedThreadIdRef.current = thread.id;
        dispatch({ type: "SELECT_THREAD", threadId: thread.id });
        loadThreadDetails(thread);
      }
    },
    [loadThreadDetails],
  );

  const handleReply = useCallback(
    (thread: Thread, mode?: ReplyMode) => {
      selectThreadForReply(thread);
      if (mode) onReply?.(thread, mode);
      else onReply?.(thread);
    },
    [onReply, selectThreadForReply],
  );

  const handleReplyAll = useCallback(
    (thread: Thread) => {
      selectThreadForReply(thread);
      onReply?.(thread, "replyAll");
    },
    [onReply, selectThreadForReply],
  );

  const handleForward = useCallback(
    (thread: Thread) => {
      selectThreadForReply(thread);
      onReply?.(thread, "forward");
    },
    [onReply, selectThreadForReply],
  );

  const handleCompose = useCallback(() => {
    onCompose?.(defaultComposeAccountId);
  }, [onCompose, defaultComposeAccountId]);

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

  const canSweep = Boolean(
    api.planSweep && api.commitSweepRun && api.undoSweepRun && api.listSweepRuns,
  );

  const sweepScope = useMemo<SweepScopeContext>(() => {
    const parts: string[] = [];
    let accountId: string | null = null;
    let spaceId: string | null = null;
    let categoryId: string | null = null;
    let subCategoryId: string | null = null;

    if (state.accountId !== ALL_ACCOUNT_ID) {
      accountId = state.accountId;
      const acct = accounts.find((a) => a.id === state.accountId);
      if (acct) parts.push(acct.display_name?.trim() || acct.email);
    } else if (activeSpace) {
      spaceId = activeSpace.id;
      parts.push(activeSpace.name);
    }

    if (
      state.folder === "inbox" &&
      state.categoryId &&
      state.categoryId !== ALL_CATEGORY_ID
    ) {
      categoryId = state.categoryId;
      const cat = allCategories.find((c) => c.id === state.categoryId);
      if (cat) parts.push(cat.name);
      if (state.subCategoryId && state.subCategoryId !== ALL_CATEGORY_ID) {
        subCategoryId = state.subCategoryId;
        const sub = updatesSubCategories.find((c) => c.id === state.subCategoryId);
        if (sub) parts.push(sub.name);
      }
    }

    const isNarrow = Boolean(accountId || spaceId || categoryId || subCategoryId);
    return {
      label: isNarrow ? parts.join(" · ") : "All Inbox",
      accountId,
      spaceId,
      categoryId,
      subCategoryId,
      isNarrow,
    };
  }, [
    state.accountId,
    state.folder,
    state.categoryId,
    state.subCategoryId,
    accounts,
    activeSpace,
    allCategories,
    updatesSubCategories,
  ]);

  const handleOpenSweep = useCallback(
    (initialTab: SweepModalTab = "sweep") => {
      if (!canSweep) return;
      setSweepModalTab(initialTab);
    },
    [canSweep],
  );

  const handleSweepCommitted = useCallback(
    (result: {
      run: { id: string; mark_read: boolean };
      archived_count: number;
      archived_thread_ids: string[];
    }) => {
      setSweepModalTab(null);
      const archivedSet = new Set(result.archived_thread_ids);
      const snap = new Map<string, { is_archived: boolean; is_unread: boolean }>();
      for (const thread of threadsRef.current) {
        if (archivedSet.has(thread.id)) {
          snap.set(thread.id, {
            is_archived: thread.is_archived,
            is_unread: thread.is_unread,
          });
        }
      }
      sweepSnapshotsRef.current.set(result.run.id, snap);
      if (sweepSnapshotsRef.current.size > 10) {
        const oldest = sweepSnapshotsRef.current.keys().next().value;
        if (oldest) sweepSnapshotsRef.current.delete(oldest);
      }
      if (archivedSet.size > 0) {
        dispatch({
          type: "SET_THREADS",
          threads: threadsRef.current.map((thread) =>
            archivedSet.has(thread.id)
              ? {
                  ...thread,
                  is_archived: true,
                  is_unread: result.run.mark_read ? false : thread.is_unread,
                }
              : thread,
          ),
          categories: allCategories,
        });
        setSelectedThreadIds((prev) => {
          const next = new Set(prev);
          for (const id of archivedSet) next.delete(id);
          return next;
        });
      }
      dispatch({
        type: "SHOW_TOAST",
        toast: {
          localId: `sweep-${result.run.id}`,
          message:
            result.archived_count === 1
              ? "Swept 1 thread"
              : `Swept ${result.archived_count} threads`,
          canUndo: true,
          sweepRunId: result.run.id,
        },
      });
    },
    [allCategories],
  );

  const toggleStarSelection = useCallback((thread: Thread) => {
    if (selectedThreadsForBulk.length) handleBulkStar(selectedThreadsForBulk, !bulkAllStarred);
    else handleToggleStar(thread);
  }, [selectedThreadsForBulk, bulkAllStarred, handleBulkStar, handleToggleStar]);
  const toggleUnreadSelection = useCallback((thread: Thread) => {
    if (selectedThreadsForBulk.length) handleBulkMarkUnread(selectedThreadsForBulk, !bulkAnyUnread);
    else handleToggleUnread(thread);
  }, [selectedThreadsForBulk, bulkAnyUnread, handleBulkMarkUnread, handleToggleUnread]);

  useInboxShortcuts({
    enabled:
      shortcutsEnabled &&
      !searchOpen &&
      !contextMenuOpen &&
      !movePickerOpen &&
      !snoozePickerOpen &&
      !sweepModalOpen &&
      !shortcutsHudOpen,
    paletteOpen: state.paletteOpen,
    draftsViewActive: state.folder === "drafts",
    categories: visibleTopLevelCategories,
    accounts,
    hasSpaces: spaces.length > 0,
    selectedThread,
    updatesSubCategoriesActive: isUpdatesView,
    onMoveSelection: handleMoveSelection,
    onExtendSelection: canSelectRows ? handleExtendSelection : undefined,
    onToggleSelect: canSelectRows ? handleToggleMultiSelect : undefined,
    onSelectAll: canSelectRows ? handleSelectAllVisible : undefined,
    onActivateFocused: handleActivateFocused,
    onOpenThread: handleOpenSelectedThread,
    onArchive: (thread) => {
      if (selectedThreadsForBulk.length > 0) {
        handleBulkArchive(selectedThreadsForBulk, "keyboard");
      } else {
        const liveTarget = resolveLiveSelectedThread(thread);
        if (liveTarget) {
          handleArchive(liveTarget, "keyboard");
        }
      }
    },
    onTrash: (thread) => {
      if (selectedThreadsForBulk.length > 0) {
        handleBulkTrash(selectedThreadsForBulk, "keyboard");
      } else {
        const liveTarget = resolveLiveSelectedThread(thread);
        if (liveTarget) {
          handleTrash(liveTarget, "keyboard");
        }
      }
    },
    onOpenMovePicker: () => handleOpenMovePicker(),
    onOpenSnoozePicker: () => handleOpenSnoozePicker(),
    onOpenSweep: () => handleOpenSweep("sweep"),
    onUndo: handleUndo,
    onReply: handleReply,
    onReplyAll: handleReplyAll,
    onForward: handleForward,
    onCompose: handleCompose,
    onToggleStar: toggleStarSelection,
    onToggleUnread: toggleUnreadSelection,
    onScrollReader: handleScrollReader,
    onSwitchCategory: handleSwitchCategory,
    onSwitchUpdatesSubCategory: handleSwitchUpdatesSubCategory,
    onPrevUpdatesSubCategory: handlePrevUpdatesSubCategory,
    onNextUpdatesSubCategory: handleNextUpdatesSubCategory,
    onPrevCategory: handlePrevCategory,
    onNextCategory: handleNextCategory,
    onSwitchAccount: handleSwitchAccount,
    onCycleSpace: handleCycleSpace,
    onGoInbox: () => handleSwitchCategory(ALL_CATEGORY_ID),
    onGoCalendar: onSwitchToCalendar ? () => onSwitchToCalendar() : undefined,
    onToggleCalendarPeek: onSwitchToCalendar
      ? () => setCalendarPeekOpen((open) => !open)
      : undefined,
      onGoDrafts: () => handleSelectFolder("drafts"),
    onGoSnoozed: () => handleSelectFolder("snoozed"),
    onGoArchived: () => handleSelectFolder("archived"),
    onGoStarred: () => handleSelectFolder("starred"),
    onTogglePalette: () =>
      dispatch({ type: "SET_PALETTE_OPEN", open: !state.paletteOpen }),
    onClosePalette: () => dispatch({ type: "SET_PALETTE_OPEN", open: false }),
    onOpenSearch: handleOpenSearch,
    onOpenSettings: handleOpenSettings,
    onToggleTheme: handleToggleTheme,
    onToggleShortcutsHud: () => setShortcutsHudOpen((open) => !open),
    onSyncNow: handleSyncNow,
    onEscape: () => {
      if (selectedThreadIds.size > 0) {
        handleClearSelection();
        return;
      }
      if (singleStage && reading && !state.paletteOpen) {
        setReading(false);
      }
    },
  });

  const hydratedThreadsById = useMemo<Record<string, FetchedThread>>(() => {
    if (fetchedThreadsById && Object.keys(loadedFetchedMap).length === 0) {
      return fetchedThreadsById;
    }
    if (!fetchedThreadsById) {
      return loadedFetchedMap;
    }
    return { ...loadedFetchedMap, ...fetchedThreadsById };
  }, [fetchedThreadsById, loadedFetchedMap]);

  const selectedVerificationCode = useMemo(() => {
    if (!selectedThread) return null;
    const fetched =
      (selectedFetchedThread?.thread.id === selectedThread.id
        ? selectedFetchedThread
        : null) ??
      hydratedThreadsById[selectedThread.id] ??
      null;
    return extractVerificationCodeFromThread(selectedThread, fetched)?.code ?? null;
  }, [selectedThread, selectedFetchedThread, hydratedThreadsById]);

  const handleVerificationCodeCopied = useCallback((_thread: Thread, code: string) => {
    if (toastRef.current?.canUndo) return;
    dispatch({
      type: "SHOW_TOAST",
      toast: {
        localId: `otp-copied-${Date.now()}`,
        message: `Copied verification code ${code}`,
        canUndo: false,
      },
    });
  }, []);

  const handleCopyVerificationCodeFromCommand = useCallback(
    (thread: Thread, code: string) => {
      void copyTextToClipboard(code).then((ok) => {
        if (ok) {
          handleVerificationCodeCopied(thread, code);
        }
      });
    },
    [handleVerificationCodeCopied],
  );

  const paletteItems = useMemo(() => {
    const builtIn = buildCommandPaletteItems({
      selectedThread,
      bulkThreads: selectedThreadsForBulk,
      verificationCode: selectedVerificationCode,
      onCopyVerificationCode: handleCopyVerificationCodeFromCommand,
      categories: visibleTopLevelCategories,
      updatesSubCategories,
      accounts,
      spaces,
      canUndo: state.undoStack.length > 0 || Boolean(state.toast?.sweepRunId && state.toast.canUndo),
      onArchive: (thread) => {
        if (selectedThreadsForBulk.length > 0) handleBulkArchive(selectedThreadsForBulk);
        else handleArchive(thread);
      },
      onTrash: (thread) => {
        if (selectedThreadsForBulk.length > 0) handleBulkTrash(selectedThreadsForBulk);
        else handleTrash(thread);
      },
      onMarkSpam: (thread) => {
        if (selectedThreadsForBulk.length > 0) handleBulkMarkSpam(selectedThreadsForBulk);
        else handleMarkSpam(thread);
      },
      onUnmarkSpam: (thread) => {
        if (selectedThreadsForBulk.length > 0) handleBulkUnmarkSpam(selectedThreadsForBulk);
        else handleUnmarkSpam(thread);
      },
      onToggleNeedsReply: (thread) => {
        const targets = selectedThreadsForBulk.length ? selectedThreadsForBulk : [thread];
        handleBulkToggleNeedsReply(targets, !targets.every(isThreadNeedsReply));
      },
      onOpenInbox: () => handleSwitchCategory(ALL_CATEGORY_ID),
      onOpenDrafts: () => handleSelectFolder("drafts"),
      onOpenSnoozed: () => handleSelectFolder("snoozed"),
      onOpenSent: () => handleSelectFolder("sent"),
      onOpenArchived: () => handleSelectFolder("archived"),
      onOpenStarred: () => handleSelectFolder("starred"),
      onOpenAllMail: () => handleSelectFolder("all_mail"),
      onOpenSpamFolder: () => handleSelectFolder("spam"),
      onOpenMovePicker: () => handleOpenMovePicker(),
      onOpenSnoozePicker: () => handleOpenSnoozePicker(),
      onOpenSweep: canSweep ? () => handleOpenSweep("sweep") : undefined,
      onOpenSweepHistory: canSweep ? () => handleOpenSweep("history") : undefined,
      onUnsnooze: (thread) => handleUnsnoozeTargets([thread]),
      onReply: handleReply,
      onReplyAll: handleReplyAll,
      onForward: handleForward,
      onCompose: handleCompose,
      onToggleStar: toggleStarSelection,
      onToggleUnread: toggleUnreadSelection,
      onSelectAll: canSelectRows ? handleSelectAllVisible : undefined,
      onUndo: handleUndo,
      onOpenSearch: handleOpenSearch,
      onSwitchCategory: handleSwitchCategory,
      onSwitchUpdatesSubCategory: handleSwitchUpdatesSubCategory,
      onPrevCategory: handlePrevCategory,
      onNextCategory: handleNextCategory,
      onSwitchAccount: handleSwitchAccount,
      onSwitchSpace: handleSwitchSpace,
      onCycleSpace: handleCycleSpace,
      onOpenSettings: handleOpenSettings,
      onOpenSettingsTab: onOpenSettings
        ? (tab) => onOpenSettings(tab)
        : undefined,
      onToggleTheme: handleToggleTheme,
      onToggleOriginalColors: () => {
        toggleOriginalRef.current?.();
      },
      onSummarizeThread: onSummarizeThread
        ? () => {
            summarizeRef.current?.();
          }
        : undefined,
      canToggleOriginalColors: activeDarkEmailState.canToggle,
      showingOriginalColors: activeDarkEmailState.showingOriginal,
      onToggleShortcutsHud: () => setShortcutsHudOpen((open) => !open),
      onSyncNow: handleSyncNow,
      onResetZoom,
      paneLayout,
      onChangePaneLayout,
      twoPaneEmailZoom: effectiveTwoPaneEmailZoom,
      onChangeTwoPaneEmailZoom,
    });
    const windows: CommandPaletteActionExtra[] = [];
    if (onSwitchToCalendar) {
      windows.push({
        id: "open-calendar",
        label: "Open Calendar",
        group: "Navigation",
        hint: isWindows() ? "G C" : "⌘2",
        keywords: "calendar schedule week day month events meetings",
        run: () => onSwitchToCalendar(),
      });
      windows.push({
        id: "toggle-calendar-peek",
        label: calendarPeekOpen ? "Hide Calendar Peek" : "Show Calendar Peek",
        group: "Navigation",
        hint: "P",
        keywords: "calendar peek sidebar day timeline schedule",
        run: () => setCalendarPeekOpen((open) => !open),
      });
      windows.push({
        id: "propose-calendar-times",
        label: "Propose Available Times (Share Times)",
        group: "Navigation",
        keywords: "calendar share times availability propose slots",
        run: () => onSwitchToCalendar({ startShareMode: true }),
      });
    }
    if (nativeWindow && enableTauriEvents) {
      const accountId = defaultComposeAccountId ?? accounts[0]?.id;
      windows.push({
        id: "popout-thread", label: "Open in New Window", group: "Navigation", hint: formatShortcut({ mod: true, shift: true, key: "O" }),
        disabled: !selectedThread, run: () => { if (selectedThread) handlePopout(selectedThread); },
      }, {
        id: "popout-compose", label: "New Message in New Window", group: "App", hint: formatShortcut({ mod: true, shift: true, key: "N" }),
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
    const extras: CommandPaletteActionExtra[] = [];
    if (onClassifyBacklog) {
      extras.push({
        id: "classify-unclassified-mail",
        label: "Classify Unclassified Mail",
        group: "Triage",
        keywords: "ai jev classify backlog categorize triage",
        disabled: isClassifying,
        run: () => {
          attemptedAutoClassifyRef.current.clear();
          onClassifyBacklog({
            accountId:
              state.accountId === ALL_ACCOUNT_ID ? undefined : state.accountId,
            reclassifyAll: false,
          });
        },
      });
    }
    return [...builtIn, ...windows, ...extras, ...extraPaletteItems];
  }, [
    drafts,
    state.accountId,
    selectedThread,
    selectedVerificationCode,
    handleCopyVerificationCodeFromCommand,
    visibleTopLevelCategories,
    updatesSubCategories,
    accounts,
    spaces,
    defaultComposeAccountId,
    state.undoStack.length,
    selectedThreadsForBulk,
    canSelectRows,
    paneLayout,
    onChangePaneLayout,
    effectiveTwoPaneEmailZoom,
    onChangeTwoPaneEmailZoom,
    handleOpenSnoozePicker,
    handleUnsnoozeTargets,
    handleOpenSearch,
    handleArchive,
    handleBulkArchive,
    handleTrash,
    handleBulkTrash,
    handleMarkSpam,
    handleUnmarkSpam,
    handleBulkMarkSpam,
    handleBulkUnmarkSpam,
    handleBulkToggleNeedsReply,
    handleSelectFolder,
    handleOpenMovePicker,
    canSweep,
    handleOpenSweep,
    state.toast,
    handleReply,
    handleReplyAll,
    handleForward,
    handleCompose,
    toggleStarSelection,
    toggleUnreadSelection,
    handleSelectAllVisible,
    handleUndo,
    handleSwitchCategory,
    handleSwitchUpdatesSubCategory,
    handlePrevCategory,
    handleNextCategory,
    handleSwitchAccount,
    handleSwitchSpace,
    handleCycleSpace,
    handleOpenSettings,
    onOpenSettings,
    handleToggleTheme,
    activeDarkEmailState.canToggle,
    activeDarkEmailState.showingOriginal,
    handleSyncNow,
    onResetZoom,
    onClassifyBacklog,
    isClassifying,
    extraPaletteItems,
    nativeWindow,
    handlePopout,
    enableTauriEvents,
    calendarPeekOpen,
    onSwitchToCalendar,
    ]);

  const activeAccount = accounts.find((a) => a.id === state.accountId) ?? null;
  const activeAccountTitle = activeAccount
    ? activeAccount.display_name ?? activeAccount.email
    : activeSpace
      ? activeSpace.name
      : "All Accounts";

  const activeCategory =
    resolvedCategories.find(
      (c) =>
        c.id === state.categoryId ||
        (state.categoryId !== ALL_CATEGORY_ID &&
          normalizeCategorySlug(c.slug || c.id) ===
            normalizeCategorySlug(state.categoryId)),
    ) ?? null;
  const folderLabel =
    state.folder === "drafts"
      ? "Drafts"
      : state.folder === "snoozed"
        ? "Snoozed"
        : state.folder === "sent"
          ? "Sent"
          : state.folder === "archived"
            ? "Archived"
            : state.folder === "starred"
              ? "Starred"
              : state.folder === "all_mail"
                ? "All Mail"
                : state.folder === "spam"
                  ? "Spam"
                  : null;
  const activeCategoryName = folderLabel
    ? folderLabel
    : state.categoryId === ALL_CATEGORY_ID
      ? "Inbox"
      : activeCategory?.name ?? "Inbox";
  const listTitle = folderLabel
    ? folderLabel
    : activeCategory && state.categoryId !== ALL_CATEGORY_ID
      ? activeCategory.name
      : activeAccount
        ? activeAccountTitle
        : "Inbox";
  const returnTitle = searchOpen ? "Search results" : listTitle;
  const threadCountLabel = `${visibleThreads.length} loaded thread${visibleThreads.length === 1 ? "" : "s"}${hasOlderThreads ? " · more available" : ""}`;

  const activeFetchedThread: FetchedThread | null = useMemo(() => {
    if (!readerThread) return null;
    if (selectedFetchedThread?.thread.id === readerThread.id) {
      return {
        ...selectedFetchedThread,
        thread: readerThread,
      };
    }
    const fromProp = fetchedThreadsById?.[readerThread.id];
    if (fromProp) {
      return { ...fromProp, thread: readerThread };
    }
    const fromLoaded = loadedFetchedMap[readerThread.id];
    if (fromLoaded) {
      return { ...fromLoaded, thread: readerThread };
    }
    if (isHoldingForFastLoad && prevReadyReader?.fetched.thread.id === readerThread.id) {
      return prevReadyReader.fetched;
    }
    return synthesizeFetchedThread(readerThread);
  }, [
    readerThread,
    selectedFetchedThread,
    fetchedThreadsById,
    loadedFetchedMap,
    isHoldingForFastLoad,
    prevReadyReader,
  ]);

  useIsomorphicLayoutEffect(() => {
    if (!selectedThread) {
      lastReadyReaderRef.current = null;
      return;
    }
    if (
      !readerSettling &&
      !isLoadingThread &&
      isSelectedThreadResolved &&
      activeFetchedThread &&
      readerThread?.id === selectedThread.id
    ) {
      lastReadyReaderRef.current = {
        folder: state.folder,
        thread: readerThread,
        fetched: activeFetchedThread,
      };
    }
  }, [
    selectedThread,
    readerSettling,
    isLoadingThread,
    isSelectedThreadResolved,
    activeFetchedThread,
    readerThread,
    state.folder,
  ]);

  const selectedThreadAccount = readerThread
    ? accounts.find((a) => a.id === readerThread.account_id) ?? null
    : null;

  const selectedThreadCategory = resolveThreadCategory(
    selectedThread?.category_id,
    allCategories,
  );
  const readerThreadCategory = resolveThreadCategory(
    readerThread?.category_id,
    allCategories,
  );
  const readerThreadSubCategory =
    readerThread && isUpdatesThread(readerThread)
      ? resolveThreadSubCategory(readerThread, allCategories)
      : null;

  const activeAiPrivacyBadge = useMemo(() => {
    if (!readerThread) return null;
    if (resolveAiPrivacyBadge) return resolveAiPrivacyBadge(readerThread);
    return aiPrivacyBadge ?? null;
  }, [readerThread, resolveAiPrivacyBadge, aiPrivacyBadge]);

  const assignableCategories = useMemo(
    () => allCategories,
    [allCategories],
  );

  const resolvedTheme = onThemeChange ? initialTheme : state.theme;
  const [actionThresholdNowMs, setActionThresholdNowMs] = useState<number>(() => Date.now());
  const [openActionAccountId, setOpenActionAccountId] = useState<string | null>(null);
  const [actionPopoverPos, setActionPopoverPos] = useState<{ top: number; left: number } | null>(
    null,
  );
  const openActionPopoverRef = useRef<HTMLDivElement | null>(null);
  const actionTriggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  useEffect(() => {
    const now = Date.now();
    let soonest: number | null = null;
    let needsImmediateCheck = false;
    for (const account of accounts) {
      const issue = normalizeSyncIssue(syncFailures[account.id]);
      if (!issue) continue;
      if (getSyncActionReason(issue, actionThresholdNowMs) !== null) continue;
      const firstFailedAtMs = getIssueFirstFailedAtMs(issue);
      if (firstFailedAtMs === null) continue;
      const remaining = firstFailedAtMs + SYNC_RETRY_EXHAUSTED_MS - now;
      if (remaining <= 0) {
        needsImmediateCheck = true;
      } else if (soonest === null || remaining < soonest) {
        soonest = remaining;
      }
    }
    if (needsImmediateCheck) {
      setActionThresholdNowMs(now);
      return;
    }
    if (soonest === null) return;
    const timer = window.setTimeout(
      () => setActionThresholdNowMs(Date.now()),
      Math.max(100, soonest + 50),
    );
    return () => window.clearTimeout(timer);
  }, [accounts, syncFailures, actionThresholdNowMs]);

  const accountActionMap = useMemo(() => {
    const map = new Map<
      string,
      { account: Account; issue: AccountSyncIssue; reason: NonNullable<ReturnType<typeof getSyncActionReason>> }
    >();
    for (const account of accounts) {
      const issue = normalizeSyncIssue(syncFailures[account.id]);
      const reason = getSyncActionReason(issue, actionThresholdNowMs);
      if (issue && reason) {
        map.set(account.id, { account, issue, reason });
      }
    }
    return map;
  }, [accounts, syncFailures, actionThresholdNowMs]);

  useEffect(() => {
    if (openActionAccountId && !accountActionMap.has(openActionAccountId)) {
      setOpenActionAccountId(null);
    }
  }, [openActionAccountId, accountActionMap]);

  useLayoutEffect(() => {
    if (!openActionAccountId || typeof window === "undefined") {
      setActionPopoverPos(null);
      return;
    }
    const updatePosition = () => {
      const trigger = actionTriggerRefs.current[openActionAccountId];
      if (!trigger) {
        setActionPopoverPos(null);
        return;
      }
      const rect = trigger.getBoundingClientRect();
      const popoverRect = openActionPopoverRef.current?.getBoundingClientRect();
      const popoverWidth = popoverRect?.width && popoverRect.width > 0 ? popoverRect.width : 240;
      const popoverHeight = popoverRect?.height && popoverRect.height > 0 ? popoverRect.height : 124;
      const margin = 8;
      const preferredLeft = rect.right + margin;
      const maxLeft = Math.max(margin, window.innerWidth - popoverWidth - margin);
      const left = Math.max(margin, Math.min(preferredLeft, maxLeft));
      const preferredTop = rect.top - 6;
      const maxTop = Math.max(margin, window.innerHeight - popoverHeight - margin);
      const top = Math.max(margin, Math.min(preferredTop, maxTop));
      setActionPopoverPos((prev) =>
        prev && prev.top === top && prev.left === left ? prev : { top, left },
      );
    };
    updatePosition();
    const rafId =
      typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(updatePosition)
        : 0;
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      if (rafId && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [openActionAccountId]);

  useEffect(() => {
    if (!openActionAccountId) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      const popover = openActionPopoverRef.current;
      const trigger = actionTriggerRefs.current[openActionAccountId];
      if (
        (popover && popover.contains(event.target)) ||
        (trigger && trigger.contains(event.target))
      ) {
        return;
      }
      setOpenActionAccountId(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        const trigger = actionTriggerRefs.current[openActionAccountId];
        setOpenActionAccountId(null);
        trigger?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openActionAccountId]);

  const hasHiddenSpaceAccountNeedingAction = useMemo(() => {
    if (accountActionMap.size === 0) return false;
    const visibleIds = new Set(spaceAccounts.map((a) => a.id));
    for (const id of accountActionMap.keys()) {
      if (!visibleIds.has(id)) return true;
    }
    return false;
  }, [accountActionMap, spaceAccounts]);

  const activeSyncProgressCount = Object.values(syncProgress).filter(
    (progress) => progress.phase !== "classifying" && progress.phase !== "rate_limited",
  ).length;
  const activeSyncCount =
    activeSyncProgressCount > 0 ? activeSyncProgressCount : isSyncing ? 1 : 0;
  const showSyncFeedback = !isLoadingList && dataIncomplete;
  const syncClassifying = Object.values(syncProgress).some(
    (progress) => progress.phase === "classifying",
  );
  const activelyClassifying = isClassifying || syncClassifying;

  useEffect(() => {
    if (arrivals.size > 0) {
      attemptedAutoClassifyRef.current.clear();
    }
  }, [arrivals]);

  useEffect(() => {
    if (
      !autoClassifyEnabled ||
      !onClassifyBacklog ||
      isLoadingList ||
      activelyClassifying ||
      Boolean(classifyError)
    ) {
      return;
    }

    const unseenIds: string[] = [];
    for (const thread of renderedVisibleThreads) {
      if (unseenIds.length >= AUTO_CLASSIFY_BATCH_SIZE) break;
      if (
        isUnclassifiedInboxThread(thread) &&
        !attemptedAutoClassifyRef.current.has(thread.id)
      ) {
        unseenIds.push(thread.id);
      }
    }
    if (unseenIds.length === 0) return;

    const timer = window.setTimeout(() => {
      const batch = unseenIds.filter(
        (id) => !attemptedAutoClassifyRef.current.has(id),
      );
      if (batch.length === 0) return;
      for (const id of batch) {
        attemptedAutoClassifyRef.current.add(id);
      }
      onClassifyBacklog({
        ...(state.accountId !== ALL_ACCOUNT_ID
          ? { accountId: state.accountId }
          : {}),
        threadIds: batch,
        limit: batch.length,
        reclassifyAll: false,
      });
    }, AUTO_CLASSIFY_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [
    autoClassifyEnabled,
    onClassifyBacklog,
    isLoadingList,
    activelyClassifying,
    classifyError,
    renderedVisibleThreads,
    state.accountId,
  ]);

  const showClassifyFeedback =
    activelyClassifying ||
    Boolean(classifyError) ||
    Boolean(classifyNotice);
  const syncButtonTooltip = useMemo(
    () =>
      buildSyncButtonTooltip({
        isSyncing,
        lastSyncedAt,
        accounts,
        activeAccountId: state.accountId,
      }),
    [isSyncing, lastSyncedAt, accounts, state.accountId],
  );

  const scopedOutboxItems = useMemo(() => {
    const activeStatuses = new Set(["queued", "sending", "failed", "unknown"]);
    return outboxItems.filter(
      (item) =>
        !item.scheduled &&
        activeStatuses.has(item.status) &&
        matchesAccountScope(item.account_id, state.accountId, scopedAccountIds),
    );
  }, [outboxItems, state.accountId, scopedAccountIds]);
  const scopedOutboxCount = scopedOutboxItems.length;
  const snoozedCount = useMemo(
    () =>
      state.threads.filter(
        (t) =>
          Boolean(t.snoozed_until) &&
          !t.is_trashed &&
          !isSpamThread(t) &&
          matchesAccountScope(t.account_id, state.accountId, scopedAccountIds),
      ).length,
    [state.threads, state.accountId, scopedAccountIds],
  );

  const scopedScheduledSends = useMemo(() => {
    return scheduledSends.filter((item) =>
      matchesAccountScope(item.account_id, state.accountId, scopedAccountIds),
    );
  }, [scheduledSends, state.accountId, scopedAccountIds]);

  const scopedDrafts = useMemo(() => {
    if (!localDrafts) return [];
    return localDrafts.filter((entry) =>
      matchesAccountScope(entry.accountId, state.accountId, scopedAccountIds),
    );
  }, [localDrafts, state.accountId, scopedAccountIds]);
  const effectiveDraftsCount =
    (localDrafts !== undefined
      ? state.accountId === ALL_ACCOUNT_ID && scopedAccountIds === null
        ? (draftsCount ?? localDrafts.length)
        : scopedDrafts.length
      : (draftsCount ?? 0)) + scopedScheduledSends.length;

  const visibleThreadById = useMemo(() => {
    const map = new Map<string, Thread>();
    for (const thread of visibleThreads) {
      map.set(thread.id, thread);
    }
    return map;
  }, [visibleThreads]);

  const displayThreads = useMemo(() => {
    const syncLoadedCount = (thread: Thread): Thread => {
      const fetched = loadedFetchedMap[thread.id];
      const fetchSig = `${thread.message_count}:${thread.last_message_at}`;
      if (
        fetched &&
        lastFetchedSigRef.current[thread.id] === fetchSig &&
        fetched.messages.length > 0 &&
        fetched.thread.message_count === fetched.messages.length &&
        fetched.messages.length !== thread.message_count
      ) {
        return { ...thread, message_count: fetched.messages.length };
      }
      return thread;
    };
    if (state.folder !== "sent") {
      let changed = false;
      const mapped = visibleThreads.map((thread) => {
        const next = syncLoadedCount(thread);
        if (next !== thread) changed = true;
        return next;
      });
      return changed ? mapped : visibleThreads;
    }
    return visibleThreads.map((thread) => {
      const synced = syncLoadedCount(thread);
      return {
        ...synced,
        participants: [
          {
            name: formatSentRecipientsLabel(synced, accounts, selfEmails),
            email: "",
          },
        ],
      };
    });
  }, [state.folder, visibleThreads, loadedFetchedMap, accounts, selfEmails]);

  const resolveOriginalThread = useCallback(
    (thread: Thread) => visibleThreadById.get(thread.id) ?? thread,
    [visibleThreadById],
  );

  const resolveOriginalThreads = useCallback(
    (targets: Thread[]) => targets.map((t) => visibleThreadById.get(t.id) ?? t),
    [visibleThreadById],
  );

  const handleVisibleThreadsChange = useCallback(
    (targets: Thread[]) => {
      setRenderedVisibleThreads(resolveOriginalThreads(targets));
    },
    [resolveOriginalThreads],
  );

  const inboxUnread = categoryCounts[ALL_CATEGORY_ID] ?? 0;
  const inboxActive =
    state.folder === "inbox" && state.categoryId === ALL_CATEGORY_ID;
  const hasWindowsChrome = showWindowControls && isWindowsCustomChromeActive();

  return (
    <div
      ref={shellRef}
      className={`app-shell${activeSpace ? ` has-active-space space-preset-${activeSpace.color_preset}` : ""}`}
      data-theme={resolvedTheme}
      data-active-space={activeSpace ? activeSpace.id : undefined}
      data-layout-mode={isTwoPane ? "two-pane" : "three-pane"}
      data-single-stage={singleStage || undefined}
      data-sidebar={sidebar} data-list-hidden={(!isTwoPane && layout.listHidden) || undefined} data-narrow={narrow || undefined} data-reading={reading || undefined}
      data-windows-chrome={hasWindowsChrome ? "true" : undefined}
      data-calendar-peek={calendarPeekOpen && Boolean(onSwitchToCalendar) ? "true" : undefined}
      style={{ "--sidebar-width": `${layout.sidebarWidth}px`, "--list-width": `${layout.listWidth}px` } as React.CSSProperties}
      onContextMenu={(event) => {
        if (!shouldAllowNativeContextMenu(event.target)) {
          event.preventDefault();
        }
      }}>
      <div
        className="space-sr-live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="space-live-announcement"
      >
        {spaceAnnouncement}
      </div>
      {hasWindowsChrome && <WindowControls overlay className="inbox-window-controls" />}
      {/* Left Translucent Smoked-Glass Sidebar — strictly Accounts, Split Inbox, and footer controls */}
      <aside
        id="inbox-sidebar"
        className="sidebar"
        aria-label="Inbox Navigation"
        data-ctrl-hints={ctrlHeld ? "true" : undefined}
      >
        <div
          className="titlebar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
          onDoubleClick={toggleWindowMaximizeOnDoubleClick}
        >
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
            <span className="btn-compose-left">
              <Icon name="mail" />
              <span>Compose</span>
            </span>
            <KeyboardHint>C</KeyboardHint>
          </button>
        </div>

        <div className="sidebar-scroll">
          <div className="nav-label">Inbox</div>
          <nav aria-label="Inbox categories">
            <button
              type="button"
              className={`nav-item nav-inbox-row nav-inbox-btn ${inboxActive ? "active" : ""}`}
              data-testid="sidebar-inbox-nav"
              onClick={() => handleSwitchCategory(ALL_CATEGORY_ID)}
              aria-current={inboxActive ? "page" : undefined}
              title={`Inbox (\` · G I)${inboxUnread > 0 ? ` · ${inboxUnread} unread` : ""}`}
            >
              <span className="nav-item-left">
                <Icon name="inbox" size={14} />
                <span className="truncate">Inbox</span>
              </span>
              <span className="nav-item-right">
                {ctrlHeld ? (
                  <KeyboardHint subtle>`</KeyboardHint>
                ) : (
                  <span className="count-pill tabular">
                    {inboxUnread > 0 ? inboxUnread : ""}
                  </span>
                )}
              </span>
            </button>

            <div id="inbox-category-list" className="nav-category-list">
              {sidebarCategories.map(({ cat, shortcut }) => {
                const count = categoryCounts[cat.id] ?? 0;
                const active =
                  state.folder === "inbox" &&
                  (state.categoryId === cat.id ||
                    (state.categoryId !== ALL_CATEGORY_ID &&
                      normalizeCategorySlug(state.categoryId) ===
                        normalizeCategorySlug(cat.slug || cat.id)));
                const dotColor = cat.color ?? "var(--text-muted)";
                const isUpdatesItem =
                  isUpdatesCategory(cat) && updatesSubCategories.length > 0;
                const hasActiveSub =
                  isUpdatesItem &&
                  active &&
                  Boolean(state.subCategoryId) &&
                  state.subCategoryId !== ALL_CATEGORY_ID;

                if (!isUpdatesItem) {
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      className={`nav-item nav-category-item ${active ? "active" : ""}`}
                      onClick={() => handleSwitchCategory(cat.id)}
                      aria-current={active ? "page" : undefined}
                      data-testid={`sidebar-cat-${cat.slug}`}
                      title={`${cat.name}${shortcut ? ` (${shortcut})` : ""}${count > 0 ? ` · ${count} unread` : ""}`}
                    >
                      <span className="nav-item-left">
                        <span
                          className="cat-nav-dot"
                          style={{ background: dotColor }}
                          aria-hidden="true"
                        />
                        <span className="truncate">{cat.name}</span>
                      </span>
                      <span className="nav-item-right">
                        {ctrlHeld && shortcut ? (
                          <KeyboardHint subtle>{shortcut}</KeyboardHint>
                        ) : (
                          <span className="count-pill tabular">
                            {count > 0 ? count : ""}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                }

                return (
                  <div key={cat.id} className="nav-category-group">
                    <div className="nav-category-row-wrap">
                      <button
                        type="button"
                        className={`nav-cat-disclosure ${updatesSidebarExpanded ? "is-expanded" : ""}`}
                        data-testid="sidebar-cat-updates-toggle"
                        aria-expanded={updatesSidebarExpanded}
                        aria-controls="sidebar-updates-sublabels"
                        aria-label={
                          updatesSidebarExpanded
                            ? "Collapse Updates sub-labels"
                            : "Expand Updates sub-labels"
                        }
                        title={
                          updatesSidebarExpanded
                            ? "Collapse sub-labels"
                            : "Expand sub-labels"
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          setUpdatesSidebarExpanded((prev) => !prev);
                        }}
                      >
                        <Icon
                          name={updatesSidebarExpanded ? "chevronDown" : "chevronRight"}
                          size={12}
                        />
                      </button>
                      <button
                        type="button"
                        className={`nav-item nav-category-item nav-category-has-disclosure ${active && !hasActiveSub ? "active" : ""} ${hasActiveSub ? "has-active-child" : ""}`}
                        onClick={() => {
                          handleSwitchCategory(cat.id);
                          setUpdatesSidebarExpanded(true);
                        }}
                        aria-current={active && !hasActiveSub ? "page" : undefined}
                        data-testid={`sidebar-cat-${cat.slug}`}
                        title={`${cat.name}${shortcut ? ` (${shortcut})` : ""}${count > 0 ? ` · ${count} unread` : ""}`}
                      >
                        <span className="nav-item-left">
                          <span
                            className="cat-nav-dot"
                            style={{ background: dotColor }}
                            aria-hidden="true"
                          />
                          <span className="truncate">{cat.name}</span>
                        </span>
                        <span className="nav-item-right">
                          {ctrlHeld && shortcut ? (
                            <KeyboardHint subtle>{shortcut}</KeyboardHint>
                          ) : (
                            <span className="count-pill tabular">
                              {count > 0 ? count : ""}
                            </span>
                          )}
                        </span>
                      </button>
                    </div>
                    {updatesSidebarExpanded && (
                      <div
                        id="sidebar-updates-sublabels"
                        className="nav-sublabel-list"
                        role="group"
                        aria-label="Updates sub-labels"
                        data-testid="sidebar-updates-sublabels"
                      >
                        {updatesSubCategories.map((sub, subIdx) => {
                          const subActive =
                            isUpdatesView &&
                            Boolean(state.subCategoryId) &&
                            normalizeCategorySlug(state.subCategoryId) ===
                              normalizeCategorySlug(sub.slug || sub.id);
                          const subCount =
                            updatesSubCounts.bySlug[
                              normalizeCategorySlug(sub.slug || sub.id) as keyof typeof updatesSubCounts.bySlug
                            ] ?? 0;
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              className={`nav-item nav-sublabel-item ${subActive ? "active" : ""}`}
                              data-testid={`sidebar-updates-sub-${sub.slug}`}
                              aria-current={subActive ? "page" : undefined}
                              title={`${sub.name} (${formatUpdatesSubShortcut(subIdx + 1)})`}
                              onClick={() => handleSwitchUpdatesSubCategory(sub.id)}
                            >
                              <span className="nav-item-left">
                                <span
                                  className="cat-nav-dot"
                                  style={{ background: sub.color ?? "var(--text-muted)" }}
                                  aria-hidden="true"
                                />
                                <span className="truncate">{sub.name}</span>
                              </span>
                              <span className="nav-item-right">
                                {ctrlHeld ? (
                                  <KeyboardHint subtle>
                                    {formatUpdatesSubShortcut(subIdx + 1)}
                                  </KeyboardHint>
                                ) : (
                                  <span className="count-pill tabular">
                                    {subCount > 0 ? subCount : ""}
                                  </span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            <div className="nav-mailbox-list">
              <button
                type="button"
                className={`nav-item nav-mailbox-item nav-drafts-item ${state.folder === "drafts" ? "active" : ""}`}
                aria-current={state.folder === "drafts" ? "page" : undefined}
                data-testid="sidebar-drafts-nav"
                title={`Drafts (G D)${effectiveDraftsCount > 0 ? ` · ${effectiveDraftsCount}` : ""}`}
                onClick={() => handleSelectFolder("drafts")}
              >
                <span className="nav-item-left">
                  <Icon name="fileText" size={14} />
                  <span className="truncate">Drafts</span>
                </span>
                {ctrlHeld ? (
                  <span className="nav-item-right">
                    <KeyboardHint subtle>G D</KeyboardHint>
                  </span>
                ) : effectiveDraftsCount > 0 ? (
                  <span className="nav-item-right">
                    <span
                      className="count-pill tabular"
                      data-testid="sidebar-drafts-count"
                    >
                      {effectiveDraftsCount}
                    </span>
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                className={`nav-item nav-sent-row nav-mailbox-item ${state.folder === "sent" ? "active" : ""}`}
                data-testid="sidebar-sent-nav"
                onClick={() => handleSelectFolder("sent")}
                aria-current={state.folder === "sent" ? "page" : undefined}
                title={`Sent${scopedOutboxCount > 0 ? ` · ${scopedOutboxCount} in Outbox` : ""}`}
              >
                <span className="nav-item-left">
                  <Icon name="send" size={14} />
                  <span className="truncate">Sent</span>
                </span>
                {scopedOutboxCount > 0 ? (
                  <span className="nav-item-right">
                    <span
                      className="count-pill outbox-count-pill tabular"
                      data-testid="sidebar-sent-outbox-badge"
                      aria-label={`${scopedOutboxCount} in Outbox`}
                    >
                      {scopedOutboxCount}
                    </span>
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                className={`nav-item nav-mailbox-item ${state.folder === "archived" ? "active" : ""}`}
                aria-current={state.folder === "archived" ? "page" : undefined}
                data-testid="sidebar-archived-nav"
                title="Archived (G A)"
                onClick={() => handleSelectFolder("archived")}
              >
                <span className="nav-item-left">
                  <Icon name="archive" size={14} />
                  <span className="truncate">Archived</span>
                </span>
                {ctrlHeld ? (
                  <span className="nav-item-right">
                    <KeyboardHint subtle>G A</KeyboardHint>
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                className={`nav-item nav-mailbox-item ${state.folder === "starred" ? "active" : ""}`}
                aria-current={state.folder === "starred" ? "page" : undefined}
                data-testid="sidebar-starred-nav"
                title="Starred (G S)"
                onClick={() => handleSelectFolder("starred")}
              >
                <span className="nav-item-left">
                  <Icon name="star" size={14} />
                  <span className="truncate">Starred</span>
                </span>
                {ctrlHeld ? (
                  <span className="nav-item-right">
                    <KeyboardHint subtle>G S</KeyboardHint>
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                className={`nav-item nav-mailbox-item ${state.folder === "snoozed" ? "active" : ""}`}
                aria-current={state.folder === "snoozed" ? "page" : undefined}
                data-testid="sidebar-snoozed-nav"
                title="Snoozed (G B)"
                onClick={() => handleSelectFolder("snoozed")}
              >
                <span className="nav-item-left">
                  <Icon name="clock" size={14} />
                  <span className="truncate">Snoozed</span>
                </span>
                {ctrlHeld ? (
                  <span className="nav-item-right">
                    <KeyboardHint subtle>G B</KeyboardHint>
                  </span>
                ) : snoozedCount > 0 ? (
                  <span className="nav-item-right">
                    <span className="count-pill tabular" data-testid="sidebar-snoozed-count">
                      {snoozedCount}
                    </span>
                  </span>
                ) : null}
              </button>

              <button
                type="button"
                className={`nav-item nav-mailbox-item nav-spam-item ${state.folder === "spam" ? "active" : ""}`}
                aria-current={state.folder === "spam" ? "page" : undefined}
                data-testid="sidebar-spam-nav"
                title="Spam (9)"
                onClick={() => handleSelectFolder("spam")}
              >
                <span className="nav-item-left">
                  <Icon name="shield" size={14} />
                  <span className="truncate">Spam</span>
                </span>
                {ctrlHeld ? (
                  <span className="nav-item-right">
                    <KeyboardHint subtle>9</KeyboardHint>
                  </span>
                ) : null}
              </button>
            </div>
          </nav>

          {spaces.length > 0 && (
            <>
              <div className="nav-label">Spaces</div>
              <nav className="nav-spaces-list" aria-label="Spaces">
                <button
                  type="button"
                  className={`nav-item nav-space-item ${activeSpace === null ? "active" : ""}`}
                  aria-pressed={activeSpace === null}
                  data-testid="sidebar-space-all"
                  onClick={() => handleSwitchSpace(ALL_SPACE_ID)}
                  title={`All (${formatShortcut({ ctrl: true, key: "Tab" })} to cycle)`}
                >
                  <span className="nav-item-left">
                    <span className="space-dot-all" aria-hidden="true" />
                    <span className="space-name truncate">All</span>
                  </span>
                  <span className="nav-item-right">
                    {ctrlHeld ? (
                      <KeyboardHint subtle className="kbd-compact">
                        {formatShortcut({ ctrl: true, key: "Tab" })}
                      </KeyboardHint>
                    ) : (
                      <span className="count-pill tabular" data-testid="sidebar-space-count-all">
                        {accountUnread.totalUnread || ""}
                      </span>
                    )}
                  </span>
                </button>
                {spaces.map((space) => {
                  const active = activeSpace?.id === space.id;
                  const unread = accountUnread.bySpace[space.id] ?? 0;
                  return (
                    <button
                      key={space.id}
                      type="button"
                      className={`nav-item nav-space-item space-preset-${space.color_preset} ${active ? "active" : ""}`}
                      aria-pressed={active}
                      data-testid={`sidebar-space-${space.id}`}
                      onClick={() => handleSwitchSpace(space.id)}
                      title={`${space.name}${unread > 0 ? ` · ${unread} unread` : ""}`}
                    >
                      <span className="nav-item-left">
                        <span className="space-dot" aria-hidden="true" />
                        <span className="space-name truncate">{space.name}</span>
                      </span>
                      <span className="nav-item-right">
                        <span
                          className="count-pill tabular"
                          data-testid={`sidebar-space-count-${space.id}`}
                        >
                          {unread || ""}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </nav>
            </>
          )}

          <div className="nav-label">Accounts</div>
          <nav className="nav-accounts-list" aria-label="Accounts">
            <button
              type="button"
              className={`nav-item nav-account-item ${state.accountId === ALL_ACCOUNT_ID ? "active" : ""}`}
              aria-pressed={state.accountId === ALL_ACCOUNT_ID}
              data-testid="sidebar-account-all"
              onClick={() => handleSwitchAccount(ALL_ACCOUNT_ID)}
              title={`${activeSpace ? `All in ${activeSpace.name}` : "All Accounts"} (${formatAccountShortcut("`")})`}
            >
              <span className="nav-item-left">
                <span
                  className="acct-monogram unified"
                  aria-hidden="true"
                >
                  <Icon name="sparkle" size={14} />
                </span>
                <span className="truncate">
                  {activeSpace ? `All in ${activeSpace.name}` : "All Accounts"}
                </span>
              </span>
              <span className="nav-item-right">
                {ctrlHeld ? (
                  <KeyboardHint subtle className="kbd-compact">
                    {formatCompactAccountShortcut("`")}
                  </KeyboardHint>
                ) : (
                  <span className="count-pill tabular">
                    {(activeSpace
                      ? accountUnread.bySpace[activeSpace.id] ?? 0
                      : accountUnread.totalUnread) || ""}
                  </span>
                )}
              </span>
            </button>

            {spaceAccounts.map((account) => {
              const globalIdx = accountShortcutIndexMap.get(account.id) ?? 0;
              const color = accountColorMap.get(account.id) ?? getAccountColor(account, globalIdx);
              const active = state.accountId === account.id;
              const unread = accountUnread.byAccount[account.id] ?? 0;
              const label = account.display_name ?? account.email;
              const shortcut = globalIdx < 9 ? formatAccountShortcut(globalIdx + 1) : null;
              const compactShortcut =
                globalIdx < 9 ? formatCompactAccountShortcut(globalIdx + 1) : null;
              const actionState = accountActionMap.get(account.id) ?? null;
              const isActionOpen = openActionAccountId === account.id;
              const isReconnecting = reconnectingAccountId === account.id;

              return (
                <div key={account.id} className="nav-account-row">
                  <button
                    type="button"
                    className={`nav-item nav-account-item ${active ? "active" : ""}`}
                    aria-pressed={active}
                    data-testid={`sidebar-account-${account.id}`}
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
                      {ctrlHeld && compactShortcut ? (
                        <KeyboardHint subtle className="kbd-compact">
                          {compactShortcut}
                        </KeyboardHint>
                      ) : (
                        <span className="count-pill tabular">{unread || ""}</span>
                      )}
                    </span>
                  </button>
                  {actionState && (
                    <div className="acct-action-wrap">
                      <button
                        ref={(el) => {
                          actionTriggerRefs.current[account.id] = el;
                        }}
                        type="button"
                        className="acct-action-indicator-btn"
                        data-testid={`sidebar-account-action-${account.id}`}
                        data-action-reason={actionState.reason}
                        aria-label={formatNeedsActionTooltip(label, actionState.reason)}
                        aria-expanded={isActionOpen}
                        aria-haspopup="dialog"
                        title={formatNeedsActionTooltip(label, actionState.reason)}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenActionAccountId((curr) =>
                            curr === account.id ? null : account.id,
                          );
                        }}
                      >
                        <span className="acct-auth-dot" aria-hidden="true" />
                      </button>
                      {isActionOpen &&
                        (() => {
                          const popoverNode = (
                            <div
                              ref={openActionPopoverRef}
                              className="acct-action-popover surface-glass"
                              data-theme={resolvedTheme}
                              role="dialog"
                              aria-label={formatNeedsActionTitle(actionState.reason)}
                              data-testid={`sidebar-account-action-popover-${account.id}`}
                              style={
                                actionPopoverPos
                                  ? {
                                      top: `${actionPopoverPos.top}px`,
                                      left: `${actionPopoverPos.left}px`,
                                    }
                                  : undefined
                              }
                            >
                              <div className="acct-action-popover-title">
                                {formatNeedsActionTitle(actionState.reason)}
                              </div>
                              <div className="acct-action-popover-desc">
                                {formatNeedsActionDescription(
                                  actionState.reason,
                                  actionState.issue.pendingOpsCount ?? 0,
                                )}
                              </div>
                              <div className="acct-action-popover-actions">
                                {onReconnectAccount && (
                                  <button
                                    type="button"
                                    className="acct-action-popover-btn primary"
                                    data-testid={`sidebar-reconnect-btn-${account.id}`}
                                    disabled={isReconnecting}
                                    onClick={() => {
                                      setOpenActionAccountId(null);
                                      onReconnectAccount(account);
                                    }}
                                  >
                                    {isReconnecting ? "Reconnecting…" : "Reconnect"}
                                  </button>
                                )}
                                {actionState.reason === "retry_exhausted" && onSyncNow && (
                                  <button
                                    type="button"
                                    className="acct-action-popover-btn"
                                    data-testid={`sidebar-retry-btn-${account.id}`}
                                    onClick={() => {
                                      setOpenActionAccountId(null);
                                      onSyncNow(account.id);
                                    }}
                                  >
                                    Retry now
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                          return typeof document !== "undefined"
                            ? createPortal(popoverNode, document.body)
                            : popoverNode;
                        })()}
                    </div>
                  )}
                </div>
              );
            })}
          </nav>

        </div>

        {updateReminder}

        {onSwitchToCalendar && (
          <WorkspaceModeSwitch active="mail" onSelectCalendar={() => onSwitchToCalendar()} />
        )}

        <div className="sidebar-footer">
          <button
            type="button"
            className="settings-launch-btn"
            onClick={handleOpenSettings}
            title={
              hasHiddenSpaceAccountNeedingAction
                ? `Open Settings (${formatShortcut({ mod: true, key: "," })}) · An account in another Space needs attention`
                : `Open Settings (${formatShortcut({ mod: true, key: "," })})`
            }
          >
            <span className="nav-item-left">
              <Icon name="settings" />
              <span>Settings</span>
              {hasHiddenSpaceAccountNeedingAction && (
                <span
                  className="acct-auth-dot settings-action-dot"
                  data-testid="sidebar-settings-action-dot"
                  aria-label="An account needs attention"
                />
              )}
            </span>
            <KeyboardHint>{formatShortcut({ mod: true, key: "," })}</KeyboardHint>
          </button>
          <div className="sidebar-footer-utils">
            <button
              type="button"
              className="btn-icon sidebar-util-btn"
              onClick={handleToggleTheme}
              title="Toggle Light / Dark Theme (L)"
              aria-label="Toggle theme"
            >
              <Icon name={resolvedTheme === "dark" ? "sun" : "moon"} />
            </button>
            <button
              type="button"
              className="btn-icon sidebar-util-btn"
              onClick={() => setShortcutsHudOpen((open) => !open)}
              title="Keyboard Shortcuts (?)"
              aria-label="Keyboard shortcuts"
              aria-expanded={shortcutsHudOpen}
            >
              <Icon name="help" />
            </button>
          </div>
        </div>
      </aside>

      {sidebar === "expanded" && <PaneDivider label="Resize sidebar" controls="inbox-sidebar" cssVar="--sidebar-width" value={layout.sidebarWidth} min={180} max={320} reset={224} onChange={(sidebarWidth) => setLayout((prev) => ({ ...prev, sidebarWidth }))} />}
      {/* Main 2-Pane Triage & Reader Area */}
      <main className="main-area">
        {state.folder === "drafts" ? (
          <DraftsView
            drafts={scopedDrafts}
            scheduledSends={scopedScheduledSends}
            busyScheduledIds={busyScheduledIds}
            helperActive={helperActive}
            focusScheduledId={openScheduledRequest?.queueId ?? null}
            focusScheduledSeq={openScheduledRequest?.seq ?? 0}
            accounts={accounts}
            privacyBadge={draftPrivacyBadge}
            aiOffline={draftAiOffline}
            onOpenAiSettings={onOpenAiSettings ?? handleOpenSettings}
            onCompose={handleCompose}
            onResumeDraft={(entry) => onResumeDraft?.(entry)}
            onDeleteDraft={(entry) => onDeleteDraft?.(entry)}
            onResolveConflict={(entry, choice) => onResolveDraftConflict?.(entry, choice)}
            onRescheduleScheduled={onRescheduleScheduled}
            onCancelScheduled={onCancelScheduled}
            onSendScheduledNow={onSendScheduledNow}
            onReconnectAccount={onReconnectAccount}
            onUndoDelete={onUndoDeleteDraft}
            canUndoDelete={canUndoDeleteDraft}
            draftSyncState={draftSyncState}
            draftSyncAuthErrors={draftSyncAuthErrors}
            onOpenDraftSyncSettings={handleOpenSettings}
            onDismissAccountDraftSyncNotice={onDismissAccountDraftSyncNotice}
            shortcutsEnabled={
              shortcutsEnabled &&
              !state.paletteOpen &&
              !searchOpen &&
              !contextMenuOpen &&
              !movePickerOpen &&
              !shortcutsHudOpen
            }
            leadingToolbar={
              <button
                type="button"
                className="pane-control pane-control-icon"
                title={
                  sidebar === "expanded"
                    ? `Collapse sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                    : `Expand sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                }
                aria-label={sidebar === "expanded" ? "Collapse sidebar" : "Expand sidebar"}
                aria-expanded={sidebar === "expanded"}
                aria-controls="inbox-sidebar"
                onKeyDown={handlePaneButtonKeyDown}
                onClick={toggleSidebar}
              >
                <Icon name="sidebar" />
              </button>
            }
            trailingToolbar={
              <button
                type="button"
                className="cmd-trigger"
                onClick={() => dispatch({ type: "SET_PALETTE_OPEN", open: true })}
                aria-label={`Open Command Palette (${formatShortcut({ mod: true, key: "K" })})`}
                title={`Open Command Palette (${formatShortcut({ mod: true, key: "K" })})`}
              >
                <KeyboardHint className="kbd-compact">
                  {formatCompactShortcut({ mod: true, key: "K" })}
                </KeyboardHint>
              </button>
            }
          />
        ) : (
        <>
        <section id="inbox-list" ref={listRef} tabIndex={-1} className="list-pane" aria-label="Split Inbox" hidden={singleStage && readerOnly} inert={!isTwoPane && layout.listHidden}>
          <div
            className="list-topbar"
            data-tauri-drag-region
            onMouseDown={startWindowDragOnMouseDown}
            onDoubleClick={toggleWindowMaximizeOnDoubleClick}
          >
            <div className="list-title-group">
              <button
                type="button"
                className="pane-control pane-control-icon"
                title={
                  sidebar === "expanded"
                    ? `Collapse sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                    : `Expand sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                }
                aria-label={sidebar === "expanded" ? "Collapse sidebar" : "Expand sidebar"}
                aria-expanded={sidebar === "expanded"}
                aria-controls="inbox-sidebar"
                onKeyDown={handlePaneButtonKeyDown}
                onClick={toggleSidebar}
              >
                <Icon name="sidebar" />
              </button>
              <span
                className="list-title"
                title={
                  activeAccount && (folderLabel || state.categoryId !== ALL_CATEGORY_ID)
                    ? `${listTitle} · ${activeAccountTitle}`
                    : listTitle
                }
              >
                {listTitle}
              </span>
              {activeSpace && (
                <span
                  className={`space-topbar-tag space-preset-${activeSpace.color_preset}`}
                  data-testid="space-topbar-indicator"
                  title={`Active Space: ${activeSpace.name}`}
                >
                  <span className="space-dot" aria-hidden="true" />
                  <span className="space-topbar-tag-name">{activeSpace.name}</span>
                </span>
              )}
              <span
                className="badge badge-neutral tabular"
                title={threadCountLabel}
                aria-label={threadCountLabel}
              >
                {visibleThreads.length}
                {hasOlderThreads ? "+" : ""}
              </span>
            </div>
            <div className="list-topbar-actions">
              {canSweep && state.folder === "inbox" && (
                <button
                  type="button"
                  className="pane-control pane-control-icon"
                  aria-label="Sweep inbox"
                  data-testid="sweep-topbar-btn"
                  title={`Sweep inbox (${formatShortcut({ shift: true, key: "E" })})`}
                  onClick={() => handleOpenSweep("sweep")}
                >
                  <Icon name="sweep" />
                </button>
              )}
              <button
                type="button"
                className="pane-control pane-control-icon"
                aria-label="Search mail"
                aria-pressed={searchOpen}
                title={
                  searchOpen
                    ? "Close search (/)"
                    : isWindows()
                      ? "Search mail (/ or Ctrl+F)"
                      : "Search mail (/)"
                }
                onClick={() =>
                  setSearchOpen((open) => {
                    if (open) setSearchSelection(null);
                    return !open;
                  })
                }
              >
                <Icon name="search" />
              </button>
              {!singleStage && <button type="button" className="pane-control pane-control-icon" aria-label="Hide thread list" title="Hide thread list" onKeyDown={handlePaneButtonKeyDown} onClick={() => setLayout((prev) => ({ ...prev, listHidden: true }))}><Icon name="paneList" /></button>}
              <button
                type="button"
                className="pane-control pane-control-icon sync-btn"
                onClick={handleSyncNow}
                aria-label="Sync now"
                title={syncButtonTooltip}
                data-sync-state={activeSyncCount > 0 ? "syncing" : "idle"}
              >
                <Icon name="sync" />
              </button>
              <button
                type="button"
                className="cmd-trigger"
                onClick={() => dispatch({ type: "SET_PALETTE_OPEN", open: true })}
                aria-label={`Open Command Palette (${formatShortcut({ mod: true, key: "K" })})`}
                title={`Open Command Palette (${formatShortcut({ mod: true, key: "K" })})`}
              >
                <KeyboardHint className="kbd-compact">
                  {formatCompactShortcut({ mod: true, key: "K" })}
                </KeyboardHint>
              </button>
            </div>
          </div>

          {isUpdatesView && (
            <div
              className="updates-sublabel-bar"
              role="tablist"
              aria-label="Updates sub-labels"
              data-testid="updates-sublabel-bar"
              onKeyDown={(event) => {
                if (
                  event.key === "ArrowRight" ||
                  event.key === "ArrowLeft" ||
                  event.key === "Home" ||
                  event.key === "End"
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  const currentKey = state.subCategoryId ?? ALL_CATEGORY_ID;
                  const currentIdx = updatesSubCycleIds.findIndex(
                    (id) =>
                      id === currentKey ||
                      (id !== ALL_CATEGORY_ID &&
                        normalizeCategorySlug(id) === normalizeCategorySlug(currentKey)),
                  );
                  let nextIdx = currentIdx >= 0 ? currentIdx : 0;
                  if (event.key === "ArrowRight") {
                    nextIdx = (nextIdx + 1) % updatesSubCycleIds.length;
                  } else if (event.key === "ArrowLeft") {
                    nextIdx =
                      (nextIdx - 1 + updatesSubCycleIds.length) %
                      updatesSubCycleIds.length;
                  } else if (event.key === "Home") {
                    nextIdx = 0;
                  } else if (event.key === "End") {
                    nextIdx = updatesSubCycleIds.length - 1;
                  }
                  const targetId = updatesSubCycleIds[nextIdx];
                  handleSwitchUpdatesSubCategory(targetId);
                  updatesSubTabRefs.current[targetId]?.focus({ preventScroll: true });
                }
              }}
            >
              {(() => {
                const allActive = !state.subCategoryId || state.subCategoryId === ALL_CATEGORY_ID;
                return (
                  <button
                    ref={(el) => {
                      updatesSubTabRefs.current[ALL_CATEGORY_ID] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={allActive}
                    tabIndex={allActive ? 0 : -1}
                    data-testid="updates-sublabel-all"
                    className={`updates-sublabel-tab ${allActive ? "active" : ""}`}
                    title={`All Updates (${formatUpdatesSubShortcut(0)} · [ / ])`}
                    onClick={() => handleSwitchUpdatesSubCategory(ALL_CATEGORY_ID)}
                  >
                    <span>All</span>
                    <span className="updates-sublabel-count tabular">
                      {updatesSubCounts.all}
                    </span>
                  </button>
                );
              })()}
              {updatesSubCategories.map((sub, idx) => {
                const subActive =
                  Boolean(state.subCategoryId) &&
                  normalizeCategorySlug(state.subCategoryId) ===
                    normalizeCategorySlug(sub.slug || sub.id);
                const subCount =
                  updatesSubCounts.bySlug[
                    normalizeCategorySlug(sub.slug || sub.id) as keyof typeof updatesSubCounts.bySlug
                  ] ?? 0;
                return (
                  <button
                    key={sub.id}
                    ref={(el) => {
                      updatesSubTabRefs.current[sub.id] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={subActive}
                    tabIndex={subActive ? 0 : -1}
                    data-testid={`updates-sublabel-${sub.slug}`}
                    className={`updates-sublabel-tab ${subActive ? "active" : ""}`}
                    title={`${sub.name} (${formatUpdatesSubShortcut(idx + 1)} · [ / ])`}
                    onClick={() => handleSwitchUpdatesSubCategory(sub.id)}
                  >
                    <span
                      className="cat-nav-dot"
                      style={{ background: sub.color ?? "var(--text-muted)" }}
                      aria-hidden="true"
                    />
                    <span>{sub.name}</span>
                    <span className="updates-sublabel-count tabular">
                      {subCount > 0 ? subCount : ""}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {showSyncFeedback && (
            <div className="sync-feedback" role="status">
              <span className="sync-feedback-item">
                Some inbox data could not be loaded.{" "}
                <button type="button" onClick={handleSyncNow}>Retry</button>
              </span>
            </div>
          )}

          {showClassifyFeedback && (
            <div className="classify-feedback" role="status">
              {activelyClassifying ? (
                <span className="classify-feedback-status">
                  Classifying mail with {activeClassifierId}…
                </span>
              ) : classifyError ? (
                <>
                  <span className="classify-feedback-status sync-feedback-error">
                    {classifyError}
                  </span>
                  <span className="classify-feedback-actions">
                    {(onOpenAiSettings || onOpenSettings) && (
                      <button
                        type="button"
                        className="classify-link-btn"
                        onClick={() =>
                          onOpenAiSettings
                            ? onOpenAiSettings()
                            : handleOpenSettings()
                        }
                      >
                        AI Settings
                      </button>
                    )}
                    {onClassifyBacklog && (
                      <button
                        type="button"
                        className="classify-action-btn"
                        onClick={() => {
                          attemptedAutoClassifyRef.current.clear();
                          onClassifyBacklog({
                            accountId:
                              state.accountId === ALL_ACCOUNT_ID
                                ? undefined
                                : state.accountId,
                            reclassifyAll: false,
                          });
                        }}
                      >
                        Retry
                      </button>
                    )}
                  </span>
                </>
              ) : (
                <>
                  <span className="classify-feedback-status">
                    {classifyNotice}
                  </span>
                  <span className="classify-feedback-actions">
                    {onDismissClassifyNotice && (
                      <button
                        type="button"
                        className="classify-link-btn"
                        onClick={onDismissClassifyNotice}
                      >
                        Dismiss
                      </button>
                    )}
                  </span>
                </>
              )}
            </div>
          )}

          {popoutError && (
            <div className="classify-feedback" role="alert">
              <span className="classify-feedback-status sync-feedback-error">
                Could not open a new window.
              </span>
              <span className="classify-feedback-actions">
                <button
                  type="button"
                  className="classify-link-btn"
                  onClick={() => setPopoutError(false)}
                >
                  Dismiss
                </button>
              </span>
            </div>
          )}
          {state.folder === "inbox" &&
            !isLoadingList &&
            (urgentThreadCount > 0 || enabledSmartRules.length > 0 || urgentOnlyFilter || activeSmartRuleId) && (
              <div
                className="smart-filter-strip"
                role="toolbar"
                aria-label="Urgency and Smart Rule filters"
                data-testid="smart-filter-strip"
                onKeyDown={handlePaneButtonKeyDown}
              >
                {(urgentThreadCount > 0 || urgentOnlyFilter) && (
                  <button
                    type="button"
                    className={`smart-filter-chip urgent${urgentOnlyFilter ? " active" : ""}`}
                    aria-pressed={urgentOnlyFilter}
                    data-testid="inbox-filter-urgent"
                    onClick={() => setUrgentOnlyFilter((prev) => !prev)}
                  >
                    <span>Urgent</span>
                    <span className="smart-filter-count tabular">{urgentThreadCount}</span>
                  </button>
                )}
                {enabledSmartRules.map((rule) => {
                  const count = smartRuleCounts.get(rule.id) ?? 0;
                  const active = activeSmartRuleId === rule.id;
                  return (
                    <button
                      key={rule.id}
                      type="button"
                      className={`smart-filter-chip${active ? " active" : ""}`}
                      aria-pressed={active}
                      data-testid={`inbox-filter-smart-rule-${rule.id}`}
                      title={rule.description}
                      onClick={() =>
                        setActiveSmartRuleId((prev) => (prev === rule.id ? null : rule.id))
                      }
                    >
                      <span
                        className="cat-pill-dot"
                        style={{ background: rule.color }}
                      />
                      <span className="truncate">{rule.name}</span>
                      {count > 0 && (
                        <span className="smart-filter-count tabular">{count}</span>
                      )}
                    </button>
                  );
                })}
                {(urgentOnlyFilter || activeSmartRuleId) && (
                  <button
                    type="button"
                    className="smart-filter-clear"
                    data-testid="inbox-filter-clear"
                    onClick={() => {
                      setUrgentOnlyFilter(false);
                      setActiveSmartRuleId(null);
                    }}
                  >
                    Clear filter
                  </button>
                )}
              </div>
            )}
          {selectedThreadsForBulk.length > 0 && !isLoadingList && (
            <div className="bulk-triage-bar" role="toolbar" aria-label="Bulk triage actions">
              <span className="bulk-triage-count tabular">
                {selectedThreadsForBulk.length} selected
              </span>
              <div className="bulk-triage-actions">
                <button
                  type="button"
                  className="bulk-triage-btn"
                  title={bulkAllArchived ? "Move selected to Inbox (E)" : "Archive selected (E)"}
                  onClick={() => handleBulkArchive(selectedThreadsForBulk)}
                >
                  <Icon name={bulkAllArchived ? "inbox" : "archive"} size={14} />
                  <span>{bulkAllArchived ? "Move to Inbox" : "Archive"}</span>
                  <KeyboardHint subtle>E</KeyboardHint>
                </button>
                {state.folder === "spam" || bulkAllSpam ? (
                  <button
                    type="button"
                    className="bulk-triage-btn"
                    title="Move selected out of Spam"
                    onClick={() => handleBulkUnmarkSpam(selectedThreadsForBulk)}
                  >
                    <Icon name="shield" size={14} />
                    <span>Not Spam</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="bulk-triage-btn bulk-triage-btn-danger"
                    title="Report selected as Spam"
                    onClick={() => handleBulkMarkSpam(selectedThreadsForBulk)}
                  >
                    <Icon name="shield" size={14} />
                    <span>Report Spam</span>
                  </button>
                )}
                <button
                  type="button"
                  className="bulk-triage-btn bulk-triage-btn-danger"
                  title="Trash selected (Delete / D)"
                  onClick={() => handleBulkTrash(selectedThreadsForBulk)}
                >
                  <Icon name="trash" size={14} />
                  <span>Trash</span>
                  <KeyboardHint subtle>D</KeyboardHint>
                </button>
                <button
                  type="button"
                  className="bulk-triage-btn"
                  title="Move selected to category (V)"
                  aria-label="Move selected to category"
                  onClick={() => handleOpenMovePicker(selectedThreadsForBulk)}
                >
                  <Icon name="folderMove" size={14} />
                  <span>Move</span>
                  <KeyboardHint subtle>V</KeyboardHint>
                </button>
                <button
                  type="button"
                  className="bulk-triage-btn"
                  title={bulkAnyUnread ? "Mark selected as read (U)" : "Mark selected as unread (U)"}
                  onClick={() => handleBulkMarkUnread(selectedThreadsForBulk, !bulkAnyUnread)}
                >
                  <span>{bulkAnyUnread ? "Mark Read" : "Mark Unread"}</span>
                  <KeyboardHint subtle>U</KeyboardHint>
                </button>
                <button
                  type="button"
                  className="bulk-triage-btn"
                  title={bulkAllStarred ? "Unstar selected (S)" : "Star selected (S)"}
                  onClick={() => handleBulkStar(selectedThreadsForBulk, !bulkAllStarred)}
                >
                  <span>{bulkAllStarred ? "Unstar" : "Star"}</span>
                  <KeyboardHint subtle>S</KeyboardHint>
                </button>
                <button
                  type="button"
                  className="bulk-triage-btn"
                  onClick={handleSelectAllVisible}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="bulk-triage-btn"
                  title="Clear selection (Esc)"
                  onClick={handleClearSelection}
                >
                  <span>Clear</span>
                  <KeyboardHint subtle>Esc</KeyboardHint>
                </button>
              </div>
            </div>
          )}
          {state.folder === "sent" && scopedOutboxItems.length > 0 && (
            <OutboxSection
              items={scopedOutboxItems}
              accounts={accounts}
              busyIds={busyOutboxIds}
              onUndo={onUndoOutboxItem}
              onEdit={onEditOutboxItem}
              onSendNow={onSendOutboxItemNow}
              onRetry={onRetryOutboxItem}
            />
          )}
          {(dataIncomplete || syncIncomplete) && visibleThreads.length === 0 && !isLoadingList ? (
            <div className="empty-state" role="status">Inbox data is incomplete. Retry sync to check for mail.</div>
          ) : state.folder === "sent" && visibleThreads.length === 0 && scopedOutboxItems.length > 0 && !isLoadingList ? null : <VirtualizedThreadList
            threads={displayThreads}
            items={isNotificationsCategory ? listItems : undefined}
            focusedItemId={isNotificationsCategory ? focusedItemId : undefined}
            expandedBundleIds={expandedBundleIds}
            showBundleToggle={isNotificationsCategory}
            onToggleBundleExpanded={handleToggleBundleExpanded}
            onToggleSenderBundle={handleToggleSenderBundle}
            arrivals={arrivals}
            canUndo={state.undoStack.length > 0}
            hasOlderThreads={hasOlderThreads}
            loadingOlderThreads={loadingOlderThreads}
            olderThreadsError={olderThreadsError}
            onLoadOlderThreads={onLoadOlderThreads}
            inboxEmpty={state.folder === "inbox" && !isSyncing && !hasOlderThreads && !dataIncomplete && !syncIncomplete &&
              !state.threads.some((t) => !t.is_archived && !t.is_trashed && !isSpamThread(t) &&
                matchesAccountScope(t.account_id, state.accountId, scopedAccountIds))}
            categories={allCategories}
            accounts={accounts}
            selectedThreadId={selectedThread?.id ?? null}
            selectedThreadIds={selectedThreadIds}
            activeCategoryName={activeCategoryName}
            listViewKey={`${resolvedActiveSpaceId}:${state.accountId}:${state.folder}:${state.categoryId}:${state.subCategoryId ?? "all"}:${urgentOnlyFilter}:${activeSmartRuleId ?? ""}`}
            showCategoryPills={
              (state.folder !== "inbox" && state.folder !== "spam" && state.folder !== "sent") ||
              state.categoryId === ALL_CATEGORY_ID ||
              isNeedsReplyCategory(state.categoryId)
            }
            showSubCategoryPills={isUpdatesView && !state.subCategoryId}
            density={density}
            twoPane={isTwoPane}
            hidden={workspaceHidden || readerOnly}
            isLoading={isLoadingList}
            onSelectThread={(t) => handleSelectThread(resolveOriginalThread(t))}
            onToggleMultiSelect={(t) => handleToggleMultiSelect(resolveOriginalThread(t))}
            onRangeSelect={(t) => handleRangeSelect(resolveOriginalThread(t))}
            onClearSelection={handleClearSelection}
            onPopoutThread={
              onOpenThreadWindow
                ? (t) => onOpenThreadWindow(resolveOriginalThread(t))
                : nativeWindow && enableTauriEvents
                  ? (t) => handlePopout(resolveOriginalThread(t))
                  : undefined
            }
            onArchiveThread={(t) => handleArchive(resolveOriginalThread(t))}
            onSnoozeThread={(t) => handleOpenSnoozePicker([resolveOriginalThread(t)])}
            onTrashThread={(t) => handleTrash(resolveOriginalThread(t))}
            onToggleStarThread={(t) => handleToggleStar(resolveOriginalThread(t))}
            onArchiveThreads={(ts) => handleBulkArchive(resolveOriginalThreads(ts))}
            onTrashThreads={(ts) => handleBulkTrash(resolveOriginalThreads(ts))}
            onMarkSpamThreads={(ts) => handleBulkMarkSpam(resolveOriginalThreads(ts))}
            onUnmarkSpamThreads={(ts) => handleBulkUnmarkSpam(resolveOriginalThreads(ts))}
            onOpenMovePicker={(ts) => handleOpenMovePicker(resolveOriginalThreads(ts))}
            onMarkThreadsUnread={(ts, unread) => handleBulkMarkUnread(resolveOriginalThreads(ts), unread)}
            onStarThreads={(ts, starred) => handleBulkStar(resolveOriginalThreads(ts), starred)}
            onToggleNeedsReplyThreads={(ts, needsReply) => handleBulkToggleNeedsReply(resolveOriginalThreads(ts), needsReply)}
            onMoveThreadsToCategory={(ts, catId) => handleBulkMoveCategory(resolveOriginalThreads(ts), catId)}
            onReplyThread={(t) => handleReply(resolveOriginalThread(t))}
            onReplyAllThread={(t) => handleReplyAll(resolveOriginalThread(t))}
            onForwardThread={(t) => handleForward(resolveOriginalThread(t))}
            onContextMenuOpenChange={setContextMenuOpen}
            onVisibleThreadsChange={handleVisibleThreadsChange}
            fetchedThreadsById={hydratedThreadsById}
            onCopyVerificationCode={handleVerificationCodeCopied}
            smartRules={smartRules}
            onClickSmartRule={state.folder === "inbox" ? (ruleId) => {
              setActiveSmartRuleId((prev) => (prev === ruleId ? null : ruleId));
              listRef.current?.focus({ preventScroll: true });
            } : undefined}
            keyboardContextMenuEnabled={
              shortcutsEnabled &&
              canSelectRows &&
              !state.paletteOpen &&
              !movePickerOpen &&
              !shortcutsHudOpen
            }
          />}
          {activeSyncCount > 0 ? (
            <div
              className="list-sync-footer tabular"
              role="status"
              aria-live="polite"
              data-testid="list-sync-footer"
            >
              {activeSyncCount === 1
                ? "Syncing 1 account…"
                : `Syncing ${activeSyncCount} accounts…`}
            </div>
          ) : null}
        </section>

        {!singleStage && !layout.listHidden && <PaneDivider label="Resize thread list" controls="inbox-list" value={Math.min(layout.listWidth, listMax)} min={260} max={listMax} reset={Math.min(410, listMax)} onChange={(listWidth) => setLayout((prev) => ({ ...prev, listWidth }))} />}
        <div
          ref={readerRef}
          className="reader-wrapper"
          tabIndex={-1}
          hidden={singleStage && !reading && (isTwoPane || !layout.listHidden)}
          onPointerDown={() => {
            if (readerBurstSettling) flushReaderBurst(true);
          }}
        >
        <ThreadView
          emailZoomPercent={isTwoPane ? effectiveTwoPaneEmailZoom : 100}
          showEmailZoomControls={isTwoPane}
          onChangeEmailZoom={onChangeTwoPaneEmailZoom}
          topBanner={
            state.folder === "inbox" && !searchOpen && selectedThread && !visibleThreads.includes(selectedThread) ? (
              <div className="classification-move" role="status">
                Conversation moved.
                <button
                  type="button"
                  className="btn-triage"
                  onClick={() => handleSwitchCategory(selectedThreadCategory?.id ?? ALL_CATEGORY_ID)}
                >
                  Show in {selectedThreadCategory?.name ?? "Inbox"}
                </button>
              </div>
            ) : undefined
          }
          thread={activeFetchedThread}
          account={selectedThreadAccount}
          category={readerThreadCategory}
          subCategory={readerThreadSubCategory}
          smartRules={smartRules}
          burstSettling={readerBurstSettling}
          fastEnter={readerBurstTransition}
          isPreview={Boolean(readerThread && !selectedFetchedThread && !fetchedThreadsById?.[readerThread.id] && !loadedFetchedMap[readerThread.id])}
          onRetry={readerThread && api.getThread ? () => loadThreadDetails(readerThread, true) : undefined}
          isLoading={
            isLoadingThread ||
            (!readerSettling && Boolean(readerThread) && fetchingThreadId === readerThread?.id) ||
            (!readerSettling && Boolean(readerThread && api.getThread && !failedThreadIds[readerThread.id] && selectedFetchedThread?.thread.id !== readerThread.id && !fetchedThreadsById?.[readerThread.id] && !loadedFetchedMap[readerThread.id]))
          }
          leadingToolbar={
            (!isTwoPane && layout.listHidden) || (singleStage && reading) ? (
              <button
                type="button"
                className="pane-control"
                data-testid="reader-back-to-list-btn"
                title={singleStage ? `Back to ${returnTitle} (Esc)` : "Show thread list"}
                onKeyDown={handlePaneButtonKeyDown}
                onClick={() => {
                  if (!isTwoPane) {
                    setLayout((prev) => ({ ...prev, listHidden: false }));
                  }
                  setReading(false);
                }}
              >
                {singleStage ? `← ${returnTitle}` : "Show thread list"}
              </button>
            ) : undefined
          }
          aiPrivacyBadge={activeAiPrivacyBadge}
          isSpam={Boolean(readerThread && isSpamThread(readerThread))}
          loadRemoteImagesByDefault={
            readerThread && isSpamThread(readerThread)
              ? false
              : loadRemoteImagesByDefault
          }
          theme={resolvedTheme}
          darkEmailMode={darkEmailMode}
          darkEmailDimImages={darkEmailDimImages}
          darkEmailSenderPrefs={effectiveDarkEmailSenderPrefs}
          onSetDarkEmailSenderPref={handleSetDarkEmailSenderPref}
          shortcutsEnabled={
            shortcutsEnabled &&
            !state.paletteOpen &&
            !searchOpen &&
            !contextMenuOpen &&
            !movePickerOpen &&
            !snoozePickerOpen &&
      !sweepModalOpen &&
            !shortcutsHudOpen
          }
          toggleOriginalRef={toggleOriginalRef}
          summarizeRef={summarizeRef}
          onSummarizeThread={onSummarizeThread}
          onUseQuickReply={onUseQuickReply}
          onCopyVerificationCode={handleVerificationCodeCopied}
          summaryPrivacyBadge={draftPrivacyBadge}
          onActiveDarkEmailStateChange={handleActiveDarkEmailStateChange}
          onArchive={(thread) => handleArchive(readerSettling && selectedThread ? selectedThread : thread, "pointer")}
          onSnooze={(thread) => handleOpenSnoozePicker([readerSettling && selectedThread ? selectedThread : thread])}
          onUnsnooze={(thread) => handleUnsnoozeTargets([readerSettling && selectedThread ? selectedThread : thread])}
          onUnsubscribe={onUnsubscribeThread ? handleThreadUnsubscribe : undefined}
          onTrash={(thread) => handleTrash(readerSettling && selectedThread ? selectedThread : thread, "pointer")}
          onMarkSpam={handleMarkSpam}
          onUnmarkSpam={handleUnmarkSpam}
          onReply={handleReply}
          onReplyAll={handleReplyAll}
          onForward={handleForward}
          onPopout={onOpenThreadWindow ?? (nativeWindow && enableTauriEvents ? handlePopout : undefined)}
          onToggleStar={handleToggleStar}
          onToggleUnread={handleToggleUnread}
          onToggleNeedsReply={(thread) => {
            const target = readerSettling && selectedThread ? selectedThread : thread;
            handleBulkToggleNeedsReply(resolveOriginalThreads([target]), !isThreadNeedsReply(target));
          }}
          renderReplySlot={renderReplySlot}
          calendarEvents={calendarEvents}
          onConfirmInviteRsvp={onConfirmInviteRsvp}
          onViewInCalendar={
            onSwitchToCalendar
              ? (eventId) => onSwitchToCalendar({ focusEventId: eventId })
              : undefined
          }
          calendarPeekOpen={calendarPeekOpen}
          onToggleCalendarPeek={
            onSwitchToCalendar
              ? () => setCalendarPeekOpen((open) => !open)
              : undefined
          }
        />
        </div>
        {calendarPeekOpen && onSwitchToCalendar && (
          <CalendarPeekRail
            calendars={calendars}
            events={calendarEvents}
            activeInvite={
              activeFetchedThread
                ? extractInviteFromMessages(activeFetchedThread.messages)
                : null
            }
            onProposeTimes={() => onSwitchToCalendar({ startShareMode: true })}
            onOpenCalendar={(eventId) => onSwitchToCalendar({ focusEventId: eventId })}
            onClose={() => setCalendarPeekOpen(false)}
          />
        )}
        </>
        )}
      </main>

      <MailSearch
        open={searchOpen}
        hidden={singleStage && readerOnly}
        onPopout={nativeWindow && enableTauriEvents ? handlePopout : undefined}
        accounts={accounts}
        activeSpace={activeSpace}
        spaceAccountIds={spaceAccountIdsList}
        threads={state.threads}
        fetched={fetchedThreadsById}
        search={searchThreads}
        onRerankSearch={enableTauriEvents && activeClassifierKind === "gemini_decision"
          ? (q, scope) => hearthApi.rerankSearch({
              query: q, account_id: scope.accountId, space_id: scope.spaceId, folder: scope.folder,
            })
          : undefined}
        incomplete={dataIncomplete || syncIncomplete || isSyncing}
        selectedId={searchSelection?.id ?? null}
        onSelect={(thread) => {
          if (manuallyMarkedUnreadRef.current && manuallyMarkedUnreadRef.current !== thread.id) {
            manuallyMarkedUnreadRef.current = null;
          }
          selectedThreadIdRef.current = thread.id;
          setSearchSelection(thread);
          autoMarkThreadRead(thread);
          if (singleStage) setReading(true);
          onOpenThread?.(thread);
          loadThreadDetails(thread);
        }}
        onClose={() => {
          setSearchOpen(false);
          setSearchSelection(null);
        }}
      />

      <CommandPalette
        open={state.paletteOpen}
        items={paletteItems}
        onClose={() => dispatch({ type: "SET_PALETTE_OPEN", open: false })}
      />

      <MoveCategoryPicker
        open={movePickerOpen}
        targetThreads={movePickerTargets ?? []}
        categories={assignableCategories}
        accountTabSources={accountTabSources}
        onMove={handleBulkMoveCategory}
        onToggleNeedsReply={handleBulkToggleNeedsReply}
        onMarkSpam={handleBulkMarkSpam}
        onClose={() => setMovePickerTargets(null)}
      />

      <SnoozePicker
        open={snoozePickerOpen}
        threadCount={snoozePickerTargets?.length ?? 0}
        alreadySnoozed={Boolean(snoozePickerTargets?.some((t) => Boolean(t.snoozed_until)))}
        onSnooze={handleSnoozeTargets}
        onUnsnooze={() => handleUnsnoozeTargets(snoozePickerTargets ?? [])}
        onClose={() => setSnoozePickerTargets(null)}
      />

      {canSweep && api.planSweep && api.commitSweepRun && api.listSweepRuns && api.undoSweepRun && (
        <SweepModal
          open={sweepModalOpen}
          initialTab={sweepModalTab ?? "sweep"}
          scope={sweepScope}
          extraDraftThreadIds={sweepExtraDraftThreadIds}
          planSweep={api.planSweep}
          commitSweepRun={api.commitSweepRun}
          listSweepRuns={api.listSweepRuns}
          undoSweepRun={api.undoSweepRun}
          onCommitted={handleSweepCommitted}
          onUndoneFromHistory={(result) =>
            applySweepUndoResult(result.run.id, result.restored_thread_ids)
          }
          onClose={() => setSweepModalTab(null)}
        />
      )}

      <ShortcutsHud
        open={shortcutsHudOpen}
        onClose={() => setShortcutsHudOpen(false)}
      />

      <UndoToast
        toast={state.toast}
        onUndo={() => handleUndo(state.toast?.canUndo ? state.toast.localId : undefined)}
        onDismiss={() => dispatch({ type: "DISMISS_TOAST" })}
        onToggleAlwaysForSender={handleToggleAlwaysForSender}
        onToggleSubjectScope={handleToggleSubjectScope}
        onViewSweepHistory={canSweep ? () => handleOpenSweep("history") : undefined}
      />
    </div>
  );
}
