import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AccountTabSource,
  type AppConfig,
  type Category,
  type OpQueueItem,
  type SendQueueChangedEvent,
  type SenderBundlePref,
  type SenderRule,
  type Space,
  type StorageStatus,
  type Thread,
} from "../contracts";
import { BROWSER_DEMO_STORAGE_STATUS } from "../demoFallback";
import { draftSyncManager } from "../ui/compose/draftSyncManager";
import {
  ALL_ACCOUNT_ID,
  ALL_SPACE_ID,
  classifySyncError,
  computeRetryAtMs,
  isSyncErrorKind,
  isTransientSyncErrorKind,
  mergeSyncIssue,
  parseIsoTimestampMs,
  syncHealthToIssue,
  type AccountSyncIssue,
  type QuitWithQueuedMode,
} from "../ui/inbox";
import type { AccountFolder } from "../ui/inbox/inboxState";
import { shouldShowFirstRun } from "../ui/onboarding";
import { pushNetworkLogEntry, setNetworkLogEntries } from "./networkLogStore";
import type { ZoomAction, ZoomEventSource } from "../ui/shared/zoom";
import type { AppView } from "./appHelpers";

export interface UseLiveAppEventsOptions {
  tauri: boolean;
  storageStatusRef: React.MutableRefObject<StorageStatus>;
  setStorageStatus: React.Dispatch<React.SetStateAction<StorageStatus>>;
  setView: React.Dispatch<React.SetStateAction<AppView>>;
  setConfig: React.Dispatch<React.SetStateAction<AppConfig>>;
  setConfigReady: React.Dispatch<React.SetStateAction<boolean>>;
  setStartupOnboardingChecked: React.Dispatch<React.SetStateAction<boolean>>;
  setAccounts: React.Dispatch<React.SetStateAction<Account[]>>;
  setSpaces: React.Dispatch<React.SetStateAction<Space[]>>;
  setActiveSpaceId: React.Dispatch<React.SetStateAction<string>>;
  setAccountTabSources: React.Dispatch<
    React.SetStateAction<Record<string, AccountTabSource>>
  >;
  setCategories: React.Dispatch<React.SetStateAction<Category[]>>;
  setLastSyncedAt: React.Dispatch<React.SetStateAction<string | null>>;
  setDataIncomplete: React.Dispatch<React.SetStateAction<boolean>>;
  setIsLoadingList: React.Dispatch<React.SetStateAction<boolean>>;
  setIsSyncing: React.Dispatch<React.SetStateAction<boolean>>;
  setSyncFailures: React.Dispatch<
    React.SetStateAction<Record<string, AccountSyncIssue>>
  >;
  setSyncProgress: React.Dispatch<
    React.SetStateAction<
      Record<string, { phase: string; processed: number; total?: number | null }>
    >
  >;
  syncProgressRef: React.MutableRefObject<
    Record<string, { phase: string; processed: number; total?: number | null }>
  >;
  manualSync: React.MutableRefObject<boolean>;
  setUnresolvedOps: React.Dispatch<React.SetStateAction<OpQueueItem[]>>;
  setReconnectingAccountId: React.Dispatch<React.SetStateAction<string | null>>;
  setHearthOAuthAvailable: React.Dispatch<React.SetStateAction<boolean>>;
  setSenderRules: React.Dispatch<React.SetStateAction<SenderRule[]>>;
  setSenderBundlePrefs: React.Dispatch<React.SetStateAction<SenderBundlePref[]>>;
  setClassifyError: React.Dispatch<React.SetStateAction<string | null>>;
  setDemoInbox: React.Dispatch<React.SetStateAction<boolean>>;
  setSentNotice: React.Dispatch<React.SetStateAction<{ message: string } | null>>;
  notificationOpenSeq: React.MutableRefObject<number>;
  setOpenThreadRequest: React.Dispatch<
    React.SetStateAction<{
      threadId: string;
      accountId?: string | null;
      seq: number;
    } | null>
  >;
  setOpenScheduledRequest: React.Dispatch<
    React.SetStateAction<{
      queueId: string;
      accountId?: string | null;
      seq: number;
    } | null>
  >;
  activeFolderRef: React.MutableRefObject<{
    folder: AccountFolder;
    accountId: string;
  }>;
  refreshInboxData: () => Promise<void>;
  reloadLiveAppData: () => Promise<void>;
  loadInboxPages: () => Promise<Thread[]>;
  loadSpamThreads: (accountId?: string | null) => Promise<Thread[]>;
  loadSentThreads: (accountId?: string | null) => Promise<Thread[]>;
  refreshOutbox: () => Promise<unknown>;
  refreshScheduledSends: () => Promise<unknown>;
  refreshBackgroundHelperStatus: () => Promise<unknown>;
  handleSendQueueChangedEvent: (
    payload: SendQueueChangedEvent,
    isActive: () => boolean,
  ) => void;
  setQuitPrompt: React.Dispatch<
    React.SetStateAction<{ queuedCount: number; mode: QuitWithQueuedMode } | null>
  >;
  setQuitInFlightPrompt: React.Dispatch<
    React.SetStateAction<{ inFlightCount: number; message: string } | null>
  >;
  setQuitError: React.Dispatch<React.SetStateAction<string | null>>;
  setQuitSubmitting: React.Dispatch<React.SetStateAction<boolean>>;
  applyZoomAction: (action: ZoomAction, source: ZoomEventSource) => void;
}

