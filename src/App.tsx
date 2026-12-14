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
  browserFallbackSendMessage,
  createBrowserFallbackInboxApi,
} from "./demoFallback";
import { ComposeModal, ReplyDraftCard } from "./ui/compose";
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

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function resolveInitialTheme(config: AppConfig): InboxTheme {
  return config.layout.theme === "light" ? "light" : "dark";
}

export function App() {
  const tauri = isTauriRuntime();

  const [view, setView] = useState<"inbox" | "settings">("inbox");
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
  const [composeOpen, setComposeOpen] = useState(false);
  const [replyTarget, setReplyTarget] = useState<Thread | null>(null);

  const browserInboxApi = useMemo(
    () => (tauri ? defaultInboxApi : createBrowserFallbackInboxApi()),
    [tauri],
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

  const handleSyncNow = useCallback(
    async (accountId: string) => {
      if (!tauri) {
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
    [tauri, accounts, refreshInboxData],
  );

  // Global Cmd+, opens Settings and Cmd+R triggers sync without reloading webview
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ",") {
        e.preventDefault();
        setView("settings");
      } else if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        void handleSyncNow(ALL_ACCOUNT_ID);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSyncNow]);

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
      if (tauri) {
        return hearthApi.generateDraft(req);
      }
      return browserFallbackGenerateDraft(req);
    },
    [tauri],
  );

  const handleSendMessage = useCallback(
    (req: SendMessageRequest): Promise<SendResult> => {
      if (tauri) {
        return hearthApi.sendMessage(req);
      }
      return browserFallbackSendMessage(req);
    },
    [tauri],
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
      />
    );
  }

  return (
    <>
      <InboxWorkspace
        categories={categories}
        threads={threads}
        accounts={accounts}
        fetchedThreadsById={tauri ? undefined : BROWSER_DEMO_FETCHED}
        initialTheme={theme}
        dense={config.layout.density === "compact"}
        isLoadingList={isLoadingList}
        isSyncing={isSyncing}
        lastSyncedAt={lastSyncedAt}
        shortcutsEnabled={!composeOpen && !replyTarget}
        enableTauriEvents={tauri}
        api={browserInboxApi}
        onOpenSettings={() => setView("settings")}
        onCompose={() => setComposeOpen(true)}
        onReply={(thread) => setReplyTarget(thread)}
        onThemeChange={setTheme}
        onSyncNow={(accountId) => void handleSyncNow(accountId)}
        renderReplySlot={(ctx) => {
          if (replyTarget?.id !== ctx.thread.id) return null;
          const acct =
            accounts.find((a) => a.id === ctx.thread.account_id) ?? null;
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
        accounts={accounts}
        initialAccountId={accounts[0]?.id ?? null}
        privacyBadge={draftPrivacyBadge}
        onGenerateDraft={handleGenerateDraft}
        onSend={handleSendMessage}
        onClose={() => setComposeOpen(false)}
        onSent={() => setComposeOpen(false)}
      />
    </>
  );
}

export default App;
