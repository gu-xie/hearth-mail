import { PopoutHost } from "./ui/popout/PopoutHost";
import { openPopout, parsePopoutRoute } from "./ui/popout/popout";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useWindowMetrics } from "./windowMetrics";
import { useWindowsMenuBar } from "./ui/shared/useWindowsMenuBar";
import {
  applyPlatformAttribute,
  formatShortcut,
  isWindows,
} from "./ui/shared/platform";
import {
  createZoomActionDeduper,
  isWindowsTopRowAccountDigit,
  readStoredZoomFactor,
  resolveZoomShortcut,
  stepZoomFactor,
  writeStoredZoomFactor,
  type ZoomAction,
  type ZoomEventSource,
} from "./ui/shared/zoom";
import { KeyboardHint } from "./ui/shared/KeyboardHint";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AccountTabSource,
  type AppConfig,
  type BackgroundSendHelperStatus,
  type Category,
  type ClassifyBacklogResult,
  type DarkEmailSenderPref,
  type DraftRequest,
  type DraftResponse,
  type EmailAddress,
  type MenuAction,
  type Message,
  type NetworkLogEntry,
  type OpQueueItem,
  type OutboxItem,
  type PrivacyBadge,
  type QueueSendResult,
  type QueuedSendRequest,
  type QuitWithQueuedChoice,
  type SenderBundlePref,
  type SenderRule,
  type SendMessageRequest,
  type SendResult,
  type Space,
  type StorageStatus,
  type Thread,
  type ListThreadsRequest,
  type UndoQueuedSendResult,
  type UpdateCheckResult,
  type UpsertSenderRuleRequest,
} from "./contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_ACCOUNT_TAB_SOURCES,
  BROWSER_DEMO_BUNDLE_PREFS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_NETWORK_LOG,
  BROWSER_DEMO_SENDER_RULES,
  BROWSER_DEMO_STORAGE_STATUS,
  BROWSER_DEMO_THREADS,
  browserFallbackBackgroundHelperApi,
  browserFallbackCancelDraftRequest,
  browserFallbackDraftAttachmentApi,
  browserFallbackGenerateDraft,
  browserFallbackPreflightApi,
  browserFallbackSendMessage,
  classifyDemoThread,
  createBrowserFallbackInboxApi,
  demoCancelScheduledSend,
  demoListScheduledSends,
  demoQueueScheduledSend,
  demoRescheduleQueuedSend,
  demoRestoreCanceledScheduledSend,
  demoSendScheduledNow,
} from "./demoFallback";
import { ComposeModal, DraftSyncDisclosureModal, ReplyDraftCard } from "./ui/compose";
import { draftSyncManager, useDraftSyncState } from "./ui/compose/draftSyncManager";
import type { DraftAttachmentMeta } from "./ui/compose/attachmentTypes";
import type { QuotedForwardPayload } from "./ui/compose/composeHtml";
import { buildQuotedReplyPayload, mergeSelfEmails, replyEnvelope, messageHeader, type ReplyMode } from "./ui/compose/helpers";
import type { ReplyDraftState } from "./ui/compose/ReplyDraftCard";
import {
  deleteLocalDraft,
  listAllLiveDraftIds,
  listAllLocalDrafts,
  localDraftId,
  newComposeId,
  readLocalDraft,
  remapClonedDraftAttachments,
  resolveDraftConflict,
  restoreDeletedLocalDraft,
  restoreQueuedSendToLocalDraft,
  softDeleteLocalDraft,
  subscribeLocalDraftsChanged,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type DraftConflictChoice,
  type LocalDraftListEntry,
  type ReplyLocalDraft,
  type RestoredQueuedDraft,
} from "./ui/compose/localDraftStore";
import { useSelfAliases } from "./ui/compose/selfAliases";
import { formatScheduledTimeLabel } from "./ui/compose/sendLaterTime";
import { useMailtoHandler } from "./ui/compose/useMailtoHandler";
import { renderSafeEmailBody } from "./ui/thread";
import { ThreadMessageActionContext } from "./ui/thread/ThreadView";
import {
  DemoInboxBanner,
  FirstRunWizard,
  shouldShowFirstRun,
} from "./ui/onboarding";
import {
  ALL_ACCOUNT_ID,
  ALL_SPACE_ID,
  DEFAULT_SPLIT_CATEGORIES,
  InboxWorkspace,
  QuitWithInFlightDialog,
  QuitWithQueuedDialog,
  classifySyncError,
  computeRetryAtMs,
  defaultInboxApi,
  isSyncErrorKind,
  type AccountSyncIssue,
  type InboxTheme,
  type QuitWithQueuedMode,
} from "./ui/inbox";
import {
  isSentThread,
  isSpamThread,
  isUnclassifiedInboxThread,
  resolveCategories,
  type AccountFolder,
} from "./ui/inbox/inboxState";
import {
  isEditableEventTarget,
  isModalOrPopoverTarget,
} from "./ui/inbox/useInboxShortcuts";
import { mergeThreadPages } from "./ui/inbox/virtualization";
import {
  StorageMigrationOverlay,
  StorageRecoveryScreen,
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  mergeNetworkLogEntry,
  offlinePrivacyBadge,
} from "./ui/privacy";
import {
  DEFAULT_APP_CONFIG,
  SettingsPanel,
  resolveSendingDelaySeconds,
  type ClassifierConnectionTestResult,
  type SettingsTabId,
  type SpacesSettingsApi,
} from "./ui/settings";
import {
  resolveBackgroundSendHelperEnabled,
  resolveDarkEmailDimImages,
  resolveDarkEmailMode,
  resolveDarkEmailSenderPrefs,
  resolveScheduledSendNoticeSeen,
  setDarkEmailSenderPref,
} from "./ui/settings/configUtils";
import {
  AboutDialog,
  MoveToApplicationsPill,
  UpdatePill,
  UpdateSheet,
  WhatsNewSheet,
  shouldShowUpdatePill,
  useInstallLocation,
  useUpdater,
  useWhatsNew,
} from "./ui/updates";
import { GoogleContactsReconnectBanner } from "./ui/contacts";

function formatEmailAddressList(addrs: readonly EmailAddress[]): string {
  return addrs
    .map((addr) => {
      const name = addr.name?.trim();
      return name ? `${name} <${addr.email}>` : addr.email;
    })
    .filter(Boolean)
    .join(", ");
}

function isAlreadySendingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already sending/i.test(msg);
}

function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__)
  );
}

const systemLight = typeof window !== "undefined"
  ? window.matchMedia?.("(prefers-color-scheme: light)")
  : undefined;

function watchAppearance(update: () => void) {
  systemLight?.addEventListener("change", update);
  return () => systemLight?.removeEventListener("change", update);
}

const SETTINGS_SHORTCUT_DEDUPE_MS = 500;

type ReplyTarget = {
  thread: Thread;
  message?: Message;
  mode: ReplyMode;
  actionSeq?: number;
  restoredDraft?: ReplyDraftState;
};

type SendDelayToastState = {
  queueId: string;
  delaySeconds: number;
  sendAtMs: number;
  startedAtMs: number;
  undoing?: boolean;
};

type SendUndoneToastState = {
  id: number;
  message: string;
};

type DraftUndoToastState = {
  id: string;
  message: string;
  snapshot: DeletedDraftSnapshot;
  pendingRelease?: { accountId: string; draftId: string } | null;
  fromGmailDelete?: boolean;
};

type ScheduleToastState =
  | {
      id: number;
      kind: "scheduled";
      queueId: string;
      sendAt: string;
      showFirstTimeNote: boolean;
      undoing?: boolean;
    }
  | {
      id: number;
      kind: "schedule_canceled";
      queueId: string;
      sendAt?: string | null;
      restoredDraftId: string;
      undoing?: boolean;
    };

function extractDraftAccountId(snapshot: DeletedDraftSnapshot): string {
  const fromValue = snapshot.value.accountId?.trim();
  if (fromValue) return fromValue;
  try {
    const parsed: unknown = JSON.parse(snapshot.id);
    if (Array.isArray(parsed) && parsed.length === 4 && typeof parsed[1] === "string") {
      return parsed[1];
    }
  } catch {
    // Ignore malformed draft IDs.
  }
  return "";
}

type PendingAiReplyDraftState = {
  threadId: string;
  accountId: string;
  body: string;
  aiLabel?: string;
};

type AppView = "inbox" | "settings" | "onboarding";
type DemoUpdateState = "available" | "installing" | "ready" | "error";

/** Browser preview only: `?onboarding` opens the first-run wizard over the demo data. */
function initialView(tauri: boolean): AppView {
  if (tauri || typeof window === "undefined") return "inbox";
  return new URLSearchParams(window.location.search).has("onboarding")
    ? "onboarding"
    : "inbox";
}