export function useLiveAppEvents({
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
}: UseLiveAppEventsOptions) {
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
    const trackedSyncFailureIds = new Set<string>();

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
                needsUserAction: true,
                actionReason: "auth_reconnect_required",
              };
            }
          }
          if (Object.keys(deadTokens).length > 0) {
            for (const id of Object.keys(deadTokens)) trackedSyncFailureIds.add(id);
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
      void Promise.resolve(hearthApi.getSyncStatus?.())
        .then((statuses) => {
          if (!active || !Array.isArray(statuses)) return;
          const nowMs = Date.now();
          const hydrated: Array<[string, AccountSyncIssue | null]> = statuses.map((status) => [
            status.account_id,
            syncHealthToIssue(status, nowMs),
          ]);
          for (const [id, issue] of hydrated) {
            if (issue) trackedSyncFailureIds.add(id);
            else trackedSyncFailureIds.delete(id);
          }
          setSyncFailures((prev) => {
            const next = { ...prev };
            for (const [id, issue] of hydrated) {
              if (issue) {
                next[id] = mergeSyncIssue(prev[id], issue, nowMs);
              } else {
                delete next[id];
              }
            }
            return next;
          });
        })
        .catch(() => {});
      void Promise.resolve(hearthApi.getConnectionsHealth?.())
        .then((health) => {
          if (!active || !health) return;
          if (typeof health.gmail_client?.hearth_oauth_available === "boolean") {
            setHearthOAuthAvailable(health.gmail_client.hearth_oauth_available);
          }
          const nowMs = Date.now();
          const hydrated: Record<string, AccountSyncIssue> = {};
          for (const acctHealth of health.accounts ?? []) {
            const isDeadToken =
              Boolean(acctHealth.reconnect_required) ||
              acctHealth.token === "reconnect_required" ||
              acctHealth.action_reason === "auth_reconnect_required" ||
              (acctHealth.provider === "gmail" &&
                (acctHealth.token === "expired" ||
                  acctHealth.token === "missing")) ||
              (acctHealth.provider === "imap" && acctHealth.token === "missing");
            if (isDeadToken) {
              hydrated[acctHealth.account_id] = {
                kind: "auth_dead_token",
                message: acctHealth.reconnect_reason ?? acctHealth.detail ?? null,
                provider: acctHealth.provider,
                reconnectRequired: true,
                needsUserAction: true,
                actionReason: "auth_reconnect_required",
                firstFailedAtMs: parseIsoTimestampMs(acctHealth.first_failed_at) ?? nowMs,
                pendingOpsCount: acctHealth.pending_ops_count,
              };
            } else if (
              acctHealth.needs_user_action ||
              acctHealth.action_reason === "retry_exhausted"
            ) {
              hydrated[acctHealth.account_id] = {
                kind: "network",
                message: acctHealth.detail ?? null,
                provider: acctHealth.provider,
                reconnectRequired: false,
                needsUserAction: true,
                actionReason: acctHealth.action_reason ?? "retry_exhausted",
                firstFailedAtMs: parseIsoTimestampMs(acctHealth.first_failed_at) ?? nowMs,
                pendingOpsCount: acctHealth.pending_ops_count,
              };
            }
          }
          if (Object.keys(hydrated).length > 0) {
            for (const id of Object.keys(hydrated)) trackedSyncFailureIds.add(id);
            setSyncFailures((prev) => ({ ...prev, ...hydrated }));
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
          if (active) setNetworkLogEntries(logs);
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
    let burstTouchedSpam = false;
    unlisteners.push(() => {
      if (reloadTimer) clearTimeout(reloadTimer);
    });
    register(
      listenHearthEvent(HEARTH_EVENTS.THREAD_UPDATED, (payload) => {
        if (!active) return;
        const catId = payload?.category_id;
        const reason = typeof payload?.reason === "string" ? payload.reason.toLowerCase() : "";
        if (
          catId === "cat-spam" ||
          catId === "spam" ||
          reason.includes("spam") ||
          activeFolderRef.current.folder === "spam"
        ) {
          burstTouchedSpam = true;
        }
        if (reloadTimer) return;
        reloadTimer = setTimeout(() => {
          reloadTimer = null;
          const shouldReloadSpam =
            burstTouchedSpam || activeFolderRef.current.folder === "spam";
          burstTouchedSpam = false;
          if (active) {
            void loadInboxPages().catch(() => {});
            if (shouldReloadSpam) {
              const spamScope =
                activeFolderRef.current.folder === "spam"
                  ? activeFolderRef.current.accountId
                  : ALL_ACCOUNT_ID;
              void loadSpamThreads(spamScope).catch(() => {});
            }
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
          const nowMs = Date.now();
          const retryAtMs = computeRetryAtMs(
            payload.retry_at,
            payload.retry_after_secs,
            nowMs,
          );
          trackedSyncFailureIds.add(payload.account_id);
          setSyncFailures((prev) => ({
            ...prev,
            [payload.account_id]: mergeSyncIssue(
              prev[payload.account_id],
              {
                kind: "rate_limited",
                retryAfterSecs: payload.retry_after_secs ?? null,
                retryAtMs,
                firstFailedAtMs: parseIsoTimestampMs(payload.first_failed_at),
                message: payload.error ?? null,
                needsUserAction: Boolean(payload.needs_user_action),
                actionReason: payload.action_reason ?? null,
                consecutiveFailures: payload.consecutive_failures ?? undefined,
              },
              nowMs,
            ),
          }));
        } else if (!payload.done && payload.phase === "syncing" && payload.processed > 0) {
          // Forward progress clears any prior transient failure streak for this account.
          setSyncFailures((prev) => {
            const curr = prev[payload.account_id];
            if (!curr || curr.kind === "auth_dead_token" || curr.actionReason === "auth_reconnect_required") {
              return prev;
            }
            const copy = { ...prev };
            delete copy[payload.account_id];
            return copy;
          });
        } else if (payload.done) {
          const failed = payload.phase === "failed";
          if (failed) {
            const classified =
              payload.error_kind && isSyncErrorKind(payload.error_kind)
                ? {
                    kind: payload.error_kind,
                    retryAfterSecs: payload.retry_after_secs ?? null,
                    message: payload.error ?? "",
                  }
                : payload.error
                  ? classifySyncError(payload.error)
                  : {
                      kind: "other" as const,
                      retryAfterSecs: payload.retry_after_secs ?? null,
                      message: "",
                    };
            const nowMs = Date.now();
            const retryAtMs = computeRetryAtMs(
              payload.retry_at,
              payload.retry_after_secs ?? classified.retryAfterSecs,
              nowMs,
            );
            const isDeadToken =
              classified.kind === "auth_dead_token" ||
              payload.action_reason === "auth_reconnect_required";
            trackedSyncFailureIds.add(payload.account_id);
            setSyncFailures((prev) => ({
              ...prev,
              [payload.account_id]: mergeSyncIssue(
                prev[payload.account_id],
                {
                  kind: classified.kind,
                  retryAfterSecs: payload.retry_after_secs ?? classified.retryAfterSecs,
                  retryAtMs,
                  firstFailedAtMs: parseIsoTimestampMs(payload.first_failed_at),
                  message: classified.message || null,
                  reconnectRequired: isDeadToken,
                  needsUserAction: Boolean(payload.needs_user_action) || isDeadToken,
                  actionReason:
                    payload.action_reason ??
                    (isDeadToken ? "auth_reconnect_required" : null),
                  consecutiveFailures: payload.consecutive_failures ?? undefined,
                },
                nowMs,
              ),
            }));
          } else {
            trackedSyncFailureIds.delete(payload.account_id);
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
      listenHearthEvent(HEARTH_EVENTS.SYNC_HEALTH_CHANGED, (payload) => {
        if (!active || !payload?.account_id) return;
        const nowMs = Date.now();
        const issue = syncHealthToIssue(payload, nowMs);
        if (!issue) {
          const wasTracked = trackedSyncFailureIds.delete(payload.account_id);
          setSyncFailures((prev) => {
            if (!(payload.account_id in prev)) return prev;
            const copy = { ...prev };
            delete copy[payload.account_id];
            return copy;
          });
          if (wasTracked && payload.state === "idle" && !manualSync.current) {
            void refreshInboxData();
          }
          return;
        }
        trackedSyncFailureIds.add(payload.account_id);
        setSyncFailures((prev) => ({
          ...prev,
          [payload.account_id]: mergeSyncIssue(
            prev[payload.account_id],
            issue,
            nowMs,
          ),
        }));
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
        const resolvedErrorKind =
          payload.error_kind && isSyncErrorKind(payload.error_kind)
            ? payload.error_kind
            : payload.error
              ? classifySyncError(payload.error).kind
              : null;

        if (payload.status === "succeeded" || payload.status === "undone") {
          setUnresolvedOps((prev) =>
            prev.filter((item) => item.op_id !== payload.op_id),
          );
          if (
            !payload.retrying_silently &&
            payload.reverted &&
            Boolean(payload.error || payload.error_kind) &&
            !isTransientSyncErrorKind(resolvedErrorKind)
          ) {
            setSentNotice({
              message: "Couldn't sync action — reverted to previous state",
            });
            void refreshInboxData();
          }
          return;
        }

        if (payload.status === "failed" || resolvedErrorKind) {
          const computedAvailableAt =
            payload.retry_at ??
            (typeof payload.retry_after_secs === "number" &&
            payload.retry_after_secs > 0
              ? new Date(
                  Date.now() + Math.ceil(payload.retry_after_secs) * 1000,
                ).toISOString()
              : null);
          setUnresolvedOps((prev) => {
            const existing = prev.find((item) => item.op_id === payload.op_id);
            const nextItem: OpQueueItem = {
              op_id: payload.op_id,
              account_id: payload.account_id,
              thread_id: payload.thread_id,
              kind: payload.kind ?? existing?.kind ?? "archive",
              status: payload.retrying_silently ? "pending" : payload.status,
              attempts: (existing?.attempts ?? 0) + 1,
              error: payload.error ?? existing?.error ?? null,
              error_kind: resolvedErrorKind ?? existing?.error_kind ?? null,
              retry_after_secs:
                payload.retry_after_secs ?? existing?.retry_after_secs ?? null,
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
                needsUserAction: true,
                actionReason: "auth_reconnect_required",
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
        pushNetworkLogEntry(payload.entry);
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
        if (payload.reconnect_required) {
          trackedSyncFailureIds.add(payload.account_id);
        } else {
          trackedSyncFailureIds.delete(payload.account_id);
        }
        setSyncFailures((prev) => {
          const next = { ...prev };
          if (payload.reconnect_required) {
            next[payload.account_id] = {
              kind: "auth_dead_token",
              message: payload.reason ?? null,
              provider: payload.provider,
              reconnectRequired: true,
              needsUserAction: true,
              actionReason: "auth_reconnect_required",
            };
          } else {
            delete next[payload.account_id];
          }
          return next;
        });
        if (!payload.reconnect_required) {
          setReconnectingAccountId((curr) =>
            curr === payload.account_id ? null : curr,
          );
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
        handleSendQueueChangedEvent(payload, () => active);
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
        trackedSyncFailureIds.delete(accountId);
        setSyncFailures((prev) => {
          if (!(accountId in prev)) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        if (typeof hearthApi.notifySyncTrigger === "function") {
          void Promise.resolve(hearthApi.notifySyncTrigger("token_refreshed")).catch(
            () => {},
          );
        }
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
            const nowMs = Date.now();
            const classified = classifySyncError(err);
            setSyncFailures((prev) => ({
              ...prev,
              [accountId]: mergeSyncIssue(
                prev[accountId],
                {
                  kind: classified.kind,
                  retryAfterSecs: classified.retryAfterSecs,
                  retryAtMs: computeRetryAtMs(null, classified.retryAfterSecs, nowMs),
                  message: classified.message || null,
                  reconnectRequired: classified.kind === "auth_dead_token",
                },
                nowMs,
              ),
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
  }, [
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
  ]);
}
