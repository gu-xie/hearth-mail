import { Icon, type IconName } from "../shared/Icon";
import {
  formatShortcut,
  getPlatform,
  isPlatformModOnly,
  whatLeftMyDeviceTitle,
} from "../shared/platform";
import { KeyboardHint } from "../shared/KeyboardHint";
import { hasOpenModalLayer } from "../shared/modalLayerStack";
import {
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../shared/windowDrag";
import {
  WindowControls,
  isWindowsCustomChromeActive,
} from "../shared/WindowControls";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  type DraftSyncState,
  type NetworkLogEntry,
  type SenderRule,
  type Space,
  type UpdateCheckResult,
} from "../../contracts";
import { NetworkLogView } from "../privacy/NetworkLogView";
import {
  AccountsConnectionsSettings,
  type DraftSyncSettingsApi,
} from "./AccountsConnectionsSettings";
import { mergeNetworkLogEntry } from "../privacy/networkLogUtils";
import {
  ClassifierBackfillContext,
  type ClassifierConnectionTestResult,
} from "./AiClassifierSettings";
import {
  type DraftConnectionTestResult,
  type GhostTextTestResult,
} from "./AiDraftingSettings";
import { AiSettings, type AiSubtabId } from "./AiSettings";
import {
  CalendarSettings,
  resolveCalendarConfig,
  type CalendarSettingsApi,
} from "./CalendarSettings";
import { ContactsSettings, type ContactsSettingsApi } from "./ContactsSettings";
import { LayoutSettings } from "./LayoutSettings";
import { NotificationsSettings } from "./NotificationsSettings";
import { PrivacyControlsSettings } from "./PrivacyControlsSettings";
import { SelfAliasesSettings } from "./SelfAliasesSettings";
import {
  SendingSettings,
  type BackgroundSendHelperApi,
} from "./SendingSettings";
import { SpacesSettings, type SpacesSettingsApi } from "./SpacesSettings";
import { UpdatesSettings } from "./UpdatesSettings";
import {
  searchSettingsIndex,
  type SettingsSearchItem,
} from "./settingsIndex";
import {
  DEFAULT_APP_CONFIG,
  formatSendDelayLabel,
  resolveSendingDelaySeconds,
  stripSecretsFromConfig,
  validateAppConfig,
} from "./configUtils";
import "./settings.css";

export type SettingsTabId =
  | "accounts"
  | "spaces"
  | "calendar"
  | "contacts"
  | "sending"
  | "ai"
  | "classification"
  | "drafting"
  | "notifications"
  | "layout"
  | "privacy_controls"
  | "updates"
  | "network_log";

export type NormalizedSettingsTabId = Exclude<
  SettingsTabId,
  "classification" | "drafting"
>;

export function normalizeSettingsTab(tab: SettingsTabId): {
  tab: NormalizedSettingsTabId;
  aiSubtab?: AiSubtabId;
} {
  if (tab === "classification") {
    return { tab: "ai", aiSubtab: "classifier" };
  }
  if (tab === "drafting") {
    return { tab: "ai", aiSubtab: "general" };
  }
  if (tab === "ai") {
    return { tab: "ai", aiSubtab: "classifier" };
  }
  return { tab };
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as Partial<HTMLElement>;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable) {
    return true;
  }
  if (typeof el.closest === "function") {
    return Boolean(
      el.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"]',
      ),
    );
  }
  return false;
}

const ORDERED_SETTINGS_TABS: readonly NormalizedSettingsTabId[] = [
  "accounts",
  "spaces",
  "calendar",
  "contacts",
  "sending",
  "ai",
  "notifications",
  "layout",
  "privacy_controls",
  "network_log",
  "updates",
];

