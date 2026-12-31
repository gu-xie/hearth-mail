import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  hearthApi,
  type Account,
  type AccountTabSource,
  type AppConfig,
  type AppearanceConfig,
  type Category,
  type DarkEmailSenderPref,
  type DraftRequest,
  type DraftResponse,
  type ListThreadsRequest,
  type Message,
  type OpQueueItem,
  type PrivacyBadge,
  type QuickReplySuggestion,
  type SendMessageRequest,
  type SendResult,
  type Space,
  type StorageStatus,
  type Thread,
  type ThreadSummaryResponse,
  type UnsubscribeInfo,
  type UnsubscribeResult,
} from "./contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_ACCOUNT_TAB_SOURCES,
  BROWSER_DEMO_BUNDLE_PREFS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_NETWORK_LOG,
  BROWSER_DEMO_SENDER_RULES,
  BROWSER_DEMO_STORAGE_STATUS,
  BROWSER_DEMO_THREADS,
  browserFallbackBackgroundHelperApi,
  browserFallbackCancelDraftRequest,
  browserFallbackGenerateDraft,
  browserFallbackPreflightApi,
  browserFallbackSendMessage,
} from "./demoFallback";
import { DraftSyncDisclosureModal } from "./ui/compose/DraftSyncDisclosureModal";
import { draftSyncManager } from "./ui/compose/draftSyncManager";
import { buildQuotedReplyPayload, mergeSelfEmails, messageHeader, replyEnvelope, type ReplyMode } from "./ui/compose/helpers";
import {
  localDraftId,
  newComposeId,
  readLocalDraft,
} from "./ui/compose/localDraftStore";
import type { ReplyDraftState } from "./ui/compose/ReplyDraftCard";
import { useSelfAliases } from "./ui/compose/selfAliases";
import { GoogleContactsReconnectBanner } from "./ui/contacts";
import {
  ALL_ACCOUNT_ID,
  ALL_SPACE_ID,
  DEFAULT_SPLIT_CATEGORIES,
  InboxWorkspace,
  QuitWithInFlightDialog,
  QuitWithQueuedDialog,
  classifySyncError,
  computeRetryAtMs,
  mergeSyncIssue,
  type AccountSyncIssue,
  type InboxTheme,
} from "./ui/inbox";
import type { CommandPaletteActionExtra } from "./ui/inbox/inboxTypes";
import {
  isSentThread,
  isSpamThread,
  isUnclassifiedInboxThread,
  resolveCategories,
  type AccountFolder,
} from "./ui/inbox/inboxState";
import { mergeThreadPages } from "./ui/inbox/virtualization";
import { DemoInboxBanner } from "./ui/onboarding/DemoInboxBanner";
import { openPopout, parsePopoutRoute } from "./ui/popout/popout";
import {
  StorageMigrationOverlay,
  StorageRecoveryScreen,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  offlinePrivacyBadge,
} from "./ui/privacy";
import type { SettingsTabId } from "./ui/settings/SettingsPanel";
import type { SpacesSettingsApi } from "./ui/settings/SpacesSettings";
import {
  clampTwoPaneEmailZoom,
  resolveAppearanceConfig,
  resolveDarkEmailDimImages,
  resolveDarkEmailMode,
  resolveDarkEmailSenderPrefs,
  resolvePaneLayout,
  resolveSendingDelaySeconds,
  resolveTwoPaneAfterTriage,
  resolveTwoPaneEmailZoom,
  setDarkEmailSenderPref,
} from "./ui/settings/configUtils";
import { AtmosphereBackdrop } from "./ui/shared/AtmosphereBackdrop";
import {
  APPEARANCE_PREVIEW_EVENT,
  ATMOSPHERE_PRESETS,
  CUSTOM_BACKDROP_EVENT,
  EMAIL_PAPER_OPTIONS,
  applyAppearanceToDocument,
  getNextPresetId,
  readCustomBackdropDataUrl,
  resolveBackdropRender,
} from "./ui/shared/atmospheres";
import { applyPlatformAttribute, staysOnDeviceLabel } from "./ui/shared/platform";
import { renderSafeEmailBody } from "./ui/thread";
import { ThreadMessageActionContext } from "./ui/thread/ThreadView";
import {
  AboutDialog,
  MoveToApplicationsPill,
  SidebarUpdateButton,
  UpdatePill,
  UpdateSheet,
  WhatsNewSheet,
  shouldShowUpdateAlert,
  shouldShowUpdatePill,
} from "./ui/updates";
import {
  initialView,
  isTauriRuntime,
  readInitialConfig,
  systemLight,
  watchAppearance,
  type AppView,
  type ComposePrefillState,
  type ReplyTarget,
} from "./app/appHelpers";
import { AppToasts } from "./app/AppToasts";
import { setNetworkLogEntries } from "./app/networkLogStore";
import { useAppUpdater } from "./app/useAppUpdater";
import { useCalendarState } from "./app/useCalendarState";
import { useDraftSync } from "./app/useDraftSync";
import {
  resolveDefaultCalendar,
  getLocalTimezoneIana,
} from "./ui/calendar/calendarState";
import type { ExtractedThreadInvite } from "./ui/calendar/icsPreview";
import type { MeetingPrepBrief } from "./ui/calendar/CalendarWorkspace";
import { useLiveAppEvents } from "./app/useLiveAppEvents";
import { useScheduledAndOutbox } from "./app/useScheduledAndOutbox";
import { useSenderRulesAndClassify } from "./app/useSenderRulesAndClassify";
import { useSyncWakeTriggers } from "./app/useSyncWakeTriggers";
import { useWindowMenusAndZoom } from "./app/useWindowMenusAndZoom";

const ComposeModal = lazy(() =>
  import("./ui/compose/ComposeModal").then((m) => ({ default: m.ComposeModal })),
);
const ReplyDraftCard = lazy(() =>
  import("./ui/compose/ReplyDraftCard").then((m) => ({ default: m.ReplyDraftCard })),
);
const FirstRunWizard = lazy(() =>
  import("./ui/onboarding/FirstRunWizard").then((m) => ({ default: m.FirstRunWizard })),
);
const PopoutHost = lazy(() =>
  import("./ui/popout/PopoutHost").then((m) => ({ default: m.PopoutHost })),
);
const SettingsPanel = lazy(() =>
  import("./ui/settings/SettingsPanel").then((m) => ({ default: m.SettingsPanel })),
);
const CalendarWorkspace = lazy(() =>
  import("./ui/calendar/CalendarWorkspace").then((m) => ({ default: m.CalendarWorkspace })),
);

