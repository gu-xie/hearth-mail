import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AppConfig,
  type Category,
  type DarkEmailSenderPref,
  type FetchedThread,
  type OpKind,
  type PrivacyBadge,
  type ThemeMode,
} from "../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  browserFallbackBackgroundHelperApi,
  browserFallbackCancelDraftRequest,
  browserFallbackGenerateDraft,
  browserFallbackQueueSend,
  browserFallbackSendMessage,
  createBrowserFallbackInboxApi,
} from "../../demoFallback";
import { ComposeModal, ReplyDraftCard } from "../compose";
import { draftSyncManager, useDraftSyncState } from "../compose/draftSyncManager";
import { localDraftId } from "../compose/localDraftStore";
import { buildQuotedReplyPayload, messageHeader, replyEnvelope } from "../compose/helpers";
import { ThreadView } from "../thread";
import { renderSafeEmailBody } from "../thread/sanitize";
import {
  GMAIL_SPAM_LABEL,
  SPAM_CATEGORY_ID,
  isSpamThread,
  isUpdatesThread,
  resolveCategories,
  resolveThreadCategory,
  resolveThreadSubCategory,
} from "../inbox/inboxState";
import { openTriageChannel, triageId, type TriageMessage } from "../inbox/triageChannel";
import { isEditableEventTarget } from "../inbox/useInboxShortcuts";
import {
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  offlinePrivacyBadge,
} from "../privacy";
import {
  resolveDarkEmailDimImages,
  resolveDarkEmailMode,
  resolveDarkEmailSenderPrefs,
  resolveSendingDelaySeconds,
  setDarkEmailSenderPref,
} from "../settings/configUtils";
import { Icon } from "../shared/Icon";
import {
  applyPlatformAttribute,
  isWindows,
  staysOnDeviceLabel,
} from "../shared/platform";
import { invokeWindowDrag } from "../shared/windowDrag";
import {
  createZoomActionDeduper,
  dispatchZoomActionOverride,
  isWindowsTopRowAccountDigit,
  readStoredZoomFactor,
  resolveZoomShortcut,
  stepZoomFactor,
  writeStoredZoomFactor,
  type ZoomAction,
  type ZoomEventSource,
} from "../shared/zoom";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useWindowMetrics } from "../../windowMetrics";
import { useWindowsMenuBar } from "../shared/useWindowsMenuBar";
import { openPopout, type PopoutRoute } from "./popout";
import "./popout.css";

const systemLight = typeof window !== "undefined"
  ? window.matchMedia?.("(prefers-color-scheme: light)")
  : undefined;

function watchAppearance(update: () => void) {
  systemLight?.addEventListener("change", update);
  return () => systemLight?.removeEventListener("change", update);
}

function readStoredThemeMode(browserDemo: boolean): ThemeMode {
  if (typeof window === "undefined") return "system";
  if (browserDemo) {
    const param = new URLSearchParams(window.location.search).get("theme");
    if (param === "dark" || param === "light" || param === "system") return param;
  }
  try {
    const parsed = JSON.parse(localStorage.getItem("hearth.appearance") ?? "{}");
    if (parsed?.theme === "system" || parsed?.theme === "dark" || parsed?.theme === "light") {
      return parsed.theme;
    }
  } catch {
    // Storage may be unavailable or contain older data.
  }
  return "system";
}

function resolveClassifierPrivacyBadge(
  config: AppConfig | null,
  providerId?: string | null,
): PrivacyBadge | null {
  const normalized = providerId?.trim();
  if (!normalized) return null;
  if (normalized === "off" || normalized === "local-rules" || normalized === "rules") {
    return offlinePrivacyBadge();
  }
  const profile = config?.classifier.profiles[normalized];
  return profile ? getClassifierProfilePrivacyBadge(profile) : null;
}