export interface SettingsPanelProps {
  /** Controlled config; when omitted, loads from `hearthApi.getConfig()` or `DEFAULT_APP_CONFIG`. */
  config?: AppConfig | null;
  initialTab?: SettingsTabId;
  accounts?: readonly Account[];
  accountTabSources?: Record<string, AccountTabSource>;
  categories?: readonly Category[];
  networkEntries?: NetworkLogEntry[];
  onConfigChange?: (nextConfig: AppConfig) => void;
  onSave?: (savedConfig: AppConfig) => Promise<AppConfig | void> | void;
  onClose?: () => void;
  /** An account was removed in Accounts & Connections. */
  onAccountsChanged?: () => void;
  /** Configured Spaces (account groupings) for Settings -> Spaces. */
  spaces?: readonly Space[];
  /** Optional Spaces API override (demo mode / tests). */
  spacesApi?: SpacesSettingsApi;
  /** Called whenever Spaces are created, updated, or deleted. */
  onSpacesChanged?: () => void;
  initialReconnectAccountId?: string | null;
  onRerunSetup?: () => Promise<"opened" | "accounts">;
  onTestClassifierConnection?: (
    profileId: string,
  ) => Promise<ClassifierConnectionTestResult>;
  onTestDraftingConnection?: (
    profileId: string,
  ) => Promise<DraftConnectionTestResult>;
  onTestDraftingGhostText?: (
    profileId: string,
  ) => Promise<GhostTextTestResult>;
  onExportData?: (payload: {
    exportedAt: string;
    config: AppConfig;
  }) => Promise<void> | void;
  autoSave?: boolean;
  /** Built-in updater state and actions (Settings → Updates). */
  updateStatus?: UpdateCheckResult | null;
  updateChecking?: boolean;
  updateInstalling?: boolean;
  updateInstallError?: string | null;
  onCheckForUpdates?: () => void;
  onInstallUpdate?: () => void;
  onOpenReleaseNotes?: () => void;
  isClassifying?: boolean;
  lastClassifyResult?: ClassifyBacklogResult | null;
  classifyNotice?: string | null;
  classifyError?: string | null;
  unclassifiedInboxCount?: number;
  onClassifyBacklog?: (options?: {
    reclassifyAll?: boolean;
  }) => Promise<ClassifyBacklogResult | null | void> | void;
  senderRules?: readonly SenderRule[];
  onDeleteSenderRule?: (ruleId: string) => Promise<void>;
  /** Optional contacts API override for tests or custom environments. */
  contactsApi?: ContactsSettingsApi;
  /** Optional background send helper API override (tests / demo). */
  backgroundHelperApi?: BackgroundSendHelperApi;
  /** Called whenever background send helper status refreshes or changes. */
  onBackgroundHelperStatusChange?: (status: BackgroundSendHelperStatus) => void;
  /** Optional draft sync settings API override (manager integration / tests). */
  draftSyncApi?: DraftSyncSettingsApi;
  /** Optional draft sync state snapshot. */
  draftSyncState?: DraftSyncState | null;
  /** Called whenever draft sync state updates from Settings → Accounts & Connections. */
  onDraftSyncStateChange?: (next: DraftSyncState) => void;
  /** Optional CalDAV API override for Settings → Calendar (tests / demo). */
  caldavApi?: CalendarSettingsApi;
  /** Called whenever CalDAV accounts or synced calendars change. */
  onCalendarsChanged?: () => void;
}