/** Browser preview only: `?demoUpdate=available|installing|ready|error` previews UpdatePill states. */
function readDemoUpdateParam(tauri: boolean): DemoUpdateState | null {
  if (tauri || typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("demoUpdate");
  if (raw === "available" || raw === "installing" || raw === "ready" || raw === "error") {
    return raw;
  }
  return null;
}

function ResumeStoredReply({ draftId, revision = 0, onResume, fallback }: { draftId: string; revision?: number; onResume: () => void; fallback: React.ReactNode }) {
  const [exists, setExists] = useState(false);
  useEffect(() => {
    let active = true;
    void readLocalDraft(draftId).then((draft) => { if (active) setExists(draft !== undefined); }).catch(() => {});
    return () => { active = false; };
  }, [draftId, revision]);
  return exists ? <button type="button" className="btn-triage" onClick={onResume}>Resume reply</button> : fallback;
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
  const route = typeof window !== "undefined" ? parsePopoutRoute(window.location.search) : null;
  return route ? <PopoutHost route={route} browserDemo={!tauri} /> : <MainApp />;
}

function MainApp() {
  const tauri = isTauriRuntime();

  const [view, setView] = useState<AppView>(() => initialView(tauri));
  const [storageStatus, setStorageStatus] = useState<StorageStatus>(
    () => BROWSER_DEMO_STORAGE_STATUS,
  );
  const storageStatusRef = useRef<StorageStatus>(storageStatus);
  storageStatusRef.current = storageStatus;
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTabId>("accounts");
  const [settingsReconnectAccountId, setSettingsReconnectAccountId] = useState<string | null>(null);
  const [settingsOpenSeq, setSettingsOpenSeq] = useState(0);
  const lastSettingsFallbackAtRef = useRef<number | null>(null);
  const lastSettingsMenuEventAtRef = useRef<number | null>(null);
  const openSettings = useCallback((tab: SettingsTabId) => {
    if (
      typeof document !== "undefined" &&
      document.activeElement instanceof HTMLElement &&
      !document.activeElement.closest(".hearth-settings-root, [data-overlay-root]")
    ) {
      document.activeElement.blur();
    }
    setSettingsInitialTab(tab);
    setSettingsOpenSeq((seq) => seq + 1);
    setView("settings");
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
  const [spamThreads, setSpamThreads] = useState<Thread[]>([]);
  const [sentThreads, setSentThreads] = useState<Thread[]>([]);
  const [snoozedThreads, setSnoozedThreads] = useState<Thread[]>([]);
  const [outboxItems, setOutboxItems] = useState<OutboxItem[]>([]);
  const [busyOutboxIds, setBusyOutboxIds] = useState<Set<string>>(() => new Set());
  const [scheduledSends, setScheduledSends] = useState<OutboxItem[]>([]);
  const [busyScheduledIds, setBusyScheduledIds] = useState<Set<string>>(() => new Set());
  const [backgroundHelperStatus, setBackgroundHelperStatus] =
    useState<BackgroundSendHelperStatus | null>(null);
  const [quitPrompt, setQuitPrompt] = useState<{
    queuedCount: number;
    mode: QuitWithQueuedMode;
  } | null>(null);
  const [quitInFlightPrompt, setQuitInFlightPrompt] = useState<{
    inFlightCount: number;
    message: string;
  } | null>(null);
  const [quitSubmitting, setQuitSubmitting] = useState(false);
  const [quitError, setQuitError] = useState<string | null>(null);
  const [composePrefill, setComposePrefill] = useState<{
    to: string;
    cc: string;
    bcc: string;
    subject: string;
    body: string;
    bodyHtml?: string;
    quotedForward?: QuotedForwardPayload | null;
    notice?: string;
    attachments?: DraftAttachmentMeta[];
  } | null>(null);
  const [sendDelayToast, setSendDelayToast] = useState<SendDelayToastState | null>(null);
  const [renderedSendDelayToast, setRenderedSendDelayToast] =
    useState<SendDelayToastState | null>(null);
  const [sendUndoneToast, setSendUndoneToast] = useState<SendUndoneToastState | null>(null);
  const [renderedSendUndoneToast, setRenderedSendUndoneToast] =
    useState<SendUndoneToastState | null>(null);
  const sendUndoneSeqRef = useRef(0);
  const [sendDelayNowMs, setSendDelayNowMs] = useState<number>(() => Date.now());
  const [draftUndoToast, setDraftUndoToast] = useState<DraftUndoToastState | null>(null);
  const draftSync = useDraftSyncState();
  const [scheduleToast, setScheduleToast] = useState<ScheduleToastState | null>(null);
  const scheduleToastSeqRef = useRef(0);
  const lastScheduledToastQueueIdRef = useRef<string | null>(null);
  const showScheduledToastRef = useRef<(queueId: string, sendAt: string) => void>(() => {});
  const pendingDraftReleaseRef = useRef<{ accountId: string; draftId: string } | null>(
    null,
  );
  const orphanSweepRanRef = useRef(false);
  const handledProviderRejectIdsRef = useRef(new Set<string>());
  const demoQueuedSendsRef = useRef(
    new Map<string, { req: QueuedSendRequest; timer: number }>(),
  );
  const demoQueueSeqRef = useRef(0);
  const [localDrafts, setLocalDrafts] = useState<LocalDraftListEntry[]>([]);
  const [pendingAiReplyDraft, setPendingAiReplyDraft] =
    useState<PendingAiReplyDraftState | null>(null);
  const [demoThreads, setDemoThreads] = useState<Thread[]>(() => BROWSER_DEMO_THREADS);
  const [senderRules, setSenderRules] = useState<SenderRule[]>(() =>
    tauri ? [] : BROWSER_DEMO_SENDER_RULES,
  );
  const [demoSenderRules, setDemoSenderRules] = useState<SenderRule[]>(
    () => BROWSER_DEMO_SENDER_RULES,
  );
  const [senderBundlePrefs, setSenderBundlePrefs] = useState<SenderBundlePref[]>(() =>
    tauri ? BROWSER_DEMO_BUNDLE_PREFS : BROWSER_DEMO_BUNDLE_PREFS,
  );
  const [demoBundlePrefs, setDemoBundlePrefs] = useState<SenderBundlePref[]>(
    () => BROWSER_DEMO_BUNDLE_PREFS,
  );
  const demoRuleSeqRef = useRef(0);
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
  const refreshOutbox = useCallback(async () => {
    if (!tauri) return [];
    const rows = await Promise.resolve(hearthApi.listOutbox?.()).catch(() => null);
    if (Array.isArray(rows)) {
      setOutboxItems(rows);
      return rows;
    }
    return [];
  }, [tauri]);
  const refreshScheduledSends = useCallback(async () => {
    if (showDemoDataRef.current) {
      const rows = await demoListScheduledSends().catch(() => null);
      if (Array.isArray(rows)) {
        setScheduledSends(rows);
        return rows;
      }
      return [];
    }
    if (!tauri) return [];
    const rows = await Promise.resolve(hearthApi.listScheduledSends?.()).catch(() => null);
    if (Array.isArray(rows)) {
      setScheduledSends(rows);
      return rows;
    }
    return [];
  }, [tauri]);
  const refreshBackgroundHelperStatus = useCallback(async () => {
    if (showDemoDataRef.current) {
      const status = await browserFallbackBackgroundHelperApi.getStatus().catch(() => null);
      if (status) setBackgroundHelperStatus(status);
      return status;
    }
    if (!tauri || typeof hearthApi.getBackgroundSendHelperStatus !== "function") {
      return null;
    }
    const status = await Promise.resolve(hearthApi.getBackgroundSendHelperStatus()).catch(
      () => null,
    );
    if (status) setBackgroundHelperStatus(status);
    return status;
  }, [tauri]);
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
      page = await hearthApi.listThreads({ limit: 100, before: last ? [last.last_message_at, last.id] : null });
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
      const page = await hearthApi.listThreads({ limit: 100, before: [last.last_message_at, last.id] });
      if (generation !== loadGeneration.current) return;
      const preview = mergeThreadPages(threadsRef.current, page);
      loadedThreadCount.current += preview.addedCount;
      setHasOlderThreads(page.length === 100 && preview.addedCount > 0);
      setThreads((previous) => {
        const merged = mergeThreadPages(previous, page);
        return merged.addedCount > 0 ? merged.threads : previous;
      });
    } catch { setOlderThreadsError(true); }
    finally {
      loadingOlderRef.current = false;
      setLoadingOlderThreads(false);
    }
  }, []);
  const searchLocalThreads = useCallback((query: ListThreadsRequest) => hearthApi.listThreads(query), []);
  const [configReady, setConfigReady] = useState(!tauri);
  const [startupOnboardingChecked, setStartupOnboardingChecked] = useState(!tauri);
  const [config, setConfig] = useState<AppConfig>(() => {
    const initial = tauri ? DEFAULT_APP_CONFIG : BROWSER_DEMO_CONFIG;
    if (typeof window === "undefined") return initial;
    if (!tauri) {
      const urlTheme = new URLSearchParams(window.location.search).get("theme");
      if (urlTheme === "system" || urlTheme === "dark" || urlTheme === "light") {
        return {
          ...initial,
          layout: {
            ...initial.layout,
            theme: urlTheme,
          },
        };
      }
    }
    try {
      const { theme } = JSON.parse(localStorage.getItem("hearth.appearance") ?? "{}");
      if (theme === "system" || theme === "dark" || theme === "light") {
        return {
          ...initial,
          layout: {
            ...initial.layout,
            theme,
          },
        };
      }
    } catch {
      // Demo storage may be unavailable or contain an older preference.
    }
    return initial;
  });
  const [networkEntries, setNetworkEntries] = useState<NetworkLogEntry[]>(() =>
    tauri ? [] : BROWSER_DEMO_NETWORK_LOG,
  );
  const [isLoadingList, setIsLoadingList] = useState<boolean>(tauri);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [dataIncomplete, setDataIncomplete] = useState(tauri);
  const [syncFailures, setSyncFailures] = useState<Record<string, AccountSyncIssue>>({});
  const [syncProgress, setSyncProgress] = useState<Record<string, { phase: string; processed: number; total?: number | null }>>({});
  const [unresolvedOps, setUnresolvedOps] = useState<OpQueueItem[]>([]);
  const [reconnectingAccountId, setReconnectingAccountId] = useState<string | null>(null);
  const [hearthOAuthAvailable, setHearthOAuthAvailable] = useState<boolean>(true);
  const [isClassifying, setIsClassifying] = useState(false);
  const [classifyNotice, setClassifyNotice] = useState<string | null>(null);
  const [classifyError, setClassifyError] = useState<string | null>(null);
  const [lastClassifyResult, setLastClassifyResult] = useState<ClassifyBacklogResult | null>(null);
  const manualSync = useRef(false);
  const syncProgressRef = useRef<Record<string, { phase: string; processed: number; total?: number | null }>>({});
  const light = useSyncExternalStore(watchAppearance, () => !!systemLight?.matches, () => false);
  const theme: InboxTheme = config.layout.theme === "system"
    ? light ? "light" : "dark"
    : config.layout.theme;
  const [zoomFactor, setZoomFactor] = useState<number>(() =>
    readStoredZoomFactor(),
  );
  const zoomDeduperRef = useRef(createZoomActionDeduper());
  const applyZoomAction = useCallback((action: ZoomAction, source: ZoomEventSource) => {
    if (!zoomDeduperRef.current.shouldApply(source, action)) return;
    setZoomFactor((prev) => stepZoomFactor(prev, action));
  }, []);
  const [composeDraftId, setComposeDraftId] = useState("");
  const [composeMountSeq, setComposeMountSeq] = useState(0);
  const [composeOpen, setComposeOpen] = useState(false);
  const [composeAccountId, setComposeAccountId] = useState<string | null>(null);
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const [draftStoreRevision, setDraftStoreRevision] = useState(0);
  const replyActionSeq = useRef(0);
  const declaredAliases = useSelfAliases();
  useEffect(() => {
    if (!tauri) return;
    void hearthApi.setContactSelfAliases(declaredAliases).catch(() => {});
  }, [tauri, declaredAliases]);
  const handleMessageAction = useCallback((thread: Thread, message: Message, mode: ReplyMode) => {
    setReplyTarget({ thread, message, mode, actionSeq: ++replyActionSeq.current });
  }, []);
  const collapsedReplies = useRef(new Map<string, ReplyDraftState>());
  const [sentNotice, setSentNotice] = useState<{ message: string } | null>(null);
  const [renderedSentNotice, setRenderedSentNotice] = useState<{ message: string } | null>(null);
  const configRef = useRef(config);
  configRef.current = config;
  const showSendDelayToast = useCallback(
    (queueId: string | null | undefined, delaySeconds: number, sendAt?: string | null) => {
      if (!queueId || delaySeconds <= 0) return;
      const now = Date.now();
      const parsedSendAt = sendAt ? Date.parse(sendAt) : Number.NaN;
      const fallbackMs = Math.max(1000, delaySeconds * 1000);
      const sendAtMs = Number.isFinite(parsedSendAt)
        ? parsedSendAt
        : now + fallbackMs;
      setSentNotice(null);
      setSendUndoneToast(null);
      setRenderedSendUndoneToast(null);
      setSendDelayNowMs(now);
      setSendDelayToast({ queueId, delaySeconds, sendAtMs, startedAtMs: now });
    },
    [],
  );
  const showSendUndoneNotice = useCallback(() => {
    setSentNotice(null);
    setRenderedSentNotice(null);
    setSendDelayToast(null);
    setRenderedSendDelayToast(null);
    setSendUndoneToast({
      id: ++sendUndoneSeqRef.current,
      message: "Send undone · back in Drafts",
    });
  }, []);
  if (sendDelayToast && sendDelayToast !== renderedSendDelayToast) {
    setRenderedSendDelayToast(sendDelayToast);
  }
  if (sendUndoneToast && sendUndoneToast !== renderedSendUndoneToast) {
    setRenderedSendUndoneToast(sendUndoneToast);
  }
  useEffect(() => {
    if (!sendDelayToast) return;
    setSendDelayNowMs(Date.now());
    const tick = window.setInterval(() => {
      setSendDelayNowMs(Date.now());
    }, 250);
    const remainingMs = Math.max(0, sendDelayToast.sendAtMs - Date.now());
    const timer = window.setTimeout(() => {
      setSendDelayToast((curr) =>
        curr?.queueId === sendDelayToast.queueId ? null : curr,
      );
    }, remainingMs);
    return () => {
      window.clearInterval(tick);
      window.clearTimeout(timer);
    };
  }, [sendDelayToast]);
  useEffect(() => {
    if (sendDelayToast || !renderedSendDelayToast) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setRenderedSendDelayToast(null);
      return;
    }
    const timer = window.setTimeout(() => setRenderedSendDelayToast(null), 130);
    return () => window.clearTimeout(timer);
  }, [sendDelayToast, renderedSendDelayToast]);
  useEffect(() => {
    if (!sendUndoneToast) return;
    const timer = window.setTimeout(() => {
      setSendUndoneToast((curr) =>
        curr?.id === sendUndoneToast.id ? null : curr,
      );
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [sendUndoneToast]);
  useEffect(() => {
    if (sendUndoneToast || !renderedSendUndoneToast) return;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      setRenderedSendUndoneToast(null);
      return;
    }
    const timer = window.setTimeout(() => setRenderedSendUndoneToast(null), 130);
    return () => window.clearTimeout(timer);
  }, [sendUndoneToast, renderedSendUndoneToast]);
  const releaseDraftAttachmentsSafe = useCallback(
    (accountId: string, draftId: string) => {
      if (!accountId || !draftId) return;
      if (tauri && typeof hearthApi.releaseDraftAttachments === "function") {
        void hearthApi.releaseDraftAttachments(accountId, draftId).catch(() => {});
      } else {
        void browserFallbackDraftAttachmentApi
          .releaseDraftAttachments(accountId, draftId)
          .catch(() => {});
      }
    },
    [tauri],
  );
  const releaseDraftAttachmentsSafeRef = useRef(releaseDraftAttachmentsSafe);
  releaseDraftAttachmentsSafeRef.current = releaseDraftAttachmentsSafe;

  useEffect(() => {
    return () => {
      for (const entry of demoQueuedSendsRef.current.values()) {
        window.clearTimeout(entry.timer);
      }
      demoQueuedSendsRef.current.clear();
      const pending = pendingDraftReleaseRef.current;
      if (pending) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(pending.accountId, pending.draftId);
      }
    };
  }, []);
  useEffect(() => {
    draftSyncManager.setDemoMode(showDemoData);
  }, [showDemoData]);

  const draftSyncAccountsKey = accounts.map((a) => `${a.id}:${a.provider}`).join(",");
  useEffect(() => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    void draftSyncManager.refreshState();
  }, [tauri, showDemoData, storageStatus.status, draftSyncAccountsKey]);

  useEffect(() => {
    if (!tauri || showDemoData || storageStatus.status !== "ready") return;
    const handleFocus = () => {
      void draftSyncManager.pullAllEnabledAccounts("focus");
    };
    const handleOnline = () => {
      void draftSyncManager.onOnline();
    };
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
    };
  }, [tauri, showDemoData, storageStatus.status]);

  useEffect(() => {
    return draftSyncManager.subscribeDeletedInGmail((snapshot, accountId) => {
      const pendingRelease = accountId
        ? { accountId, draftId: snapshot.id }
        : null;
      const prev = pendingDraftReleaseRef.current;
      if (prev && prev.draftId !== snapshot.id) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(prev.accountId, prev.draftId);
      }
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      setDraftUndoToast({
        id: `${snapshot.id}:${Date.now()}`,
        message: "Draft deleted in Gmail",
        snapshot,
        pendingRelease,
        fromGmailDelete: true,
      });
    });
  }, []);

  useEffect(() => {
    if (!draftUndoToast) return;
    const timer = window.setTimeout(() => {
      const pending = draftUndoToast.pendingRelease;
      if (
        pending &&
        pendingDraftReleaseRef.current?.draftId === pending.draftId &&
        pendingDraftReleaseRef.current?.accountId === pending.accountId
      ) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafeRef.current(pending.accountId, pending.draftId);
      }
      setDraftUndoToast((curr) => (curr?.id === draftUndoToast.id ? null : curr));
    }, 8000);
    return () => window.clearTimeout(timer);
  }, [draftUndoToast]);

  useEffect(() => {
    if (!scheduleToast) return;
    const timeoutMs = scheduleToast.kind === "scheduled" ? 10_000 : 8_000;
    const timer = window.setTimeout(() => {
      setScheduleToast((curr) => (curr?.id === scheduleToast.id ? null : curr));
    }, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [scheduleToast]);

  const helperActive = useMemo(() => {
    if (!resolveBackgroundSendHelperEnabled(config)) return false;
    if (
      backgroundHelperStatus &&
      (backgroundHelperStatus.os_disabled ||
        backgroundHelperStatus.state === "disabled_in_os" ||
        backgroundHelperStatus.state === "disabled_by_user")
    ) {
      return false;
    }
    return true;
  }, [config, backgroundHelperStatus]);

  useEffect(() => {
    void refreshBackgroundHelperStatus();
    if (showDemoData) {
      void refreshScheduledSends();
    }
  }, [showDemoData, refreshBackgroundHelperStatus, refreshScheduledSends]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      void refreshBackgroundHelperStatus();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshBackgroundHelperStatus]);
  if (sentNotice && sentNotice !== renderedSentNotice) {
    setRenderedSentNotice(sentNotice);
  }
  const showSentNotice = () => {
    setSentNotice({ message: showDemoData ? "Demo only · No email sent" : "Message sent" });
  };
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

  useEffect(() => {
    if (!classifyNotice) return;
    const timer = window.setTimeout(() => setClassifyNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [classifyNotice]);
  const updater = useUpdater(tauri);
  const installLocation = useInstallLocation(tauri && !isWindows());
  const [updateSheetOpen, setUpdateSheetOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const whatsNew = useWhatsNew({
    enabled: tauri,
    ready: configReady && startupOnboardingChecked && storageStatus.status === "ready",
    isOnboarding: view === "onboarding",
  });
  const demoUpdateMode = useMemo(() => readDemoUpdateParam(tauri), [tauri]);
  const [demoUpdateInstalling, setDemoUpdateInstalling] = useState(
    () => demoUpdateMode === "installing",
  );
  const demoUpdateStatus = useMemo<UpdateCheckResult | null>(() => {
    if (!demoUpdateMode) return null;
    return {
      status: "available",
      current_version: "0.7.5",
      available_version: "0.8.0",
      notes: "Smoked Glass & Cast Iron craft update.",
      checked_at: "2026-12-14T12:30:00Z",
      error: demoUpdateMode === "error" ? "Signature check timed out" : null,
    };
  }, [demoUpdateMode]);
  const effectiveUpdateStatus = tauri ? updater.status : (demoUpdateStatus ?? updater.status);
  const effectiveUpdateInstalling = tauri
    ? updater.installing
    : (demoUpdateMode ? demoUpdateInstalling : updater.installing);
  const effectiveUpdateError = tauri
    ? updater.installError
    : (demoUpdateMode === "error" ? "Signature check timed out" : updater.installError);
  const checkingOutboxForUpdateRef = useRef(false);
  const handleInstallUpdate = useCallback(async () => {
    if (!tauri && demoUpdateMode) {
      setDemoUpdateInstalling((prev) => !prev);
      return;
    }
    if (updater.installing || checkingOutboxForUpdateRef.current) {
      return;
    }
    checkingOutboxForUpdateRef.current = true;
    try {
      let items = outboxItems;
      if (tauri) {
        const fresh = await Promise.resolve(hearthApi.listOutbox?.()).catch(() => null);
        if (Array.isArray(fresh)) {
          items = fresh;
          setOutboxItems(fresh);
        }
      }
      if (items.some((item) => item.status === "sending")) {
        setSentNotice({
          message: "A message is currently sending — wait a moment before restarting.",
        });
        return;
      }
      const queuedCount = items.filter(
        (item) => item.status === "queued" && !item.scheduled,
      ).length;
      if (queuedCount > 0) {
        setQuitError(null);
        setQuitSubmitting(false);
        setQuitPrompt({ queuedCount, mode: "update_restart" });
        return;
      }
    } finally {
      checkingOutboxForUpdateRef.current = false;
    }
    void updater.installAndRestart();
  }, [tauri, demoUpdateMode, outboxItems, updater]);

  const handleUpsertSenderRule = useCallback(
    async (req: UpsertSenderRuleRequest): Promise<SenderRule> => {
      if (!showDemoData) {
        const saved = await hearthApi.upsertSenderRule(req);
        setSenderRules((prev) => [saved, ...prev.filter((r) => r.id !== saved.id)]);
        return saved;
      }
      const now = Math.floor(Date.now() / 1000);
      const normalizedKey = req.sender_key.trim().toLowerCase();
      const normalizedPattern = req.subject_pattern?.trim() || null;
      const created: SenderRule = {
        id: `rule-demo-${++demoRuleSeqRef.current}`,
        account_id: req.account_id ?? null,
        sender_key: normalizedKey,
        subject_pattern: normalizedPattern,
        category_id: req.category_id,
        source: req.source,
        hit_count: 0,
        last_used_at: null,
        created_at: now,
      };
      const updater = (prev: SenderRule[]) => [
        created,
        ...prev.filter(
          (r) =>
            !(
              r.source === created.source &&
              (r.account_id ?? "") === (created.account_id ?? "") &&
              r.sender_key.toLowerCase() === created.sender_key &&
              (r.subject_pattern ?? "") === (created.subject_pattern ?? "")
            ),
        ),
      ];
      if (demoInbox) setDemoSenderRules(updater);
      else setSenderRules(updater);
      return created;
    },
    [showDemoData, demoInbox],
  );

  const handleDeleteSenderRule = useCallback(
    async (ruleId: string): Promise<void> => {
      if (!showDemoData) {
        await hearthApi.deleteSenderRule(ruleId);
        setSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
        return;
      }
      if (demoInbox) {
        setDemoSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
      } else {
        setSenderRules((prev) => prev.filter((r) => r.id !== ruleId));
      }
    },
    [showDemoData, demoInbox],
  );

  const handleSetSenderBundleEnabled = useCallback(
    async (
      senderKey: string,
      enabled: boolean,
      displayName?: string | null,
    ): Promise<SenderBundlePref> => {
      const normalized = senderKey.trim().toLowerCase();
      if (!showDemoData) {
        const saved = await hearthApi.setSenderBundleEnabled(
          normalized,
          enabled,
          displayName ?? null,
        );
        setSenderBundlePrefs((prev) => [
          ...prev.filter((p) => p.sender_key.toLowerCase() !== normalized),
          saved,
        ]);
        return saved;
      }
      const saved: SenderBundlePref = {
        sender_key: normalized,
        display_name: displayName ?? null,
        enabled,
        updated_at: Math.floor(Date.now() / 1000),
      };
      const updater = (prev: SenderBundlePref[]) => [
        ...prev.filter((p) => p.sender_key.toLowerCase() !== normalized),
        saved,
      ];
      if (demoInbox) setDemoBundlePrefs(updater);
      else setSenderBundlePrefs(updater);
      return saved;
    },
    [showDemoData, demoInbox],
  );

  const refreshSenderRules = useCallback(() => {
    if (!tauri || demoInbox) return;
    void hearthApi
      .listSenderRules()
      .then((rows) => setSenderRules(rows))
      .catch(() => {});
  }, [tauri, demoInbox]);

  const browserInboxApi = useMemo(
    () =>
      showDemoData
        ? createBrowserFallbackInboxApi({
            onUpsertRule: handleUpsertSenderRule,
            onDeleteRule: handleDeleteSenderRule,
          })
        : defaultInboxApi,
    [showDemoData, handleUpsertSenderRule, handleDeleteSenderRule],
  );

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
      hearthApi.listAccounts(), hearthApi.listCategories(), loadInboxPages(), hearthApi.listSpaces(),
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
    if (accts.status === "fulfilled") setAccounts(accts.value);
    if (cats.status === "fulfilled") setCategories(cats.value);
    if (spacesRes.status === "fulfilled") {
      setSpaces(spacesRes.value);
      setActiveSpaceId((prev) =>
        prev !== ALL_SPACE_ID && spacesRes.value.some((s) => s.id === prev)
          ? prev
          : ALL_SPACE_ID,
      );
    }
    setDataIncomplete(accts.status === "rejected" || cats.status === "rejected" || list.status === "rejected");
    setIsLoadingList(false);
  }, [tauri, loadInboxPages, loadSpamThreads, loadSentThreads, refreshOutbox, refreshScheduledSends]);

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
        if (Array.isArray(logs)) setNetworkEntries(logs);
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
  }, [tauri, refreshInboxData]);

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
        next.detail?.trim() ||
          "Still unable to unlock this device's mail cache.",
      );
    }
  }, [reloadLiveAppData]);

  useEffect(() => {
    if (!tauri) return;
    let active = true;

    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>): Promise<void> =>
      promise
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});

    const configRequest = hearthApi.getConfig();
    void configRequest
      .then((cfg) => {
        if (active) {
          setConfig(cfg);
          setConfigReady(true);
        }
      })
      .catch(() => {});

    let initialQueriesStarted = false;
    let receivedStorageEvent = false;

    const startInitialLiveQueries = () => {
      if (!active || initialQueriesStarted) return;
      initialQueriesStarted = true;

      const accountsRequest = hearthApi.listAccounts();
      void loadSpamThreads().catch(() => {});
      void Promise.allSettled([
        hearthApi.listSpaces?.() ?? Promise.resolve([]),
        hearthApi.getActiveSpace?.() ?? Promise.resolve(null),
      ]).then(([spacesRes, activeSpaceRes]) => {
        if (!active) return;
        if (spacesRes.status === "fulfilled" && Array.isArray(spacesRes.value)) {
          setSpaces(spacesRes.value);
          const persisted =
            activeSpaceRes.status === "fulfilled" ? activeSpaceRes.value : null;
          const valid =
            Boolean(persisted) && spacesRes.value.some((s) => s.id === persisted);
          setActiveSpaceId(valid && persisted ? persisted : ALL_SPACE_ID);
        }
      });
      void Promise.allSettled([
        accountsRequest,
        hearthApi.listCategories(),
        loadInboxPages(),
      ]).then(([accts, cats, list]) => {
        if (!active) return;
        if (accts.status === "fulfilled") {
          setAccounts(accts.value);
          const latest = accts.value
            .map((account) => account.last_sync_at)
            .filter((value): value is string => Boolean(value))
            .sort()
            .pop();
          if (latest) setLastSyncedAt(latest);
          const deadTokens: Record<string, AccountSyncIssue> = {};
          for (const account of accts.value) {
            if (account.reconnect_required) {
              deadTokens[account.id] = {
                kind: "auth_dead_token",
                message: account.reconnect_reason ?? null,
                provider: account.provider,
                reconnectRequired: true,
              };
            }
          }
          if (Object.keys(deadTokens).length > 0) {
            setSyncFailures((prev) => ({ ...prev, ...deadTokens }));
          }
        }
        if (cats.status === "fulfilled") setCategories(cats.value);
        setDataIncomplete(
          accts.status === "rejected" ||
            cats.status === "rejected" ||
            list.status === "rejected",
        );
        setIsLoadingList(false);
      });

      void Promise.resolve(hearthApi.listUnresolvedOps?.())
        .then((ops) => {
          if (active && Array.isArray(ops)) setUnresolvedOps(ops);
        })
        .catch(() => {});
      void refreshOutbox();
      void refreshScheduledSends();
      void refreshBackgroundHelperStatus();
      void Promise.resolve(hearthApi.takePendingScheduledNotification?.())
        .then((pending) => {
          if (!active || !pending?.queue_id) return;
          setView("inbox");
          setOpenScheduledRequest({
            queueId: pending.queue_id,
            accountId: pending.account_id ?? null,
            seq: ++notificationOpenSeq.current,
          });
          void refreshScheduledSends();
        })
        .catch(() => {});
      void Promise.resolve(hearthApi.getGmailOAuthClientStatus?.())
        .then((status) => {
          if (
            active &&
            status &&
            typeof status.hearth_oauth_available === "boolean"
          ) {
            setHearthOAuthAvailable(status.hearth_oauth_available);
          }
        })
        .catch(() => {});
      void Promise.resolve(hearthApi.getConnectionsHealth?.())
        .then((health) => {
          if (!active || !health) return;
          if (
            typeof health.gmail_client?.hearth_oauth_available === "boolean"
          ) {
            setHearthOAuthAvailable(health.gmail_client.hearth_oauth_available);
          }
          const deadTokens: Record<string, AccountSyncIssue> = {};
          for (const acctHealth of health.accounts ?? []) {
            const isDeadToken =
              Boolean(acctHealth.reconnect_required) ||
              acctHealth.token === "reconnect_required" ||
              (acctHealth.provider === "gmail" &&
                (acctHealth.token === "expired" ||
                  acctHealth.token === "missing")) ||
              (acctHealth.provider === "imap" &&
                acctHealth.token === "missing");
            if (isDeadToken) {
              deadTokens[acctHealth.account_id] = {
                kind: "auth_dead_token",
                message:
                  acctHealth.reconnect_reason ?? acctHealth.detail ?? null,
                provider: acctHealth.provider,
                reconnectRequired: true,
              };
            }
          }
          if (Object.keys(deadTokens).length > 0) {
            setSyncFailures((prev) => ({ ...prev, ...deadTokens }));
          }
        })
        .catch(() => {});

      void Promise.all([accountsRequest, configRequest])
        .then(([accts, cfg]) => {
          if (
            active &&
            storageStatusRef.current.status === "ready" &&
            shouldShowFirstRun(cfg, accts)
          ) {
            setView("onboarding");
          }
        })
        .catch(() => {})
        .finally(() => {
          if (active) setStartupOnboardingChecked(true);
        });
      void hearthApi
        .listNetworkLog(200)
        .then((logs) => {
          if (active) setNetworkEntries(logs);
        })
        .catch(() => {});
      void hearthApi
        .listSenderRules()
        .then((rows) => {
          if (active) setSenderRules(rows);
        })
        .catch(() => {});
      void hearthApi
        .listAccountTabSources()
        .then((rows) => {
          if (!active) return;
          const map: Record<string, AccountTabSource> = {};
          for (const item of rows) {
            map[item.account_id] = item.tab_source;
          }
          setAccountTabSources(map);
        })
        .catch(() => {});
      void hearthApi
        .listSenderBundlePrefs()
        .then((rows) => {
          if (active && rows.length > 0) setSenderBundlePrefs(rows);
        })
        .catch(() => {});
    };

    // Attach the STORAGE_STATUS listener BEFORE querying get_storage_status so a
    // fast migrating -> ready transition can never be missed between the two calls.
    const storageListenerAttached = register(
      listenHearthEvent(HEARTH_EVENTS.STORAGE_STATUS, (next) => {
        if (!active || !next || typeof next.status !== "string") return;
        receivedStorageEvent = true;
        const prevStatus = storageStatusRef.current.status;
        storageStatusRef.current = next;
        setStorageStatus(next);
        if (next.status === "ready") {
          setView("inbox");
          setDataIncomplete(false);
          if (!initialQueriesStarted) {
            startInitialLiveQueries();
          } else if (prevStatus !== "ready") {
            void reloadLiveAppData();
          }
        }
      }),
    );

    void (async () => {
      await storageListenerAttached;
      if (!active) return;
      let queried: StorageStatus | null = null;
      try {
        const res = await Promise.resolve(hearthApi.getStorageStatus?.());
        if (res && typeof res.status === "string") {
          queried = res;
        }
      } catch {
        // Legacy test harnesses that do not stub get_storage_status default to ready.
      }
      if (!active) return;
      if (!receivedStorageEvent) {
        const effective = queried ?? BROWSER_DEMO_STORAGE_STATUS;
        storageStatusRef.current = effective;
        setStorageStatus(effective);
      }
      if (storageStatusRef.current.status === "ready") {
        startInitialLiveQueries();
      }
    })();

    // Progressive sync announces threads in bursts (one event per thread per batch); coalesce
    // them into one inbox reload per burst instead of one per thread.
    let reloadTimer: ReturnType<typeof setTimeout> | null = null;
    unlisteners.push(() => {
      if (reloadTimer) clearTimeout(reloadTimer);
    });
    register(
      listenHearthEvent(HEARTH_EVENTS.THREAD_UPDATED, () => {
        if (!active || reloadTimer) return;
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          if (active) {
            void loadInboxPages().catch(() => {});
            const spamScope =
              activeFolderRef.current.folder === "spam"
                ? activeFolderRef.current.accountId
                : ALL_ACCOUNT_ID;
            void loadSpamThreads(spamScope).catch(() => {});
            if (activeFolderRef.current.folder === "sent") {
              void loadSentThreads(activeFolderRef.current.accountId).catch(() => {});
            }
          }
        }, 120);
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.SYNC_PROGRESS, (payload) => {
        if (!active) return;
        const next = { ...syncProgressRef.current };
        const isRateLimitedPhase =
          payload.phase === "rate_limited" || payload.error_kind === "rate_limited";
        if (payload.done || isRateLimitedPhase) {
          delete next[payload.account_id];
        } else {
          next[payload.account_id] = {
            phase: payload.phase,
            processed: payload.processed,
            total: payload.total,
          };
        }
        syncProgressRef.current = next;
        setSyncProgress(next);
        if (!manualSync.current) setIsSyncing(Object.keys(next).length > 0);
        if (isRateLimitedPhase) {
          const retryAtMs = computeRetryAtMs(payload.retry_at, payload.retry_after_secs);
          setSyncFailures((prev) => ({
            ...prev,
            [payload.account_id]: {
              kind: "rate_limited",
              retryAfterSecs: payload.retry_after_secs ?? null,
              retryAtMs,
              message: payload.error ?? null,
            },
          }));
        } else if (payload.done) {
          const failed = payload.phase === "failed";
          if (failed) {
            const classified = payload.error_kind && isSyncErrorKind(payload.error_kind)
              ? {
                  kind: payload.error_kind,
                  retryAfterSecs: payload.retry_after_secs ?? null,
                  message: payload.error ?? "",
                }
              : payload.error
                ? classifySyncError(payload.error)
                : { kind: "other" as const, retryAfterSecs: payload.retry_after_secs ?? null, message: "" };
            const retryAtMs = computeRetryAtMs(
              payload.retry_at,
              payload.retry_after_secs ?? classified.retryAfterSecs,
            );
            setSyncFailures((prev) => ({
              ...prev,
              [payload.account_id]: {
                kind: classified.kind,
                retryAfterSecs: payload.retry_after_secs ?? classified.retryAfterSecs,
                retryAtMs,
                message: classified.message || null,
                reconnectRequired: classified.kind === "auth_dead_token",
              },
            }));
          } else {
            setSyncFailures((prev) => {
              if (!(payload.account_id in prev)) return prev;
              const copy = { ...prev };
              delete copy[payload.account_id];
              return copy;
            });
            if (!manualSync.current) {
              void refreshInboxData();
              void Promise.resolve(hearthApi.listUnresolvedOps?.())
                .then((ops) => {
                  if (active && Array.isArray(ops)) setUnresolvedOps(ops);
                })
                .catch(() => {});
            }
            if (payload.account_id) {
              void draftSyncManager.pullAccount(payload.account_id, "sync_progress");
            }
          }
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.DRAFT_SYNC_STATE_CHANGED, (nextState) => {
        if (!active) return;
        draftSyncManager.setState(nextState);
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.DRAFT_SYNC_REQUESTED, (payload) => {
        if (!active) return;
        if (payload.account_id) {
          void draftSyncManager.pullAccount(payload.account_id, "draft_sync_requested");
        } else {
          void draftSyncManager.pullAllEnabledAccounts("draft_sync_requested");
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.OP_STATUS, (payload) => {
        if (!active) return;
        const nowIso = new Date().toISOString();
        if (payload.status === "succeeded" || payload.status === "undone") {
          setUnresolvedOps((prev) => prev.filter((item) => item.op_id !== payload.op_id));
          if (payload.reverted && Boolean(payload.error || payload.error_kind)) {
            setSentNotice({ message: "Couldn't sync action — reverted to previous state" });
            void refreshInboxData();
          }
          return;
        }

        const resolvedErrorKind =
          payload.error_kind && isSyncErrorKind(payload.error_kind)
            ? payload.error_kind
            : payload.error
              ? classifySyncError(payload.error).kind
              : null;

        if (payload.status === "failed" || resolvedErrorKind) {
          const computedAvailableAt =
            payload.retry_at ??
            (typeof payload.retry_after_secs === "number" && payload.retry_after_secs > 0
              ? new Date(Date.now() + Math.ceil(payload.retry_after_secs) * 1000).toISOString()
              : null);
          setUnresolvedOps((prev) => {
            const existing = prev.find((item) => item.op_id === payload.op_id);
            const nextItem: OpQueueItem = {
              op_id: payload.op_id,
              account_id: payload.account_id,
              thread_id: payload.thread_id,
              kind: payload.kind ?? existing?.kind ?? "archive",
              status: payload.status,
              attempts: (existing?.attempts ?? 0) + 1,
              error: payload.error ?? existing?.error ?? null,
              error_kind: resolvedErrorKind ?? existing?.error_kind ?? null,
              retry_after_secs: payload.retry_after_secs ?? existing?.retry_after_secs ?? null,
              available_at: computedAvailableAt ?? existing?.available_at ?? nowIso,
              updated_at: nowIso,
            };
            return [nextItem, ...prev.filter((item) => item.op_id !== payload.op_id)];
          });
          if (resolvedErrorKind === "auth_dead_token") {
            setSyncFailures((prev) => ({
              ...prev,
              [payload.account_id]: {
                kind: "auth_dead_token",
                message: payload.error ?? null,
                reconnectRequired: true,
              },
            }));
          }
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.CONFIG_UPDATED, (payload) => {
        if (!active) return;
        setConfig(payload.config);
        setConfigReady(true);
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.NETWORK_LOGGED, (payload) => {
        if (!active) return;
        setNetworkEntries((prev) => mergeNetworkLogEntry(prev, payload.entry));
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.PROVIDER_HEALTH, (payload) => {
        if (!active) return;
        const { health } = payload;
        if (health.status === "unavailable" || health.status === "degraded") {
          setClassifyError(
            health.message
              ? `${health.provider_id}: ${health.message}`
              : `${health.provider_id} is ${health.status}`,
          );
        } else if (health.status === "healthy") {
          setClassifyError(null);
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED, (payload) => {
        if (!active) return;
        setSyncFailures((prev) => {
          const next = { ...prev };
          if (payload.reconnect_required) {
            next[payload.account_id] = {
              kind: "auth_dead_token",
              message: payload.reason ?? null,
              provider: payload.provider,
              reconnectRequired: true,
            };
          } else {
            delete next[payload.account_id];
          }
          return next;
        });
        if (!payload.reconnect_required) {
          setReconnectingAccountId((curr) => (curr === payload.account_id ? null : curr));
          void Promise.resolve(hearthApi.listUnresolvedOps?.())
            .then((ops) => {
              if (active && Array.isArray(ops)) setUnresolvedOps(ops);
            })
            .catch(() => {});
        }
        void refreshInboxData();
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD, (payload) => {
        if (!active || !payload.thread_id) return;
        setView("inbox");
        setOpenThreadRequest({
          threadId: payload.thread_id,
          accountId: payload.account_id ?? null,
          seq: ++notificationOpenSeq.current,
        });
        void refreshInboxData();
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.NOTIFICATION_OPEN_SCHEDULED, (payload) => {
        if (!active || !payload.queue_id) return;
        setView("inbox");
        setOpenScheduledRequest({
          queueId: payload.queue_id,
          accountId: payload.account_id ?? null,
          seq: ++notificationOpenSeq.current,
        });
        void refreshScheduledSends();
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, (payload) => {
        if (!active) return;
        // AC 71 & AC 72: Scheduled sends are strictly isolated from undo-send toasts
        // and are NEVER auto-evicted back to Drafts on failure.
        if (payload.scheduled) {
          void refreshScheduledSends();
          if (
            payload.reason === "queued" &&
            payload.queue_id &&
            payload.send_at
          ) {
            showScheduledToastRef.current(payload.queue_id, payload.send_at);
          } else if (
            payload.queue_id &&
            (payload.reason === "sent" ||
              payload.reason === "send_succeeded" ||
              payload.reason === "sending" ||
              payload.reason === "failed" ||
              payload.reason === "missed")
          ) {
            setScheduleToast((curr) =>
              curr?.kind === "scheduled" && curr.queueId === payload.queue_id
                ? null
                : curr,
            );
          }
          if (
            payload.reason === "sent" ||
            payload.reason === "send_succeeded" ||
            activeFolderRef.current.folder === "sent"
          ) {
            void loadSentThreads(
              activeFolderRef.current.folder === "sent"
                ? activeFolderRef.current.accountId
                : ALL_ACCOUNT_ID,
            ).catch(() => {});
          }
          return;
        }
        void refreshOutbox();
        if (payload.reason === "queued" && payload.queue_id) {
          const delaySecs =
            typeof payload.delay_seconds === "number" && payload.delay_seconds > 0
              ? payload.delay_seconds
              : resolveSendingDelaySeconds(configRef.current);
          if (delaySecs > 0) {
            showSendDelayToast(payload.queue_id, delaySecs, payload.send_at);
          }
        } else if (payload.queue_id) {
          setSendDelayToast((curr) =>
            curr?.queueId === payload.queue_id ? null : curr,
          );
        }
        if (
          payload.reason === "failed" &&
          payload.queue_id &&
          (payload.error_code === "size_limit" ||
            payload.error_code === "blocked_type") &&
          !handledProviderRejectIdsRef.current.has(payload.queue_id)
        ) {
          // AC 54: Provider rejected for size/type — return message to Drafts with attachments & reason.
          handledProviderRejectIdsRef.current.add(payload.queue_id);
          const qid = payload.queue_id;
          const providerReason =
            payload.error?.trim() ||
            (payload.error_code === "size_limit"
              ? "The mail provider rejected this message because it exceeded the size limit."
              : "The mail provider rejected an attachment due to its file type.");
          void hearthApi
            .editQueuedSend(qid)
            .then(async (undone) => {
              const reason = undone.last_error?.trim() || providerReason;
              await restoreQueuedSendToLocalDraft(undone, {
                demo: false,
                sendFailureNotice: reason,
              });
              if (!active) return;
              setDraftStoreRevision((rev) => rev + 1);
              void refreshOutbox();
              setSentNotice({
                message: `Message returned to Drafts: ${reason}`,
              });
            })
            .catch(() => {
              handledProviderRejectIdsRef.current.delete(qid);
            });
        }
        if (
          payload.reason === "sent" ||
          payload.reason === "send_succeeded" ||
          activeFolderRef.current.folder === "sent"
        ) {
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_QUEUED, (payload) => {
        if (!active) return;
        setQuitInFlightPrompt(null);
        setQuitError(null);
        setQuitSubmitting(false);
        setQuitPrompt({
          queuedCount: Math.max(1, payload.queued_count ?? 1),
          mode: "quit",
        });
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT, (payload) => {
        if (!active) return;
        setQuitPrompt(null);
        setQuitError(null);
        setQuitSubmitting(false);
        setQuitInFlightPrompt({
          inFlightCount: Math.max(1, payload.in_flight_count ?? 1),
          message: typeof payload.message === "string" ? payload.message : "",
        });
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.OAUTH_COMPLETE, (payload) => {
        if (!active) return;
        setReconnectingAccountId(null);
        if (payload.status !== "connected" || !payload.account) {
          if (payload.status === "failed" && payload.error) {
            setSentNotice({ message: `Reconnect failed: ${payload.error}` });
          }
          return;
        }
        const accountId = payload.account.id;
        setDemoInbox(false);
        setSyncFailures((prev) => {
          if (!(accountId in prev)) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        void refreshInboxData()
          .then(() => hearthApi.triggerSync(accountId))
          .then(() => {
            setSyncFailures((prev) => {
              if (!(accountId in prev)) return prev;
              const next = { ...prev };
              delete next[accountId];
              return next;
            });
            return refreshInboxData();
          })
          .catch((err) => {
            const classified = classifySyncError(err);
            setSyncFailures((prev) => ({
              ...prev,
              [accountId]: {
                kind: classified.kind,
                retryAfterSecs: classified.retryAfterSecs,
                retryAtMs: computeRetryAtMs(null, classified.retryAfterSecs),
                message: classified.message || null,
                reconnectRequired: classified.kind === "auth_dead_token",
              },
            }));
            const next = { ...syncProgressRef.current };
            delete next[accountId];
            syncProgressRef.current = next;
            setSyncProgress(next);
            if (!manualSync.current) setIsSyncing(Object.keys(next).length > 0);
          });
      }),
    );

    register(
      getCurrentWindow().listen<ZoomAction>(HEARTH_EVENTS.ZOOM, ({ payload: action }) => {
        if (!active) return;
        applyZoomAction(action, "menu");
      }),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [tauri, refreshInboxData, reloadLiveAppData, loadSentThreads, refreshOutbox, refreshScheduledSends, showSendDelayToast, applyZoomAction]);

  const checkForUpdatesNow = updater.checkNow;
  const openWhatsNewForVersion = whatsNew.openForVersion;
  const knownInstalledVersionRef = useRef<string | null>(null);
  knownInstalledVersionRef.current =
    effectiveUpdateStatus?.current_version || whatsNew.installedVersion || null;
  const openInstalledReleaseNotes = useCallback(() => {
    const knownVersion = knownInstalledVersionRef.current;
    if (knownVersion) {
      openWhatsNewForVersion(knownVersion);
      return;
    }
    if (!tauri) {
      openSettings("updates");
      return;
    }
    void hearthApi
      .getWhatsNewState()
      .then((state) => {
        if (state.current_version) {
          openWhatsNewForVersion(state.current_version);
        } else {
          openSettings("updates");
        }
      })
      .catch(() => {
        openSettings("updates");
      });
  }, [openWhatsNewForVersion, tauri, openSettings]);
  useEffect(() => {
    if (!tauri) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void getCurrentWindow()
      .listen<MenuAction>(HEARTH_EVENTS.MENU, ({ payload: action }) => {
        if (!active) return;
        if (action === "settings") {
          const now = Date.now();
          const lastFallbackAt = lastSettingsFallbackAtRef.current;
          if (lastFallbackAt !== null && now - lastFallbackAt < SETTINGS_SHORTCUT_DEDUPE_MS) {
            lastSettingsFallbackAtRef.current = null;
            return;
          }
          lastSettingsMenuEventAtRef.current = now;
          openSettings("accounts");
        } else if (action === "check_updates") {
          setAboutOpen(false);
          openSettings("updates");
          void checkForUpdatesNow();
        } else if (action === "release_notes") {
          setAboutOpen(false);
          openInstalledReleaseNotes();
        } else if (action === "about") {
          setAboutOpen(true);
        }
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [tauri, openSettings, checkForUpdatesNow, openInstalledReleaseNotes]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    delete document.documentElement.dataset.palette;
    // Cache the authoritative config for the next startup, before React loads.
    if (configReady) {
      try {
        localStorage.setItem("hearth.appearance", JSON.stringify({ theme: config.layout.theme }));
      } catch {
        // Appearance still works when storage is unavailable.
      }
    }
  }, [theme, config.layout.theme, configReady]);

  useWindowMetrics(tauri, zoomFactor);
  useWindowsMenuBar(tauri);

  // Persist and apply zoom factor via Tauri WebviewWindow.set_zoom or CSS zoom fallback
  useEffect(() => {
    if (typeof window === "undefined") return;
    writeStoredZoomFactor(zoomFactor);
    if (tauri) {
      void hearthApi.setZoom(zoomFactor).catch(() => {});
    } else if (typeof document !== "undefined") {
      const style = document.documentElement.style as CSSStyleDeclaration & {
        zoom?: string;
      };
      style.zoom = zoomFactor === 1 ? "" : String(zoomFactor);
    }
  }, [tauri, zoomFactor]);

  const handleSyncNow = useCallback(
    async (accountId: string) => {
      if (showDemoData) return;

      const targets = accountId && accountId !== ALL_ACCOUNT_ID
        ? [accountId] : accounts.map((a) => a.id);
      if (targets.length === 0) {
        await refreshInboxData();
        return;
      }
      if (manualSync.current) return;
      manualSync.current = true;
      setIsSyncing(true);
      try {
        const results = await Promise.allSettled(targets.map((id) => hearthApi.triggerSync(id)));
        setSyncFailures((prev) => {
          const next = { ...prev };
          results.forEach((result, index) => {
            const targetId = targets[index];
            if (result.status === "rejected") {
              const classified = classifySyncError(result.reason);
              next[targetId] = {
                kind: classified.kind,
                retryAfterSecs: classified.retryAfterSecs,
                retryAtMs: computeRetryAtMs(null, classified.retryAfterSecs),
                message: classified.message || null,
                reconnectRequired: classified.kind === "auth_dead_token",
              };
            } else {
              delete next[targetId];
            }
          });
          return next;
        });
        const successes = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
        const latest = successes.map((result) => result.synced_at).sort().pop();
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

  // Global Cmd+, opens Settings, Cmd+R triggers sync, and zoom chords step zoom.
  // Inside Tauri, the native menu still advertises CmdOrCtrl+, (emitting hearth://menu), and on
  // macOS advertises CmdOrCtrl+= / - / 0 (emitting hearth://zoom). Capture-phase keydown listeners
  // handle zoom chords directly in the webview (required on Windows where WebView2 owns focus and
  // Win32 menu accelerators are not bound for zoom) and dedupe bidirectionally against native menu
  // events so one keypress acts once. Top-row Ctrl+0..9 stay bound to account switching.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (tauri && !e.isComposing && (e.metaKey || e.ctrlKey) && !e.altKey && e.key === ",") {
        e.preventDefault();
        if (e.repeat) return;
        const now = Date.now();
        const lastMenuAt = lastSettingsMenuEventAtRef.current;
        if (lastMenuAt !== null && now - lastMenuAt < SETTINGS_SHORTCUT_DEDUPE_MS) {
          lastSettingsMenuEventAtRef.current = null;
          return;
        }
        lastSettingsFallbackAtRef.current = now;
        openSettings("accounts");
        return;
      }
      const zoomAction = resolveZoomShortcut(e);
      if (zoomAction) {
        e.preventDefault();
        applyZoomAction(zoomAction, "keydown");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const win = isWindows();
      // On Windows, top-row Ctrl+0..9 are reserved for account switching and must never trigger
      // WebView2's built-in zoom reset (Ctrl+0) even when focus is outside the inbox.
      if (isWindowsTopRowAccountDigit(e)) {
        e.preventDefault();
        return;
      }
      if (!tauri && !e.isComposing && (e.metaKey || e.ctrlKey) && !e.altKey && e.key === ",") {
        e.preventDefault();
        if (e.repeat) return;
        openSettings("accounts");
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      } else if (win && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === "F5") {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [tauri, handleSyncNow, openSettings, applyZoomAction]);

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
      if (providerId === "off" || providerId === "local-rules" || providerId === "rules") {
        return offlinePrivacyBadge();
      }
      const profile = config.classifier.profiles[providerId];
      return profile ? getClassifierProfilePrivacyBadge(profile) : null;
    },
    [config.classifier.profiles],
  );

  const handleSaveConfig = useCallback(
    async (next: AppConfig): Promise<AppConfig> => {
      if (tauri) {
        const saved = await hearthApi.saveConfig(next);
        setConfig(saved);
        return saved;
      }
      try {
        localStorage.setItem("hearth.appearance", JSON.stringify({ theme: next.layout.theme }));
      } catch {
        // Keep the demo usable when browser storage is disabled.
      }
      setConfig(next);
      return next;
    },
    [tauri],
  );

  const darkEmailMode = resolveDarkEmailMode(config);
  const darkEmailDimImages = resolveDarkEmailDimImages(config);
  const darkEmailSenderPrefs = useMemo(
    () => resolveDarkEmailSenderPrefs(config),
    [config.layout.dark_email_sender_prefs],
  );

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

  const handleRerunSetup = useCallback(async (): Promise<"opened" | "accounts"> => {
    if (!configReady) throw new Error("Configuration is not available. Try again after it loads.");
    // An account may have been added or removed since Settings opened. Never open the
    // wizard unless the current account list is known to be empty.
    const currentAccounts = tauri ? await hearthApi.listAccounts() : accounts;
    if (tauri) setAccounts(currentAccounts);
    await handleSaveConfig({ ...config, onboarding: { ...config.onboarding, completed: false } });
    if (currentAccounts.length > 0) return "accounts";
    setView("onboarding");
    return "opened";
  }, [accounts, config, configReady, handleSaveConfig, tauri]);

  const handleTestClassifierConnection = useCallback(
    async (profileId: string): Promise<ClassifierConnectionTestResult> => {
      if (!tauri) {
        return {
          profileId,
          health: {
            provider_id: profileId,
            status: "healthy",
            latency_ms: 12,
            message: `Demo profile '${profileId}' ready`,
            checked_at: new Date().toISOString(),
          },
        };
      }
      const health = await hearthApi.checkClassifierHealth(profileId);
      return {
        profileId,
        health,
      };
    },
    [tauri],
  );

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
    (req: SendMessageRequest, idempotencyKey?: string): Promise<SendResult> => {
      if (!showDemoData) {
        return hearthApi.sendMessage(req, idempotencyKey);
      }
      return browserFallbackSendMessage(req);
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

  const shownAccounts = demoInbox ? BROWSER_DEMO_ACCOUNTS : accounts;
  const shownAccountIdsKey = useMemo(
    () => shownAccounts.map((account) => account.id).filter(Boolean).join("\u0000"),
    [shownAccounts],
  );
  const refreshLocalDrafts = useCallback(async () => {
    const accountIds = shownAccountIdsKey ? shownAccountIdsKey.split("\u0000") : [];
    if (accountIds.length === 0) {
      setLocalDrafts([]);
      return;
    }
    try {
      const entries = await listAllLocalDrafts(accountIds, { demo: showDemoData });
      setLocalDrafts(entries);
    } catch {
      // Keep last known local drafts if IndexedDB is transiently unavailable.
    }
  }, [shownAccountIdsKey, showDemoData]);

  useEffect(() => {
    void refreshLocalDrafts();
    return subscribeLocalDraftsChanged(() => {
      void refreshLocalDrafts();
    });
  }, [refreshLocalDrafts, draftStoreRevision]);

  // AC 49: Run launch orphan sweep on SQLite draft_attachments once IndexedDB drafts are known.
  useEffect(() => {
    if (!tauri || showDemoData || orphanSweepRanRef.current) return;
    if (typeof hearthApi.sweepOrphanDraftAttachments !== "function") return;
    orphanSweepRanRef.current = true;
    void listAllLiveDraftIds()
      .then((liveDraftIds) =>
        hearthApi.sweepOrphanDraftAttachments(liveDraftIds, 60),
      )
      .catch(() => {});
  }, [tauri, showDemoData]);

  const composeOpenRef = useRef(false);
  composeOpenRef.current = composeOpen;
  const { pendingMailtoCount } = useMailtoHandler({
    enabled: tauri,
    ready: configReady && startupOnboardingChecked,
    view,
    demoMode: showDemoData,
    realAccounts: accounts,
    shownAccounts,
    getSelectedSidebarAccountId: () => activeFolderRef.current.accountId,
    allAccountId: ALL_ACCOUNT_ID,
    isComposeOpen: () => composeOpenRef.current,
    onEnsureInboxVisible: () => setView("inbox"),
    onOpenMainCompose: ({ accountId, draftId, prefill }) => {
      setComposePrefill(prefill);
      setComposeDraftId(draftId);
      setComposeMountSeq((seq) => seq + 1);
      setComposeAccountId(accountId);
      setComposeOpen(true);
    },
  });
  const shownAccountTabSources = showDemoData
    ? BROWSER_DEMO_ACCOUNT_TAB_SOURCES
    : accountTabSources;
  const shownCategories = demoInbox ? BROWSER_DEMO_CATEGORIES : categories;
  const shownThreads = demoInbox ? demoThreads : threads;
  const shownSenderRules = demoInbox ? demoSenderRules : senderRules;
  const shownBundlePrefs = demoInbox ? demoBundlePrefs : senderBundlePrefs;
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
    [showDemoData, refreshLocalDrafts, refreshScheduledSends, loadSpamThreads, loadSnoozedThreads, loadSentThreads, refreshOutbox],
  );

  const handleUnsubscribeThread = useCallback(
    async (
      thread: Thread,
      info: import("./contracts").UnsubscribeInfo,
    ): Promise<import("./contracts").UnsubscribeResult> => {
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
    ): Promise<import("./contracts").ThreadSummaryResponse> => {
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
    (thread: Thread, suggestion: import("./contracts").QuickReplySuggestion) => {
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

  const handleResumeLocalDraft = useCallback(
    async (entry: LocalDraftListEntry) => {
      if (entry.kind === "compose") {
        const stored = await readLocalDraft<ComposeLocalDraft>(entry.id, {
          timeoutMs: 800,
        }).catch(() => undefined);
        const subject =
          stored?.subject ?? (entry.subject === "(No subject)" ? "" : entry.subject);
        setComposePrefill({
          to: stored?.toRaw ?? entry.toRaw,
          cc: stored?.ccRaw ?? entry.ccRaw,
          bcc: stored?.bccRaw ?? entry.bccRaw,
          subject,
          body: stored?.bodyText ?? entry.bodyText,
          bodyHtml: stored?.bodyHtml ?? entry.bodyHtml,
          quotedForward:
            stored?.quotedForwardHeader && stored?.quotedForwardHtml
              ? {
                  headerText: stored.quotedForwardHeader,
                  bodyHtml: stored.quotedForwardHtml,
                }
              : null,
          notice: stored?.mailtoNotice ?? stored?.sendFailureNotice ?? entry.sendFailureNotice,
          attachments: stored?.attachments ?? entry.attachments,
        });
        setComposeDraftId(entry.id);
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(entry.accountId);
        setComposeOpen(true);
        return;
      }

      const stored = await readLocalDraft<ReplyLocalDraft>(entry.id, {
        timeoutMs: 800,
      }).catch(() => undefined);
      const targetThread = entry.threadId
        ? combinedShownThreads.find((t) => t.id === entry.threadId) ?? null
        : null;
      if (targetThread) {
        const replyDraftKey = JSON.stringify([
          showDemoData,
          targetThread.account_id,
          targetThread.id,
        ]);
        collapsedReplies.current.delete(replyDraftKey);
        if (entry.pendingAiReply) {
          setPendingAiReplyDraft({
            threadId: targetThread.id,
            accountId: targetThread.account_id,
            body: stored?.body ?? entry.bodyText,
            aiLabel: entry.aiLabel,
          });
        } else {
          setPendingAiReplyDraft(null);
        }
        setOpenThreadRequest({
          threadId: targetThread.id,
          accountId: targetThread.account_id,
          seq: ++notificationOpenSeq.current,
        });
        const mode = stored?.mode ?? entry.replyMode ?? "reply";
        setReplyTarget({
          thread: targetThread,
          mode,
          restoredDraft: {
            body: stored?.body ?? entry.bodyText,
            bodyHtml: stored?.bodyHtml ?? entry.bodyHtml,
            quotedForwardHeader: stored?.quotedForwardHeader,
            quotedForwardHtml: stored?.quotedForwardHtml,
            to: stored?.to ?? entry.toRaw,
            cc: stored?.cc ?? entry.ccRaw,
            bcc: stored?.bcc ?? entry.bccRaw,
            mode,
            accountId: entry.accountId,
            messageId: stored?.messageId,
            attachments: stored?.attachments ?? entry.attachments,
            sendFailureNotice: stored?.sendFailureNotice ?? entry.sendFailureNotice,
          },
        });
        return;
      }

      // Fallback when the referenced thread is not currently in memory.
      setComposePrefill({
        to: stored?.to ?? entry.toRaw,
        cc: stored?.cc ?? entry.ccRaw,
        bcc: stored?.bcc ?? entry.bccRaw,
        subject: stored?.subject ?? (entry.subject === "(No subject)" ? "" : entry.subject),
        body: stored?.body ?? entry.bodyText,
        bodyHtml: stored?.bodyHtml ?? entry.bodyHtml,
      });
      setComposeDraftId(
        showDemoData ? localDraftId(true, entry.accountId) : newComposeId(entry.accountId),
      );
      setComposeMountSeq((seq) => seq + 1);
      setComposeAccountId(entry.accountId);
      setComposeOpen(true);
    },
    [combinedShownThreads, showDemoData],
  );

  const flushPreviousPendingRelease = useCallback(
    (nextDraftId: string) => {
      const prev = pendingDraftReleaseRef.current;
      if (prev && prev.draftId !== nextDraftId) {
        pendingDraftReleaseRef.current = null;
        releaseDraftAttachmentsSafe(prev.accountId, prev.draftId);
      }
    },
    [releaseDraftAttachmentsSafe],
  );

  const handleDeleteLocalDraft = useCallback(
    async (entry: LocalDraftListEntry) => {
      const snapshot = await softDeleteLocalDraft(entry.id);
      if (!snapshot) return;
      if (entry.gmailDraftId) {
        void draftSyncManager.deleteRemoteDraft(entry.accountId, entry.gmailDraftId);
      }
      flushPreviousPendingRelease(entry.id);
      const pendingRelease = entry.accountId
        ? { accountId: entry.accountId, draftId: entry.id }
        : null;
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setDraftUndoToast({
        id: `${entry.id}:${Date.now()}`,
        message: "Draft deleted",
        snapshot,
        pendingRelease,
      });
    },
    [refreshLocalDrafts, flushPreviousPendingRelease],
  );

  const handleDraftDiscarded = useCallback(
    (snapshot: DeletedDraftSnapshot) => {
      flushPreviousPendingRelease(snapshot.id);
      const acctId = extractDraftAccountId(snapshot);
      const pendingRelease = acctId
        ? { accountId: acctId, draftId: snapshot.id }
        : null;
      pendingDraftReleaseRef.current = pendingRelease;
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setDraftUndoToast({
        id: `${snapshot.id}:${Date.now()}`,
        message: "Draft discarded",
        snapshot,
        pendingRelease,
      });
    },
    [refreshLocalDrafts, flushPreviousPendingRelease],
  );

  const handleUndoDraftToast = useCallback(async () => {
    const current = draftUndoToast;
    if (!current) return;
    // Cancel pending SQLite attachment cleanup so restored draft retains all bytes (AC 48).
    pendingDraftReleaseRef.current = null;
    setDraftUndoToast(null);
    const shouldResyncToGmail = Boolean(
      current.fromGmailDelete || current.snapshot.value.gmailDraftId,
    );
    if (shouldResyncToGmail) {
      await draftSyncManager.restoreDeletedDraftAndSync(current.snapshot);
    } else {
      await restoreDeletedLocalDraft(current.snapshot);
      draftSyncManager.schedulePush(current.snapshot.id, "restore");
    }
    setDraftStoreRevision((rev) => rev + 1);
    void refreshLocalDrafts();
  }, [draftUndoToast, refreshLocalDrafts]);

  const handleResolveDraftConflict = useCallback(
    async (entry: LocalDraftListEntry, choice: DraftConflictChoice) => {
      if (entry.gmailConflict) {
        await draftSyncManager.resolveGmailDraftConflict(entry.id, choice);
        setDraftStoreRevision((rev) => rev + 1);
        await refreshLocalDrafts();
        setSentNotice({
          message:
            choice === "keep_both"
              ? "Kept both versions as separate drafts"
              : "Draft conflict resolved",
        });
        return;
      }
      const resolved = await resolveDraftConflict(entry.id, choice);
      if (choice === "keep_both" && resolved.copyId && entry.hasAttachments) {
        const cloned =
          tauri && typeof hearthApi.cloneDraftAttachments === "function"
            ? await hearthApi
                .cloneDraftAttachments(entry.accountId, entry.id, resolved.copyId)
                .catch(() => [])
            : await browserFallbackDraftAttachmentApi
                .cloneDraftAttachments(entry.accountId, entry.id, resolved.copyId)
                .catch(() => []);
        if (cloned.length > 0) {
          await remapClonedDraftAttachments(
            resolved.copyId,
            entry.attachments ?? [],
            cloned,
          ).catch(() => {});
        }
      }
      setDraftStoreRevision((rev) => rev + 1);
      await refreshLocalDrafts();
      setSentNotice({
        message:
          choice === "keep_both"
            ? "Kept both versions as separate drafts"
            : "Draft conflict resolved",
      });
    },
    [refreshLocalDrafts, tauri],
  );

  const reopenRestoredQueuedDraft = useCallback(
    (
      undone: { kind: string; account_id: string },
      restored: RestoredQueuedDraft,
    ) => {
      const targetThread =
        (undone.kind === "reply" || undone.kind === "forward") && restored.threadId
          ? combinedShownThreads.find((t) => t.id === restored.threadId) ?? null
          : null;
      if (targetThread) {
        const replyDraftKey = JSON.stringify([
          showDemoData,
          targetThread.account_id,
          targetThread.id,
        ]);
        collapsedReplies.current.delete(replyDraftKey);
        setOpenThreadRequest({
          threadId: targetThread.id,
          accountId: targetThread.account_id,
          seq: ++notificationOpenSeq.current,
        });
        setReplyTarget({
          thread: targetThread,
          mode: restored.mode,
          restoredDraft: restored.replyDraft,
        });
      } else {
        setComposePrefill({
          to: restored.composeDraft.toRaw,
          cc: restored.composeDraft.ccRaw,
          bcc: restored.composeDraft.bccRaw,
          subject: restored.composeDraft.subject,
          body: restored.composeDraft.bodyText,
          bodyHtml: restored.composeDraft.bodyHtml,
          quotedForward:
            restored.composeDraft.quotedForwardHeader &&
            restored.composeDraft.quotedForwardHtml
              ? {
                  headerText: restored.composeDraft.quotedForwardHeader,
                  bodyHtml: restored.composeDraft.quotedForwardHtml,
                }
              : null,
          notice: restored.composeDraft.sendFailureNotice,
          attachments: restored.composeDraft.attachments,
        });
        setComposeDraftId(restored.draftId);
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(undone.account_id);
        setComposeOpen(true);
      }
    },
    [combinedShownThreads, showDemoData],
  );

  const setOutboxItemBusy = useCallback((id: string, busy: boolean) => {
    setBusyOutboxIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const setScheduledItemBusy = useCallback((id: string, busy: boolean) => {
    setBusyScheduledIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const handleDemoQueueSend = useCallback(
    async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      if (req.scheduled || req.send_at) {
        const result = await demoQueueScheduledSend(req);
        void refreshScheduledSends();
        return result;
      }
      const delaySeconds = resolveSendingDelaySeconds(configRef.current);
      const idempotencyKey =
        req.idempotency_key?.trim() ||
        `demo-idem-${Date.now()}-${++demoQueueSeqRef.current}`;
      if (delaySeconds <= 0) {
        const sendResult = await browserFallbackSendMessage({
          account_id: req.account_id,
          to: req.to,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          body_text: req.body_text,
          body_html: req.body_html ?? null,
          in_reply_to_message_id: req.in_reply_to_message_id ?? null,
          thread_id: req.thread_id ?? null,
          user_confirmed_send: true,
        });
        return {
          id: null,
          idempotency_key: idempotencyKey,
          status: "sent",
          delay_seconds: 0,
          send_at: null,
          send_result: sendResult,
        };
      }
      const queueId = `demo-queue-${Date.now()}-${++demoQueueSeqRef.current}`;
      const nowIso = new Date().toISOString();
      const sendAtIso = new Date(Date.now() + delaySeconds * 1000).toISOString();
      const storedReq: QueuedSendRequest = {
        ...req,
        idempotency_key: idempotencyKey,
      };
      const resolvedKind = storedReq.kind ?? (storedReq.thread_id ? "reply" : "new");
      const outboxRow: OutboxItem = {
        id: queueId,
        idempotency_key: idempotencyKey,
        account_id: storedReq.account_id,
        draft_id: storedReq.draft_id ?? null,
        kind: resolvedKind,
        to: storedReq.to,
        cc: storedReq.cc,
        bcc: storedReq.bcc,
        subject: storedReq.subject,
        thread_id: storedReq.thread_id ?? null,
        status: "queued",
        status_detail: null,
        send_at: sendAtIso,
        attempts: 0,
        last_error: null,
        created_at: nowIso,
        updated_at: nowIso,
      };
      const timer = window.setTimeout(() => {
        const entry = demoQueuedSendsRef.current.get(queueId);
        if (!entry) return;
        demoQueuedSendsRef.current.delete(queueId);
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        void browserFallbackSendMessage({
          account_id: entry.req.account_id,
          to: entry.req.to,
          cc: entry.req.cc,
          bcc: entry.req.bcc,
          subject: entry.req.subject,
          body_text: entry.req.body_text,
          body_html: entry.req.body_html ?? null,
          in_reply_to_message_id: entry.req.in_reply_to_message_id ?? null,
          thread_id: entry.req.thread_id ?? null,
          user_confirmed_send: true,
        });
        setSentNotice({ message: "Demo only · No email sent" });
      }, delaySeconds * 1000);
      demoQueuedSendsRef.current.set(queueId, { req: storedReq, timer });
      setOutboxItems((prev) => [...prev.filter((row) => row.id !== queueId), outboxRow]);
      return {
        id: queueId,
        idempotency_key: idempotencyKey,
        status: "queued",
        delay_seconds: delaySeconds,
        send_at: sendAtIso,
        send_result: null,
        scheduled: false,
      };
    },
    [refreshScheduledSends],
  );

  const handleUndoQueuedById = useCallback(
    async (
      queueId: string,
      previousIdempotencyKey?: string | null,
      options?: { reopenComposer?: boolean },
    ) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(queueId);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(queueId);
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        if (stored) {
          const demoAttachments = stored.req.draft_id
            ? await browserFallbackDraftAttachmentApi
                .listDraftAttachments(stored.req.account_id, stored.req.draft_id)
                .catch(() => [])
            : [];
          const undone: UndoQueuedSendResult = {
            id: queueId,
            account_id: stored.req.account_id,
            draft_id: stored.req.draft_id ?? null,
            kind: stored.req.kind ?? (stored.req.thread_id ? "reply" : "new"),
            request: {
              account_id: stored.req.account_id,
              to: stored.req.to,
              cc: stored.req.cc,
              bcc: stored.req.bcc,
              subject: stored.req.subject,
              body_text: stored.req.body_text,
              body_html: stored.req.body_html ?? null,
              in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
              thread_id: stored.req.thread_id ?? null,
              attachment_ids: stored.req.attachment_ids,
              user_confirmed_send: true,
            },
            attachments: demoAttachments,
          };
          const restored = await restoreQueuedSendToLocalDraft(undone, {
            demo: true,
            previousIdempotencyKey: previousIdempotencyKey ?? stored.req.idempotency_key,
          });
          setDraftStoreRevision((rev) => rev + 1);
          void refreshLocalDrafts();
          if (options?.reopenComposer) {
            reopenRestoredQueuedDraft(undone, restored);
            showSendUndoneNotice();
          } else {
            setSentNotice({ message: "Moved back to drafts" });
          }
          return;
        }
        setSentNotice({ message: "Moved back to drafts" });
        return;
      }
      setOutboxItemBusy(queueId, true);
      setSendDelayToast((curr) =>
        curr?.queueId === queueId ? { ...curr, undoing: true } : curr,
      );
      try {
        const undone = await hearthApi.undoQueuedSend(queueId);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey,
        });
        setDraftStoreRevision((rev) => rev + 1);
        setOutboxItems((prev) => prev.filter((row) => row.id !== queueId));
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        if (options?.reopenComposer) {
          reopenRestoredQueuedDraft(undone, restored);
          showSendUndoneNotice();
        } else {
          setSentNotice({ message: "Moved back to drafts" });
        }
      } catch (err) {
        setSendDelayToast((curr) => (curr?.queueId === queueId ? null : curr));
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(queueId, false);
        void refreshOutbox();
      }
    },
    [
      showDemoData,
      setOutboxItemBusy,
      refreshOutbox,
      refreshLocalDrafts,
      reopenRestoredQueuedDraft,
      showSendUndoneNotice,
    ],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!sendDelayToast && !draftUndoToast) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "z") return;
      const isPlainZ = !event.metaKey && !event.ctrlKey;
      const isModZ = (event.metaKey || event.ctrlKey) && !(event.metaKey && event.ctrlKey);
      if (!isPlainZ && !isModZ) return;
      if (
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement) ||
        isModalOrPopoverTarget(event.target) ||
        isModalOrPopoverTarget(document.activeElement)
      ) {
        return;
      }
      if (sendDelayToast && !sendDelayToast.undoing) {
        event.preventDefault();
        event.stopPropagation();
        void handleUndoQueuedById(sendDelayToast.queueId, undefined, {
          reopenComposer: true,
        });
        return;
      }
      if (draftUndoToast && isPlainZ) {
        event.preventDefault();
        event.stopPropagation();
        void handleUndoDraftToast();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [sendDelayToast, draftUndoToast, handleUndoQueuedById, handleUndoDraftToast]);

  const handleUndoOutboxItem = useCallback(
    async (item: OutboxItem) => {
      await handleUndoQueuedById(item.id, item.idempotency_key);
    },
    [handleUndoQueuedById],
  );

  const handleEditOutboxItem = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(item.id);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(item.id);
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        if (stored) {
          const undone: UndoQueuedSendResult = {
            id: item.id,
            account_id: stored.req.account_id,
            draft_id: stored.req.draft_id ?? null,
            kind: stored.req.kind ?? (stored.req.thread_id ? "reply" : "new"),
            request: {
              account_id: stored.req.account_id,
              to: stored.req.to,
              cc: stored.req.cc,
              bcc: stored.req.bcc,
              subject: stored.req.subject,
              body_text: stored.req.body_text,
              body_html: stored.req.body_html ?? null,
              in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
              thread_id: stored.req.thread_id ?? null,
              user_confirmed_send: true,
            },
          };
          const restored = await restoreQueuedSendToLocalDraft(undone, {
            demo: true,
            previousIdempotencyKey: item.idempotency_key,
          });
          setDraftStoreRevision((rev) => rev + 1);
          void refreshLocalDrafts();
          reopenRestoredQueuedDraft(undone, restored);
          return;
        }
        setComposePrefill({
          to: formatEmailAddressList(item.to),
          cc: formatEmailAddressList(item.cc),
          bcc: formatEmailAddressList(item.bcc),
          subject: item.subject,
          body: "",
        });
        setComposeDraftId(localDraftId(true, item.account_id));
        setComposeMountSeq((seq) => seq + 1);
        setComposeAccountId(item.account_id);
        setComposeOpen(true);
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        const undone = await hearthApi.editQueuedSend(item.id);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey: item.idempotency_key,
        });
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        reopenRestoredQueuedDraft(undone, restored);
      } catch (err) {
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [showDemoData, setOutboxItemBusy, refreshOutbox, refreshLocalDrafts, reopenRestoredQueuedDraft],
  );

  const showScheduledToast = useCallback(
    (queueId: string, sendAt: string) => {
      if (lastScheduledToastQueueIdRef.current === queueId) {
        return;
      }
      lastScheduledToastQueueIdRef.current = queueId;
      const currentConfig = configRef.current;
      const firstTime = !resolveScheduledSendNoticeSeen(currentConfig);
      if (firstTime) {
        const nextConfig: AppConfig = {
          ...currentConfig,
          sending: {
            delay_seconds: resolveSendingDelaySeconds(currentConfig),
            background_send_helper_enabled:
              resolveBackgroundSendHelperEnabled(currentConfig),
            scheduled_send_notice_seen: true,
          },
        };
        setConfig(nextConfig);
        void handleSaveConfig(nextConfig).catch(() => {});
      }
      setScheduleToast({
        id: ++scheduleToastSeqRef.current,
        kind: "scheduled",
        queueId,
        sendAt,
        showFirstTimeNote: firstTime,
      });
    },
    [handleSaveConfig],
  );
  showScheduledToastRef.current = showScheduledToast;

  const handleQueuedSendComplete = useCallback(
    (result: QueueSendResult) => {
      if (result.scheduled) {
        if (result.status === "queued" && result.id && result.send_at) {
          showScheduledToast(result.id, result.send_at);
        }
        void refreshScheduledSends();
        return;
      }
      if (result.status === "queued" && result.id) {
        showSendDelayToast(
          result.id,
          result.delay_seconds > 0
            ? result.delay_seconds
            : resolveSendingDelaySeconds(configRef.current),
          result.send_at,
        );
      }
      void refreshOutbox();
    },
    [showScheduledToast, refreshScheduledSends, showSendDelayToast, refreshOutbox],
  );

  const handleRescheduleScheduled = useCallback(
    async (item: OutboxItem, newSendAtIso: string) => {
      setScheduledItemBusy(item.id, true);
      try {
        if (showDemoData) {
          await demoRescheduleQueuedSend(item.id, newSendAtIso);
        } else {
          await hearthApi.rescheduleQueuedSend(item.id, newSendAtIso);
        }
        await refreshScheduledSends();
        setSentNotice({
          message: `Rescheduled for ${formatScheduledTimeLabel(newSendAtIso)}`,
        });
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
      }
    },
    [showDemoData, setScheduledItemBusy, refreshScheduledSends],
  );

  const handleCancelScheduled = useCallback(
    async (item: OutboxItem, options?: { openEditor?: boolean }) => {
      setScheduledItemBusy(item.id, true);
      try {
        const undone = showDemoData
          ? await demoCancelScheduledSend(item.id)
          : await hearthApi.cancelScheduledSend(item.id);
        const restored = await restoreQueuedSendToLocalDraft(undone, {
          demo: showDemoData,
          previousIdempotencyKey: item.idempotency_key,
        });
        if (!showDemoData) {
          draftSyncManager.schedulePush(restored.draftId, "restore");
        }
        setDraftStoreRevision((rev) => rev + 1);
        void refreshLocalDrafts();
        setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
        if (options?.openEditor) {
          setScheduleToast((curr) => (curr?.queueId === item.id ? null : curr));
          reopenRestoredQueuedDraft(undone, restored);
        } else {
          setScheduleToast({
            id: ++scheduleToastSeqRef.current,
            kind: "schedule_canceled",
            queueId: item.id,
            sendAt: undone.send_at ?? item.send_at,
            restoredDraftId: restored.draftId,
          });
        }
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
        void refreshScheduledSends();
      }
    },
    [
      showDemoData,
      setScheduledItemBusy,
      refreshLocalDrafts,
      reopenRestoredQueuedDraft,
      refreshScheduledSends,
    ],
  );

  const handleUndoScheduleToast = useCallback(async () => {
    if (!scheduleToast || scheduleToast.kind !== "scheduled" || scheduleToast.undoing) {
      return;
    }
    const { queueId, id: toastId } = scheduleToast;
    setScheduleToast((curr) =>
      curr?.id === toastId ? { ...curr, undoing: true } : curr,
    );
    setScheduledItemBusy(queueId, true);
    try {
      const undone = showDemoData
        ? await demoCancelScheduledSend(queueId)
        : await hearthApi.cancelScheduledSend(queueId);
      const restored = await restoreQueuedSendToLocalDraft(undone, {
        demo: showDemoData,
      });
      if (!showDemoData) {
        draftSyncManager.schedulePush(restored.draftId, "restore");
      }
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      setScheduledSends((prev) => prev.filter((row) => row.id !== queueId));
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      reopenRestoredQueuedDraft(undone, restored);
    } catch (err) {
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      setSentNotice({
        message: isAlreadySendingError(err)
          ? "Already sending"
          : err instanceof Error
            ? err.message
            : String(err),
      });
    } finally {
      setScheduledItemBusy(queueId, false);
      void refreshScheduledSends();
    }
  }, [
    scheduleToast,
    showDemoData,
    setScheduledItemBusy,
    refreshLocalDrafts,
    reopenRestoredQueuedDraft,
    refreshScheduledSends,
  ]);

  const handleUndoScheduleCanceledToast = useCallback(async () => {
    if (
      !scheduleToast ||
      scheduleToast.kind !== "schedule_canceled" ||
      scheduleToast.undoing
    ) {
      return;
    }
    const { queueId, restoredDraftId, id: toastId } = scheduleToast;
    setScheduleToast((curr) =>
      curr?.id === toastId ? { ...curr, undoing: true } : curr,
    );
    setScheduledItemBusy(queueId, true);
    try {
      // Pass null so backend/demo restores the exact original status (queued/missed/failed)
      // and original send_at without rejecting past times or wiping missed_at/last_error.
      if (showDemoData) {
        await demoRestoreCanceledScheduledSend(queueId, null);
      } else {
        await hearthApi.restoreCanceledScheduledSend(queueId, null);
      }
      // Remove the restored local draft without releasing pinned attachment bytes.
      await deleteLocalDraft(restoredDraftId).catch(() => {});
      setDraftStoreRevision((rev) => rev + 1);
      void refreshLocalDrafts();
      await refreshScheduledSends();
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
    } catch (err) {
      setScheduleToast((curr) => (curr?.id === toastId ? null : curr));
      setSentNotice({
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setScheduledItemBusy(queueId, false);
    }
  }, [
    scheduleToast,
    showDemoData,
    setScheduledItemBusy,
    refreshLocalDrafts,
    refreshScheduledSends,
  ]);

  const handleSendScheduledNow = useCallback(
    async (item: OutboxItem) => {
      setScheduledItemBusy(item.id, true);
      try {
        if (showDemoData) {
          await demoSendScheduledNow(item.id);
          setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
          showSentNotice();
          return;
        }
        const res = await hearthApi.sendQueuedNow(item.id);
        if (res.status === "sent") {
          setScheduledSends((prev) => prev.filter((row) => row.id !== item.id));
          showSentNotice();
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        } else if (res.error) {
          setSentNotice({ message: res.error });
        }
      } catch (err) {
        setSentNotice({
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setScheduledItemBusy(item.id, false);
        void refreshScheduledSends();
      }
    },
    [showDemoData, setScheduledItemBusy, refreshScheduledSends, loadSentThreads],
  );

  const handleSendOutboxItemNow = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        const stored = demoQueuedSendsRef.current.get(item.id);
        if (stored) {
          window.clearTimeout(stored.timer);
          demoQueuedSendsRef.current.delete(item.id);
          await browserFallbackSendMessage({
            account_id: stored.req.account_id,
            to: stored.req.to,
            cc: stored.req.cc,
            bcc: stored.req.bcc,
            subject: stored.req.subject,
            body_text: stored.req.body_text,
            body_html: stored.req.body_html ?? null,
            in_reply_to_message_id: stored.req.in_reply_to_message_id ?? null,
            thread_id: stored.req.thread_id ?? null,
            user_confirmed_send: true,
          });
        }
        setOutboxItems((prev) => prev.filter((row) => row.id !== item.id));
        setSendDelayToast((curr) => (curr?.queueId === item.id ? null : curr));
        setSentNotice({ message: "Demo only · No email sent" });
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        const res = await hearthApi.sendQueuedNow(item.id);
        if (res.status === "sent") {
          setSentNotice({ message: "Message sent" });
          void loadSentThreads(
            activeFolderRef.current.folder === "sent"
              ? activeFolderRef.current.accountId
              : ALL_ACCOUNT_ID,
          ).catch(() => {});
        } else if (res.error) {
          setSentNotice({ message: res.error });
        }
      } catch (err) {
        setSentNotice({
          message: isAlreadySendingError(err)
            ? "Already sending"
            : err instanceof Error
              ? err.message
              : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [showDemoData, setOutboxItemBusy, refreshOutbox, loadSentThreads],
  );

  const handleRetryOutboxItem = useCallback(
    async (item: OutboxItem) => {
      if (showDemoData) {
        setSentNotice({ message: "Demo only · No email sent" });
        return;
      }
      setOutboxItemBusy(item.id, true);
      try {
        await hearthApi.retryQueuedSend(item.id);
        setSentNotice({ message: "Retrying send…" });
      } catch (err) {
        setSentNotice({
          message: err instanceof Error ? err.message : String(err),
        });
      } finally {
        setOutboxItemBusy(item.id, false);
        void refreshOutbox();
      }
    },
    [showDemoData, setOutboxItemBusy, refreshOutbox],
  );

  const handleQuitWithQueuedChoice = useCallback(
    async (choice: QuitWithQueuedChoice) => {
      if (!tauri) {
        setQuitPrompt(null);
        return;
      }
      const mode: QuitWithQueuedMode = quitPrompt?.mode ?? "quit";
      if (mode === "update_restart") {
        if (choice === "cancel") {
          setQuitPrompt(null);
          setQuitError(null);
          setQuitSubmitting(false);
          return;
        }
        if (choice === "keep_queued") {
          setQuitPrompt(null);
          setQuitError(null);
          setQuitSubmitting(false);
          await updater.installAndRestart({ allowQueued: true });
          return;
        }
        setQuitSubmitting(true);
        setQuitError(null);
        try {
          await hearthApi.sendAllQueuedNow();
          void refreshOutbox();
          setQuitPrompt(null);
        } catch (err) {
          setQuitError(err instanceof Error ? err.message : String(err));
          return;
        } finally {
          setQuitSubmitting(false);
        }
        await updater.installAndRestart({ allowQueued: true });
        return;
      }
      if (choice === "cancel") {
        setQuitPrompt(null);
        setQuitError(null);
        setQuitSubmitting(false);
        void hearthApi.confirmQuitWithQueued("cancel").catch(() => {});
        return;
      }
      setQuitSubmitting(true);
      setQuitError(null);
      try {
        await hearthApi.confirmQuitWithQueued(choice);
        void refreshOutbox();
        setQuitPrompt(null);
      } catch (err) {
        setQuitError(err instanceof Error ? err.message : String(err));
      } finally {
        setQuitSubmitting(false);
      }
    },
    [tauri, quitPrompt, refreshOutbox, updater],
  );

  const handleClassifyBacklog = useCallback(
    async (opts?: {
      accountId?: string | null;
      reclassifyAll?: boolean;
      limit?: number | null;
      profileId?: string | null;
      threadIds?: string[];
    }): Promise<ClassifyBacklogResult | null> => {
      if (isClassifying) return null;
      setIsClassifying(true);
      setClassifyError(null);
      setClassifyNotice(null);
      try {
        if (showDemoData) {
          const targetAccountId =
            opts?.accountId && opts.accountId !== ALL_ACCOUNT_ID
              ? opts.accountId
              : null;
          const targetThreadIds =
            opts?.threadIds && opts.threadIds.length > 0
              ? new Set(opts.threadIds)
              : null;
          const knownIds = new Set(resolvedShownCategories.map((c) => c.id));
          let totalCandidates = 0;
          let classified = 0;
          let categorized = 0;
          let leftInOther = 0;
          const source = demoInbox ? demoThreads : threads;
          const activeRules = demoInbox ? demoSenderRules : senderRules;
          const demoSelfEmails = (showDemoData ? BROWSER_DEMO_ACCOUNTS : accounts).map(
            (a) => a.email,
          );
          const next = source.map((thread) => {
            if (thread.is_archived || thread.is_trashed || isSpamThread(thread)) return thread;
            if (thread.classification_source === "manual") return thread;
            if (targetAccountId && thread.account_id !== targetAccountId) return thread;
            if (targetThreadIds && !targetThreadIds.has(thread.id)) return thread;
            const isUnclassified = isUnclassifiedInboxThread(thread);
            if (!opts?.reclassifyAll && !isUnclassified) return thread;

            totalCandidates += 1;
            classified += 1;
            const decision = classifyDemoThread(thread, activeRules, demoSelfEmails);
            const nextCat = decision.category_id;
            const nextSource = decision.classification_source;

            if (knownIds.has(nextCat)) categorized += 1;
            else leftInOther += 1;

            return {
              ...thread,
              category_id: nextCat,
              classification_source: nextSource,
              sub_category_id: decision.sub_category_id,
              sub_classification_source: decision.sub_classification_source,
              needs_reply: decision.needs_reply,
              needs_reply_source: decision.needs_reply_source,
              ai_provider_id: nextSource === "model" ? activeClassifierId : "rules",
              ai_confidence: nextSource === "fallback" ? 0.5 : 0.94,
            };
          });
          if (demoInbox) setDemoThreads(next);
          else setThreads(next);
          const result: ClassifyBacklogResult = {
            active_profile: activeClassifierId,
            total_candidates: totalCandidates,
            classified,
            categorized,
            left_in_other: leftInOther,
            failed: 0,
            last_error: null,
          };
          setLastClassifyResult(result);
          setClassifyNotice(
            totalCandidates === 0
              ? "All loaded inbox threads are already classified."
              : `${classified} classified with ${activeClassifierId} · ${categorized} categorized`,
          );
          return result;
        }

        const result = await hearthApi.classifyBacklog({
          account_id:
            opts?.accountId && opts.accountId !== ALL_ACCOUNT_ID
              ? opts.accountId
              : null,
          limit: opts?.limit ?? null,
          reclassify_all: opts?.reclassifyAll ?? false,
          profile_id: opts?.profileId ?? null,
          thread_ids: opts?.threadIds ?? null,
        });
        setLastClassifyResult(result);
        await refreshInboxData();
        if (result.last_error && result.classified === 0 && result.failed > 0) {
          setClassifyError(result.last_error);
        } else if (result.total_candidates === 0) {
          setClassifyNotice("All loaded inbox threads are already classified.");
        } else {
          const parts = [
            `${result.classified} classified with ${result.active_profile}`,
            `${result.categorized} categorized`,
          ];
          if (result.left_in_other > 0) parts.push(`${result.left_in_other} in Other`);
          if (result.failed > 0) parts.push(`${result.failed} failed`);
          setClassifyNotice(parts.join(" · "));
          if (result.last_error) setClassifyError(result.last_error);
        }
        return result;
      } catch (err) {
        setClassifyError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setIsClassifying(false);
      }
    },
    [
      isClassifying,
      showDemoData,
      demoInbox,
      accounts,
      demoThreads,
      threads,
      demoSenderRules,
      senderRules,
      resolvedShownCategories,
      activeClassifierId,
      refreshInboxData,
    ],
  );

  const handleReconnectAccount = useCallback(
    async (account: Account) => {
      if (showDemoData) return;
      if (account.provider === "imap") {
        setSettingsInitialTab("accounts");
        setSettingsReconnectAccountId(account.id);
        setView("settings");
        return;
      }
      if (account.provider === "gmail") {
        setReconnectingAccountId(account.id);
        try {
          const start = await hearthApi.startOAuthLogin(
            "gmail",
            hearthOAuthAvailable ? "hearth" : undefined,
            account.id,
          );
          await hearthApi.openExternalUrl(start.authorize_url);
        } catch (err) {
          setReconnectingAccountId(null);
          const msg = err instanceof Error ? err.message : String(err);
          setSentNotice({ message: `Could not start Google sign-in: ${msg}` });
        }
      }
    },
    [showDemoData, hearthOAuthAvailable],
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
        const latestOps = await Promise.resolve(hearthApi.listUnresolvedOps?.()).catch(() => null);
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

  const secondaryView = view === "onboarding" ? (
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
        networkEntries={networkEntries}
        onConfigChange={setConfig}
        onSave={handleSaveConfig}
        onTestClassifierConnection={handleTestClassifierConnection}
        onExportData={handleExportData}
        onClose={() => {
          setSettingsReconnectAccountId(null);
          setView("inbox");
        }}
        onAccountsChanged={() => void refreshInboxData()}
        spaces={showDemoData ? demoSpaces : spaces}
        spacesApi={showDemoData ? demoSpacesApi : undefined}
        onSpacesChanged={() => {
          if (!showDemoData) void refreshSpaces();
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
      {secondaryView}
      {/* Keep the live inbox's operation queue available to native pop-outs. */}
      <div hidden={view !== "inbox"} style={{ display: view === "inbox" ? "contents" : "none" }}>
      <div className="app-frame">
      <ThreadMessageActionContext.Provider value={handleMessageAction}>
      <InboxWorkspace
        key={demoInbox ? "demo" : "live"}
        categories={shownCategories}
        threads={combinedShownThreads}
        accounts={shownAccounts}
        spaces={showDemoData ? demoSpaces : spaces}
        activeSpaceId={activeSpaceId}
        onActiveSpaceChange={handleActiveSpaceChange}
        accountTabSources={shownAccountTabSources}
        openThreadRequest={openThreadRequest}
        openScheduledRequest={openScheduledRequest}
        fetchedThreadsById={showDemoData ? BROWSER_DEMO_FETCHED : undefined}
        initialTheme={theme}
        dense={config.layout.density === "compact"}
        darkEmailMode={darkEmailMode}
        darkEmailDimImages={darkEmailDimImages}
        darkEmailSenderPrefs={darkEmailSenderPrefs}
        onSetDarkEmailSenderPref={handleSetDarkEmailSenderPref}
        resolveAiPrivacyBadge={resolveAiPrivacyBadge}
        loadRemoteImagesByDefault={config.privacy.load_remote_images_by_default}
        onFolderChange={handleFolderChange}
        onUnsubscribeThread={handleUnsubscribeThread}
        onSummarizeThread={handleSummarizeThread}
        onUseQuickReply={handleUseQuickReply}
        isLoadingList={isLoadingList && !demoInbox}
        isSyncing={isSyncing}
        lastSyncedAt={lastSyncedAt}
        dataIncomplete={!showDemoData && dataIncomplete}
        syncIncomplete={!showDemoData && shownAccounts.some((account) => !account.last_sync_at)}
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
        onResolveDraftConflict={(entry, choice) => void handleResolveDraftConflict(entry, choice)}
        onUndoDeleteDraft={() => void handleUndoDraftToast()}
        canUndoDeleteDraft={Boolean(draftUndoToast)}
        draftSyncState={showDemoData ? null : draftSync.state}
        draftSyncAuthErrors={showDemoData ? undefined : draftSync.authErrorsByAccount}
        onDismissAccountDraftSyncNotice={(acctId) => {
          void draftSyncManager.dismissAccountNotice(acctId);
        }}
        reconnectingAccountId={showDemoData ? null : reconnectingAccountId}
        onReconnectAccount={(account) => void handleReconnectAccount(account)}
        onRetryFailedOps={(accountId, opIds) => void handleRetryFailedOps(accountId, opIds)}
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
          !(
            !showDemoData &&
            draftSync.loaded &&
            draftSync.state &&
            !draftSync.state.disclosure_shown &&
            draftSync.state.accounts.some((a) => a.provider === "gmail" && a.supported)
          )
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
        onOpenSettings={() => openSettings("accounts")}
        onCompose={(accountId) => {
          const sender = accountId ?? shownAccounts[0]?.id ?? "";
          setComposePrefill(null);
          // Native drafts can be resumed independently from the command palette.
          setComposeDraftId(showDemoData ? localDraftId(true, sender) : newComposeId(sender));
          setComposeMountSeq((seq) => seq + 1);
          setComposeAccountId(sender);
          setComposeOpen(true);
        }}
        onOpenThread={(thread) => {
          setReplyTarget((curr) =>
            curr && (curr.thread.id !== thread.id || curr.thread.account_id !== thread.account_id)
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
          const draftKey = JSON.stringify([showDemoData, ctx.thread.account_id, ctx.thread.id]);
          const collapsed = collapsedReplies.current.get(draftKey);
          if (replyTarget?.thread.id !== ctx.thread.id || replyTarget.thread.account_id !== ctx.thread.account_id) {
            return collapsed ? (
              <button type="button" className="btn-triage" onClick={() => setReplyTarget({ thread: ctx.thread, mode: collapsed.mode })}>
                Resume reply
              </button>
            ) : <ResumeStoredReply fallback={ctx.defaultActions} key={draftKey} draftId={localDraftId(showDemoData, ctx.thread.account_id, ctx.thread.id)} revision={draftStoreRevision} onResume={() => setReplyTarget({ thread: ctx.thread, mode: "reply" })} />;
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
                (c) => c.id === ctx.thread.category_id || c.slug === ctx.thread.category_id,
              )?.name ?? ctx.thread.category_id)
            : null;
          const targetMsg =
            (replyTarget.message
              ? ctx.messages.find((m) => m.id === replyTarget.message!.id) ?? replyTarget.message
              : collapsed?.messageId
                ? ctx.messages.find((m) => m.id === collapsed.messageId)
                : undefined) ?? ctx.messages[ctx.messages.length - 1];
          const targetMode =
            replyTarget.actionSeq !== undefined ? replyTarget.mode : (collapsed?.mode ?? replyTarget.mode);
          const selfEmails = mergeSelfEmails(shownAccounts.map((a) => a.email), declaredAliases);
          const envelope = replyEnvelope(targetMsg, selfEmails, targetMode, declaredAliases);
          const initialDraft =
            replyTarget.restoredDraft ??
            (replyTarget.actionSeq !== undefined
              ? (collapsed && collapsed.messageId === targetMsg?.id && collapsed.mode === targetMode ? collapsed : undefined)
              : collapsed);
          const activePendingAiDraft =
            pendingAiReplyDraft &&
            pendingAiReplyDraft.threadId === ctx.thread.id &&
            pendingAiReplyDraft.accountId === ctx.thread.account_id
              ? { body: pendingAiReplyDraft.body, aiLabel: pendingAiReplyDraft.aiLabel }
              : null;
          const replyQuotedThread =
            targetMode === "forward" ? null : buildQuotedReplyPayload(targetMsg);

          return (
            <ReplyDraftCard
              key={draftKey}
              draftId={localDraftId(showDemoData, ctx.thread.account_id, ctx.thread.id)}
              demoMode={showDemoData}
              onPopout={!tauri ? undefined : async (_, accountId) => {
                await openPopout({ kind: "reply", id: ctx.thread.id, accountId });
                collapsedReplies.current.delete(draftKey);
                setReplyTarget(null);
              }}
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
              inReplyToMessageId={messageHeader(targetMsg?.headers_json, "message-id")}
              threadContext={targetMsg ? renderSafeEmailBody(targetMsg) : ctx.thread.snippet}
              privacyBadge={draftPrivacyBadge}
              autoDraftOnOpen={showDemoData || configReady}
              autoDraftOnReply={showDemoData ? true : config.drafting.auto_draft_on_reply}
              draftingEnabled={draftingEnabled}
              onGenerateDraft={handleGenerateDraft}
              onCancelDraftRequest={handleCancelDraftRequest}
              onSend={handleSendMessage}
              sendDelaySeconds={resolveSendingDelaySeconds(config)}
              helperActive={helperActive}
              onQueueSend={showDemoData ? handleDemoQueueSend : hearthApi.queueSend}
              onQueued={(result) => {
                collapsedReplies.current.delete(draftKey);
                setReplyTarget(null);
                handleQueuedSendComplete(result);
              }}
              onStorageError={() => setSentNotice((previous) => ({ message: `${previous ? `${previous.message} · ` : ""}Could not remove the local draft. It may reappear later.` }))}
              onDiscard={() => {
                collapsedReplies.current.delete(draftKey);
                setPendingAiReplyDraft((curr) =>
                  curr && curr.threadId === ctx.thread.id && curr.accountId === ctx.thread.account_id
                    ? null
                    : curr,
                );
                setReplyTarget(null);
              }}
              onSent={() => {
                collapsedReplies.current.delete(draftKey);
                setPendingAiReplyDraft((curr) =>
                  curr && curr.threadId === ctx.thread.id && curr.accountId === ctx.thread.account_id
                    ? null
                    : curr,
                );
                setReplyTarget(null);
                showSentNotice();
              }}
              draftSyncState={showDemoData ? null : draftSync.state}
              onScheduleDraftSyncPush={(id) => draftSyncManager.schedulePush(id, "edit")}
              onFlushDraftSyncPush={(id, trigger) => draftSyncManager.flushPush(id, trigger ?? "save_now")}
              onDeleteRemoteGmailDraft={(acctId, gId) => {
                void draftSyncManager.deleteRemoteDraft(acctId, gId);
              }}
              onResolveGmailConflict={async (id, choice) => {
                await draftSyncManager.resolveGmailDraftConflict(id, choice);
                setDraftStoreRevision((rev) => rev + 1);
                void refreshLocalDrafts();
              }}
            />
          );
        }}
      />
      </ThreadMessageActionContext.Provider>
      {demoInbox && <DemoInboxBanner onSetUp={() => setView("onboarding")} />}
      {!showDemoData && <GoogleContactsReconnectBanner />}
      </div>

      {composeDraftId && <ComposeModal
        key={`${composeDraftId}:${composeMountSeq}`}
        draftId={composeDraftId}
        demoMode={showDemoData}
        onPopout={!tauri ? undefined : async (id, accountId) => {
          await openPopout({ kind: "compose", id, accountId });
          setComposeOpen(false);
        }}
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
        autoDraftOnReply={showDemoData ? true : config.drafting.auto_draft_on_reply}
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
        onStorageError={() => setSentNotice((previous) => ({ message: `${previous ? `${previous.message} · ` : ""}Could not remove the local draft. It may reappear later.` }))}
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
        onScheduleDraftSyncPush={(id) => draftSyncManager.schedulePush(id, "edit")}
        onFlushDraftSyncPush={(id, trigger) => draftSyncManager.flushPush(id, trigger ?? "save_now")}
        onDeleteRemoteGmailDraft={(acctId, gId) => {
          void draftSyncManager.deleteRemoteDraft(acctId, gId);
        }}
        onResolveGmailConflict={async (id, choice) => {
          await draftSyncManager.resolveGmailDraftConflict(id, choice);
          setDraftStoreRevision((rev) => rev + 1);
          void refreshLocalDrafts();
        }}
      />}

      {(sendDelayToast || renderedSendDelayToast) && (() => {
        const toastData = sendDelayToast ?? renderedSendDelayToast!;
        const isVisible = Boolean(sendDelayToast);
        const undoShortcut = formatShortcut({ mod: true, key: "Z" });
        const refNow = Math.max(sendDelayNowMs, toastData.startedAtMs);
        const remaining = Math.max(
          1,
          Math.min(
            toastData.delaySeconds,
            Math.ceil(Math.max(0, toastData.sendAtMs - refNow) / 1000),
          ),
        );
        return (
          <div
            className={`toast triage-toast send-delay-toast${isVisible ? " visible" : " is-exiting"}`}
            role="status"
            aria-live="polite"
            aria-hidden={!isVisible}
            data-testid={isVisible ? "send-delay-toast" : undefined}
            onTransitionEnd={(e) => {
              if (e.target === e.currentTarget && !sendDelayToast) {
                setRenderedSendDelayToast(null);
              }
            }}
          >
            <span className="toast-message">
              {"Sending in "}
              <span className="send-delay-toast-countdown">{`${remaining}s`}</span>
            </span>
            <span className="send-delay-toast-sep" aria-hidden="true">
              {" · "}
            </span>
            <button
              type="button"
              className="btn-undo"
              data-testid={isVisible ? "send-delay-toast-undo" : undefined}
              title={`Undo send (${undoShortcut})`}
              tabIndex={isVisible ? 0 : -1}
              disabled={!isVisible || Boolean(toastData.undoing)}
              onClick={() =>
                void handleUndoQueuedById(toastData.queueId, undefined, {
                  reopenComposer: true,
                })
              }
            >
              <span>Undo</span>{" "}
              <KeyboardHint>{undoShortcut}</KeyboardHint>
            </button>
          </div>
        );
      })()}

      {scheduleToast && (
        <div
          className={`toast triage-toast schedule-toast visible${sendDelayToast || renderedSendDelayToast ? " is-stacked" : ""}`}
          role="status"
          aria-live="polite"
          data-testid={
            scheduleToast.kind === "scheduled"
              ? "schedule-toast"
              : "schedule-canceled-toast"
          }
        >
          <div className="schedule-toast-row">
            <span className="toast-message">
              {scheduleToast.kind === "scheduled"
                ? `Scheduled for ${formatScheduledTimeLabel(scheduleToast.sendAt)}`
                : "Schedule canceled"}
            </span>
            <span className="send-delay-toast-sep" aria-hidden="true">
              {" · "}
            </span>
            <button
              type="button"
              className="btn-undo"
              data-testid={
                scheduleToast.kind === "scheduled"
                  ? "schedule-toast-undo"
                  : "schedule-canceled-toast-undo"
              }
              disabled={Boolean(scheduleToast.undoing)}
              onClick={() =>
                void (scheduleToast.kind === "scheduled"
                  ? handleUndoScheduleToast()
                  : handleUndoScheduleCanceledToast())
              }
            >
              Undo
            </button>
          </div>
          {scheduleToast.kind === "scheduled" && scheduleToast.showFirstTimeNote && (
            <div
              className="schedule-toast-note"
              data-testid="schedule-first-time-note"
            >
              {"Scheduled messages send on time even if Hearth is closed. Change this in "}
              <button
                type="button"
                className="schedule-toast-link"
                data-testid="schedule-first-time-settings-link"
                onClick={() => {
                  setScheduleToast(null);
                  openSettings("sending");
                }}
              >
                Settings → Sending
              </button>
              {"."}
            </div>
          )}
        </div>
      )}

      {!sendDelayToast &&
        !renderedSendDelayToast &&
        !draftUndoToast &&
        (sendUndoneToast || renderedSendUndoneToast) &&
        (() => {
          const toastData = sendUndoneToast ?? renderedSendUndoneToast!;
          const isVisible = Boolean(sendUndoneToast);
          return (
            <div
              className={`toast triage-toast send-delay-toast send-undone-toast${isVisible ? " visible" : " is-exiting"}`}
              role="status"
              aria-live="polite"
              aria-hidden={!isVisible}
              data-testid={isVisible ? "send-undone-toast" : undefined}
              onTransitionEnd={(e) => {
                if (e.target === e.currentTarget && !sendUndoneToast) {
                  setRenderedSendUndoneToast(null);
                }
              }}
            >
              <span className="toast-message">{toastData.message}</span>
            </div>
          );
        })()}

      {!sendDelayToast && draftUndoToast && (
        <div
          className="toast triage-toast sent-notice draft-undo-toast visible"
          role="status"
          aria-live="polite"
          data-testid="draft-undo-toast"
        >
          <span className="toast-message">{draftUndoToast.message}</span>
          <span className="send-delay-toast-sep" aria-hidden="true">
            {" · "}
          </span>
          <button
            type="button"
            className="btn-undo"
            data-testid="draft-undo-toast-btn"
            title="Undo (Z)"
            onClick={() => void handleUndoDraftToast()}
          >
            Undo
          </button>
        </div>
      )}

      {!sendDelayToast && !sendUndoneToast && !draftUndoToast && (sentNotice || renderedSentNotice) && (
        <div
          className={`toast triage-toast sent-notice${sentNotice ? " visible" : ""}`}
          role="status"
          aria-hidden={!sentNotice}
          onTransitionEnd={(e) => {
            if (e.target === e.currentTarget && !sentNotice) {
              setRenderedSentNotice(null);
            }
          }}
        >
          {(sentNotice ?? renderedSentNotice)?.message}
        </div>
      )}

      {installLocation.status?.should_offer_move && (
        <MoveToApplicationsPill
          status={installLocation.status}
          moving={installLocation.moving}
          error={installLocation.error}
          stackedAboveUpdate={Boolean(
            effectiveUpdateStatus && shouldShowUpdatePill(effectiveUpdateStatus, config),
          )}
          onMove={() => void installLocation.moveToApplications()}
          onDismiss={() => void installLocation.dismiss()}
        />
      )}

      {effectiveUpdateStatus && shouldShowUpdatePill(effectiveUpdateStatus, config) && (
        <UpdatePill
          result={effectiveUpdateStatus}
          installing={effectiveUpdateInstalling}
          error={effectiveUpdateError}
          onOpenNotes={() => setUpdateSheetOpen(true)}
          onInstall={handleInstallUpdate}
        />
      )}
      </div>

      {/* Top-level modal overlays rendered outside the inbox wrapper so they stay visible over Settings and other views. */}
      <div className="app-overlay-root" data-overlay-root="">
        {tauri && (
          <StorageMigrationOverlay
            active={storageStatus.status === "migrating"}
            immediate={storageStatus.show_progress}
            message={storageStatus.message}
          />
        )}
        {effectiveUpdateStatus && shouldShowUpdatePill(effectiveUpdateStatus, config) && (
          <UpdateSheet
            open={updateSheetOpen}
            result={effectiveUpdateStatus}
            localOnly={config.privacy.local_only_mode}
            installing={effectiveUpdateInstalling}
            error={effectiveUpdateError}
            onInstall={handleInstallUpdate}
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
          version={effectiveUpdateStatus?.current_version || whatsNew.installedVersion}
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
          open={Boolean(
            !showDemoData &&
              storageStatus.status === "ready" &&
              view === "inbox" &&
              draftSync.loaded &&
              draftSync.state &&
              !draftSync.state.disclosure_shown &&
              draftSync.state.accounts.some(
                (a) => a.provider === "gmail" && a.supported,
              ),
          )}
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