export function PopoutHost({
  route,
  browserDemo = false,
}: {
  route: PopoutRoute;
  browserDemo?: boolean;
}) {
  const sent = useRef(false);
  const closeRef = useRef<null | (() => Promise<boolean>)>(null);
  const [config, setConfig] = useState<AppConfig | null>(() =>
    browserDemo ? BROWSER_DEMO_CONFIG : null,
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>(() =>
    readStoredThemeMode(browserDemo),
  );
  const [privacyBadge, setPrivacyBadge] = useState<PrivacyBadge | null>(() => {
    if (!browserDemo) return null;
    const profile = BROWSER_DEMO_CONFIG.drafting.profiles[BROWSER_DEMO_CONFIG.drafting.active];
    return profile ? getDraftProfilePrivacyBadge(profile) : null;
  });
  const [configLoaded, setConfigLoaded] = useState(browserDemo);
  const [helperActive, setHelperActive] = useState<boolean>(true);
  const [zoom, setZoom] = useState(() => readStoredZoomFactor());
  const zoomDeduperRef = useRef(createZoomActionDeduper());
  const applyZoomAction = useCallback((action: ZoomAction, source: ZoomEventSource) => {
    if (!zoomDeduperRef.current.shouldApply(source, action)) return;
    if (dispatchZoomActionOverride(action)) return;
    setZoom((previous) => stepZoomFactor(previous, action));
  }, []);
  const [accounts, setAccounts] = useState<Account[]>(() =>
    browserDemo ? BROWSER_DEMO_ACCOUNTS : [],
  );
  const [categories, setCategories] = useState<Category[]>(() =>
    browserDemo ? BROWSER_DEMO_CATEGORIES : [],
  );
  const resolvedCategories = useMemo(
    () => resolveCategories(categories),
    [categories],
  );
  const resolvedCategoriesRef = useRef<Category[]>(resolvedCategories);
  resolvedCategoriesRef.current = resolvedCategories;
  const [isDemoFallback, setIsDemoFallback] = useState(browserDemo);
  const isDemoFallbackRef = useRef(browserDemo);
  isDemoFallbackRef.current = isDemoFallback;
  const demoFallbackPromise = useRef<Promise<boolean> | null>(null);
  const [thread, setThread] = useState<FetchedThread | null>(() =>
    browserDemo && route.kind !== "compose" ? (BROWSER_DEMO_FETCHED[route.id] ?? null) : null,
  );
  const demoUndoSnapshot = useRef<FetchedThread | null>(null);
  const [error, setError] = useState<string | null>(() =>
    browserDemo && route.kind !== "compose" && !BROWSER_DEMO_FETCHED[route.id]
      ? "Could not load this conversation."
      : null,
  );
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  const [lastOp, setLastOp] = useState<string | null>(null);
  const lastOpRef = useRef<string | null>(null);
  const undoPending = useRef(new Set<string>());
  const ownOps = useRef(new Set<string>());
  const triageChannel = useRef<BroadcastChannel | null>(null);
  const refreshGeneration = useRef(0);
  const categoryRefreshGen = useRef(0);
  const unknownCategoryIdsRef = useRef(new Set<string>());
  const light = useSyncExternalStore(watchAppearance, () => !!systemLight?.matches, () => false);
  const resolvedTheme = themeMode === "system" ? (light ? "light" : "dark") : themeMode;
  const draftSync = useDraftSyncState();

  useEffect(() => {
    draftSyncManager.setDemoMode(browserDemo || isDemoFallback);
  }, [browserDemo, isDemoFallback]);

  useEffect(() => {
    if (browserDemo || isDemoFallback) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void draftSyncManager.refreshState();
    void listenHearthEvent(HEARTH_EVENTS.DRAFT_SYNC_STATE_CHANGED, (next) => {
      if (active) draftSyncManager.setState(next);
    })
      .then((fn) => {
        if (active) dispose = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      dispose?.();
    };
  }, [browserDemo, isDemoFallback]);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    applyPlatformAttribute();
    document.documentElement.dataset.theme = resolvedTheme;
    delete document.documentElement.dataset.palette;
    if (!browserDemo) {
      document.documentElement.dataset.tauri = "true";
    } else {
      delete document.documentElement.dataset.tauri;
    }
  }, [resolvedTheme, browserDemo]);

  useWindowMetrics(!browserDemo, zoom);
  useWindowsMenuBar(!browserDemo);
  useEffect(() => {
    if (typeof window === "undefined") return;
    writeStoredZoomFactor(zoom);
    if (!browserDemo) {
      void hearthApi.setZoom(zoom).catch(() => {});
    } else if (typeof document !== "undefined") {
      const style = document.documentElement.style as CSSStyleDeclaration & {
        zoom?: string;
      };
      style.zoom = zoom === 1 ? "" : String(zoom);
    }
  }, [browserDemo, zoom]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const zoomAction = resolveZoomShortcut(event);
      if (zoomAction) {
        event.preventDefault();
        applyZoomAction(zoomAction, "keydown");
        return;
      }
      if (isWindowsTopRowAccountDigit(event) && event.key === "0") {
        event.preventDefault();
        return;
      }
      if (
        !browserDemo &&
        !event.isComposing &&
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        event.key === ","
      ) {
        event.preventDefault();
        if (event.repeat) return;
        void hearthApi.openMainSettings().catch(() => {});
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onGlobalKeyDown, true);
    };
  }, [browserDemo, applyZoomAction]);
  useEffect(() => {
    if (browserDemo) return;
    let active = true; let dispose: (() => void) | undefined;
    void getCurrentWindow().listen<ZoomAction>(HEARTH_EVENTS.ZOOM, ({ payload: action }) => {
      if (!active) return;
      applyZoomAction(action, "menu");
    }).then((fn) => { if (active) dispose = fn; else fn(); }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [browserDemo, applyZoomAction]);
  const refreshCategories = useCallback(() => {
    if (browserDemo || typeof hearthApi.listCategories !== "function") return;
    const generation = ++categoryRefreshGen.current;
    void hearthApi.listCategories().then(async (result) => {
      if (generation !== categoryRefreshGen.current) return;
      if (result.length === 0) {
        const demo = demoFallbackPromise.current
          ? await demoFallbackPromise.current
          : isDemoFallbackRef.current;
        if (generation !== categoryRefreshGen.current) return;
        setCategories(demo ? BROWSER_DEMO_CATEGORIES : result);
        return;
      }
      setCategories(result);
    }).catch(() => {
      // Retain existing or default split categories when category refresh fails.
    });
  }, [browserDemo]);
  useEffect(() => {
    if (browserDemo) return;
    let active = true;
    const applyConfig = (cfg: AppConfig) => {
      setConfig(cfg);
      setThemeMode(cfg.layout.theme);
      const profile = cfg.drafting.profiles[cfg.drafting.active];
      setPrivacyBadge(profile ? getDraftProfilePrivacyBadge(profile) : null);
      setConfigLoaded(true);
    };
    void hearthApi.getConfig().then((cfg) => {
      if (active) applyConfig(cfg);
    }).catch(() => {});
    let dispose: (() => void) | undefined;
    void listenHearthEvent(HEARTH_EVENTS.CONFIG_UPDATED, (payload) => {
      if (!active) return;
      applyConfig(payload.config);
      unknownCategoryIdsRef.current.clear();
      refreshCategories();
    }).then((fn) => { if (active) dispose = fn; else fn(); }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [browserDemo, refreshCategories]);
  const refresh = useCallback(() => {
    if (route.kind === "compose") return;
    if (browserDemo) {
      const found = BROWSER_DEMO_FETCHED[route.id] ?? null;
      setThread(found);
      setError(found ? null : "Could not load this conversation.");
      return;
    }
    const generation = ++refreshGeneration.current;
    void hearthApi.getThread(route.id).then((result) => {
      if (generation === refreshGeneration.current) setThread(result);
    }).catch(async () => {
      const demo = await (demoFallbackPromise.current ?? Promise.resolve(false));
      if (demo) {
        try {
          const fallbackApi = createBrowserFallbackInboxApi();
          const fallbackThread = fallbackApi.getThread ? await fallbackApi.getThread(route.id) : null;
          if (fallbackThread && generation === refreshGeneration.current) {
            setThread(fallbackThread);
          }
          if (fallbackThread) return;
        } catch {
          // Not a demo thread either; report standard load error.
        }
      }
      if (generation === refreshGeneration.current) setError("Could not load this conversation.");
    });
  }, [browserDemo, route.kind, route.id]);
  useEffect(() => {
    if (browserDemo) return;
    let active = true;
    unknownCategoryIdsRef.current.clear();
    const accountsCheck = hearthApi.listAccounts().then((result) => {
      const demo = result.length === 0;
      if (active) {
        setIsDemoFallback(demo);
        setAccounts(demo ? BROWSER_DEMO_ACCOUNTS : result);
      }
      return demo;
    }).catch(() => {
      if (active) setError("Could not load accounts.");
      return false;
    });
    demoFallbackPromise.current = accountsCheck;
    refreshCategories();
    refresh();
    return () => {
      active = false;
      refreshGeneration.current++;
      categoryRefreshGen.current++;
    };
  }, [browserDemo, refresh, refreshCategories]);
  useEffect(() => {
    if (browserDemo) return;
    let dispose: (() => void) | undefined;
    let active = true;
    void listenHearthEvent(HEARTH_EVENTS.THREAD_UPDATED, (event) => {
      if (event.thread_id !== route.id) return;
      if (event.category_id !== undefined) {
        setThread((prev) =>
          prev && prev.thread.id === event.thread_id
            ? {
                ...prev,
                thread: { ...prev.thread, category_id: event.category_id ?? null },
              }
            : prev,
        );
        if (
          event.category_id &&
          !isSpamThread({ category_id: event.category_id, label_ids: [] }) &&
          !resolveThreadCategory(event.category_id, resolvedCategoriesRef.current)
        ) {
          unknownCategoryIdsRef.current.add(event.category_id);
          refreshCategories();
        }
      }
      refresh();
    }).then((fn) => { if (active) dispose = fn; else fn(); }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [browserDemo, refresh, refreshCategories, route.id]);
  useEffect(() => {
    if (browserDemo) return;
    const categoryId = thread?.thread.category_id;
    if (!categoryId || (thread && isSpamThread(thread.thread))) return;
    if (resolveThreadCategory(categoryId, resolvedCategories)) {
      unknownCategoryIdsRef.current.delete(categoryId);
      return;
    }
    if (unknownCategoryIdsRef.current.has(categoryId)) return;
    unknownCategoryIdsRef.current.add(categoryId);
    refreshCategories();
  }, [browserDemo, refreshCategories, resolvedCategories, thread]);
  useEffect(() => {
    const title = route.kind === "compose" ? "New Message" : thread?.thread.subject || "Thread";
    const fullTitle = route.kind === "reply" ? `Re: ${title}` : title;
    if (browserDemo) {
      if (typeof document !== "undefined") document.title = fullTitle;
      return;
    }
    void getCurrentWindow().setTitle(fullTitle).catch(() => {});
  }, [browserDemo, route.kind, thread]);
  useEffect(() => {
    if (browserDemo || route.kind === "thread") return;
    let dispose: (() => void) | undefined;
    let active = true;
    void getCurrentWindow().onCloseRequested(async (event) => {
      if (sent.current) return;
      if (!closeRef.current && errorRef.current) return;
      let saved = false;
      try { saved = closeRef.current ? await closeRef.current() : false; } catch { /* keep the window open */ }
      if (!saved) {
        event.preventDefault();
        setError("Draft is busy or could not be saved. Please retry.");
        return;
      }
      if (!isDemoFallbackRef.current) {
        const closingDraftId =
          route.kind === "compose"
            ? route.id
            : route.accountId
              ? localDraftId(false, route.accountId, route.id)
              : null;
        if (closingDraftId) {
          await draftSyncManager.flushPushOnWindowClose(closingDraftId);
        }
      }
    }).then((fn) => { if (active) dispose = fn; else fn(); });
    return () => { active = false; dispose?.(); };
  }, [browserDemo, route.kind]);
  const close = () => {
    if (browserDemo) return;
    void getCurrentWindow().close();
  };
  useEffect(() => {
    if (browserDemo || route.kind !== "thread") return;
    const setCurrent = (id: string | null) => { lastOpRef.current = id; setLastOp(id); };
    const channel = openTriageChannel((message) => {
      if (message.type === "history") setCurrent(message.latest);
      if (message.type === "started") setCurrent(message.id);
      if (message.type === "removed" || message.type === "error") {
        undoPending.current.delete(message.id);
        const owned = ownOps.current.delete(message.id);
        const wasCurrent = lastOpRef.current === message.id;
        if (wasCurrent) {
          setCurrent(null);
          channel?.postMessage({ type: "history-request" } satisfies TriageMessage);
        }
        if (message.type === "error" && (owned || wasCurrent)) setError("Could not update this conversation.");
        if (owned || wasCurrent || message.type === "removed") refresh();
      }
      if (message.type === "settled") {
        ownOps.current.delete(message.id);
        if (message.threadId === route.id) refresh();
      }
      if (message.type === "retry") {
        undoPending.current.delete(message.id);
        setCurrent(message.id);
        setError("Could not undo this action. Try again.");
      }
    });
    triageChannel.current = channel;
    channel?.postMessage({ type: "history-request" } satisfies TriageMessage);
    return () => { channel?.close(); if (triageChannel.current === channel) triageChannel.current = null; };
  }, [browserDemo, refresh, route.kind, route.id]);
  const undo = useCallback(() => {
    if (browserDemo) {
      if (demoUndoSnapshot.current) {
        setThread(demoUndoSnapshot.current);
        demoUndoSnapshot.current = null;
      }
      lastOpRef.current = null;
      setLastOp(null);
      return;
    }
    const id = lastOpRef.current;
    if (!id || undoPending.current.has(id) || !triageChannel.current) return;
    undoPending.current.add(id);
    triageChannel.current.postMessage({ type: "undo", id } satisfies TriageMessage);
  }, [browserDemo]);
  const triage = useCallback((kind: OpKind) => {
    if (browserDemo) {
      if (!thread) return;
      demoUndoSnapshot.current = thread;
      const nextThread = {
        ...thread.thread,
        is_archived:
          kind === "archive"
            ? true
            : kind === "unarchive" || kind === "mark_spam" || kind === "unmark_spam"
              ? false
              : thread.thread.is_archived,
        is_trashed: kind === "trash" ? true : kind === "untrash" ? false : thread.thread.is_trashed,
        is_starred: kind === "star" ? true : kind === "unstar" ? false : thread.thread.is_starred,
        is_unread: kind === "mark_unread" ? true : kind === "mark_read" ? false : thread.thread.is_unread,
        category_id:
          kind === "mark_spam"
            ? SPAM_CATEGORY_ID
            : kind === "unmark_spam"
              ? null
              : thread.thread.category_id,
        label_ids:
          kind === "mark_spam"
            ? [...thread.thread.label_ids.filter((id) => id !== "INBOX" && id !== GMAIL_SPAM_LABEL), GMAIL_SPAM_LABEL]
            : kind === "unmark_spam"
              ? [...thread.thread.label_ids.filter((id) => id !== GMAIL_SPAM_LABEL && id !== "INBOX"), "INBOX"]
              : thread.thread.label_ids,
      };
      setThread({ ...thread, thread: nextThread });
      const id = triageId();
      lastOpRef.current = id;
      setLastOp(id);
      return;
    }
    if (!thread || !triageChannel.current) { setError("Could not update this conversation."); return; }
    const id = triageId();
    ownOps.current.add(id);
    lastOpRef.current = id;
    setLastOp(id);
    triageChannel.current.postMessage({ type: "triage", id, threadId: thread.thread.id, kind } satisfies TriageMessage);
  }, [browserDemo, thread]);
  useEffect(() => {
    if (route.kind !== "thread") return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        isEditableEventTarget(event.target) ||
        isEditableEventTarget(document.activeElement)
      ) {
        return;
      }
      const lower = event.key.toLowerCase();
      if (!event.shiftKey && lower === "z") {
        event.preventDefault();
        undo();
      } else if (
        event.key === "#" ||
        (!event.shiftKey &&
          (event.key === "Delete" || event.key === "Backspace" || lower === "d"))
      ) {
        event.preventDefault();
        triage("trash");
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [route.kind, undo, triage]);
  const titlebarLabel =
    route.kind === "compose"
      ? "New Message"
      : route.kind === "reply"
        ? `Re: ${thread?.thread.subject || "Reply"}`
        : "Thread";

  const account = accounts.find(
    (a) => a.id === (route.kind === "compose" ? route.accountId : thread?.thread.account_id),
  );
  const titlebarIcon =
    route.kind === "compose" ? "mail" : route.kind === "reply" ? "reply" : "inbox";

  const handleTitlebarMouseDown = (event: React.MouseEvent<HTMLElement>) => {
    if (browserDemo) return;
    if (event.button !== 0 || event.detail > 1) return;
    if (!isWindows() && event.clientX > 0 && event.clientX < 88) return;
    if ((event.target as HTMLElement).closest("button, a, input, select")) return;
    event.preventDefault?.();
    event.nativeEvent?.stopPropagation?.();
    invokeWindowDrag();
  };

  const titlebar = (
    <header
      className="popout-titlebar"
      data-tauri-drag-region
      onMouseDown={handleTitlebarMouseDown}
    >
      <span className="popout-titlebar-icon" aria-hidden="true" data-tauri-drag-region>
        <Icon name={titlebarIcon} size={14} />
      </span>
      <span
        className={`popout-title${route.kind === "thread" ? " popout-title-quiet" : ""}`}
        data-tauri-drag-region
      >
        {titlebarLabel}
      </span>
      <div className="popout-titlebar-meta" data-tauri-drag-region>
        {route.kind === "thread" && account && (
          <span className="popout-titlebar-account" data-tauri-drag-region>
            {account.email}
          </span>
        )}
      </div>
    </header>
  );

  const errorBanner = error ? (
    <div className="popout-alert" role="alert">
      <span className="popout-alert-icon" aria-hidden="true">
        <Icon name="warning" size={14} />
      </span>
      <span className="popout-alert-text">{error}</span>
      <button
        type="button"
        className="popout-alert-dismiss"
        onClick={() => setError(null)}
        aria-label="Dismiss error"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  ) : null;

  const demoPrivacyBadge: PrivacyBadge = {
    scope: "on_this_mac",
    host: "127.0.0.1",
    label: staysOnDeviceLabel(),
    leaves_device: false,
    is_cloud: false,
  };
  const effectivePrivacyBadge = isDemoFallback
    ? (privacyBadge ?? demoPrivacyBadge)
    : (configLoaded ? privacyBadge : null);
  const effectiveConfig = config ?? (isDemoFallback ? BROWSER_DEMO_CONFIG : null);
  const darkEmailMode = resolveDarkEmailMode(effectiveConfig);
  const darkEmailDimImages = resolveDarkEmailDimImages(effectiveConfig);
  const darkEmailSenderPrefs = useMemo(
    () => resolveDarkEmailSenderPrefs(effectiveConfig),
    [effectiveConfig?.layout.dark_email_sender_prefs],
  );
  const effectiveSendDelaySeconds = isDemoFallback
    ? 0
    : resolveSendingDelaySeconds(effectiveConfig);
  const configHelperEnabled =
    effectiveConfig?.sending?.background_send_helper_enabled ?? true;
  useEffect(() => {
    let active = true;
    const refreshHelperStatus = () => {
      if (isDemoFallback || browserDemo) {
        void browserFallbackBackgroundHelperApi
          .getStatus()
          .then((status) => {
            if (active) {
              setHelperActive(
                configHelperEnabled && status.enabled && status.registered && !status.os_disabled,
              );
            }
          })
          .catch(() => {
            if (active) setHelperActive(configHelperEnabled);
          });
        return;
      }
      if (typeof hearthApi.getBackgroundSendHelperStatus !== "function") {
        setHelperActive(configHelperEnabled);
        return;
      }
      void hearthApi
        .getBackgroundSendHelperStatus()
        .then((status) => {
          if (active) {
            setHelperActive(
              configHelperEnabled && status.enabled && status.registered && !status.os_disabled,
            );
          }
        })
        .catch(() => {
          if (active) setHelperActive(configHelperEnabled);
        });
    };
    refreshHelperStatus();
    if (typeof window !== "undefined") {
      window.addEventListener("focus", refreshHelperStatus);
    }
    return () => {
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", refreshHelperStatus);
      }
    };
  }, [browserDemo, isDemoFallback, configHelperEnabled]);
  const activeDraftProfile = effectiveConfig
    ? effectiveConfig.drafting.profiles[effectiveConfig.drafting.active]
    : undefined;
  const draftingEnabled = isDemoFallback || activeDraftProfile?.kind !== "off";
  const autoDraftOnOpen = isDemoFallback || configLoaded;
  const autoDraftOnReply = isDemoFallback
    ? true
    : (effectiveConfig?.drafting.auto_draft_on_reply ?? false);
  const threadCategory = useMemo(
    () => resolveThreadCategory(thread?.thread.category_id, resolvedCategories),
    [thread?.thread.category_id, resolvedCategories],
  );
  const threadSubCategory = useMemo(
    () =>
      thread && isUpdatesThread(thread.thread)
        ? resolveThreadSubCategory(thread.thread, categories)
        : null,
    [thread, categories],
  );
  const threadAiPrivacyBadge = useMemo(
    () => resolveClassifierPrivacyBadge(effectiveConfig, thread?.thread.ai_provider_id),
    [effectiveConfig, thread?.thread.ai_provider_id],
  );

  const handleOpenAiSettings = useCallback(() => {
    if (browserDemo) return;
    void hearthApi.openMainSettings().catch(() => {});
  }, [browserDemo]);

  const handleSetDarkEmailSenderPref = useCallback(
    (senderEmail: string, pref: DarkEmailSenderPref | null) => {
      setConfig((prev) => {
        const base = prev ?? (isDemoFallbackRef.current ? BROWSER_DEMO_CONFIG : null);
        if (!base) return prev;
        const next = setDarkEmailSenderPref(base, senderEmail, pref);
        if (next === base) return prev;
        if (!browserDemo && !isDemoFallbackRef.current) {
          void hearthApi
            .saveConfig(next)
            .then((saved) => setConfig(saved))
            .catch(() => setConfig(prev));
        }
        return next;
      });
    },
    [browserDemo],
  );

  if (route.kind === "compose") return <div className="popout-host" data-popout-kind="compose">
    {titlebar}
    {errorBanner}
    <div className="popout-body">
      <ComposeModal
        closeRef={closeRef}
        demoMode={isDemoFallback}
        releaseAttachmentsOnDiscard
        onDiscard={() => { sent.current = true; }}
        privacyBadge={effectivePrivacyBadge}
        autoDraftOnOpen={autoDraftOnOpen}
        autoDraftOnReply={autoDraftOnReply}
        draftingEnabled={draftingEnabled}
        isOpen
        draftId={route.id}
        accounts={accounts}
        initialAccountId={route.accountId}
        onOpenAiSettings={handleOpenAiSettings}
        onGenerateDraft={isDemoFallback ? browserFallbackGenerateDraft : undefined}
        onCancelDraftRequest={isDemoFallback ? browserFallbackCancelDraftRequest : undefined}
        onSend={isDemoFallback ? browserFallbackSendMessage : undefined}
        onSendWithIdempotency={isDemoFallback ? browserFallbackSendMessage : undefined}
        sendDelaySeconds={effectiveSendDelaySeconds}
        helperActive={helperActive}
        onQueueSend={isDemoFallback ? browserFallbackQueueSend : hearthApi.queueSend}
        onQueued={() => { sent.current = true; close(); }}
        onCheckSent={isDemoFallback ? async (idempotency_key) => ({
          idempotency_key,
          status: "failed",
          found_in_sent: false,
          provider_message_id: null,
          error_message: "Demo mode: no email was sent.",
        }) : undefined}
        onClose={close}
        onSent={() => { sent.current = true; close(); }}
        draftSyncState={isDemoFallback ? null : draftSync.state}
        onScheduleDraftSyncPush={(id) => draftSyncManager.schedulePush(id, "edit")}
        onFlushDraftSyncPush={(id, trigger) => {
          if (trigger === "close") {
            void draftSyncManager.flushPushOnWindowClose(id);
          } else {
            draftSyncManager.flushPush(id, trigger ?? "save_now");
          }
        }}
        onDeleteRemoteGmailDraft={(acctId, gId) => {
          void draftSyncManager.deleteRemoteDraftOnWindowClose(acctId, gId);
        }}
        onResolveGmailConflict={async (id, choice) => {
          await draftSyncManager.resolveGmailDraftConflict(id, choice);
        }}
      />
    </div>
  </div>;
  const openReplyWindow = () => {
    if (!thread) return;
    if (browserDemo) return;
    void openPopout({ kind: "reply", id: thread.thread.id, accountId: thread.thread.account_id }).catch(() =>
      setError("Could not open the reply window."),
    );
  };
  const message = thread?.messages[thread.messages.length - 1];
  const isReplyRoute = route.kind === "reply";
  const replySelfAddress = account
    ? account.display_name
      ? `${account.display_name} <${account.email}>`
      : account.email
    : null;
  const threadIsSpam = Boolean(thread && isSpamThread(thread.thread));
  const loadRemoteImagesByDefault = threadIsSpam
    ? false
    : (effectiveConfig?.privacy.load_remote_images_by_default ?? true);
  return <div className="popout-host" data-popout-kind={route.kind}>
    {titlebar}
    {errorBanner}
    <div className="popout-body">
      {isReplyRoute ? (
        thread && account ? (
          <ReplyDraftCard
            closeRef={closeRef}
            demoMode={isDemoFallback}
            releaseAttachmentsOnDiscard
            privacyBadge={effectivePrivacyBadge}
            autoDraftOnOpen={autoDraftOnOpen}
            autoDraftOnReply={autoDraftOnReply}
            draftingEnabled={draftingEnabled}
            draftId={localDraftId(isDemoFallback, thread.thread.account_id, thread.thread.id)}
            accounts={accounts}
            accountId={thread.thread.account_id}
            accountEmail={account?.email}
            selfAddress={replySelfAddress}
            threadCategory={threadCategory?.name ?? thread.thread.category_id ?? null}
            threadId={thread.thread.id}
            subject={thread.thread.subject}
            to={replyEnvelope(message, accounts.map((a) => a.email), "reply").to}
            message={message}
            quotedReply={buildQuotedReplyPayload(message)}
            selfEmails={accounts.map((a) => a.email)}
            inReplyToMessageId={messageHeader(message?.headers_json, "message-id")}
            threadContext={message ? renderSafeEmailBody(message) : thread.thread.snippet}
            onOpenAiSettings={handleOpenAiSettings}
            onGenerateDraft={isDemoFallback ? browserFallbackGenerateDraft : undefined}
            onCancelDraftRequest={isDemoFallback ? browserFallbackCancelDraftRequest : undefined}
            onSend={isDemoFallback ? browserFallbackSendMessage : undefined}
            sendDelaySeconds={effectiveSendDelaySeconds}
            helperActive={helperActive}
            onQueueSend={isDemoFallback ? browserFallbackQueueSend : hearthApi.queueSend}
            onQueued={() => { sent.current = true; close(); }}
            onCollapse={close}
            onDiscard={() => { sent.current = true; close(); }}
            onSent={() => { sent.current = true; close(); }}
            draftSyncState={isDemoFallback ? null : draftSync.state}
            onScheduleDraftSyncPush={(id) => draftSyncManager.schedulePush(id, "edit")}
            onFlushDraftSyncPush={(id, trigger) => {
              if (trigger === "close") {
                void draftSyncManager.flushPushOnWindowClose(id);
              } else {
                draftSyncManager.flushPush(id, trigger ?? "save_now");
              }
            }}
            onDeleteRemoteGmailDraft={(acctId, gId) => {
              void draftSyncManager.deleteRemoteDraftOnWindowClose(acctId, gId);
            }}
            onResolveGmailConflict={async (id, choice) => {
              await draftSyncManager.resolveGmailDraftConflict(id, choice);
            }}
          />
        ) : (
          <div className="popout-state" role="status" aria-live="polite">
            <span className="popout-state-icon" aria-hidden="true">
              <Icon name={error ? "warning" : "reply"} size={20} />
            </span>
            <p className="popout-state-title">
              {error ? "Unable to open reply" : "Loading conversation…"}
            </p>
            <p className="popout-state-detail">
              {error
                ? "The conversation could not be loaded right now."
                : "Preparing the thread context for your reply."}
            </p>
            {error && (
              <button
                type="button"
                className="hearth-btn-ghost"
                onClick={() => {
                  setError(null);
                  refresh();
                }}
              >
                Retry
              </button>
            )}
          </div>
        )
      ) : !thread && error ? (
        <div className="popout-state" role="status" aria-live="polite">
          <span className="popout-state-icon" aria-hidden="true">
            <Icon name="warning" size={20} />
          </span>
          <p className="popout-state-title">Unable to load conversation</p>
          <p className="popout-state-detail">
            The conversation could not be loaded right now.
          </p>
          <button
            type="button"
            className="hearth-btn-ghost"
            onClick={() => {
              setError(null);
              refresh();
            }}
          >
            Retry
          </button>
        </div>
      ) : (
        <ThreadView
          thread={thread}
          account={account ?? null}
          category={threadCategory}
          subCategory={threadSubCategory}
          isLoading={!thread && !error}
          aiPrivacyBadge={threadAiPrivacyBadge}
          isSpam={threadIsSpam}
          loadRemoteImagesByDefault={loadRemoteImagesByDefault}
          theme={resolvedTheme}
          darkEmailMode={darkEmailMode}
          darkEmailDimImages={darkEmailDimImages}
          darkEmailSenderPrefs={darkEmailSenderPrefs}
          onSetDarkEmailSenderPref={handleSetDarkEmailSenderPref}
          onArchive={() => void triage("archive")}
          onTrash={() => void triage("trash")}
          onMarkSpam={() => void triage("mark_spam")}
          onUnmarkSpam={() => void triage("unmark_spam")}
          onToggleStar={() => void triage(thread?.thread.is_starred ? "unstar" : "star")}
          onToggleUnread={() => void triage(thread?.thread.is_unread ? "mark_read" : "mark_unread")}
          onReply={openReplyWindow}
          onReplyAll={openReplyWindow}
          onForward={openReplyWindow}
        />
      )}
      {lastOp && (
        <div className="popout-undo-toast" role="status" aria-live="polite">
          <span className="popout-undo-label">Action applied</span>
          <button
            type="button"
            className="popout-undo-btn"
            onClick={undo}
            title="Undo last action (Z)"
          >
            <span>Undo</span>
            <KeyboardHint>Z</KeyboardHint>
          </button>
        </div>
      )}
    </div>
  </div>;
}