function ResumeStoredReply({
  draftId,
  revision = 0,
  onResume,
  fallback,
}: {
  draftId: string;
  revision?: number;
  onResume: () => void;
  fallback: React.ReactNode;
}) {
  const [exists, setExists] = useState(false);
  useEffect(() => {
    let active = true;
    void readLocalDraft(draftId)
      .then((draft) => {
        if (active) setExists(draft !== undefined);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [draftId, revision]);
  return exists ? (
    <button type="button" className="btn-triage" onClick={onResume}>
      Resume reply
    </button>
  ) : (
    fallback
  );
}

export function App() {
  const tauri = isTauriRuntime();
  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    applyPlatformAttribute();
    if (tauri) {
      document.documentElement.dataset.tauri = "true";
    } else {
      delete document.documentElement.dataset.tauri;
    }
  }, [tauri]);
  const route =
    typeof window !== "undefined" ? parsePopoutRoute(window.location.search) : null;
  return route ? (
    <Suspense fallback={null}>
      <PopoutHost route={route} browserDemo={!tauri} />
    </Suspense>
  ) : (
    <MainApp />
  );
}

function MainApp() {
  const tauri = isTauriRuntime();

  const [view, setView] = useState<AppView>(() => initialView(tauri));
  const [storageStatus, setStorageStatus] = useState<StorageStatus>(
    () => BROWSER_DEMO_STORAGE_STATUS,
  );
  const storageStatusRef = useRef<StorageStatus>(storageStatus);
  storageStatusRef.current = storageStatus;
  const [settingsInitialTab, setSettingsInitialTab] =
    useState<SettingsTabId>("accounts");
  const [settingsReconnectAccountId, setSettingsReconnectAccountId] = useState<
    string | null
  >(null);
  const [settingsOpenSeq, setSettingsOpenSeq] = useState(0);
  const settingsReturnViewRef = useRef<"inbox" | "calendar">("inbox");

  const openSettings = useCallback((tab: SettingsTabId) => {
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest(".hearth-settings-root, [data-overlay-root]")
    ) {
      document.activeElement.blur();
    }
    setView((current) => {
      if (current === "calendar" || current === "inbox") {
        settingsReturnViewRef.current = current;
      } else if (current === "onboarding") {
        settingsReturnViewRef.current = "inbox";
      }
      return "settings";
    });
    setSettingsInitialTab(tab);
    setSettingsOpenSeq((seq) => seq + 1);
  }, []);
  const handleOpenAiSettings = useCallback(() => {
    openSettings("ai");
  }, [openSettings]);

  const notificationOpenSeq = useRef(0);
  const [openThreadRequest, setOpenThreadRequest] = useState<{
    threadId: string;
    accountId?: string | null;
    seq: number;
  } | null>(null);
  const [openScheduledRequest, setOpenScheduledRequest] = useState<{
    queueId: string;
    accountId?: string | null;
    seq: number;
  } | null>(null);

  // Desktop app only: the sample inbox opened from the first-run wizard. It lives in memory and
  // never touches the real database, so nothing needs cleaning up when the user connects Gmail.
  const [demoInbox, setDemoInbox] = useState(false);
  const showDemoData = !tauri || demoInbox;
  const showDemoDataRef = useRef(showDemoData);
  showDemoDataRef.current = showDemoData;

  const [accounts, setAccounts] = useState<Account[]>(() =>
    tauri ? [] : BROWSER_DEMO_ACCOUNTS,
  );
  const [spaces, setSpaces] = useState<Space[]>([]);
  const [demoSpaces, setDemoSpaces] = useState<Space[]>([]);
  const [activeSpaceId, setActiveSpaceId] = useState<string>(ALL_SPACE_ID);
  const demoSpacesRef = useRef<Space[]>(demoSpaces);
  demoSpacesRef.current = demoSpaces;
  const demoSpaceSeqRef = useRef(0);
  const [accountTabSources, setAccountTabSources] = useState<
    Record<string, AccountTabSource>
  >(() => (tauri ? {} : BROWSER_DEMO_ACCOUNT_TAB_SOURCES));
  const [categories, setCategories] = useState<Category[]>(() =>
    tauri ? [] : BROWSER_DEMO_CATEGORIES,
  );
  const [threads, setThreads] = useState<Thread[]>(() =>
    tauri ? [] : BROWSER_DEMO_THREADS,
  );
  const [demoThreads, setDemoThreads] = useState<Thread[]>(() => BROWSER_DEMO_THREADS);
  const [spamThreads, setSpamThreads] = useState<Thread[]>([]);
  const [sentThreads, setSentThreads] = useState<Thread[]>([]);
  const [snoozedThreads, setSnoozedThreads] = useState<Thread[]>([]);

  const [composePrefill, setComposePrefill] = useState<ComposePrefillState | null>(null);
  const [composeDraftId, setComposeDraftId] = useState("");
  const [composeMountSeq, setComposeMountSeq] = useState(0);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeAccountId, setComposeAccountId] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const replyActionSeq = useRef(0);
  const collapsedReplies = useRef(new Map<string, ReplyDraftState>());

  const [hasOlderThreads, setHasOlderThreads] = useState(false);
  const [loadingOlderThreads, setLoadingOlderThreads] = useState(false);
  const [olderThreadsError, setOlderThreadsError] = useState(false);
  const threadsRef = useRef<Thread[]>(threads);
  threadsRef.current = threads;
  const loadingOlderRef = useRef(false);
  const loadedThreadCount = useRef(100);
  const loadGeneration = useRef(0);
  const spamLoadGeneration = useRef(0);
  const sentLoadGeneration = useRef(0);
  const snoozedLoadGeneration = useRef(0);
  const activeFolderRef = useRef<{ folder: AccountFolder; accountId: string }>({
    folder: "inbox",
    accountId: ALL_ACCOUNT_ID,
  });

  const [configReady, setConfigReady] = useState(!tauri);
  const [startupOnboardingChecked, setStartupOnboardingChecked] = useState(!tauri);
  const [config, setConfig] = useState<AppConfig>(() => readInitialConfig(tauri));
  const configRef = useRef(config);
  configRef.current = config;

  const [isLoadingList, setIsLoadingList] = useState<boolean>(tauri);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [dataIncomplete, setDataIncomplete] = useState(tauri);
  const [syncFailures, setSyncFailures] = useState<Record<string, AccountSyncIssue>>({});
  const [syncProgress, setSyncProgress] = useState<
    Record<string, { phase: string; processed: number; total?: number | null }>
  >({});
  const [unresolvedOps, setUnresolvedOps] = useState<OpQueueItem[]>([]);
  const [reconnectingAccountId, setReconnectingAccountId] = useState<string | null>(null);
  const [hearthOAuthAvailable, setHearthOAuthAvailable] = useState<boolean>(true);
  const manualSync = useRef(false);
  const syncProgressRef = useRef<
    Record<string, { phase: string; processed: number; total?: number | null }>
  >({});

  const light = useSyncExternalStore(
    watchAppearance,
    () => !!systemLight?.matches,
    () => false,
  );
  const theme: InboxTheme =
    config.layout.theme === "system"
      ? light
        ? "light"
        : "dark"
      : config.layout.theme;

  const declaredAliases = useSelfAliases();
  useEffect(() => {
    if (!tauri) return;
    void hearthApi.setContactSelfAliases(declaredAliases).catch(() => {});
  }, [tauri, declaredAliases]);

  const handleMessageAction = useCallback(
    (thread: Thread, message: Message, mode: ReplyMode) => {
      setReplyTarget({ thread, message, mode, actionSeq: ++replyActionSeq.current });
    },
    [],
  );

  const [sentNotice, setSentNotice] = useState<{ message: string } | null>(null);
  const [renderedSentNotice, setRenderedSentNotice] = useState<{
    message: string;
  } | null>(null);
  if (sentNotice && sentNotice !== renderedSentNotice) {
    setRenderedSentNotice(sentNotice);
  }
  const showSentNotice = useCallback(() => {
    setSentNotice({
      message: showDemoData ? "Demo only · No email sent" : "Message sent",
    });
  }, [showDemoData]);
  useEffect(() => {
    if (!sentNotice) return;
    const timer = window.setTimeout(() => setSentNotice(null), 3500);
    return () => window.clearTimeout(timer);
  }, [sentNotice]);
  useEffect(() => {
    if (sentNotice || !renderedSentNotice) return;
    const timer = window.setTimeout(() => setRenderedSentNotice(null), 200);
    return () => window.clearTimeout(timer);
  }, [sentNotice, renderedSentNotice]);

  const loadSentThreads = useCallback(async (accountId?: string | null) => {
    const generation = ++sentLoadGeneration.current;
    const rows = await hearthApi.listThreads({
      folder: "sent",
      account_id: accountId && accountId !== ALL_ACCOUNT_ID ? accountId : null,
      limit: 100,
    });
    const sentOnly = Array.isArray(rows) ? rows.filter((t) => isSentThread(t)) : [];
    if (generation === sentLoadGeneration.current) {
      setSentThreads((prev) => {
        if (!accountId || accountId === ALL_ACCOUNT_ID) {
          return sentOnly;
        }
        return [...prev.filter((t) => t.account_id !== accountId), ...sentOnly];
      });
    }
    return sentOnly;
  }, []);

  const loadSnoozedThreads = useCallback(async (accountId?: string | null) => {
    const generation = ++snoozedLoadGeneration.current;
    const rows = await hearthApi.listThreads({
      folder: "snoozed",
      account_id: accountId && accountId !== ALL_ACCOUNT_ID ? accountId : null,
      limit: 100,
    });
    const snoozedOnly = Array.isArray(rows) ? rows.filter((t) => Boolean(t.snoozed_until)) : [];
    if (generation === snoozedLoadGeneration.current) {
      setSnoozedThreads((prev) => {
        if (!accountId || accountId === ALL_ACCOUNT_ID) {
          return snoozedOnly;
        }
        return [...prev.filter((t) => t.account_id !== accountId), ...snoozedOnly];
      });
    }
    return snoozedOnly;
  }, []);

  const loadSpamThreads = useCallback(async (accountId?: string | null) => {
    const generation = ++spamLoadGeneration.current;
    const rows = await hearthApi.listThreads({
      folder: "spam",
      account_id: accountId && accountId !== ALL_ACCOUNT_ID ? accountId : null,
      limit: 100,
    });
    const spamOnly = rows.filter((t) => isSpamThread(t));
    if (generation === spamLoadGeneration.current) {
      setSpamThreads((prev) => {
        if (!accountId || accountId === ALL_ACCOUNT_ID) {
          return spamOnly;
        }
        return [...prev.filter((t) => t.account_id !== accountId), ...spamOnly];
      });
    }
    return spamOnly;
  }, []);

  const loadInboxPages = useCallback(async () => {
    const generation = ++loadGeneration.current;
    let rows: Thread[] = [];
    let page: Thread[] = [];
    let addedCount = 0;
    do {
      const last = rows[rows.length - 1];
      page = await hearthApi.listThreads({
        limit: 100,
        before: last ? [last.last_message_at, last.id] : null,
      });
      const merged = mergeThreadPages(rows, page);
      rows = merged.threads;
      addedCount = merged.addedCount;
    } while (page.length === 100 && addedCount > 0 && rows.length < loadedThreadCount.current);
    if (generation === loadGeneration.current) {
      loadedThreadCount.current = Math.max(100, rows.length);
      setHasOlderThreads(page.length === 100 && addedCount > 0);
      setThreads(rows);
    }
    return rows;
  }, []);

  const loadOlderThreads = useCallback(async () => {
    if (loadingOlderRef.current) return;
    const currentThreads = threadsRef.current;
    const last = currentThreads[currentThreads.length - 1];
    if (!last) {
      setHasOlderThreads(false);
      return;
    }
    const generation = loadGeneration.current;
    loadingOlderRef.current = true;
    setLoadingOlderThreads(true);
    setOlderThreadsError(false);
    try {
      const page = await hearthApi.listThreads({
        limit: 100,
        before: [last.last_message_at, last.id],
      });
      if (generation !== loadGeneration.current) return;
      const preview = mergeThreadPages(threadsRef.current, page);
      loadedThreadCount.current += preview.addedCount;
      setHasOlderThreads(page.length === 100 && preview.addedCount > 0);
      setThreads((previous) => {
        const merged = mergeThreadPages(previous, page);
        return merged.addedCount > 0 ? merged.threads : previous;
      });
    } catch {
      setOlderThreadsError(true);
    } finally {
      loadingOlderRef.current = false;
      setLoadingOlderThreads(false);
    }
  }, []);

  const searchLocalThreads = useCallback(
    (query: ListThreadsRequest) => hearthApi.listThreads(query),
    [],
  );

  const configSaveSeqRef = useRef(0);
  const handleSaveConfig = useCallback(
    async (next: AppConfig): Promise<AppConfig> => {
      const seq = ++configSaveSeqRef.current;
      if (tauri) {
        const saved = await hearthApi.saveConfig(next);
        if (seq === configSaveSeqRef.current) {
          configRef.current = saved;
          setConfig(saved);
        }
        return saved;
      }
      try {
        localStorage.setItem(
          "hearth.appearance",
          JSON.stringify({ theme: next.layout.theme }),
        );
      } catch {
        // Keep the demo usable when browser storage is disabled.
      }
      if (seq === configSaveSeqRef.current) {
        configRef.current = next;
        setConfig(next);
      }
      return next;
    },
    [tauri],
  );

  const shownAccounts = demoInbox ? BROWSER_DEMO_ACCOUNTS : accounts;
  const shownAccountTabSources = showDemoData
    ? BROWSER_DEMO_ACCOUNT_TAB_SOURCES
    : accountTabSources;
  const shownCategories = demoInbox ? BROWSER_DEMO_CATEGORIES : categories;
  const shownThreads = demoInbox ? demoThreads : threads;
  const combinedShownThreads = useMemo(() => {
    if (
      showDemoData ||
      (spamThreads.length === 0 && sentThreads.length === 0 && snoozedThreads.length === 0)
    ) {
      return shownThreads;
    }
    const seen = new Set(shownThreads.map((t) => t.id));
    const extras: Thread[] = [];
    for (const t of snoozedThreads) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        extras.push(t);
      }
    }
    for (const t of sentThreads) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        extras.push(t);
      }
    }
    for (const t of spamThreads) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        extras.push(t);
      }
    }
    return extras.length > 0 ? [...shownThreads, ...extras] : shownThreads;
  }, [showDemoData, shownThreads, snoozedThreads, sentThreads, spamThreads]);

  const activeClassifierId = config.classifier.active;
  const activeClassifierKind =
    config.classifier.profiles[activeClassifierId]?.kind ?? "off";
  const resolvedShownCategories = useMemo(
    () =>
      resolveCategories(
        shownCategories.length > 0 ? shownCategories : DEFAULT_SPLIT_CATEGORIES,
      ),
    [shownCategories],
  );
  const unclassifiedInboxCount = useMemo(
    () => shownThreads.filter(isUnclassifiedInboxThread).length,
    [shownThreads],
  );

  const {
    draftSync,
    localDrafts,
    draftStoreRevision,
    setDraftStoreRevision,
    draftUndoToast,
    pendingAiReplyDraft,
    setPendingAiReplyDraft,
    refreshLocalDrafts,
    handleResumeLocalDraft,
    handleDeleteLocalDraft,
    handleDraftDiscarded,
    handleUndoDraftToast,
    handleResolveDraftConflict,
    hasPendingDraftSyncDisclosure,
    draftSyncDisclosureOpen,
  } = useDraftSync({
    tauri,
    showDemoData,
    storageStatus,
    view,
    accounts,
    shownAccounts,
    combinedShownThreads,
    collapsedReplies,
    notificationOpenSeq,
    setOpenThreadRequest,
    setReplyTarget,
    setComposePrefill,
    setComposeDraftId,
    setComposeMountSeq,
    setComposeAccountId,
    setComposeOpen,
    setSentNotice,
  });

  const installAndRestartRef = useRef<
    ((options?: { allowQueued?: boolean }) => Promise<void>) | null
  >(null);

  const {
    outboxItems,
    setOutboxItems,
    busyOutboxIds,
    scheduledSends,
    busyScheduledIds,
    setBackgroundHelperStatus,
    helperActive,
    quitPrompt,
    setQuitPrompt,
    quitInFlightPrompt,
    setQuitInFlightPrompt,
    quitSubmitting,
    setQuitSubmitting,
    quitError,
    setQuitError,
    sendDelayToast,
    renderedSendDelayToast,
    setRenderedSendDelayToast,
    sendUndoneToast,
    renderedSendUndoneToast,
    setRenderedSendUndoneToast,
    scheduleToast,
    setScheduleToast,
    refreshOutbox,
    refreshScheduledSends,
    refreshBackgroundHelperStatus,
    handleDemoQueueSend,
    handleUndoQueuedById,
    handleUndoOutboxItem,
    handleEditOutboxItem,
    handleQueuedSendComplete,
    handleRescheduleScheduled,
    handleCancelScheduled,
    handleUndoScheduleToast,
    handleUndoScheduleCanceledToast,
    handleSendScheduledNow,
    handleSendOutboxItemNow,
    handleRetryOutboxItem,
    handleQuitWithQueuedChoice,
    handleSendQueueChangedEvent,
  } = useScheduledAndOutbox({
    tauri,
    showDemoData,
    showDemoDataRef,
    config,
    configRef,
    setConfig,
    handleSaveConfig,
    combinedShownThreads,
    activeFolderRef,
    collapsedReplies,
    notificationOpenSeq,
    setOpenThreadRequest,
    setReplyTarget,
    setComposePrefill,
    setComposeDraftId,
    setComposeMountSeq,
    setComposeAccountId,
    setComposeOpen,
    setDraftStoreRevision,
    refreshLocalDrafts,
    loadSentThreads,
    setSentNotice,
    setRenderedSentNotice,
    showSentNotice,
    draftUndoToast,
    handleUndoDraftToast,
    installAndRestartRef,
  });

  const {
    updater,
    installLocation,
    whatsNew,
    updateSheetOpen,
    setUpdateSheetOpen,
    aboutOpen,
    setAboutOpen,
    effectiveUpdateStatus,
    effectiveUpdateInstalling,
    effectiveUpdateError,
    activeUpdateErrorAlert,
    ignoredUpdateVersion,
    updateReminderNudgeSeq,
    handleIgnoreUpdateAlert,
    handleInstallUpdate,
    checkForUpdatesNow,
    openInstalledReleaseNotes,
  } = useAppUpdater({
    tauri,
    configReady,
    startupOnboardingChecked,
    storageStatus,
    view,
    outboxItems,
    setOutboxItems,
    setSentNotice,
    setQuitError,
    setQuitSubmitting,
    setQuitPrompt,
    openSettings,
  });
  installAndRestartRef.current = updater.installAndRestart;

  const refreshSpaces = useCallback(async () => {
    if (!tauri) return;
    const [spacesRes, activeRes, acctsRes] = await Promise.allSettled([
      hearthApi.listSpaces(),
      hearthApi.getActiveSpace(),
      hearthApi.listAccounts(),
    ]);
    if (spacesRes.status === "fulfilled") {
      setSpaces(spacesRes.value);
      if (activeRes.status === "fulfilled") {
        const persisted = activeRes.value;
        const stillExists =
          Boolean(persisted) && spacesRes.value.some((s) => s.id === persisted);
        setActiveSpaceId(stillExists && persisted ? persisted : ALL_SPACE_ID);
      } else {
        setActiveSpaceId((prev) =>
          prev !== ALL_SPACE_ID && spacesRes.value.some((s) => s.id === prev)
            ? prev
            : ALL_SPACE_ID,
        );
      }
    }
    if (acctsRes.status === "fulfilled") {
      setAccounts(acctsRes.value);
    }
  }, [tauri]);

  const handleActiveSpaceChange = useCallback(
    (nextSpaceId: string) => {
      const normalized =
        nextSpaceId && nextSpaceId !== ALL_SPACE_ID ? nextSpaceId : ALL_SPACE_ID;
      setActiveSpaceId(normalized);
      if (!showDemoData && tauri) {
        void hearthApi
          .setActiveSpace(normalized === ALL_SPACE_ID ? null : normalized)
          .catch(() => {});
      }
    },
    [showDemoData, tauri],
  );

  const demoSpacesApi = useMemo<SpacesSettingsApi>(
    () => ({
      listSpaces: async () => [...demoSpacesRef.current],
      createSpace: async (req) => {
        const name = req.name.trim();
        if (!name) throw new Error("Space name cannot be empty.");
        if (name.toLowerCase() === "all") {
          throw new Error('Space name "All" is reserved.');
        }
        const id = `demo-space-${++demoSpaceSeqRef.current}`;
        const assigned = [...new Set(req.account_ids ?? [])];
        const created: Space = {
          id,
          name,
          color_preset: req.color_preset,
          sort_order: demoSpacesRef.current.length,
          created_at: new Date().toISOString(),
          account_ids: assigned,
        };
        const next = [
          ...demoSpacesRef.current.map((s) => ({
            ...s,
            account_ids: s.account_ids.filter((accId) => !assigned.includes(accId)),
          })),
          created,
        ];
        demoSpacesRef.current = next;
        setDemoSpaces(next);
        return created;
      },
      updateSpace: async (req) => {
        const name = req.name.trim();
        if (!name) throw new Error("Space name cannot be empty.");
        if (name.toLowerCase() === "all") {
          throw new Error('Space name "All" is reserved.');
        }
        const assigned = req.account_ids !== undefined ? [...new Set(req.account_ids)] : undefined;
        let updated: Space | null = null;
        const next = demoSpacesRef.current.map((s) => {
          if (s.id === req.id) {
            updated = {
              ...s,
              name,
              color_preset: req.color_preset,
              account_ids: assigned ?? s.account_ids,
            };
            return updated;
          }
          if (assigned) {
            return {
              ...s,
              account_ids: s.account_ids.filter((accId) => !assigned.includes(accId)),
            };
          }
          return s;
        });
        if (!updated) throw new Error("Space not found.");
        demoSpacesRef.current = next;
        setDemoSpaces(next);
        return updated;
      },
      deleteSpace: async (spaceId) => {
        const next = demoSpacesRef.current.filter((s) => s.id !== spaceId);
        demoSpacesRef.current = next;
        setDemoSpaces(next);
        setActiveSpaceId((prev) => (prev === spaceId ? ALL_SPACE_ID : prev));
      },
    }),
    [],
  );

  const refreshInboxData = useCallback(async () => {
    if (!tauri) return;
    const [accts, cats, list, spacesRes] = await Promise.allSettled([
      hearthApi.listAccounts(),
      hearthApi.listCategories(),
      loadInboxPages(),
      hearthApi.listSpaces(),
    ]);
    const spamScope =
      activeFolderRef.current.folder === "spam"
        ? activeFolderRef.current.accountId
        : ALL_ACCOUNT_ID;
    void loadSpamThreads(spamScope).catch(() => {});
    if (activeFolderRef.current.folder === "sent") {
      void loadSentThreads(activeFolderRef.current.accountId).catch(() => {});
    }
    void refreshOutbox();
    void refreshScheduledSends();
    void hearthApi
      .listAccountTabSources()
      .then((rows) => {
        const map: Record<string, AccountTabSource> = {};
        for (const item of rows) {
          map[item.account_id] = item.tab_source;
        }
        setAccountTabSources(map);
      })
      .catch(() => {});
    if (accts.status === "fulfilled") {
      const validIds = new Set(accts.value.map((a) => a.id));
      const pruneThreads = (prev: Thread[]) => {
        const next = prev.filter((t) => validIds.has(t.account_id));
        return next.length === prev.length ? prev : next;
      };
      setAccounts(accts.value);
      setThreads(pruneThreads);
      setSentThreads(pruneThreads);
      setSnoozedThreads(pruneThreads);
      setSpamThreads(pruneThreads);
      setSyncFailures((prev) => {
        const keys = Object.keys(prev);
        if (keys.every((k) => validIds.has(k))) return prev;
        const next: Record<string, AccountSyncIssue> = {};
        for (const k of keys) {
          if (validIds.has(k)) next[k] = prev[k];
        }
        return next;
      });
      setSyncProgress((prev) => {
        const keys = Object.keys(prev);
        if (keys.every((k) => validIds.has(k))) return prev;
        const next: typeof prev = {};
        for (const k of keys) {
          if (validIds.has(k)) next[k] = prev[k];
        }
        syncProgressRef.current = next;
        return next;
      });
    }
    if (cats.status === "fulfilled") setCategories(cats.value);
    if (spacesRes.status === "fulfilled") {
      setSpaces(spacesRes.value);
      setActiveSpaceId((prev) =>
        prev !== ALL_SPACE_ID && spacesRes.value.some((s) => s.id === prev)
          ? prev
          : ALL_SPACE_ID,
      );
    }
    setDataIncomplete(
      accts.status === "rejected" ||
        cats.status === "rejected" ||
        list.status === "rejected",
    );
    setIsLoadingList(false);
  }, [
    tauri,
    loadInboxPages,
    loadSpamThreads,
    loadSentThreads,
    refreshOutbox,
    refreshScheduledSends,
  ]);

  const {
    senderRules,
    setSenderRules,
    demoSenderRules,
    setDemoSenderRules,
    senderBundlePrefs,
    setSenderBundlePrefs,
    demoBundlePrefs,
    setDemoBundlePrefs,
    isClassifying,
    classifyNotice,
    setClassifyNotice,
    classifyError,
    setClassifyError,
    lastClassifyResult,
    handleDeleteSenderRule,
    handleSetSenderBundleEnabled,
    refreshSenderRules,
    browserInboxApi,
    handleTestClassifierConnection,
    handleClassifyBacklog,
  } = useSenderRulesAndClassify({
    tauri,
    showDemoData,
    demoInbox,
    accounts,
    threads,
    setThreads,
    demoThreads,
    setDemoThreads,
    resolvedShownCategories,
    activeClassifierId,
    refreshInboxData,
  });

  const shownSenderRules = demoInbox ? demoSenderRules : senderRules;
  const shownBundlePrefs = demoInbox ? demoBundlePrefs : senderBundlePrefs;

  const reloadLiveAppData = useCallback(async () => {
    if (!tauri) return;
    await refreshInboxData();
    void Promise.resolve(hearthApi.getConfig?.())
      .then((cfg) => {
        if (cfg) {
          setConfig(cfg);
          setConfigReady(true);
        }
      })
      .catch(() => {});
    void Promise.resolve(hearthApi.listNetworkLog?.(200))
      .then((logs) => {
        if (Array.isArray(logs)) setNetworkLogEntries(logs);
      })
      .catch(() => {});
    void Promise.resolve(hearthApi.listSenderRules?.())
      .then((rows) => {
        if (Array.isArray(rows)) setSenderRules(rows);
      })
      .catch(() => {});
    void Promise.resolve(hearthApi.listSenderBundlePrefs?.())
      .then((rows) => {
        if (Array.isArray(rows) && rows.length > 0) setSenderBundlePrefs(rows);
      })
      .catch(() => {});
    void Promise.resolve(hearthApi.listUnresolvedOps?.())
      .then((ops) => {
        if (Array.isArray(ops)) setUnresolvedOps(ops);
      })
      .catch(() => {});
    void Promise.resolve(hearthApi.getConnectionsHealth?.())
      .then((health) => {
        if (!health) return;
        if (typeof health.gmail_client?.hearth_oauth_available === "boolean") {
          setHearthOAuthAvailable(health.gmail_client.hearth_oauth_available);
        }
      })
      .catch(() => {});
  }, [tauri, refreshInboxData, setSenderRules, setSenderBundlePrefs]);

  const handleConfirmStorageReset = useCallback(async () => {
    const result = await hearthApi.resetEncryptedMailCache(true);
    const next = result.status;
    storageStatusRef.current = next;
    setStorageStatus(next);
    if (next.status !== "ready") {
      throw new Error(
        next.detail?.trim() ||
          "Hearth Mail could not unlock the new encrypted mail cache.",
      );
    }
    setView("inbox");
    setDataIncomplete(false);
    setStartupOnboardingChecked(true);
    await reloadLiveAppData();
  }, [reloadLiveAppData]);

  const handleRetryStorageUnlock = useCallback(async () => {
    const next = await hearthApi.retryUnlockStorage();
    storageStatusRef.current = next;
    setStorageStatus(next);
    if (next.status === "ready") {
      setView("inbox");
      setDataIncomplete(false);
      setStartupOnboardingChecked(true);
      await reloadLiveAppData();
      return;
    }
    if (next.status === "locked") {
      throw new Error(
        next.detail?.trim() || "Still unable to unlock this device's mail cache.",
      );
    }
  }, [reloadLiveAppData]);

  const handleSyncNow = useCallback(
    async (accountId: string) => {
      if (showDemoData) return;

      const targets =
        accountId && accountId !== ALL_ACCOUNT_ID
          ? [accountId]
          : accounts.map((a) => a.id);
      if (targets.length === 0) {
        await refreshInboxData();
        return;
      }
      if (manualSync.current) return;
      manualSync.current = true;
      setIsSyncing(true);
      try {
        const results = await Promise.allSettled(
          targets.map((id) => hearthApi.triggerSync(id)),
        );
        const nowMs = Date.now();
        setSyncFailures((prev) => {
          const next = { ...prev };
          results.forEach((result, index) => {
            const targetId = targets[index];
            if (result.status === "rejected") {
              const classified = classifySyncError(result.reason);
              next[targetId] = mergeSyncIssue(
                prev[targetId],
                {
                  kind: classified.kind,
                  retryAfterSecs: classified.retryAfterSecs,
                  retryAtMs: computeRetryAtMs(null, classified.retryAfterSecs, nowMs),
                  message: classified.message || null,
                  reconnectRequired: classified.kind === "auth_dead_token",
                  needsUserAction: classified.kind === "auth_dead_token",
                  actionReason:
                    classified.kind === "auth_dead_token"
                      ? "auth_reconnect_required"
                      : null,
                },
                nowMs,
              );
            } else {
              delete next[targetId];
            }
          });
          return next;
        });
        const successes = results.flatMap((result) =>
          result.status === "fulfilled" ? [result.value] : [],
        );
        const latest = successes
          .map((result) => result.synced_at)
          .sort()
          .pop();
        if (latest) setLastSyncedAt(latest);
        await refreshInboxData();
      } finally {
        const next = { ...syncProgressRef.current };
        targets.forEach((id) => delete next[id]);
        syncProgressRef.current = next;
        setSyncProgress(next);
        manualSync.current = false;
        setIsSyncing(Object.keys(next).length > 0);
      }
    },
    [showDemoData, accounts, refreshInboxData],
  );

  const handleOpenMainComposeFromMailto = useCallback(
    ({
      accountId,
      draftId,
      prefill,
    }: {
      accountId: string;
      draftId: string;
      prefill: ComposePrefillState;
    }) => {
      setComposePrefill(prefill);
      setComposeDraftId(draftId);
      setComposeMountSeq((seq) => seq + 1);
      setComposeAccountId(accountId);
      setComposeOpen(true);
    },
    [],
  );

  const { setZoomFactor, applyZoomAction, pendingMailtoCount } = useWindowMenusAndZoom({
    tauri,
    config,
    configReady,
    theme,
    startupOnboardingChecked,
    view,
    showDemoData,
    accounts,
    shownAccounts,
    activeFolderRef,
    composeOpen,
    openSettings,
    setView,
    setAboutOpen,
    checkForUpdatesNow,
    openInstalledReleaseNotes,
    handleSyncNow,
    onOpenMainCompose: handleOpenMainComposeFromMailto,
  });

  useSyncWakeTriggers({
    enabled: tauri && !showDemoData && storageStatus.status === "ready",
  });

  useLiveAppEvents({
    tauri,
    storageStatusRef,
    setStorageStatus,
    setView,
    setConfig,
    setConfigReady,
    setStartupOnboardingChecked,
    setAccounts,
    setSpaces,
    setActiveSpaceId,
    setAccountTabSources,
    setCategories,
    setLastSyncedAt,
    setDataIncomplete,
    setIsLoadingList,
    setIsSyncing,
    setSyncFailures,
    setSyncProgress,
    syncProgressRef,
    manualSync,
    setUnresolvedOps,
    setReconnectingAccountId,
    setHearthOAuthAvailable,
    setSenderRules,
    setSenderBundlePrefs,
    setClassifyError,
    setDemoInbox,
    setSentNotice,
    notificationOpenSeq,
    setOpenThreadRequest,
    setOpenScheduledRequest,
    activeFolderRef,
    refreshInboxData,
    reloadLiveAppData,
    loadInboxPages,
    loadSpamThreads,
    loadSentThreads,
    refreshOutbox,
    refreshScheduledSends,
    refreshBackgroundHelperStatus,
    handleSendQueueChangedEvent,
    setQuitPrompt,
    setQuitInFlightPrompt,
    setQuitError,
    setQuitSubmitting,
    applyZoomAction,
  });

  const activeDraftProfile = config.drafting.profiles[config.drafting.active];
  const draftPrivacyBadge = useMemo(() => {
    return activeDraftProfile
      ? getDraftProfilePrivacyBadge(activeDraftProfile)
      : null;
  }, [activeDraftProfile]);
  const draftingEnabled = showDemoData || activeDraftProfile?.kind !== "off";

  const resolveAiPrivacyBadge = useCallback(
    (thread: Thread): PrivacyBadge | null => {
      const providerId = thread.ai_provider_id?.trim();
      if (!providerId) return null;
      if (
        providerId === "off" ||
        providerId === "local-rules" ||
        providerId === "rules"
      ) {
        return offlinePrivacyBadge();
      }
      const profile = config.classifier.profiles[providerId];
      return profile ? getClassifierProfilePrivacyBadge(profile) : null;
    },
    [config.classifier.profiles],
  );

  const darkEmailMode = resolveDarkEmailMode(config);
  const darkEmailDimImages = resolveDarkEmailDimImages(config);
  const darkEmailSenderPrefs = useMemo(
    () => resolveDarkEmailSenderPrefs(config),
    [config.layout.dark_email_sender_prefs],
  );
  const appearance = useMemo(
    () => resolveAppearanceConfig(config),
    [config.layout.appearance],
  );
  const [appearancePreview, setAppearancePreview] =
    useState<Required<AppearanceConfig> | null>(null);
  const [customBackdropDataUrl, setCustomBackdropDataUrl] = useState<string | null>(() =>
    readCustomBackdropDataUrl(),
  );
  const [solarTick, setSolarTick] = useState(0);

  useEffect(() => {
    const onPreview = (event: Event) => {
      const next = (event as CustomEvent<Required<AppearanceConfig> | null>).detail ?? null;
      setAppearancePreview((prev) => {
        if (prev === next) return prev;
        if (!prev || !next) return next;
        const keys = Object.keys(next) as Array<keyof Required<AppearanceConfig>>;
        return keys.every((k) => prev[k] === next[k]) ? prev : next;
      });
    };
    const onCustomBackdrop = () => {
      setCustomBackdropDataUrl(readCustomBackdropDataUrl());
    };
    window.addEventListener(APPEARANCE_PREVIEW_EVENT, onPreview);
    window.addEventListener(CUSTOM_BACKDROP_EVENT, onCustomBackdrop);
    return () => {
      window.removeEventListener(APPEARANCE_PREVIEW_EVENT, onPreview);
      window.removeEventListener(CUSTOM_BACKDROP_EVENT, onCustomBackdrop);
    };
  }, []);

  useEffect(() => {
    if (!appearance.solar_drift && !appearance.daily_rotation) return;
    const id = window.setInterval(() => setSolarTick((t) => t + 1), 15 * 60 * 1000);
    return () => window.clearInterval(id);
  }, [appearance.solar_drift, appearance.daily_rotation]);

  const activeAppearance = appearancePreview ?? appearance;
  const backdropRender = useMemo(() => {
    void solarTick;
    return resolveBackdropRender(activeAppearance, theme, customBackdropDataUrl);
  }, [activeAppearance, theme, customBackdropDataUrl, solarTick]);

  useLayoutEffect(() => {
    void solarTick;
    applyAppearanceToDocument(activeAppearance, theme, customBackdropDataUrl);
  }, [activeAppearance, theme, customBackdropDataUrl, solarTick]);

  const handleUpdateAppearance = useCallback(
    (patch: Partial<Required<AppearanceConfig>>) => {
      const current = configRef.current;
      const prev = resolveAppearanceConfig(current);
      const nextAppearance = { ...prev, ...patch };
      const next: AppConfig = {
        ...current,
        layout: {
          ...current.layout,
          appearance: nextAppearance,
        },
      };
      setConfig(next);
      void handleSaveConfig(next).catch(() => setConfig(current));
    },
    [handleSaveConfig],
  );

  const handleCalendarSecondaryTimezonesChange = useCallback(
    (nextIds: string[]) => {
      const current = configRef.current;
      const next: AppConfig = {
        ...current,
        calendar: {
          default_view: "week",
          week_starts_on: "sunday",
          work_day_start_hour: 9,
          work_day_end_hour: 18,
          caldav_accounts: [],
          ...(current.calendar ?? {}),
          secondary_timezones: nextIds,
        },
      };
      configRef.current = next;
      setConfig(next);
      const expectedSeq = configSaveSeqRef.current + 1;
      void handleSaveConfig(next).catch(() => {
        if (configSaveSeqRef.current === expectedSeq) {
          configRef.current = current;
          setConfig(current);
        }
      });
    },
    [handleSaveConfig],
  );

  const appearancePaletteItems = useMemo<CommandPaletteActionExtra[]>(() => {
    const items: CommandPaletteActionExtra[] = [
      {
        id: "atmosphere-next",
        label: "Atmosphere: Next Scene",
        group: "App",
        keywords: "theme background wallpaper scenery cycle next atmosphere",
        run: () => {
          const current = resolveAppearanceConfig(configRef.current);
          const nextId = getNextPresetId(current.preset);
          handleUpdateAppearance({
            preset: nextId,
            daily_rotation: nextId === "default" ? false : current.daily_rotation,
          });
        },
      },
      {
        id: "atmosphere-open-settings",
        label: "Customize Atmospheres & Paper",
        group: "App",
        keywords: "appearance settings background scenery paper ink font glass",
        run: () => openSettings("layout"),
      },
    ];
    for (const preset of ATMOSPHERE_PRESETS) {
      items.push({
        id: `atmosphere-preset-${preset.id}`,
        label: `Atmosphere: ${preset.name}`,
        group: "App",
        hint: appearance.preset === preset.id ? "Active" : undefined,
        keywords: `background wallpaper scenery theme ${preset.category} ${preset.subtitle}`,
        run: () =>
          handleUpdateAppearance({
            preset: preset.id,
            daily_rotation: preset.id === "default" ? false : appearance.daily_rotation,
          }),
      });
    }
    for (const paper of EMAIL_PAPER_OPTIONS) {
      items.push({
        id: `email-paper-${paper.id}`,
        label: `Email Paper: ${paper.label}`,
        group: "App",
        hint: appearance.email_paper === paper.id ? "Active" : undefined,
        keywords: `paper ink reading email background ${paper.subtitle}`,
        run: () => handleUpdateAppearance({ email_paper: paper.id }),
      });
    }
    return items;
  }, [appearance.preset, appearance.daily_rotation, appearance.email_paper, handleUpdateAppearance, openSettings]);

  const handleSetDarkEmailSenderPref = useCallback(
    (senderEmail: string, pref: DarkEmailSenderPref | null) => {
      const current = configRef.current;
      const next = setDarkEmailSenderPref(current, senderEmail, pref);
      if (next === current) return;
      setConfig(next);
      void handleSaveConfig(next).catch(() => setConfig(current));
    },
    [handleSaveConfig],
  );

  const paneLayout = resolvePaneLayout(config);
  const twoPaneEmailZoom = resolveTwoPaneEmailZoom(config);
  const twoPaneAfterTriage = resolveTwoPaneAfterTriage(config);

  const handleChangePaneLayout = useCallback(
    (mode: "three_pane" | "two_pane") => {
      const current = configRef.current;
      if (resolvePaneLayout(current) === mode) return;
      const next = {
        ...current,
        layout: {
          ...current.layout,
          pane_layout: mode,
        },
      };
      setConfig(next);
      void handleSaveConfig(next).catch(() => setConfig(current));
    },
    [handleSaveConfig],
  );

  const handleChangeTwoPaneEmailZoom = useCallback(
    (zoom: number) => {
      const clamped = clampTwoPaneEmailZoom(zoom);
      const current = configRef.current;
      if (resolveTwoPaneEmailZoom(current) === clamped) return;
      const next = {
        ...current,
        layout: {
          ...current.layout,
          two_pane_email_zoom: clamped,
        },
      };
      setConfig(next);
      void handleSaveConfig(next).catch(() => setConfig(current));
    },
    [handleSaveConfig],
  );

  const handleRerunSetup = useCallback(async (): Promise<"opened" | "accounts"> => {
    if (!configReady) {
      throw new Error("Configuration is not available. Try again after it loads.");
    }
    // An account may have been added or removed since Settings opened. Never open the
    // wizard unless the current account list is known to be empty.
    const currentAccounts = tauri ? await hearthApi.listAccounts() : accounts;
    if (tauri) setAccounts(currentAccounts);
    await handleSaveConfig({
      ...config,
      onboarding: { ...config.onboarding, completed: false },
    });
    if (currentAccounts.length > 0) return "accounts";
    setView("onboarding");
    return "opened";
  }, [accounts, config, configReady, handleSaveConfig, tauri]);

  const handleGenerateDraft = useCallback(
    (req: DraftRequest): Promise<DraftResponse> => {
      if (!showDemoData) {
        return hearthApi.generateDraft(req);
      }
      return browserFallbackGenerateDraft(req);
    },
    [showDemoData],
  );

  const handleCancelDraftRequest = useCallback(
    (requestId: string): Promise<void> => {
      if (!showDemoData) {
        return hearthApi.cancelDraftRequest(requestId);
      }
      return browserFallbackCancelDraftRequest(requestId);
    },
    [showDemoData],
  );

  const handleSendMessage = useCallback(
    async (req: SendMessageRequest, idempotencyKey?: string): Promise<SendResult> => {
      const result = !showDemoData
        ? await hearthApi.sendMessage(req, idempotencyKey)
        : await browserFallbackSendMessage(req);
      const replyThreadId = req.thread_id?.trim();
      if (replyThreadId) {
        setThreads((prev) => {
          let changed = false;
          const next = prev.map((t) => {
            if (
              t.needs_reply &&
              (t.id === replyThreadId ||
                (t.account_id === req.account_id && t.provider_thread_id === replyThreadId))
            ) {
              changed = true;
              return { ...t, needs_reply: false, needs_reply_source: "replied" as const };
            }
            return t;
          });
          return changed ? next : prev;
        });
      }
      return result;
    },
    [showDemoData],
  );

  const handleExportData = useCallback(
    async (payload: { exportedAt: string; config: AppConfig }) => {
      if (typeof window === "undefined") return;
      const blob = new Blob([JSON.stringify(payload, null, 2)], {
        type: "application/json",
      });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `hearth-mail-config-${payload.exportedAt.slice(0, 10)}.json`;
      anchor.click();
      URL.revokeObjectURL(url);
    },
    [],
  );

  const handleFolderChange = useCallback(
    (folder: AccountFolder, accountId: string) => {
      activeFolderRef.current = { folder, accountId };
      if (folder === "drafts") {
        void refreshLocalDrafts();
        void refreshScheduledSends();
        if (!showDemoData) {
          if (accountId && accountId !== ALL_ACCOUNT_ID) {
            void draftSyncManager.pullAccount(accountId, "open_drafts");
          } else {
            void draftSyncManager.pullAllEnabledAccounts("open_drafts");
          }
        }
      } else if (folder === "spam" && !showDemoData) {
        void loadSpamThreads(accountId).catch(() => {});
      } else if (folder === "snoozed" && !showDemoData) {
        void loadSnoozedThreads(accountId).catch(() => {});
      } else if (folder === "sent" && !showDemoData) {
        void loadSentThreads(accountId).catch(() => {});
        void refreshOutbox();
      }
    },
    [
      showDemoData,
      refreshLocalDrafts,
      refreshScheduledSends,
      loadSpamThreads,
      loadSnoozedThreads,
      loadSentThreads,
      refreshOutbox,
    ],
  );

  const handleUnsubscribeThread = useCallback(
    async (
      thread: Thread,
      info: UnsubscribeInfo,
    ): Promise<UnsubscribeResult> => {
      if (!tauri || showDemoData) {
        if (info.kind === "mailto" && info.mailto) {
          setComposePrefill({
            to: info.mailto.to,
            cc: "",
            bcc: "",
            subject: info.mailto.subject ?? "Unsubscribe",
            body: info.mailto.body ?? "Please unsubscribe me from this mailing list.",
          });
          setComposeAccountId(thread.account_id);
          setComposeMountSeq((seq) => seq + 1);
          setComposeOpen(true);
          return {
            status: "compose_mailto",
            kind: "mailto",
            host: info.host ?? null,
            mailto: info.mailto,
            http_status: null,
          };
        }
        return {
          status: info.kind === "https_link" ? "opened_browser" : "unsubscribed",
          kind: info.kind,
          host: info.host ?? null,
          mailto: info.mailto ?? null,
          http_status: info.kind === "one_click_https" ? 200 : null,
        };
      }
      const res = await hearthApi.unsubscribeThread(thread.id, true);
      if (res.status === "compose_mailto" && res.mailto) {
        setComposePrefill({
          to: res.mailto.to,
          cc: "",
          bcc: "",
          subject: res.mailto.subject ?? "Unsubscribe",
          body: res.mailto.body ?? "Please unsubscribe me from this mailing list.",
        });
        setComposeAccountId(thread.account_id);
        setComposeMountSeq((seq) => seq + 1);
        setComposeOpen(true);
      }
      return res;
    },
    [tauri, showDemoData],
  );

  const handleSummarizeThread = useCallback(
    async (
      thread: Thread,
      forceRefresh: boolean,
    ): Promise<ThreadSummaryResponse> => {
      if (!tauri || showDemoData) {
        const sender =
          thread.participants[0]?.name || thread.participants[0]?.email || "the sender";
        return {
          thread_id: thread.id,
          summary: `${thread.message_count}-message thread on "${thread.subject || "(No subject)"}" — latest from ${sender}: ${thread.snippet || "Ready for review."}`,
          key_points: thread.snippet ? [`${sender}: ${thread.snippet}`] : [],
          action_items: thread.needs_reply
            ? [`Reply to ${sender} regarding "${thread.subject || "this thread"}".`]
            : [],
          quick_replies: [
            {
              label: "Sounds good",
              body: "Thanks for the update — sounds good to me!",
            },
            {
              label: "Ask for details",
              body: "Thanks for reaching out. Could you share a bit more detail on next steps?",
            },
            {
              label: "Follow up later",
              body: "Got it, thank you! I'll review this and follow up shortly.",
            },
          ],
          provider_id: "demo-local",
          model: "local-demo",
          latency_ms: 12,
          leaves_device: false,
          privacy_badge: {
            scope: "on_this_mac",
            label: "Stays on this device",
            host: "127.0.0.1",
            leaves_device: false,
            is_cloud: false,
          },
          cached: false,
        };
      }
      return hearthApi.summarizeThread(thread.id, forceRefresh);
    },
    [tauri, showDemoData],
  );

  const handleUseQuickReply = useCallback(
    (thread: Thread, suggestion: QuickReplySuggestion) => {
      const account = shownAccounts.find((a) => a.id === thread.account_id);
      const selfEmail = account?.email?.toLowerCase() ?? "";
      const recipient =
        thread.participants.find((p) => p.email.toLowerCase() !== selfEmail) ??
        thread.participants[0];
      const to = recipient
        ? recipient.name
          ? `${recipient.name} <${recipient.email}>`
          : recipient.email
        : "";
      setReplyTarget({
        thread,
        mode: "reply",
        actionSeq: ++replyActionSeq.current,
        restoredDraft: {
          body: suggestion.body,
          to,
          cc: "",
          bcc: "",
          mode: "reply",
          accountId: thread.account_id,
        },
      });
    },
    [shownAccounts],
  );

  const handleReconnectAccount = useCallback(
    async (account: Account) => {
      if (showDemoData) return;
      if (account.provider === "imap") {
        setSettingsReconnectAccountId(account.id);
        openSettings("accounts");
        return;
      }
      if (account.provider === "gmail") {
        setReconnectingAccountId(account.id);
        try {
          const start = await hearthApi.startOAuthLogin("gmail", account.id);
          await hearthApi.openExternalUrl(start.authorize_url);
        } catch (err) {
          setReconnectingAccountId(null);
          const msg = err instanceof Error ? err.message : String(err);
          setSentNotice({ message: `Could not start Google sign-in: ${msg}` });
        }
      }
    },
    [showDemoData, hearthOAuthAvailable, openSettings],
  );

  const handleRetryFailedOps = useCallback(
    async (accountId?: string, opIds?: string[]) => {
      if (showDemoData) return;
      try {
        await hearthApi.retryFailedOps(accountId ?? null, opIds ?? null);
        setUnresolvedOps((prev) =>
          prev.map((item) => {
            const matches =
              (!accountId || item.account_id === accountId) &&
              (!opIds || opIds.includes(item.op_id));
            return matches && item.status === "failed"
              ? { ...item, status: "pending", error_kind: null, error: null }
              : item;
          }),
        );
        const latestOps = await Promise.resolve(
          hearthApi.listUnresolvedOps?.(),
        ).catch(() => null);
        if (Array.isArray(latestOps)) setUnresolvedOps(latestOps);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSentNotice({ message: `Retry failed: ${msg}` });
      }
    },
    [showDemoData],
  );

  const handleUndoFailedOp = useCallback(
    async (op: OpQueueItem) => {
      if (showDemoData) return;
      try {
        await hearthApi.undoOp(op.op_id);
        setUnresolvedOps((prev) => prev.filter((item) => item.op_id !== op.op_id));
        await refreshInboxData();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setSentNotice({ message: `Could not revert change: ${msg}` });
      }
    },
    [showDemoData, refreshInboxData],
  );

  const {
    calendars: calendarList,
    events: calendarEvents,
    calendarApi,
    refreshCalendars,
    refreshEvents,
  } = useCalendarState({
    tauri,
    showDemoData,
    storageStatus,
  });

  const [calendarFocusEventId, setCalendarFocusEventId] = useState<string | null>(null);
  const [calendarStartShareMode, setCalendarStartShareMode] = useState(false);

  const clearCalendarLaunchIntent = useCallback(() => {
    setCalendarFocusEventId(null);
    setCalendarStartShareMode(false);
  }, []);

  const handleOpenLinkedThreadFromCalendar = useCallback((threadId: string) => {
    clearCalendarLaunchIntent();
    setView("inbox");
    setOpenThreadRequest({
      threadId,
      seq: ++notificationOpenSeq.current,
    });
  }, [clearCalendarLaunchIntent]);

  const handleEmailCalendarAttendees = useCallback(
    (emails: string[], subject: string) => {
      const accountId = shownAccounts[0]?.id ?? "";
      const id = newComposeId(accountId);
      clearCalendarLaunchIntent();
      setView("inbox");
      setComposeAccountId(accountId || null);
      setComposeDraftId(id);
      setComposePrefill({
        to: emails.join(", "),
        cc: "",
        bcc: "",
        subject: `Re: ${subject}`,
        body: "",
      });
      setComposeMountSeq((s) => s + 1);
      setComposeOpen(true);
    },
    [shownAccounts, clearCalendarLaunchIntent],
  );

  const handleInsertSharedTimesToCompose = useCallback(
    (formattedText: string) => {
      const accountId = shownAccounts[0]?.id ?? "";
      const id = newComposeId(accountId);
      clearCalendarLaunchIntent();
      setView("inbox");
      setComposeAccountId(accountId || null);
      setComposeDraftId(id);
      setComposePrefill({
        to: "",
        cc: "",
        bcc: "",
        subject: "Times that work for me",
        body: formattedText,
      });
      setComposeMountSeq((s) => s + 1);
      setComposeOpen(true);
    },
    [shownAccounts, clearCalendarLaunchIntent],
  );

  const handleOpenCalendar = useCallback(
    (options?: { focusEventId?: string; startShareMode?: boolean }) => {
      if (options && "focusEventId" in options) {
        setCalendarFocusEventId(options.focusEventId ?? null);
      }
      setCalendarStartShareMode(Boolean(options?.startShareMode));
      setView("calendar");
    },
    [],
  );

  const [caldavSyncing, setCaldavSyncing] = useState(false);

  const handleSyncCaldav = useCallback(async () => {
    if (!tauri || showDemoData) return;
    setCaldavSyncing(true);
    try {
      const [gcalSettled, caldavSettled] = await Promise.allSettled([
        hearthApi.syncGoogleCalendars(),
        hearthApi.syncCaldavCalendars(),
      ]);
      const gcalRes =
        gcalSettled.status === "fulfilled" ? gcalSettled.value : null;
      const caldavRes =
        caldavSettled.status === "fulfilled" ? caldavSettled.value : null;
      void refreshCalendars();
      void refreshEvents();
      const errors = [
        ...(gcalRes?.errors ?? []),
        ...(caldavRes?.errors ?? []),
        ...(gcalSettled.status === "rejected"
          ? [
              gcalSettled.reason instanceof Error
                ? gcalSettled.reason.message
                : String(gcalSettled.reason),
            ]
          : []),
        ...(caldavSettled.status === "rejected"
          ? [
              caldavSettled.reason instanceof Error
                ? caldavSettled.reason.message
                : String(caldavSettled.reason),
            ]
          : []),
      ];
      if (errors.length > 0) {
        setSentNotice({ message: errors[0] });
      } else {
        const totalCals =
          (gcalRes?.calendars_synced ?? 0) + (caldavRes?.calendars_synced ?? 0);
        const totalNew =
          (gcalRes?.events_imported ?? 0) + (caldavRes?.events_imported ?? 0);
        const totalUpdated =
          (gcalRes?.events_updated ?? 0) + (caldavRes?.events_updated ?? 0);
        setSentNotice({
          message: `Synced ${totalCals} calendar${totalCals === 1 ? "" : "s"} (${totalNew} new, ${totalUpdated} updated)`,
        });
      }
    } catch (err) {
      setSentNotice({
        message: err instanceof Error ? err.message : "Calendar sync failed.",
      });
    } finally {
      setCaldavSyncing(false);
    }
  }, [tauri, showDemoData, refreshCalendars, refreshEvents]);

  const handleConfirmInviteRsvp = useCallback(
    async (
      thread: Thread,
      invite: ExtractedThreadInvite,
      rsvp: "accepted" | "tentative" | "declined" | "needs_action",
    ) => {
      const targetCal = resolveDefaultCalendar(
        calendarList,
        config.calendar?.default_calendar_id,
      );
      if (!targetCal) {
        setSentNotice({
          message: "Connect Google Calendar or a CalDAV calendar in Settings first.",
        });
        return;
      }
      const existing = calendarEvents.find((ev) => ev.uid === invite.uid);
      if (existing) {
        await calendarApi.updateEvent({
          id: existing.id,
          self_rsvp: rsvp,
          linked_thread_id: thread.id,
        });
      } else {
        await calendarApi.createEvent({
          calendar_id: targetCal.id,
          uid: invite.uid,
          title: invite.title,
          description: invite.description,
          location: invite.location,
          video_url: invite.videoUrl,
          start_at: invite.startAt.toISOString(),
          end_at: invite.endAt.toISOString(),
          timezone: getLocalTimezoneIana(),
          is_all_day: invite.isAllDay,
          organizer_email: invite.organizerEmail,
          organizer_name: invite.organizerName,
          attendees: invite.attendees,
          linked_thread_id: thread.id,
          self_rsvp: rsvp,
        });
      }
      void refreshEvents();
      setSentNotice({ message: `Saved RSVP for "${invite.title}" on Calendar` });
    },
    [calendarList, calendarEvents, calendarApi, refreshEvents, config.calendar?.default_calendar_id],
  );

  const handlePrepMeeting = useCallback(
    async (ev: import("./contracts").CalendarEvent): Promise<MeetingPrepBrief> => {
      const attendeeEmails = new Set(
        ev.attendees.map((a) => a.email.trim().toLowerCase()).filter(Boolean),
      );
      if (ev.organizer_email) {
        attendeeEmails.add(ev.organizer_email.trim().toLowerCase());
      }
      const matching = combinedShownThreads
        .filter((thr) => {
          if (ev.linked_thread_id && thr.id === ev.linked_thread_id) return true;
          return thr.participants.some((p) =>
            attendeeEmails.has(p.email.trim().toLowerCase()),
          );
        })
        .slice(0, 4);

      if (matching.length === 0) {
        return {
          bullets: ["No recent local email threads found with these attendees."],
          privacyLabel: staysOnDeviceLabel(),
          sourceThreads: [],
        };
      }

      return {
        bullets: matching.map((thr) => {
          const sender = thr.participants[0]?.name || thr.participants[0]?.email || "Sender";
          const excerpt = thr.snippet ? ` — ${thr.snippet.slice(0, 110)}` : "";
          return `${thr.subject} (${sender})${excerpt}`;
        }),
        privacyLabel: staysOnDeviceLabel(),
        sourceThreads: matching.map((thr) => ({ id: thr.id, subject: thr.subject })),
      };
    },
    [combinedShownThreads],
  );

  const showUpdateReminder = Boolean(
    effectiveUpdateStatus && shouldShowUpdatePill(effectiveUpdateStatus, config),
  );
  const showUpdateAlert = Boolean(
    effectiveUpdateStatus &&
      shouldShowUpdateAlert(
        effectiveUpdateStatus,
        config,
        ignoredUpdateVersion,
        activeUpdateErrorAlert,
      ),
  );
  const sidebarUpdateReminder =
    showUpdateReminder && effectiveUpdateStatus ? (
      <SidebarUpdateButton
        result={effectiveUpdateStatus}
        installing={effectiveUpdateInstalling}
        error={effectiveUpdateError}
        nudgeSeq={updateReminderNudgeSeq}
        onClick={() => setUpdateSheetOpen(true)}
      />
    ) : null;

  const secondaryView =
    view === "calendar" ? (
      <CalendarWorkspace
        calendars={calendarList}
        events={calendarEvents}
        spaces={showDemoData ? demoSpaces : spaces}
        activeSpaceId={activeSpaceId}
        initialFocusEventId={calendarFocusEventId}
        initialShareMode={calendarStartShareMode}
        onConsumeInitialFocus={() => setCalendarFocusEventId(null)}
        calendarConfig={config.calendar}
        onSecondaryTimezonesChange={handleCalendarSecondaryTimezonesChange}
        localOnlyMode={config.privacy.local_only_mode}
        onSyncCaldav={handleSyncCaldav}
        syncingCaldav={caldavSyncing}
        theme={theme}
        dense={config.layout.density === "compact"}
        api={calendarApi}
        onSwitchToMail={() => {
          clearCalendarLaunchIntent();
          setView("inbox");
        }}
        onOpenSettings={() => openSettings("calendar")}
        updateReminder={sidebarUpdateReminder}
        onToggleTheme={() => {
          const nextTheme = theme === "dark" ? "light" : "dark";
          void handleSaveConfig({
            ...config,
            layout: { ...config.layout, theme: nextTheme },
          });
        }}
        onOpenLinkedThread={handleOpenLinkedThreadFromCalendar}
        onEmailAttendees={handleEmailCalendarAttendees}
        onInsertSharedTimesToCompose={handleInsertSharedTimesToCompose}
        onPrepMeeting={handlePrepMeeting}
        onCalendarsChanged={() => void refreshCalendars()}
        onEventsChanged={() => void refreshEvents()}
        showWindowControls={view === "calendar"}
        draftingEnabled={draftingEnabled}
        autoDraftOnReply={showDemoData ? true : config.drafting.auto_draft_on_reply}
        onGenerateDraft={handleGenerateDraft}
        onCancelDraftRequest={handleCancelDraftRequest}
        defaultAccountId={accounts[0]?.id ?? ""}
      />
    ) : view === "onboarding" ? (
      <FirstRunWizard
        config={config}
        accounts={accounts}
        pendingMailtoCount={pendingMailtoCount}
        onSaveConfig={handleSaveConfig}
        onAccountConnected={() => {
          setDemoInbox(false);
          void refreshInboxData();
        }}
        preflightApi={tauri ? undefined : browserFallbackPreflightApi}
        onFinish={() => {
          setDemoInbox(false);
          void refreshInboxData();
          setView("inbox");
        }}
        onExploreDemo={() => {
          if (tauri) {
            setDemoThreads(BROWSER_DEMO_THREADS);
            setDemoSenderRules(BROWSER_DEMO_SENDER_RULES);
            setDemoBundlePrefs(BROWSER_DEMO_BUNDLE_PREFS);
            setDemoInbox(true);
          }
          setView("inbox");
        }}
      />
    ) : view === "settings" ? (
      <SettingsPanel
        key={settingsOpenSeq}
        initialTab={settingsInitialTab}
        initialReconnectAccountId={settingsReconnectAccountId}
        config={config}
        accounts={shownAccounts}
        accountTabSources={shownAccountTabSources}
        categories={shownCategories}
        networkEntries={tauri ? undefined : BROWSER_DEMO_NETWORK_LOG}
        onConfigChange={setConfig}
        onSave={handleSaveConfig}
        onTestClassifierConnection={handleTestClassifierConnection}
        onExportData={handleExportData}
        onClose={() => {
          setSettingsReconnectAccountId(null);
          setView(settingsReturnViewRef.current);
        }}
        onAccountsChanged={() => {
          void refreshInboxData();
          if (!showDemoData) {
            void refreshCalendars();
            void refreshEvents();
          }
        }}
        spaces={showDemoData ? demoSpaces : spaces}
        spacesApi={showDemoData ? demoSpacesApi : undefined}
        onSpacesChanged={() => {
          if (!showDemoData) void refreshSpaces();
        }}
        onCalendarsChanged={() => {
          if (!showDemoData) {
            void refreshCalendars();
            void refreshEvents();
          }
        }}
        onRerunSetup={handleRerunSetup}
        updateStatus={effectiveUpdateStatus}
        updateChecking={updater.checking}
        updateInstalling={effectiveUpdateInstalling}
        updateInstallError={effectiveUpdateError}
        onCheckForUpdates={() => void updater.checkNow()}
        onInstallUpdate={handleInstallUpdate}
        onOpenReleaseNotes={
          effectiveUpdateStatus?.current_version || whatsNew.installedVersion
            ? () =>
                whatsNew.openForVersion(
                  effectiveUpdateStatus?.current_version ||
                    whatsNew.installedVersion ||
                    "",
                )
            : undefined
        }
        isClassifying={isClassifying}
        lastClassifyResult={lastClassifyResult}
        classifyNotice={classifyNotice}
        classifyError={classifyError}
        unclassifiedInboxCount={unclassifiedInboxCount}
        onClassifyBacklog={handleClassifyBacklog}
        senderRules={shownSenderRules}
        onDeleteSenderRule={handleDeleteSenderRule}
        backgroundHelperApi={
          showDemoData ? browserFallbackBackgroundHelperApi : undefined
        }
        onBackgroundHelperStatusChange={setBackgroundHelperStatus}
        draftSyncApi={
          showDemoData
            ? undefined
            : {
                getState: async () =>
                  (await draftSyncManager.refreshState()) ?? {
                    disclosure_shown: false,
                    accounts: [],
                  },
                setAccountEnabled: (accountId, enabled) =>
                  draftSyncManager.setAccountEnabled(accountId, enabled),
              }
        }
        draftSyncState={showDemoData ? null : draftSync.state}
      />
    ) : null;

  if (tauri && storageStatus.status === "locked") {
    return (
      <StorageRecoveryScreen
        reason={storageStatus.unlock_error_reason}
        detail={storageStatus.detail}
        onConfirmReset={handleConfirmStorageReset}
        onRetryUnlock={handleRetryStorageUnlock}
      />
    );
  }

  return (
    <>
      <AtmosphereBackdrop render={backdropRender} />
      {view === "onboarding" || view === "settings" ? (
        <Suspense fallback={null}>{secondaryView}</Suspense>
      ) : null}
      <div
        className="app-frame"
        hidden={view === "onboarding" || view === "settings"}
      >
        {view === "calendar" ? (
          <Suspense fallback={null}>{secondaryView}</Suspense>
        ) : null}
        {/* Keep the live inbox's operation queue available to native pop-outs. */}
        <div
          hidden={view !== "inbox"}
          style={{ display: view === "inbox" ? "contents" : "none" }}
        >
          <ThreadMessageActionContext.Provider value={handleMessageAction}>
            <InboxWorkspace
              key={demoInbox ? "demo" : "live"}
              categories={shownCategories}
              threads={combinedShownThreads}
              accounts={shownAccounts}
              spaces={showDemoData ? demoSpaces : spaces}
              activeSpaceId={activeSpaceId}
              onActiveSpaceChange={handleActiveSpaceChange}
              onSwitchToCalendar={handleOpenCalendar}
              updateReminder={sidebarUpdateReminder}
              calendars={calendarList}
              calendarEvents={calendarEvents}
              onConfirmInviteRsvp={handleConfirmInviteRsvp}
              accountTabSources={shownAccountTabSources}
              openThreadRequest={openThreadRequest}
              openScheduledRequest={openScheduledRequest}
              fetchedThreadsById={showDemoData ? BROWSER_DEMO_FETCHED : undefined}
              initialTheme={theme}
              density={config.layout.density}
              workspaceHidden={view !== "inbox"}
              paneLayout={paneLayout}
              twoPaneEmailZoom={twoPaneEmailZoom}
              twoPaneAfterTriage={twoPaneAfterTriage}
              onChangePaneLayout={handleChangePaneLayout}
              onChangeTwoPaneEmailZoom={handleChangeTwoPaneEmailZoom}
              darkEmailMode={darkEmailMode}
              darkEmailDimImages={darkEmailDimImages}
              darkEmailSenderPrefs={darkEmailSenderPrefs}
              onSetDarkEmailSenderPref={handleSetDarkEmailSenderPref}
              resolveAiPrivacyBadge={resolveAiPrivacyBadge}
              loadRemoteImagesByDefault={
                config.privacy.load_remote_images_by_default
              }
              onFolderChange={handleFolderChange}
              onUnsubscribeThread={handleUnsubscribeThread}
              onSummarizeThread={handleSummarizeThread}
              onUseQuickReply={handleUseQuickReply}
              isLoadingList={isLoadingList && !demoInbox}
              isSyncing={isSyncing}
              lastSyncedAt={lastSyncedAt}
              dataIncomplete={!showDemoData && dataIncomplete}
              syncIncomplete={
                !showDemoData && shownAccounts.some((account) => !account.last_sync_at)
              }
              syncFailures={showDemoData ? {} : syncFailures}
              syncProgress={showDemoData ? {} : syncProgress}
              unresolvedOps={showDemoData ? [] : unresolvedOps}
              outboxItems={showDemoData ? [] : outboxItems}
              busyOutboxIds={busyOutboxIds}
              onUndoOutboxItem={(item) => void handleUndoOutboxItem(item)}
              onEditOutboxItem={(item) => void handleEditOutboxItem(item)}
              onSendOutboxItemNow={(item) => void handleSendOutboxItemNow(item)}
              onRetryOutboxItem={(item) => void handleRetryOutboxItem(item)}
              scheduledSends={scheduledSends}
              busyScheduledIds={busyScheduledIds}
              helperActive={helperActive}
              onRescheduleScheduled={handleRescheduleScheduled}
              onCancelScheduled={handleCancelScheduled}
              onSendScheduledNow={handleSendScheduledNow}
              drafts={localDrafts}
              draftsCount={localDrafts.length}
              draftPrivacyBadge={draftPrivacyBadge}
              onResumeDraft={(entry) => void handleResumeLocalDraft(entry)}
              onDeleteDraft={(entry) => void handleDeleteLocalDraft(entry)}
              onResolveDraftConflict={(entry, choice) =>
                void handleResolveDraftConflict(entry, choice)
              }
              onUndoDeleteDraft={() => void handleUndoDraftToast()}
              canUndoDeleteDraft={Boolean(draftUndoToast)}
              draftSyncState={showDemoData ? null : draftSync.state}
              draftSyncAuthErrors={
                showDemoData ? undefined : draftSync.authErrorsByAccount
              }
              onDismissAccountDraftSyncNotice={(acctId) => {
                void draftSyncManager.dismissAccountNotice(acctId);
              }}
              reconnectingAccountId={showDemoData ? null : reconnectingAccountId}
              onReconnectAccount={(account) => void handleReconnectAccount(account)}
              onRetryFailedOps={(accountId, opIds) =>
                void handleRetryFailedOps(accountId, opIds)
              }
              onUndoFailedOp={(op) => void handleUndoFailedOp(op)}
              hasOlderThreads={!showDemoData && hasOlderThreads}
              loadingOlderThreads={loadingOlderThreads}
              olderThreadsError={olderThreadsError}
              onLoadOlderThreads={loadOlderThreads}
              searchThreads={showDemoData ? undefined : searchLocalThreads}
              shortcutsEnabled={
                storageStatus.status === "ready" &&
                view === "inbox" &&
                !composeOpen &&
                !replyTarget &&
                !quitPrompt &&
                !quitInFlightPrompt &&
                !updateSheetOpen &&
                !whatsNew.sheet &&
                !aboutOpen &&
                !hasPendingDraftSyncDisclosure
              }
              showWindowControls={view === "inbox"}
              enableTauriEvents={tauri && !demoInbox}
              api={browserInboxApi}
              activeClassifierId={activeClassifierId}
              activeClassifierKind={activeClassifierKind}
              autoClassifyEnabled={activeClassifierKind !== "off"}
              isClassifying={isClassifying}
              classifyNotice={classifyNotice}
              classifyError={classifyError}
              onClassifyBacklog={(opts) => void handleClassifyBacklog(opts)}
              onDismissClassifyNotice={() => setClassifyNotice(null)}
              senderBundlePrefs={shownBundlePrefs}
              onSetSenderBundleEnabled={handleSetSenderBundleEnabled}
              onSenderRulesChanged={refreshSenderRules}
              onOpenAiSettings={handleOpenAiSettings}
              onOpenSettings={(tab) => openSettings(tab ?? "accounts")}
              extraPaletteItems={appearancePaletteItems}
              onCompose={(accountId) => {
                const sender = accountId ?? shownAccounts[0]?.id ?? "";
                setComposePrefill(null);
                // Native drafts can be resumed independently from the command palette.
                setComposeDraftId(
                  showDemoData ? localDraftId(true, sender) : newComposeId(sender),
                );
                setComposeMountSeq((seq) => seq + 1);
                setComposeAccountId(sender);
                setComposeOpen(true);
              }}
              onOpenThread={(thread) => {
                setReplyTarget((curr) =>
                  curr &&
                  (curr.thread.id !== thread.id ||
                    curr.thread.account_id !== thread.account_id)
                    ? null
                    : curr,
                );
              }}
              onSelectedThreadChange={(thread) => {
                setReplyTarget((curr) =>
                  curr &&
                  (!thread ||
                    curr.thread.id !== thread.id ||
                    curr.thread.account_id !== thread.account_id)
                    ? null
                    : curr,
                );
              }}
              onReply={(thread, mode) =>
                setReplyTarget(
                  mode
                    ? { thread, mode, actionSeq: ++replyActionSeq.current }
                    : { thread, mode: "reply" },
                )
              }
              onThemeChange={(mode) => {
                if (!configReady) return;
                const next = { ...config, layout: { ...config.layout, theme: mode } };
                setConfig(next);
                void handleSaveConfig(next).catch(() => setConfig(config));
              }}
              onSyncNow={(accountId) => void handleSyncNow(accountId)}
              onResetZoom={() => setZoomFactor(1)}
              renderReplySlot={(ctx) => {
                const draftKey = JSON.stringify([
                  showDemoData,
                  ctx.thread.account_id,
                  ctx.thread.id,
                ]);
                const collapsed = collapsedReplies.current.get(draftKey);
                if (
                  replyTarget?.thread.id !== ctx.thread.id ||
                  replyTarget.thread.account_id !== ctx.thread.account_id
                ) {
                  return collapsed ? (
                    <button
                      type="button"
                      className="btn-triage"
                      onClick={() =>
                        setReplyTarget({ thread: ctx.thread, mode: collapsed.mode })
                      }
                    >
                      Resume reply
                    </button>
                  ) : (
                    <ResumeStoredReply
                      fallback={ctx.defaultActions}
                      key={draftKey}
                      draftId={localDraftId(
                        showDemoData,
                        ctx.thread.account_id,
                        ctx.thread.id,
                      )}
                      revision={draftStoreRevision}
                      onResume={() =>
                        setReplyTarget({ thread: ctx.thread, mode: "reply" })
                      }
                    />
                  );
                }
                const acct =
                  shownAccounts.find((a) => a.id === ctx.thread.account_id) ?? null;
                const replySelfAddress = acct
                  ? acct.display_name
                    ? `${acct.display_name} <${acct.email}>`
                    : acct.email
                  : null;
                const resolvedThreadCategory = ctx.thread.category_id
                  ? (shownCategories.find(
                      (c) =>
                        c.id === ctx.thread.category_id ||
                        c.slug === ctx.thread.category_id,
                    )?.name ?? ctx.thread.category_id)
                  : null;
                const targetMsg =
                  (replyTarget.message
                    ? ctx.messages.find((m) => m.id === replyTarget.message!.id) ??
                      replyTarget.message
                    : collapsed?.messageId
                      ? ctx.messages.find((m) => m.id === collapsed.messageId)
                      : undefined) ?? ctx.messages[ctx.messages.length - 1];
                const targetMode =
                  replyTarget.actionSeq !== undefined
                    ? replyTarget.mode
                    : (collapsed?.mode ?? replyTarget.mode);
                const selfEmails = mergeSelfEmails(
                  shownAccounts.map((a) => a.email),
                  declaredAliases,
                );
                const envelope = replyEnvelope(
                  targetMsg,
                  selfEmails,
                  targetMode,
                  declaredAliases,
                );
                const initialDraft =
                  replyTarget.restoredDraft ??
                  (replyTarget.actionSeq !== undefined
                    ? collapsed &&
                      collapsed.messageId === targetMsg?.id &&
                      collapsed.mode === targetMode
                      ? collapsed
                      : undefined
                    : collapsed);
                const activePendingAiDraft =
                  pendingAiReplyDraft &&
                  pendingAiReplyDraft.threadId === ctx.thread.id &&
                  pendingAiReplyDraft.accountId === ctx.thread.account_id
                    ? {
                        body: pendingAiReplyDraft.body,
                        aiLabel: pendingAiReplyDraft.aiLabel,
                      }
                    : null;
                const replyQuotedThread =
                  targetMode === "forward" ? null : buildQuotedReplyPayload(targetMsg);

                return (
                  <Suspense fallback={null}>
                    <ReplyDraftCard
                    key={draftKey}
                    draftId={localDraftId(
                      showDemoData,
                      ctx.thread.account_id,
                      ctx.thread.id,
                    )}
                    demoMode={showDemoData}
                    onPopout={
                      !tauri
                        ? undefined
                        : async (_, accountId) => {
                            await openPopout({
                              kind: "reply",
                              id: ctx.thread.id,
                              accountId,
                            });
                            collapsedReplies.current.delete(draftKey);
                            setReplyTarget(null);
                          }
                    }
                    initialDraft={initialDraft}
                    initialPendingAiDraft={activePendingAiDraft}
                    quotedReply={replyQuotedThread}
                    onOpenAiSettings={handleOpenAiSettings}
                    onDraftDiscarded={handleDraftDiscarded}
                    onCollapse={(draft) => {
                      collapsedReplies.current.set(draftKey, draft);
                      setReplyTarget(null);
                    }}
                    accounts={shownAccounts}
                    accountId={ctx.thread.account_id}
                    accountEmail={acct?.email}
                    selfAddress={replySelfAddress}
                    threadCategory={resolvedThreadCategory}
                    threadId={ctx.thread.id}
                    subject={targetMsg?.subject || ctx.thread.subject}
                    to={envelope.to}
                    cc={envelope.cc}
                    initialMode={targetMode}
                    actionSeq={replyTarget.actionSeq}
                    message={targetMsg}
                    selfEmails={selfEmails}
                    inReplyToMessageId={messageHeader(
                      targetMsg?.headers_json,
                      "message-id",
                    )}
                    threadContext={
                      targetMsg ? renderSafeEmailBody(targetMsg) : ctx.thread.snippet
                    }
                    privacyBadge={draftPrivacyBadge}
                    autoDraftOnOpen={showDemoData || configReady}
                    autoDraftOnReply={
                      showDemoData ? true : config.drafting.auto_draft_on_reply
                    }
                    draftingEnabled={draftingEnabled}
                    onGenerateDraft={handleGenerateDraft}
                    onCancelDraftRequest={handleCancelDraftRequest}
                    onSend={handleSendMessage}
                    sendDelaySeconds={resolveSendingDelaySeconds(config)}
                    helperActive={helperActive}
                    onQueueSend={
                      showDemoData ? handleDemoQueueSend : hearthApi.queueSend
                    }
                    onQueued={(result) => {
                      collapsedReplies.current.delete(draftKey);
                      setReplyTarget(null);
                      handleQueuedSendComplete(result);
                    }}
                    onStorageError={() =>
                      setSentNotice((previous) => ({
                        message: `${previous ? `${previous.message} · ` : ""}Could not remove the local draft. It may reappear later.`,
                      }))
                    }
                    onDiscard={() => {
                      collapsedReplies.current.delete(draftKey);
                      setPendingAiReplyDraft((curr) =>
                        curr &&
                        curr.threadId === ctx.thread.id &&
                        curr.accountId === ctx.thread.account_id
                          ? null
                          : curr,
                      );
                      setReplyTarget(null);
                    }}
                    onSent={() => {
                      collapsedReplies.current.delete(draftKey);
                      setPendingAiReplyDraft((curr) =>
                        curr &&
                        curr.threadId === ctx.thread.id &&
                        curr.accountId === ctx.thread.account_id
                          ? null
                          : curr,
                      );
                      setReplyTarget(null);
                      if (targetMode !== "forward" && ctx.thread.needs_reply) {
                        setSentNotice({
                          message: showDemoData
                            ? "Demo only · Removed from Needs Reply"
                            : "Message sent · Removed from Needs Reply",
                        });
                      } else {
                        showSentNotice();
                      }
                    }}
                    draftSyncState={showDemoData ? null : draftSync.state}
                    onScheduleDraftSyncPush={(id) =>
                      draftSyncManager.schedulePush(id, "edit")
                    }
                    onFlushDraftSyncPush={(id, trigger) =>
                      draftSyncManager.flushPush(id, trigger ?? "save_now")
                    }
                    onDeleteRemoteGmailDraft={(acctId, gId) => {
                      void draftSyncManager.deleteRemoteDraft(acctId, gId);
                    }}
                    onResolveGmailConflict={async (id, choice) => {
                      await draftSyncManager.resolveGmailDraftConflict(id, choice);
                      setDraftStoreRevision((rev) => rev + 1);
                      void refreshLocalDrafts();
                    }}
                  />
                  </Suspense>
                );
              }}
            />
          </ThreadMessageActionContext.Provider>
        </div>
        {demoInbox && <DemoInboxBanner onSetUp={() => setView("onboarding")} />}
        {!showDemoData && <GoogleContactsReconnectBanner />}
      </div>

      <div
        hidden={view !== "inbox"}
        style={{ display: view === "inbox" ? "contents" : "none" }}
      >
        {composeDraftId && (
          <Suspense fallback={null}>
          <ComposeModal
            key={`${composeDraftId}:${composeMountSeq}`}
            draftId={composeDraftId}
            demoMode={showDemoData}
            onPopout={
              !tauri
                ? undefined
                : async (id, accountId) => {
                    await openPopout({ kind: "compose", id, accountId });
                    setComposeOpen(false);
                  }
            }
            isOpen={composeOpen}
            accounts={shownAccounts}
            initialAccountId={composeAccountId ?? shownAccounts[0]?.id ?? null}
            initialTo={composePrefill?.to}
            initialCc={composePrefill?.cc}
            initialBcc={composePrefill?.bcc}
            initialSubject={composePrefill?.subject}
            initialBody={composePrefill?.body}
            initialBodyHtml={composePrefill?.bodyHtml}
            initialQuotedForward={composePrefill?.quotedForward}
            initialNotice={composePrefill?.notice}
            initialAttachments={composePrefill?.attachments}
            privacyBadge={draftPrivacyBadge}
            autoDraftOnOpen={showDemoData || configReady}
            autoDraftOnReply={
              showDemoData ? true : config.drafting.auto_draft_on_reply
            }
            draftingEnabled={draftingEnabled}
            onGenerateDraft={handleGenerateDraft}
            onCancelDraftRequest={handleCancelDraftRequest}
            onOpenAiSettings={handleOpenAiSettings}
            onDraftDiscarded={handleDraftDiscarded}
            onDiscard={() => {
              setComposeOpen(false);
              setComposePrefill(null);
              setComposeDraftId("");
            }}
            onSend={handleSendMessage}
            onSendWithIdempotency={handleSendMessage}
            sendDelaySeconds={resolveSendingDelaySeconds(config)}
            helperActive={helperActive}
            onQueueSend={showDemoData ? handleDemoQueueSend : hearthApi.queueSend}
            onQueued={(result) => {
              setComposeOpen(false);
              setComposePrefill(null);
              setComposeDraftId("");
              handleQueuedSendComplete(result);
            }}
            onCheckSent={showDemoData ? undefined : hearthApi.checkSendIntent}
            onStorageError={() =>
              setSentNotice((previous) => ({
                message: `${previous ? `${previous.message} · ` : ""}Could not remove the local draft. It may reappear later.`,
              }))
            }
            onClose={() => {
              setComposeOpen(false);
              setComposePrefill(null);
            }}
            onSent={() => {
              setComposeOpen(false);
              setComposePrefill(null);
              showSentNotice();
            }}
            draftSyncState={showDemoData ? null : draftSync.state}
            onScheduleDraftSyncPush={(id) =>
              draftSyncManager.schedulePush(id, "edit")
            }
            onFlushDraftSyncPush={(id, trigger) =>
              draftSyncManager.flushPush(id, trigger ?? "save_now")
            }
            onDeleteRemoteGmailDraft={(acctId, gId) => {
              void draftSyncManager.deleteRemoteDraft(acctId, gId);
            }}
            onResolveGmailConflict={async (id, choice) => {
              await draftSyncManager.resolveGmailDraftConflict(id, choice);
              setDraftStoreRevision((rev) => rev + 1);
              void refreshLocalDrafts();
            }}
          />
          </Suspense>
        )}

        <AppToasts
          sendDelayToast={sendDelayToast}
          renderedSendDelayToast={renderedSendDelayToast}
          onClearRenderedSendDelayToast={() => setRenderedSendDelayToast(null)}
          onUndoSendDelay={(queueId) =>
            void handleUndoQueuedById(queueId, undefined, { reopenComposer: true })
          }
          scheduleToast={scheduleToast}
          onClearScheduleToast={() => setScheduleToast(null)}
          onUndoScheduleToast={() => void handleUndoScheduleToast()}
          onUndoScheduleCanceledToast={() => void handleUndoScheduleCanceledToast()}
          onOpenSettings={openSettings}
          sendUndoneToast={sendUndoneToast}
          renderedSendUndoneToast={renderedSendUndoneToast}
          onClearRenderedSendUndoneToast={() => setRenderedSendUndoneToast(null)}
          draftUndoToast={draftUndoToast}
          onUndoDraftToast={() => void handleUndoDraftToast()}
          sentNotice={sentNotice}
          renderedSentNotice={renderedSentNotice}
          onClearRenderedSentNotice={() => setRenderedSentNotice(null)}
        />

        {installLocation.status?.should_offer_move && (
          <MoveToApplicationsPill
            status={installLocation.status}
            moving={installLocation.moving}
            error={installLocation.error}
            stackedAboveUpdate={showUpdateAlert}
            onMove={() => void installLocation.moveToApplications()}
            onDismiss={() => void installLocation.dismiss()}
          />
        )}
      </div>

      {(view === "inbox" || view === "calendar") &&
        effectiveUpdateStatus &&
        showUpdateAlert && (
          <UpdatePill
            result={effectiveUpdateStatus}
            installing={effectiveUpdateInstalling}
            error={effectiveUpdateError}
            onOpenNotes={() => setUpdateSheetOpen(true)}
            onIgnore={handleIgnoreUpdateAlert}
            onInstall={handleInstallUpdate}
          />
        )}

      {/* Top-level modal overlays rendered outside the inbox wrapper so they stay visible over Settings and other views. */}
      <div className="app-overlay-root" data-overlay-root="">
        {tauri && (
          <StorageMigrationOverlay
            active={storageStatus.status === "migrating"}
            immediate={storageStatus.show_progress}
            message={storageStatus.message}
          />
        )}
        {effectiveUpdateStatus && showUpdateReminder && (
          <UpdateSheet
            open={updateSheetOpen}
            result={effectiveUpdateStatus}
            localOnly={config.privacy.local_only_mode}
            installing={effectiveUpdateInstalling}
            error={effectiveUpdateError}
            onInstall={handleInstallUpdate}
            onLater={() => {
              setUpdateSheetOpen(false);
              if (showUpdateAlert) {
                handleIgnoreUpdateAlert();
              }
            }}
            onClose={() => setUpdateSheetOpen(false)}
          />
        )}

        {whatsNew.sheet && (
          <WhatsNewSheet
            open={true}
            fromVersion={whatsNew.sheet.fromVersion}
            toVersion={whatsNew.sheet.toVersion}
            localOnly={config.privacy.local_only_mode}
            onClose={whatsNew.close}
          />
        )}

        <AboutDialog
          open={aboutOpen}
          version={
            effectiveUpdateStatus?.current_version || whatsNew.installedVersion
          }
          onClose={() => setAboutOpen(false)}
          onOpenReleaseNotes={() => {
            setAboutOpen(false);
            openInstalledReleaseNotes();
          }}
          onCheckForUpdates={() => {
            setAboutOpen(false);
            openSettings("updates");
            void checkForUpdatesNow();
          }}
        />

        <QuitWithQueuedDialog
          open={Boolean(quitPrompt)}
          queuedCount={quitPrompt?.queuedCount ?? 0}
          mode={quitPrompt?.mode ?? "quit"}
          submitting={quitSubmitting}
          error={quitError}
          onChoose={(choice) => void handleQuitWithQueuedChoice(choice)}
        />

        <QuitWithInFlightDialog
          open={Boolean(quitInFlightPrompt)}
          inFlightCount={quitInFlightPrompt?.inFlightCount ?? 0}
          message={quitInFlightPrompt?.message ?? null}
          onDismiss={() => setQuitInFlightPrompt(null)}
        />

        <DraftSyncDisclosureModal
          open={draftSyncDisclosureOpen}
          accounts={draftSync.state?.accounts ?? []}
          onComplete={async (overrides) => {
            await draftSyncManager.completeDisclosure(overrides);
          }}
        />
      </div>
    </>
  );
}

export default App;
