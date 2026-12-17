import { Icon } from "../shared/Icon";
import { whatLeftMyDeviceTitle } from "../shared/platform";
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

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || hasOpenModalLayer()) return;

      if (e.key === "Escape") {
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
  }, [onClose]);

  const config = controlledConfig ?? internalConfig;
  const validationErrors = useMemo(() => validateAppConfig(config), [config]);

  const persistConfig = useCallback(
    async (candidate: AppConfig) => {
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
      } catch (err) {
        setSaveState("error");
        setSaveError(err instanceof Error ? err.message : String(err));
      }
    },
    [controlledConfig, onSave],
  );

  const handleConfigChange = useCallback(
    (nextConfig: AppConfig) => {
      const sanitized = stripSecretsFromConfig(nextConfig);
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

  const resolvedThemeAttr =
    config.layout.theme === "light"
      ? "light"
      : config.layout.theme === "dark"
        ? "dark"
        : undefined;

  type TabItem = {
    id: NormalizedSettingsTabId;
    label: string;
    icon: "mail" | "layers" | "users" | "send" | "sparkle" | "bell" | "settings" | "sun" | "lock" | "server" | "sync";
    meta: string;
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
        },
        {
          id: "spaces",
          label: "Spaces",
          icon: "layers",
          meta: providedSpaces ? String(providedSpaces.length) : "0",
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
        },
        {
          id: "network_log",
          label: whatLeftMyDeviceTitle(),
          icon: "server",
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
        },
      ],
    },
  ];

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
      <header
        className="hearth-settings-topbar"
        data-tauri-drag-region
        data-windows-chrome={hasWindowsChrome ? "true" : undefined}
        onMouseDown={startWindowDragOnMouseDown}
        onDoubleClick={toggleWindowMaximizeOnDoubleClick}
      >
        <div className="hearth-settings-topbar-left">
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
          <span className="hearth-settings-topbar-sep" aria-hidden="true" />
          <span className="hearth-settings-topbar-title">Settings</span>
        </div>

        <div className="hearth-settings-topbar-right">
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
            <span className="hearth-badge hearth-badge-error">{saveError}</span>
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

      <div className="hearth-settings-shell">
        <nav
          className="hearth-settings-subnav"
          aria-label="Settings sections"
        >
          {tabGroups.map((group, groupIdx) => (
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
                  <span className="hearth-count-pill">{tab.meta}</span>
                </button>
              ))}
            </div>
          ))}
          <div className="hearth-settings-subnav-hint" aria-hidden="true">
            <span className="hearth-settings-hint-group">
              <KeyboardHint>↑</KeyboardHint>
              <KeyboardHint>↓</KeyboardHint>
              <span>Sections</span>
            </span>
            <span className="hearth-settings-hint-group">
              <KeyboardHint>Esc</KeyboardHint>
              <span>Inbox</span>
            </span>
          </div>
        </nav>

        <main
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
              <NetworkLogView
                entries={
                  providedNetworkEntries !== undefined
                    ? providedNetworkEntries
                    : networkEntries
                }
                autoSync={providedNetworkEntries === undefined}
                localOnlyMode={config.privacy.local_only_mode}
              />
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
