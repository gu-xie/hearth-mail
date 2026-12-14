import { useCallback, useEffect, useMemo, useState } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AppConfig,
  type Category,
  type DraftRequest,
  type DraftResponse,
  type NetworkLogEntry,
  type SendMessageRequest,
  type SendResult,
  type Thread,
} from "./contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_NETWORK_LOG,
  BROWSER_DEMO_THREADS,
  browserFallbackGenerateDraft,
  browserFallbackPreflightApi,
  browserFallbackSendMessage,
  createBrowserFallbackInboxApi,
} from "./demoFallback";
import { ComposeModal, ReplyDraftCard } from "./ui/compose";
import {
  DemoInboxBanner,
  FirstRunWizard,
  shouldShowFirstRun,
} from "./ui/onboarding";
import {
  ALL_ACCOUNT_ID,
  InboxWorkspace,
  defaultInboxApi,
  type InboxTheme,
} from "./ui/inbox";
import {
  getDraftProfilePrivacyBadge,
  mergeNetworkLogEntry,
} from "./ui/privacy";
import {
  DEFAULT_APP_CONFIG,
  SettingsPanel,
  type ClassifierConnectionTestResult,
} from "./ui/settings";
import { UpdatePill, shouldShowUpdatePill, useUpdater } from "./ui/updates";

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function resolveInitialTheme(config: AppConfig): InboxTheme {
  return config.layout.theme === "light" ? "light" : "dark";
}

const ZOOM_STORAGE_KEY = "hearth.zoomFactor";
const ZOOM_MIN = 0.75;
const ZOOM_MAX = 1.5;
const ZOOM_STEP = 0.1;

function clampZoomFactor(value: number): number {
  if (!Number.isFinite(value)) return 1;
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
  return Math.round(clamped * 100) / 100;
}

function readStoredZoomFactor(): number {
  if (typeof window === "undefined") return 1;
  try {
    const raw = window.localStorage.getItem(ZOOM_STORAGE_KEY);
    if (!raw) return 1;
    const parsed = Number.parseFloat(raw);
    return clampZoomFactor(parsed);
  } catch {
    return 1;
  }
}

type AppView = "inbox" | "settings" | "onboarding";

/** Browser preview only: `?onboarding` opens the first-run wizard over the demo data. */
function initialView(tauri: boolean): AppView {
  if (tauri || typeof window === "undefined") return "inbox";
  return new URLSearchParams(window.location.search).has("onboarding")
    ? "onboarding"
    : "inbox";
}