export function SettingsPanel({
  config: controlledConfig,
  initialTab = "accounts",
  accounts: providedAccounts,
  accountTabSources: providedAccountTabSources,
  categories: providedCategories,
  networkEntries: providedNetworkEntries,
  onConfigChange,
  onSave,
  onClose,
  onAccountsChanged,
  spaces: providedSpaces,
  spacesApi,
  onSpacesChanged,
  initialReconnectAccountId = null,
  onRerunSetup,
  onTestClassifierConnection,
  onTestDraftingConnection,
  onTestDraftingGhostText,
  onExportData,
  autoSave = true,
  updateStatus = null,
  updateChecking = false,
  updateInstalling = false,
  updateInstallError = null,
  onCheckForUpdates,
  onInstallUpdate,
  onOpenReleaseNotes,
  isClassifying,
  lastClassifyResult,
  classifyNotice,
  classifyError,
  unclassifiedInboxCount,
  onClassifyBacklog,
  senderRules,
  onDeleteSenderRule,
  contactsApi,
  backgroundHelperApi,
  onBackgroundHelperStatusChange,
  draftSyncApi,
  draftSyncState,
  onDraftSyncStateChange,
  caldavApi,
  onCalendarsChanged,
}: SettingsPanelProps) {
  const initialNormalized = normalizeSettingsTab(initialTab);
  const [activeTab, setActiveTab] = useState<NormalizedSettingsTabId>(
    initialNormalized.tab,
  );
  const activeTabRef = useRef<NormalizedSettingsTabId>(activeTab);
  activeTabRef.current = activeTab;
  const tabRefs = useRef<
    Partial<Record<NormalizedSettingsTabId, HTMLButtonElement | null>>
  >({});
  const [aiSubtab, setAiSubtab] = useState<AiSubtabId>(
    initialNormalized.aiSubtab ?? "classifier",
  );
  const prevInitialTabRef = useRef<SettingsTabId>(initialTab);

  useEffect(() => {
    if (prevInitialTabRef.current === initialTab) return;
    prevInitialTabRef.current = initialTab;
    const normalized = normalizeSettingsTab(initialTab);
    setActiveTab(normalized.tab);
    if (normalized.aiSubtab) {
      setAiSubtab(normalized.aiSubtab);
    }
  }, [initialTab]);
  const [internalConfig, setInternalConfig] = useState<AppConfig>(
    () => controlledConfig ?? DEFAULT_APP_CONFIG,
  );
  const [accounts, setAccounts] = useState<Account[]>(
    () => (providedAccounts ? [...providedAccounts] : []),
  );
  const [accountTabSources, setAccountTabSources] = useState<
    Record<string, AccountTabSource>
  >(() => (providedAccountTabSources ? { ...providedAccountTabSources } : {}));
  const [categories, setCategories] = useState<Category[]>(
    () => (providedCategories ? [...providedCategories] : []),
  );
  const [networkEntries, setNetworkEntries] = useState<NetworkLogEntry[]>(
    () => providedNetworkEntries ?? [],
  );
  const [saveState, setSaveState] = useState<
    "idle" | "saving" | "saved" | "error"
  >("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeResultIdx, setActiveResultIdx] = useState(0);
  const [undoStack, setUndoStack] = useState<AppConfig[]>([]);
  const [pendingJump, setPendingJump] = useState<{
    id: string;
    seq: number;
  } | null>(null);

  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const contentRef = useRef<HTMLElement | null>(null);
  const suppressScrollTopRef = useRef(false);
  const jumpSeqRef = useRef(0);
  const savedTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const highlightedElRef = useRef<HTMLElement | null>(null);
  const undoStackRef = useRef(undoStack);
  undoStackRef.current = undoStack;

  useEffect(() => {
    if (controlledConfig) {
      setInternalConfig(controlledConfig);
    }
  }, [controlledConfig]);

  useEffect(() => {
    if (providedAccounts) {
      setAccounts([...providedAccounts]);
    }
  }, [providedAccounts]);

  useEffect(() => {
    if (providedAccountTabSources) {
      setAccountTabSources({ ...providedAccountTabSources });
    }
  }, [providedAccountTabSources]);

  useEffect(() => {
    if (providedCategories) {
      setCategories([...providedCategories]);
    }
  }, [providedCategories]);

  useEffect(() => {
    if (providedNetworkEntries !== undefined) {
      setNetworkEntries(providedNetworkEntries);
    }
  }, [providedNetworkEntries]);

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    let active = true;

    if (!controlledConfig) {
      hearthApi
        .getConfig()
        .then((cfg) => {
          if (active) setInternalConfig(cfg);
        })
        .catch(() => {
          // Keep default fallback if backend unavailable
        });
    }

    if (!providedAccounts) {
      hearthApi
        .listAccounts()
        .then((list) => {
          if (active) setAccounts(list);
        })
        .catch(() => {});
    }

    if (!providedAccountTabSources) {
      hearthApi
        .listAccountTabSources()
        .then((list) => {
          if (!active) return;
          const map: Record<string, AccountTabSource> = {};
          for (const item of list) {
            map[item.account_id] = item.tab_source;
          }
          setAccountTabSources(map);
        })
        .catch(() => {});
    }

    if (!providedCategories) {
      hearthApi
        .listCategories()
        .then((list) => {
          if (active) setCategories(list);
        })
        .catch(() => {});
    }

    if (providedNetworkEntries === undefined) {
      hearthApi
        .listNetworkLog(200)
        .then((list) => {
          if (active) setNetworkEntries(list);
        })
        .catch(() => {});
    }

    const unlisteners: Array<() => void> = [];

    listenHearthEvent(HEARTH_EVENTS.CONFIG_UPDATED, (payload) => {
      if (active && !controlledConfig) {
        setInternalConfig(payload.config);
      }
    })
      .then((fn) => {
        if (active) unlisteners.push(fn);
        else fn();
      })
      .catch(() => {});

    listenHearthEvent(HEARTH_EVENTS.NETWORK_LOGGED, (payload) => {
      if (active && providedNetworkEntries === undefined) {
        setNetworkEntries((prev) => mergeNetworkLogEntry(prev, payload.entry));
      }
    })
      .then((fn) => {
        if (active) unlisteners.push(fn);
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      for (const unlisten of unlisteners) {
        unlisten();
      }
    };
  }, [
    controlledConfig,
    providedAccounts,
    providedAccountTabSources,
    providedCategories,
    providedNetworkEntries,
  ]);

  const config = controlledConfig ?? internalConfig;
  const configRef = useRef<AppConfig>(config);
  configRef.current = config;
  const validationErrors = useMemo(() => validateAppConfig(config), [config]);

  useEffect(() => {
    return () => {
      if (typeof window !== "undefined") {
        if (savedTimerRef.current !== null) {
          window.clearTimeout(savedTimerRef.current);
        }
        if (highlightTimerRef.current !== null) {
          window.clearTimeout(highlightTimerRef.current);
        }
      }
    };
  }, []);

  const persistConfig = useCallback(
    async (candidate: AppConfig) => {
      if (typeof window !== "undefined" && savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
        savedTimerRef.current = null;
      }
      const sanitized = stripSecretsFromConfig(candidate);
      const errors = validateAppConfig(sanitized);
      if (errors.length > 0) {
        setSaveState("error");
        setSaveError(errors[0]);
        return;
      }

      setSaveState("saving");
      setSaveError(null);
      try {
        if (onSave) {
          const saved = await onSave(sanitized);
          if (saved && !controlledConfig) {
            setInternalConfig(saved);
          }
        } else if (
          typeof window !== "undefined" &&
          "__TAURI_INTERNALS__" in window
        ) {
          const saved = await hearthApi.saveConfig(sanitized);
          if (!controlledConfig) {
            setInternalConfig(saved);
          }
        }
        setSaveState("saved");
        if (typeof window !== "undefined") {
          savedTimerRef.current = window.setTimeout(() => {
            setSaveState((prev) => (prev === "saved" ? "idle" : prev));
            savedTimerRef.current = null;
          }, 2400);
        }
      } catch (err) {
        setSaveState("error");
        setSaveError(err instanceof Error ? err.message : String(err));
      }
    },
    [controlledConfig, onSave],
  );

  const applyConfigChange = useCallback(
    (nextConfig: AppConfig, recordUndo = true) => {
      const sanitized = stripSecretsFromConfig(nextConfig);
      if (recordUndo) {
        const snapshot = stripSecretsFromConfig(configRef.current);
        setUndoStack((prev) => [...prev.slice(-19), snapshot]);
      }
      configRef.current = sanitized;
      if (!controlledConfig) {
        setInternalConfig(sanitized);
      }
      onConfigChange?.(sanitized);
      if (autoSave) {
        void persistConfig(sanitized);
      } else {
        setSaveState("idle");
      }
    },
    [autoSave, controlledConfig, onConfigChange, persistConfig],
  );

  const handleConfigChange = useCallback(
    (nextConfig: AppConfig) => {
      applyConfigChange(nextConfig, true);
    },
    [applyConfigChange],
  );

  const handleUndo = useCallback(() => {
    const stack = undoStackRef.current;
    if (stack.length === 0) return;
    const previous = stack[stack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    applyConfigChange(previous, false);
  }, [applyConfigChange]);

  const jumpToSetting = useCallback((item: SettingsSearchItem) => {
    suppressScrollTopRef.current = true;
    activeTabRef.current = item.tab;
    setActiveTab(item.tab);
    if (item.aiSubtab) {
      setAiSubtab(item.aiSubtab);
    }
    setSearchQuery("");
    setActiveResultIdx(0);
    setPendingJump({ id: item.id, seq: ++jumpSeqRef.current });
  }, []);

  useEffect(() => {
    if (suppressScrollTopRef.current) {
      suppressScrollTopRef.current = false;
      return;
    }
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [activeTab]);

  useEffect(() => {
    if (!pendingJump) return;
    const rootEl = contentRef.current;
    if (!rootEl) return;

    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(pendingJump.id)
        : pendingJump.id.replace(/["\\]/g, "\\$&");
    const target = rootEl.querySelector<HTMLElement>(
      `[data-setting-id="${escaped}"]`,
    );
    if (!target) {
      rootEl.scrollTop = 0;
      setPendingJump(null);
      return;
    }

    const enclosingDetails = target.closest(
      "details",
    ) as HTMLDetailsElement | null;
    if (enclosingDetails) {
      enclosingDetails.open = true;
    }
    if (target.tagName === "DETAILS") {
      (target as HTMLDetailsElement).open = true;
    }

    const highlightTarget =
      target.tagName === "SUMMARY" && enclosingDetails
        ? enclosingDetails
        : target;

    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    highlightTarget.scrollIntoView?.({
      block: "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });

    if (
      highlightedElRef.current &&
      highlightedElRef.current !== highlightTarget
    ) {
      highlightedElRef.current.classList.remove("is-jump-highlight");
    }
    highlightTarget.classList.add("is-jump-highlight");
    highlightedElRef.current = highlightTarget;
    if (typeof window !== "undefined") {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTarget.classList.remove("is-jump-highlight");
        if (highlightedElRef.current === highlightTarget) {
          highlightedElRef.current = null;
        }
        highlightTimerRef.current = null;
      }, 1500);
    }
    setPendingJump(null);
  }, [pendingJump, activeTab, aiSubtab]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenModalLayer()) return;

      if (
        isPlatformModOnly(e) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "f"
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (
        isPlatformModOnly(e) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "z" &&
        undoStackRef.current.length > 0 &&
        !isEditableTarget(e.target) &&
        !(
          typeof document !== "undefined" &&
          isEditableTarget(document.activeElement)
        )
      ) {
        e.preventDefault();
        handleUndo();
        return;
      }

      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey &&
        !isEditableTarget(e.target) &&
        !(
          typeof document !== "undefined" &&
          isEditableTarget(document.activeElement)
        )
      ) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (e.key === "Escape") {
        const searchFocused =
          typeof document !== "undefined" &&
          document.activeElement === searchInputRef.current;
        if (searchQueryRef.current.trim().length > 0 || searchFocused) {
          e.preventDefault();
          setSearchQuery("");
          setActiveResultIdx(0);
          searchInputRef.current?.blur();
          return;
        }
        onClose?.();
        return;
      }

      if (
        (e.key === "ArrowDown" || e.key === "ArrowUp") &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        if (
          isEditableTarget(e.target) ||
          (typeof document !== "undefined" &&
            isEditableTarget(document.activeElement))
        ) {
          return;
        }
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const idx = ORDERED_SETTINGS_TABS.indexOf(activeTabRef.current);
        const nextIdx =
          idx === -1
            ? 0
            : (idx + delta + ORDERED_SETTINGS_TABS.length) %
              ORDERED_SETTINGS_TABS.length;
        const nextId = ORDERED_SETTINGS_TABS[nextIdx];
        activeTabRef.current = nextId;
        setActiveTab(nextId);
        tabRefs.current[nextId]?.scrollIntoView?.({ block: "nearest" });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, handleUndo]);

  const resolvedThemeAttr =
    config.layout.theme === "light"
      ? "light"
      : config.layout.theme === "dark"
        ? "dark"
        : undefined;

  type TabItem = {
    id: NormalizedSettingsTabId;
    label: string;
    icon: IconName;
    meta: string;
    statusDot?: "ok" | "warn" | "accent";
  };

  const tabGroups: ReadonlyArray<{
    label: string;
    tabs: ReadonlyArray<TabItem>;
  }> = [
    {
      label: "General",
      tabs: [
        {
          id: "accounts",
          label: "Accounts & Connections",
          icon: "mail",
          meta: String(accounts.length),
          statusDot: accounts.length === 0 ? "warn" : undefined,
        },
        {
          id: "spaces",
          label: "Spaces",
          icon: "layers",
          meta: providedSpaces ? String(providedSpaces.length) : "0",
        },
        {
          id: "calendar",
          label: "Calendar",
          icon: "calendar",
          meta:
            resolveCalendarConfig(config).caldav_accounts.length > 0
              ? `${resolveCalendarConfig(config).caldav_accounts.length} CalDAV`
              : "Local",
        },
        {
          id: "contacts",
          label: "Contacts",
          icon: "users",
          meta: "Local",
        },
        {
          id: "sending",
          label: "Sending",
          icon: "send",
          meta: formatSendDelayLabel(resolveSendingDelaySeconds(config)),
        },
        {
          id: "ai",
          label: "AI",
          icon: "sparkle",
          meta:
            config.classifier.active === config.drafting.active
              ? config.classifier.active
              : `${config.classifier.active} · ${config.drafting.active}`,
        },
        {
          id: "notifications",
          label: "Notifications",
          icon: "bell",
          meta: config.notifications.enabled ? "On" : "Off",
        },
        {
          id: "layout",
          label: "Appearance & Shortcuts",
          icon: "sun",
          meta: config.layout.theme,
        },
      ],
    },
    {
      label: "Privacy & App",
      tabs: [
        {
          id: "privacy_controls",
          label: "Privacy",
          icon: "lock",
          meta: config.privacy.local_only_mode ? "Local" : "Std",
          statusDot: config.privacy.local_only_mode ? "ok" : undefined,
        },
        {
          id: "network_log",
          label: whatLeftMyDeviceTitle(),
          icon: "activity",
          meta: String(networkEntries.length),
        },
        {
          id: "updates",
          label: "Updates",
          icon: "sync",
          meta: config.privacy.local_only_mode
            ? "Off"
            : updateStatus?.status === "available"
              ? "New"
              : (config.updates?.auto_check ?? true)
                ? "Auto"
                : "Manual",
          statusDot:
            !config.privacy.local_only_mode &&
            updateStatus?.status === "available"
              ? "accent"
              : undefined,
        },
      ],
    },
  ];

  const platform = getPlatform();
  const isSearching = searchQuery.trim().length > 0;
  const searchResults = useMemo(
    () => (isSearching ? searchSettingsIndex(searchQuery, platform) : []),
    [isSearching, searchQuery, platform],
  );
  const clampedResultIdx =
    searchResults.length > 0
      ? Math.min(activeResultIdx, searchResults.length - 1)
      : 0;

  const activeTabItem = tabGroups
    .flatMap((group) => group.tabs)
    .find((tab) => tab.id === activeTab);
  const activeTabLabel =
    activeTab === "ai"
      ? aiSubtab === "general"
        ? "AI · Drafting"
        : "AI · Sorter"
      : (activeTabItem?.label ?? "Settings");

  const classifierBackfillValue = useMemo(
    () => ({
      isClassifying,
      lastClassifyResult,
      classifyNotice,
      classifyError,
      unclassifiedCount: unclassifiedInboxCount,
      onClassifyBacklog,
      onOpenNetworkLog: () => setActiveTab("network_log"),
      accounts,
      accountTabSources,
      categories,
      senderRules,
      onDeleteSenderRule,
    }),
    [
      isClassifying,
      lastClassifyResult,
      classifyNotice,
      classifyError,
      unclassifiedInboxCount,
      onClassifyBacklog,
      accounts,
      accountTabSources,
      categories,
      senderRules,
      onDeleteSenderRule,
    ],
  );

  const hasWindowsChrome = isWindowsCustomChromeActive();

  return (
    <div
      className="hearth-settings-root"
      data-theme={resolvedThemeAttr}
      aria-label="Hearth Mail Settings"
    >
      <div className="hearth-settings-shell">
        <nav
          className="hearth-settings-subnav"
          aria-label="Settings sections"
        >
          <div
            className="hearth-settings-subnav-head"
            data-tauri-drag-region
            onMouseDown={startWindowDragOnMouseDown}
            onDoubleClick={toggleWindowMaximizeOnDoubleClick}
          >
            <button
              type="button"
              className="hearth-btn hearth-topbar-back"
              onClick={() => onClose?.()}
              aria-label="Close Settings and return to inbox"
            >
              <Icon name="back" size={14} />
              <span>Back to Inbox</span>
              <KeyboardHint>Esc</KeyboardHint>
            </button>
          </div>
          <div className="hearth-settings-subnav-body">
          <div className="hearth-settings-search-wrap">
            <span className="hearth-settings-search-icon" aria-hidden="true">
              <Icon name="search" size={14} />
            </span>
            <input
              ref={searchInputRef}
              type="search"
              role="searchbox"
              data-testid="settings-search-input"
              aria-label="Search settings"
              placeholder="Search settings…"
              className="hearth-settings-search-input"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setActiveResultIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown") {
                  if (searchResults.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    setActiveResultIdx(
                      (prev) => (prev + 1) % searchResults.length,
                    );
                  }
                  return;
                }
                if (e.key === "ArrowUp") {
                  if (searchResults.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    setActiveResultIdx(
                      (prev) =>
                        (prev - 1 + searchResults.length) %
                        searchResults.length,
                    );
                  }
                  return;
                }
                if (e.key === "Enter") {
                  if (searchResults.length > 0) {
                    e.preventDefault();
                    e.stopPropagation();
                    const picked = searchResults[clampedResultIdx];
                    if (picked) {
                      jumpToSetting(picked);
                    }
                  }
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearchQuery("");
                  setActiveResultIdx(0);
                  searchInputRef.current?.blur();
                }
              }}
            />
            {isSearching ? (
              <button
                type="button"
                className="hearth-settings-search-clear"
                aria-label="Clear settings search"
                data-testid="settings-search-clear"
                onClick={() => {
                  setSearchQuery("");
                  setActiveResultIdx(0);
                  searchInputRef.current?.focus();
                }}
              >
                <Icon name="close" size={12} />
              </button>
            ) : (
              <span className="hearth-settings-search-kbd" aria-hidden="true">
                <KeyboardHint>/</KeyboardHint>
              </span>
            )}
          </div>

          {isSearching ? (
            <div
              className="hearth-settings-search-results"
              data-testid="settings-search-results"
              role="listbox"
              aria-label="Matching settings"
            >
              {searchResults.length === 0 ? (
                <div className="hearth-settings-search-empty">
                  <div className="hearth-settings-search-empty-text">
                    No settings matching &ldquo;{searchQuery.trim()}&rdquo;
                  </div>
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => {
                      setSearchQuery("");
                      setActiveResultIdx(0);
                      searchInputRef.current?.focus();
                    }}
                  >
                    Clear search
                  </button>
                </div>
              ) : (
                searchResults.map((item, idx) => {
                  const selected = idx === clampedResultIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      data-testid={`settings-search-result-${item.id}`}
                      className={`hearth-settings-search-item${selected ? " is-highlighted" : ""}`}
                      onMouseEnter={() => setActiveResultIdx(idx)}
                      onClick={() => jumpToSetting(item)}
                    >
                      <div className="hearth-settings-search-item-head">
                        <span className="hearth-settings-search-item-title">
                          {item.title}
                        </span>
                        <span className="hearth-settings-search-item-section">
                          {item.sectionLabel}
                        </span>
                      </div>
                      <div className="hearth-settings-search-item-desc">
                        {item.description}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          ) : (
            tabGroups.map((group, groupIdx) => (
              <div
                key={group.label}
                className={`hearth-nav-group${groupIdx > 0 ? " hearth-nav-group-spaced" : ""}`}
              >
                <div className="hearth-nav-label">{group.label}</div>
                {group.tabs.map((tab) => (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      tabRefs.current[tab.id] = el;
                    }}
                    type="button"
                    className={`hearth-settings-tab ${
                      activeTab === tab.id ? "active" : ""
                    }`}
                    aria-current={activeTab === tab.id ? "page" : undefined}
                    onClick={() => setActiveTab(tab.id)}
                  >
                    <Icon name={tab.icon} size={14} />
                    <span className="hearth-settings-tab-label">{tab.label}</span>
                    {tab.statusDot && (
                      <span
                        className={`hearth-tab-dot is-${tab.statusDot}`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="hearth-count-pill">{tab.meta}</span>
                  </button>
                ))}
              </div>
            ))
          )}
          <div className="hearth-settings-subnav-hint" aria-hidden="true">
            <span className="hearth-settings-hint-group">
              <KeyboardHint>↑</KeyboardHint>
              <KeyboardHint>↓</KeyboardHint>
              <span>Sections</span>
            </span>
            <span className="hearth-settings-hint-group">
              <KeyboardHint>/</KeyboardHint>
              <span>Search</span>
            </span>
            <span className="hearth-settings-hint-group">
              <KeyboardHint>Esc</KeyboardHint>
              <span>Inbox</span>
            </span>
          </div>
          </div>
        </nav>

        <div className="hearth-settings-main">
          <header
            className="hearth-settings-topbar"
            data-tauri-drag-region
            data-windows-chrome={hasWindowsChrome ? "true" : undefined}
            onMouseDown={startWindowDragOnMouseDown}
            onDoubleClick={toggleWindowMaximizeOnDoubleClick}
          >
            <div className="hearth-settings-topbar-left">
              <span className="hearth-settings-topbar-title">Settings</span>
              <span className="hearth-settings-topbar-crumb-sep" aria-hidden="true">
                <Icon name="chevronRight" size={12} />
              </span>
              <span
                className="hearth-settings-topbar-crumb"
                data-testid="settings-topbar-crumb"
              >
                {activeTabLabel}
              </span>
            </div>

            <div className="hearth-settings-topbar-right">
              {undoStack.length > 0 && (
                <button
                  type="button"
                  className="hearth-btn small"
                  data-testid="settings-undo-btn"
                  title={`Undo last setting change (${formatShortcut({ mod: true, key: "Z" })})`}
                  onClick={handleUndo}
                >
                  <Icon name="undo" size={12} />
                  <span>Undo</span>
                </button>
              )}

              {validationErrors.length > 0 ? (
                <span className="hearth-badge hearth-badge-error">
                  {validationErrors[0]}
                </span>
              ) : saveState === "saving" ? (
                <span className="hearth-badge hearth-badge-neutral">
                  Saving…
                </span>
              ) : saveState === "saved" ? (
                <span className="hearth-badge badge-mac">Saved</span>
              ) : saveState === "error" && saveError ? (
                <>
                  <span className="hearth-badge hearth-badge-error">{saveError}</span>
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => void persistConfig(config)}
                  >
                    Retry
                  </button>
                </>
              ) : null}

              {!autoSave && (
                <button
                  type="button"
                  className="hearth-btn primary"
                  disabled={validationErrors.length > 0 || saveState === "saving"}
                  onClick={() => void persistConfig(config)}
                >
                  Save Changes
                </button>
              )}
            </div>
            {hasWindowsChrome && <WindowControls />}
          </header>

          <main
            ref={contentRef}
            className={`hearth-settings-content${activeTab === "network_log" ? " is-wide" : ""}`}
          >
          <div
            key={activeTab}
            className={`hearth-settings-content-inner${activeTab === "network_log" ? " is-wide" : ""}`}
          >
            {activeTab === "accounts" && (
              <AccountsConnectionsSettings
                accounts={accounts}
                config={config}
                onConfigChange={handleConfigChange}
                onAccountsChanged={onAccountsChanged}
                onRerunSetup={onRerunSetup}
                initialReconnectAccountId={initialReconnectAccountId}
                aliasesSection={<SelfAliasesSettings />}
                draftSyncApi={draftSyncApi}
                initialDraftSyncState={draftSyncState ?? null}
                onDraftSyncStateChange={onDraftSyncStateChange}
              />
            )}

            {activeTab === "spaces" && (
              <SpacesSettings
                accounts={accounts}
                spaces={providedSpaces}
                spacesApi={spacesApi}
                onSpacesChanged={onSpacesChanged}
              />
            )}

            {activeTab === "calendar" && (
              <CalendarSettings
                config={config}
                onChange={handleConfigChange}
                caldavApi={caldavApi}
                onCalendarsChanged={onCalendarsChanged}
              />
            )}

            {activeTab === "contacts" && (
              <ContactsSettings
                accounts={accounts}
                contactsApi={contactsApi}
              />
            )}

            {activeTab === "sending" && (
              <SendingSettings
                config={config}
                accounts={accounts}
                onChange={handleConfigChange}
                backgroundHelperApi={backgroundHelperApi}
                onBackgroundHelperStatusChange={onBackgroundHelperStatusChange}
              />
            )}

            {activeTab === "ai" && (
              <ClassifierBackfillContext.Provider value={classifierBackfillValue}>
                <AiSettings
                  config={config}
                  onChange={handleConfigChange}
                  subtab={aiSubtab}
                  onSubtabChange={setAiSubtab}
                  onTestClassifierConnection={onTestClassifierConnection}
                  onTestDraftingConnection={onTestDraftingConnection}
                  onTestDraftingGhostText={onTestDraftingGhostText}
                />
              </ClassifierBackfillContext.Provider>
            )}

            {activeTab === "notifications" && (
              <NotificationsSettings
                config={config}
                accounts={accounts}
                categories={categories}
                onChange={handleConfigChange}
              />
            )}

            {activeTab === "layout" && (
              <LayoutSettings config={config} onChange={handleConfigChange} />
            )}

            {activeTab === "privacy_controls" && (
              <PrivacyControlsSettings
                config={config}
                networkLogCount={networkEntries.length}
                onChange={handleConfigChange}
                onOpenNetworkLog={() => setActiveTab("network_log")}
                onExportData={onExportData}
              />
            )}

            {activeTab === "updates" && (
              <UpdatesSettings
                config={config}
                onChange={handleConfigChange}
                status={updateStatus}
                checking={updateChecking}
                installing={updateInstalling}
                installError={updateInstallError}
                onCheckNow={onCheckForUpdates}
                onInstall={onInstallUpdate}
                onOpenReleaseNotes={onOpenReleaseNotes}
              />
            )}

            {activeTab === "network_log" && (
              <div data-setting-id="network-log-root">
                <NetworkLogView
                  entries={
                    providedNetworkEntries !== undefined
                      ? providedNetworkEntries
                      : networkEntries
                  }
                  autoSync={providedNetworkEntries === undefined}
                  localOnlyMode={config.privacy.local_only_mode}
                />
              </div>
            )}
          </div>
        </main>
        </div>
      </div>
    </div>
  );
}