export function App() {
  const tauri = isTauriRuntime();

  const [view, setView] = useState<AppView>(() => initialView(tauri));
  // Desktop app only: the sample inbox opened from the first-run wizard. It lives in memory and
  // never touches the real database, so nothing needs cleaning up when the user connects Gmail.
  const [demoInbox, setDemoInbox] = useState(false);
  const showDemoData = !tauri || demoInbox;
  const [accounts, setAccounts] = useState<Account[]>(() =>
    tauri ? [] : BROWSER_DEMO_ACCOUNTS,
  );
  const [categories, setCategories] = useState<Category[]>(() =>
    tauri ? [] : BROWSER_DEMO_CATEGORIES,
  );
  const [threads, setThreads] = useState<Thread[]>(() =>
    tauri ? [] : BROWSER_DEMO_THREADS,
  );
  const [config, setConfig] = useState<AppConfig>(() =>
    tauri ? DEFAULT_APP_CONFIG : BROWSER_DEMO_CONFIG,
  );
  const [networkEntries, setNetworkEntries] = useState<NetworkLogEntry[]>(() =>
    tauri ? [] : BROWSER_DEMO_NETWORK_LOG,
  );
  const [isLoadingList, setIsLoadingList] = useState<boolean>(tauri);
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [theme, setTheme] = useState<InboxTheme>("dark");
  const [zoomFactor, setZoomFactor] = useState<number>(() =>
    readStoredZoomFactor(),
  );
  const [composeOpen, setComposeOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<Thread | null>(null);
  const updater = useUpdater(tauri);

  const browserInboxApi = useMemo(
    () => (showDemoData ? createBrowserFallbackInboxApi() : defaultInboxApi),
    [showDemoData],
  );

  const refreshInboxData = useCallback(async () => {
    if (!tauri) return;
    try {
      const [accts, cats, list] = await Promise.all([
        hearthApi.listAccounts(),
        hearthApi.listCategories(),
        hearthApi.listThreads({ limit: 100 }),
      ]);
      setAccounts(accts);
      setCategories(cats);
      setThreads(list);
    } finally {
      setIsLoadingList(false);
    }
  }, [tauri]);

  useEffect(() => {
    if (!tauri) return;
    let active = true;

    void Promise.all([
      hearthApi.listAccounts(),
      hearthApi.listCategories(),
      hearthApi.listThreads({ limit: 100 }),
      hearthApi.getConfig(),
      hearthApi.listNetworkLog(200),
    ])
      .then(([accts, cats, list, cfg, logs]) => {
        if (!active) return;
        setAccounts(accts);
        setCategories(cats);
        setThreads(list);
        setConfig(cfg);
        setTheme(resolveInitialTheme(cfg));
        setNetworkEntries(logs);
        const latestSync = accts
          .map((a) => a.last_sync_at)
          .filter((s): s is string => Boolean(s))
          .sort()
          .pop();
        if (latestSync) setLastSyncedAt(latestSync);
        if (shouldShowFirstRun(cfg, accts)) setView("onboarding");
      })
      .catch(() => {
        // Keep clean fallback state if backend calls fail transiently
      })
      .finally(() => {
        if (active) setIsLoadingList(false);
      });

    const unlisteners: Array<() => void> = [];
    const register = (promise: Promise<() => void>) => {
      void promise
        .then((fn) => {
          if (active) unlisteners.push(fn);
          else fn();
        })
        .catch(() => {});
    };

    register(
      listenHearthEvent(HEARTH_EVENTS.THREAD_UPDATED, () => {
        if (!active) return;
        void hearthApi
          .listThreads({ limit: 100 })
          .then((list) => {
            if (active) setThreads(list);
          })
          .catch(() => {});
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.SYNC_PROGRESS, (payload) => {
        if (!active) return;
        setIsSyncing(!payload.done);
        if (payload.done) {
          setLastSyncedAt(payload.updated_at);
          void refreshInboxData();
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.CONFIG_UPDATED, (payload) => {
        if (!active) return;
        setConfig(payload.config);
        if (
          payload.config.layout.theme === "light" ||
          payload.config.layout.theme === "dark"
        ) {
          setTheme(payload.config.layout.theme);
        }
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.NETWORK_LOGGED, (payload) => {
        if (!active) return;
        setNetworkEntries((prev) => mergeNetworkLogEntry(prev, payload.entry));
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.OAUTH_COMPLETE, (payload) => {
        if (!active || payload.status !== "connected" || !payload.account) return;
        const accountId = payload.account.id;
        setDemoInbox(false);
        void refreshInboxData()
          .then(() => hearthApi.triggerSync(accountId))
          .then(() => refreshInboxData())
          .catch(() => {});
      }),
    );

    register(
      listenHearthEvent(HEARTH_EVENTS.ZOOM, (action) => {
        if (!active) return;
        setZoomFactor((prev) => {
          if (action === "reset") return 1;
          return clampZoomFactor(prev + (action === "in" ? ZOOM_STEP : -ZOOM_STEP));
        });
      }),
    );

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [tauri, refreshInboxData]);

  // Reflect theme token on <html> even when SettingsPanel is open
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = theme;
    }
  }, [theme]);

  // Persist and apply zoom factor via Tauri WebviewWindow.set_zoom or CSS zoom fallback
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(ZOOM_STORAGE_KEY, String(zoomFactor));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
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
      if (showDemoData) {
        setIsSyncing(true);
        setTimeout(() => {
          setIsSyncing(false);
          setLastSyncedAt(new Date().toISOString());
        }, 250);
        return;
      }

      const targets =
        accountId && accountId !== ALL_ACCOUNT_ID
          ? [accountId]
          : accounts.map((a) => a.id);
      if (targets.length === 0) return;

      setIsSyncing(true);
      try {
        const results = await Promise.all(
          targets.map((id) => hearthApi.triggerSync(id)),
        );
        const latest = results
          .map((r) => r.synced_at)
          .sort()
          .pop();
        if (latest) setLastSyncedAt(latest);
        await refreshInboxData();
      } catch {
        // Keep UI responsive; sync status surfaces via events/network log
      } finally {
        setIsSyncing(false);
      }
    },
    [showDemoData, accounts, refreshInboxData],
  );

  // Global Cmd+, opens Settings and Cmd+R triggers sync. Cmd+=/-/0 zoom is handled here only in the
  // browser: inside Tauri the native View menu accelerators own it (emitting hearth://zoom), so
  // handling it here too would step the zoom twice per keypress. Ctrl+0 stays All Accounts.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ",") {
        e.preventDefault();
        setView("settings");
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      } else if (!tauri && e.metaKey && !e.ctrlKey && !e.altKey && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        setZoomFactor((prev) => clampZoomFactor(prev + ZOOM_STEP));
      } else if (!tauri && e.metaKey && !e.ctrlKey && !e.altKey && e.key === "-") {
        e.preventDefault();
        setZoomFactor((prev) => clampZoomFactor(prev - ZOOM_STEP));
      } else if (!tauri && e.metaKey && !e.ctrlKey && !e.altKey && e.key === "0") {
        e.preventDefault();
        setZoomFactor(1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tauri, handleSyncNow]);

  const draftPrivacyBadge = useMemo(() => {
    const activeProfile = config.drafting.profiles[config.drafting.active];
    return activeProfile
      ? getDraftProfilePrivacyBadge(activeProfile)
      : null;
  }, [config]);

  const handleSaveConfig = useCallback(
    async (next: AppConfig): Promise<AppConfig> => {
      if (tauri) {
        const saved = await hearthApi.saveConfig(next);
        setConfig(saved);
        return saved;
      }
      setConfig(next);
      return next;
    },
    [tauri],
  );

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

  const handleSendMessage = useCallback(
    (req: SendMessageRequest): Promise<SendResult> => {
      if (!showDemoData) {
        return hearthApi.sendMessage(req);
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
  const shownCategories = demoInbox ? BROWSER_DEMO_CATEGORIES : categories;
  const shownThreads = demoInbox ? BROWSER_DEMO_THREADS : threads;

  if (view === "onboarding") {
    return (
      <FirstRunWizard
        config={config}
        accounts={accounts}
        onSaveConfig={handleSaveConfig}
        preflightApi={tauri ? undefined : browserFallbackPreflightApi}
        onFinish={() => {
          setDemoInbox(false);
          setView("inbox");
        }}
        onExploreDemo={() => {
          if (tauri) setDemoInbox(true);
          setView("inbox");
        }}
      />
    );
  }

  if (view === "settings") {
    return (
      <SettingsPanel
        config={config}
        accounts={accounts}
        categories={categories}
        networkEntries={networkEntries}
        onConfigChange={setConfig}
        onSave={handleSaveConfig}
        onTestClassifierConnection={handleTestClassifierConnection}
        onExportData={handleExportData}
        onClose={() => setView("inbox")}
        onAccountsChanged={() => void refreshInboxData()}
        updateStatus={updater.status}
        updateChecking={updater.checking}
        updateInstalling={updater.installing}
        updateInstallError={updater.installError}
        onCheckForUpdates={() => void updater.checkNow()}
        onInstallUpdate={() => void updater.installAndRestart()}
      />
    );
  }

  return (
    <>
      <InboxWorkspace
        key={demoInbox ? "demo" : "live"}
        categories={shownCategories}
        threads={shownThreads}
        accounts={shownAccounts}
        fetchedThreadsById={showDemoData ? BROWSER_DEMO_FETCHED : undefined}
        initialTheme={theme}
        dense={config.layout.density === "compact"}
        isLoadingList={isLoadingList && !demoInbox}
        isSyncing={isSyncing}
        lastSyncedAt={lastSyncedAt}
        shortcutsEnabled={!composeOpen && !replyTarget}
        enableTauriEvents={tauri && !demoInbox}
        api={browserInboxApi}
        onOpenSettings={() => setView("settings")}
        onCompose={() => setComposeOpen(true)}
        onReply={(thread) => setReplyTarget(thread)}
        onThemeChange={setTheme}
        onSyncNow={(accountId) => void handleSyncNow(accountId)}
        renderReplySlot={(ctx) => {
          if (replyTarget?.id !== ctx.thread.id) return null;
          const acct =
            shownAccounts.find((a) => a.id === ctx.thread.account_id) ?? null;
          const lastMsg = ctx.messages[ctx.messages.length - 1];
          const replyTo =
            ctx.thread.participants.find((p) => p.email !== acct?.email) ??
            lastMsg?.from_addr ??
            ctx.thread.participants[0];

          return (
            <ReplyDraftCard
              accountId={ctx.thread.account_id}
              accountEmail={acct?.email}
              threadId={ctx.thread.id}
              subject={ctx.thread.subject}
              to={replyTo ? [replyTo] : []}
              inReplyToMessageId={lastMsg?.id ?? null}
              threadContext={lastMsg?.body_text ?? ctx.thread.snippet}
              privacyBadge={draftPrivacyBadge}
              onGenerateDraft={handleGenerateDraft}
              onSend={handleSendMessage}
              onDiscard={() => setReplyTarget(null)}
              onSent={() => setReplyTarget(null)}
            />
          );
        }}
      />

      <ComposeModal
        isOpen={composeOpen}
        accounts={shownAccounts}
        initialAccountId={shownAccounts[0]?.id ?? null}
        privacyBadge={draftPrivacyBadge}
        onGenerateDraft={handleGenerateDraft}
        onSend={handleSendMessage}
        onClose={() => setComposeOpen(false)}
        onSent={() => setComposeOpen(false)}
      />

      {demoInbox && <DemoInboxBanner onSetUp={() => setView("onboarding")} />}

      {updater.status && shouldShowUpdatePill(updater.status, config) && (
        <UpdatePill
          result={updater.status}
          installing={updater.installing}
          error={updater.installError}
          onInstall={() => void updater.installAndRestart()}
        />
      )}
    </>
  );
}

export default App;
