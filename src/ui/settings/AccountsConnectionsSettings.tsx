import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import "./connectionMotion.css";
import {
  HEARTH_EVENTS,
  hearthApi,
  listenHearthEvent,
  type Account,
  type AppConfig,
  type ConnectionsHealth,
  type DraftSyncState,
  type GmailOAuthClientKind,
  type GmailOAuthClientStatus,
  type ImapConnectionTestResult,
  type ImapPreset,
  type ProviderHealth,
} from "../../contracts";
import { browserFallbackDraftSyncApi } from "../../demoFallback";
import { clearAccountLocalDrafts } from "../compose/localDraftStore";
import { Icon } from "../shared/Icon";
import {
  deviceNoun,
  secretStoreName,
  secretStoreShortName,
} from "../shared/platform";
import {
  DefaultMailAppRow,
  type DefaultMailAppApi,
} from "./DefaultMailAppRow";
import {
  AiServerDiscovery,
  GOOGLE_APP_PASSWORDS_URL,
  GmailClientSetup,
  GoogleSignInButton,
  GoogleSignInDisclosure,
  GoogleWorkspaceAuthFallback,
  IMAP_PROVIDER_PRESETS,
  ImapAccountForm,
  accountHealthById,
  classifyGoogleSignInError,
  defaultConnectionsApi,
  defaultGmailSetupApi,
  defaultImapSetupApi,
  formatImapPresetLabel,
  getImapPresetMeta,
  isGoogleAuthFailureResult,
  isTauriRuntime,
  normalizeAppPassword,
  summarizeHealth,
  syncLabel,
  tokenLabel,
  tokenTone,
  useGmailConnect,
  type AiDiscoveryApi,
  type ConnectionsApi,
  type GmailSetupApi,
  type HealthTone,
  type ImapSetupApi,
} from "../onboarding";

export interface DraftSyncSettingsApi {
  getState: () => Promise<DraftSyncState>;
  setAccountEnabled: (accountId: string, enabled: boolean) => Promise<DraftSyncState>;
}

export interface AccountsConnectionsSettingsProps {
  accounts: readonly Account[];
  gmailSetupApi?: GmailSetupApi;
  imapSetupApi?: ImapSetupApi;
  /** Initial OAuth client status (tests / SSR). */
  initialClientStatus?: GmailOAuthClientStatus;
  /** With both set, the tab also shows AI server discovery. */
  config?: AppConfig;
  onConfigChange?: (next: AppConfig) => void;
  aiDiscoveryApi?: AiDiscoveryApi;
  connectionsApi?: ConnectionsApi;
  /** Initial health snapshot (tests / SSR); otherwise loaded from the backend. */
  initialHealth?: ConnectionsHealth;
  /** Called after an account is added, updated, or removed so the inbox can refresh. */
  onAccountsChanged?: () => void;
  onRerunSetup?: () => Promise<"opened" | "accounts">;
  /** Optional IMAP account ID to immediately open the inline reconnect form for. */
  initialReconnectAccountId?: string | null;
  /** Optional aliases disclosure card rendered cleanly between Mail accounts and Diagnostics. */
  aliasesSection?: ReactNode;
  /** Optional override for OS default mail app queries/updates (tests / SSR). */
  defaultMailApi?: DefaultMailAppApi | null;
  /** Optional override for per-account draft sync settings (tests / manager integration). */
  draftSyncApi?: DraftSyncSettingsApi;
  /** Optional initial draft sync state (tests / SSR). */
  initialDraftSyncState?: DraftSyncState | null;
  /** Called whenever draft sync state updates from a settings toggle. */
  onDraftSyncStateChange?: (next: DraftSyncState) => void;
}

const TONE_CLASS: Record<HealthTone, string> = {
  ok: "ok",
  warn: "warn",
  error: "error",
  neutral: "neutral",
};

function overallHealthTone(
  chips: ReadonlyArray<{ tone: HealthTone }>,
  healthError: string | null,
): HealthTone {
  if (healthError || chips.some((c) => c.tone === "error")) return "error";
  if (chips.some((c) => c.tone === "warn")) return "warn";
  if (chips.some((c) => c.tone === "ok")) return "ok";
  return "neutral";
}

function accountProviderBadge(
  account: Account,
  preset: ImapPreset | null | undefined,
  imapHost: string | null | undefined,
  oauthClientKind?: GmailOAuthClientKind | null,
): string {
  if (account.provider === "gmail") {
    if (oauthClientKind === "hearth") return "Gmail (Google sign-in)";
    if (oauthClientKind === "bring_your_own") return "Gmail (Custom OAuth)";
    return "Gmail (OAuth)";
  }
  if (account.provider === "outlook") return "Outlook";
  if (preset && preset !== "other") {
    return `${formatImapPresetLabel(preset)} (IMAP)`;
  }
  return imapHost ? `IMAP · ${imapHost}` : "IMAP";
}

export function AccountsConnectionsSettings({
  accounts,
  gmailSetupApi = defaultGmailSetupApi(),
  imapSetupApi = defaultImapSetupApi(),
  initialClientStatus,
  config,
  onConfigChange,
  aiDiscoveryApi,
  connectionsApi,
  initialHealth,
  onAccountsChanged,
  onRerunSetup,
  initialReconnectAccountId = null,
  aliasesSection,
  defaultMailApi,
  draftSyncApi,
  initialDraftSyncState = null,
  onDraftSyncStateChange,
}: AccountsConnectionsSettingsProps) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? initialHealth?.gmail_client ?? null,
  );
  const [oauthOpenOverride, setOauthOpenOverride] = useState<boolean | null>(null);
  const gmail = useGmailConnect(gmailSetupApi);
  const clientReady = clientStatus?.configured ?? false;
  const oauthOpen =
    oauthOpenOverride ??
    (clientStatus !== null && !clientStatus.hearth_oauth_available && !clientStatus.configured);
  const handledGmailConnectIdRef = useRef<string | null>(null);

  // Inline IMAP add-account flow inside Settings
  const [addImapOpen, setAddImapOpen] = useState(false);
  const [addImapPreset, setAddImapPreset] = useState<ImapPreset | null>(null);
  const [addImapStage, setAddImapStage] = useState<"picker" | "app_password" | "signin">("picker");

  // Inline IMAP Reconnect state (AC 11)
  const [reconnectAccountId, setReconnectAccountId] = useState<string | null>(
    initialReconnectAccountId,
  );
  useEffect(() => {
    if (initialReconnectAccountId) {
      setReconnectAccountId(initialReconnectAccountId);
    }
  }, [initialReconnectAccountId]);
  const [reconnectPassword, setReconnectPassword] = useState("");
  const [showReconnectPassword, setShowReconnectPassword] = useState(false);
  const [reconnectBusy, setReconnectBusy] = useState(false);
  const [reconnectError, setReconnectError] = useState<string | null>(null);
  const [reconnectTestResult, setReconnectTestResult] =
    useState<ImapConnectionTestResult | null>(null);

  // Inline Switch Gmail OAuth -> App Password state (Gu's decision #1)
  const [switchAccountId, setSwitchAccountId] = useState<string | null>(null);
  const [switchPassword, setSwitchPassword] = useState("");
  const [showSwitchPassword, setShowSwitchPassword] = useState(false);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchTestResult, setSwitchTestResult] =
    useState<ImapConnectionTestResult | null>(null);

  const [imapNotice, setImapNotice] = useState<string | null>(null);

  const effectiveDraftSyncApi = useMemo<DraftSyncSettingsApi>(
    () =>
      draftSyncApi ??
      (isTauriRuntime() && typeof hearthApi.getDraftSyncState === "function"
        ? {
            getState: () => Promise.resolve(hearthApi.getDraftSyncState()),
            setAccountEnabled: (accountId: string, enabled: boolean) =>
              Promise.resolve(hearthApi.setAccountDraftSync(accountId, enabled)),
          }
        : {
            getState: () => browserFallbackDraftSyncApi.getDraftSyncState(),
            setAccountEnabled: (accountId: string, enabled: boolean) =>
              browserFallbackDraftSyncApi.setAccountDraftSync(accountId, enabled),
          }),
    [draftSyncApi],
  );
  const [draftSyncState, setDraftSyncState] = useState<DraftSyncState | null>(
    initialDraftSyncState,
  );
  const [draftSyncBusyId, setDraftSyncBusyId] = useState<string | null>(null);
  const [draftSyncError, setDraftSyncError] = useState<string | null>(null);

  useEffect(() => {
    if (initialDraftSyncState !== null) {
      setDraftSyncState(initialDraftSyncState);
    }
  }, [initialDraftSyncState]);

  const draftSyncAccountKey = accounts.map((a) => `${a.id}:${a.provider}`).join(",");
  useEffect(() => {
    if (initialDraftSyncState !== null) return;
    let active = true;
    void Promise.resolve(effectiveDraftSyncApi.getState())
      .then((next) => {
        if (active && next) setDraftSyncState(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveDraftSyncApi, initialDraftSyncState, draftSyncAccountKey]);

  useEffect(() => {
    if (draftSyncApi || initialDraftSyncState !== null || !isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void Promise.resolve(
      listenHearthEvent(HEARTH_EVENTS.DRAFT_SYNC_STATE_CHANGED, (next) => {
        if (active) {
          setDraftSyncState(next);
        }
      }),
    )
      .then((fn) => {
        if (typeof fn !== "function") return;
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [draftSyncApi, initialDraftSyncState]);

  const draftSyncById = useMemo(() => {
    const map = new Map<string, DraftSyncState["accounts"][number]>();
    for (const entry of draftSyncState?.accounts ?? []) {
      map.set(entry.account_id, entry);
    }
    return map;
  }, [draftSyncState]);

  const handleToggleDraftSync = useCallback(
    async (accountId: string, nextEnabled: boolean) => {
      setDraftSyncBusyId(accountId);
      setDraftSyncError(null);
      try {
        const updated = await effectiveDraftSyncApi.setAccountEnabled(
          accountId,
          nextEnabled,
        );
        setDraftSyncState(updated);
        onDraftSyncStateChange?.(updated);
      } catch (err) {
        setDraftSyncError(
          err instanceof Error
            ? err.message
            : "Could not update draft sync setting.",
        );
      } finally {
        setDraftSyncBusyId(null);
      }
    },
    [effectiveDraftSyncApi, onDraftSyncStateChange],
  );

  const handleClientStatusChange = useCallback((next: GmailOAuthClientStatus) => {
    setClientStatus(next);
  }, []);

  useEffect(() => {
    if (initialClientStatus || clientStatus !== null) return;
    let active = true;
    gmailSetupApi
      .getStatus()
      .then((s) => {
        if (active) handleClientStatusChange(s);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [gmailSetupApi, initialClientStatus, clientStatus, handleClientStatusChange]);

  useEffect(() => {
    if (gmail.phase === "connected" && gmail.account) {
      if (handledGmailConnectIdRef.current !== gmail.account.id) {
        handledGmailConnectIdRef.current = gmail.account.id;
        onAccountsChanged?.();
      }
    }
  }, [gmail.phase, gmail.account, onAccountsChanged]);

  const api = useMemo(
    () => connectionsApi ?? defaultConnectionsApi(accounts, config),
    [connectionsApi, accounts, config],
  );
  const [health, setHealth] = useState<ConnectionsHealth | null>(initialHealth ?? null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [aiCheck, setAiCheck] = useState<ProviderHealth | "checking" | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState<string | null>(null);
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [disconnectNotice, setDisconnectNotice] = useState<{
    tone: "green" | "amber";
    message: string;
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmSetup, setConfirmSetup] = useState(false);
  const [resettingSetup, setResettingSetup] = useState(false);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);
  const [setupError, setSetupError] = useState<string | null>(null);
  const diagnosticsRef = useRef<HTMLDetailsElement | null>(null);

  const rerunSetup = async () => {
    if (!onRerunSetup || resettingSetup) return;
    setResettingSetup(true);
    setSetupError(null);
    setSetupMessage(null);
    try {
      const result = await onRerunSetup();
      setConfirmSetup(false);
      if (result === "accounts") {
        setSetupMessage("Setup was reset. Remove your existing accounts in Accounts & Connections before running setup again. Accounts, cached mail, and credentials have not been removed.");
      }
    } catch (err) {
      setSetupError(`Could not reset setup: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResettingSetup(false);
    }
  };

  const reload = useCallback(async () => {
    try {
      const nextHealth = await api.getHealth();
      setHealth(nextHealth);
      if (!initialClientStatus && nextHealth.gmail_client) {
        handleClientStatusChange(nextHealth.gmail_client);
      }
      setHealthError(null);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : String(err));
    }
  }, [api, initialClientStatus, handleClientStatusChange]);

  // Reload on mount, when accounts or config change, and after a sign-in finishes.
  const accountKey = accounts
    .map((a) => `${a.id}:${a.provider}:${a.last_sync_at ?? ""}`)
    .join(",");
  const configKey = config
    ? `${config.classifier.active}|${config.drafting.active}|${config.privacy.local_only_mode}`
    : "";
  useEffect(() => {
    if (initialHealth) return;
    void reload();
  }, [reload, initialHealth, accountKey, configKey, gmail.phase, clientStatus?.configured]);

  // Reflect live auth-revocation events (AC 11) in Settings immediately.
  useEffect(() => {
    if (initialHealth || !isTauriRuntime()) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listenHearthEvent(HEARTH_EVENTS.ACCOUNT_AUTH_CHANGED, () => {
      if (active) void reload();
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
  }, [initialHealth, reload]);

  const byId = accountHealthById(health);
  const chips = health ? summarizeHealth(health) : [];
  const healthTone = overallHealthTone(chips, healthError);
  const healthSummary = healthError
    ? "Could not read connection health"
    : !health
      ? "Checking…"
      : chips
          .filter((c) => c.tone !== "neutral" || c.id === "mail")
          .map((c) => c.value)
          .join(" · ");
  const oauthLabel = clientReady
    ? clientStatus?.source === "env"
      ? "From environment"
      : `Stored in ${secretStoreShortName()}`
    : "Not set up";
  const oauthTone: HealthTone = clientReady
    ? clientStatus?.source === "env"
      ? "warn"
      : "ok"
    : "neutral";

  const disconnect = async (accountId: string, email: string) => {
    setActionError(null);
    setDisconnectNotice(null);
    setDisconnectingId(accountId);
    try {
      const result = await api.removeAccount(accountId);
      await clearAccountLocalDrafts(accountId).catch(() => {});
      setConfirmDisconnect(null);
      if (reconnectAccountId === accountId) setReconnectAccountId(null);
      if (switchAccountId === accountId) setSwitchAccountId(null);
      if (result && result.revoke_error) {
        setDisconnectNotice({
          tone: "amber",
          message: `Disconnected ${email} and cleared local data, but revoking Google OAuth access failed (${result.revoke_error}). You can revoke access at myaccount.google.com/permissions.`,
        });
      } else if (result && result.revoked) {
        setDisconnectNotice({
          tone: "green",
          message: `Disconnected ${email}, revoked Google OAuth access, and cleared local data.`,
        });
      } else {
        setDisconnectNotice({
          tone: "green",
          message: `Disconnected ${email} and cleared local data.`,
        });
      }
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setDisconnectingId(null);
    }
  };

  const openReconnectForm = (accountId: string) => {
    setReconnectAccountId(accountId);
    setReconnectPassword("");
    setShowReconnectPassword(false);
    setReconnectError(null);
    setReconnectTestResult(null);
    setSwitchAccountId(null);
    setImapNotice(null);
  };

  const submitReconnect = async (account: Account) => {
    const normalized = normalizeAppPassword(reconnectPassword);
    if (!normalized) {
      setReconnectError("Paste a new app password to reconnect.");
      return;
    }
    setReconnectBusy(true);
    setReconnectError(null);
    setReconnectTestResult(null);
    try {
      const res = await imapSetupApi.reconnectAccount({
        account_id: account.id,
        app_password: normalized,
      });
      setReconnectTestResult(res.test_result);
      if (!res.ok) {
        if (!isGoogleAuthFailureResult(res.imap_config?.preset, res.test_result)) {
          setReconnectError(
            res.test_result.error || "Could not verify the new app password. Nothing was saved.",
          );
        }
        return;
      }
      setReconnectPassword("");
      setReconnectAccountId(null);
      setReconnectTestResult(null);
      setImapNotice(`Reconnected ${account.email}. Sync is resuming.`);
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setReconnectError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectBusy(false);
    }
  };

  const openSwitchForm = (accountId: string) => {
    setSwitchAccountId(accountId);
    setSwitchPassword("");
    setShowSwitchPassword(false);
    setSwitchError(null);
    setSwitchTestResult(null);
    setReconnectAccountId(null);
    setImapNotice(null);
  };

  const submitSwitchToAppPassword = async (account: Account) => {
    const normalized = normalizeAppPassword(switchPassword);
    if (!normalized) {
      setSwitchError("Enter a 16-letter Google app password to switch.");
      return;
    }
    setSwitchBusy(true);
    setSwitchError(null);
    setSwitchTestResult(null);
    try {
      const res = await imapSetupApi.switchToAppPassword({
        account_id: account.id,
        app_password: normalized,
        preset: "gmail",
      });
      setSwitchTestResult(res.test_result);
      if (!res.ok) {
        if (!isGoogleAuthFailureResult("gmail", res.test_result)) {
          setSwitchError(
            res.test_result.error ||
              "Connection test failed. Your existing Google OAuth account was left unchanged.",
          );
        }
        return;
      }
      setSwitchPassword("");
      setSwitchAccountId(null);
      setSwitchTestResult(null);
      setImapNotice(
        `Switched ${account.email} to app password. Your existing threads remain intact.`,
      );
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setSwitchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSwitchBusy(false);
    }
  };

  const testAi = async () => {
    const profileId = health?.classifier?.profile_id;
    if (!profileId) return;
    setAiCheck("checking");
    try {
      setAiCheck(await api.checkClassifier(profileId));
    } catch (err) {
      setAiCheck({
        provider_id: profileId,
        status: "unavailable",
        message: err instanceof Error ? err.message : String(err),
        checked_at: new Date().toISOString(),
      });
    }
  };

  const hearthOAuthAvailable = Boolean(
    clientStatus?.hearth_oauth_available ?? health?.gmail_client?.hearth_oauth_available,
  );
  const gmailSigningIn = gmail.phase === "starting" || gmail.phase === "waiting";
  const selectedAddMeta = addImapPreset ? getImapPresetMeta(addImapPreset) : null;

  const openDiagnostics = () => {
    const el = diagnosticsRef.current;
    if (!el) return;
    el.open = true;
    const reducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView?.({
      block: "center",
      behavior: reducedMotion ? "auto" : "smooth",
    });
  };

  return (
    <div>
      <h1 className="hearth-page-h1">Accounts &amp; Connections</h1>
      <p className="hearth-page-sub">
        Mail accounts (IMAP + app password or Google OAuth), credentials, and local AI discovery.
        Passwords and tokens stay exclusively in {secretStoreName()}.
      </p>

      <div
        className="hearth-summary-strip hearth-section-gap"
        data-testid="accounts-overview-strip"
      >
        <span
          className={`hearth-status-dot ${TONE_CLASS[healthTone]}`}
          aria-hidden="true"
        />
        <span className="hearth-summary-strip-text">
          {accounts.length === 0
            ? "No mail accounts connected yet"
            : `${accounts.length} ${
                accounts.length === 1 ? "account" : "accounts"
              } connected`}
          {" · "}
          {healthSummary}
        </span>
        {config && (
          <span className="hearth-badge hearth-badge-neutral">
            Classifier: {config.classifier.active}
          </span>
        )}
        <button
          type="button"
          className="hearth-btn small"
          onClick={openDiagnostics}
        >
          Diagnostics
        </button>
      </div>

      <DefaultMailAppRow api={defaultMailApi} />

      <div className="hearth-section-card" data-setting-id="accounts-list">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Mail accounts</span>
          <div className="hearth-accounts-head-actions">
            <button
              type="button"
              className={`hearth-btn small${hearthOAuthAvailable ? "" : " primary"}`}
              onClick={() => {
                setAddImapOpen((prev) => !prev);
                setAddImapStage("picker");
                setAddImapPreset(null);
                setImapNotice(null);
              }}
            >
              {addImapOpen ? "Close" : "Add mail account"}
            </button>
            {!hearthOAuthAvailable && (
              <button
                type="button"
                className="hearth-btn small"
                disabled={!clientReady || gmailSigningIn}
                onClick={() => void gmail.connect()}
              >
                {gmail.phase === "waiting" ? "Waiting for Google…" : "Connect Gmail"}
              </button>
            )}
          </div>
        </div>

        {hearthOAuthAvailable && (
          <div
            className="hearth-google-signin-box"
            data-testid="settings-google-signin-box"
          >
            <GoogleSignInDisclosure
              onOpenExternalUrl={(url) => gmailSetupApi.openUrl(url)}
              testId="settings-google-signin-disclosure"
            />
            <GoogleSignInButton
              testId="settings-hearth-google-signin-btn"
              disabled={gmailSigningIn}
              label={
                gmail.phase === "starting" && gmail.clientKind === "hearth"
                  ? "Opening Google…"
                  : gmail.phase === "waiting" && gmail.clientKind === "hearth"
                    ? "Waiting for Google…"
                    : "Sign in with Google"
              }
              onClick={() => void gmail.connect("hearth")}
            />
          </div>
        )}

        {addImapOpen && (
          <div className="hearth-account-inline-panel" data-testid="settings-add-imap-panel">
            {addImapStage === "picker" && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Add a mail account (IMAP + app password)
                  </span>
                </div>
                <div className="hearth-provider-grid" role="group" aria-label="Mail providers">
                  {IMAP_PROVIDER_PRESETS.map((provider) => (
                    <button
                      key={provider.preset}
                      type="button"
                      className="hearth-provider-tile"
                      data-provider-preset={provider.preset}
                      onClick={() => {
                        setAddImapPreset(provider.preset);
                        setAddImapStage(
                          provider.skipsAppPasswordGuide ? "signin" : "app_password",
                        );
                      }}
                    >
                      <span className="hearth-provider-tile-head">
                        <span className="hearth-provider-tile-badge" aria-hidden="true">
                          {provider.shortBadge}
                        </span>
                        <Icon name="forward" size={14} />
                      </span>
                      <span className="hearth-provider-tile-title">{provider.label}</span>
                      <span className="hearth-provider-tile-sub">{provider.subtitle}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {addImapStage === "app_password" && selectedAddMeta && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Get an app password for {selectedAddMeta.label}
                  </span>
                  {selectedAddMeta.appPasswordUrl && (
                    <button
                      type="button"
                      className="hearth-btn small primary"
                      onClick={() => {
                        void imapSetupApi
                          .openUrl(selectedAddMeta.appPasswordUrl!)
                          .catch((err) =>
                            setActionError(err instanceof Error ? err.message : String(err)),
                          );
                      }}
                    >
                      <span>{selectedAddMeta.appPasswordLinkLabel ?? "Open provider page"}</span>
                      <Icon name="popout" size={14} />
                    </button>
                  )}
                </div>
                <ol className="hearth-checklist-steps">
                  {selectedAddMeta.appPasswordSteps.map((s) => (
                    <li key={s.id}>
                      <div className="hearth-checklist-copy">
                        <div className="hearth-checklist-title">{s.title}</div>
                        <div className="hearth-checklist-detail">{s.detail}</div>
                      </div>
                    </li>
                  ))}
                </ol>
                {selectedAddMeta.eligibilityNote && (
                  <div className="hearth-provider-note" role="note">
                    {selectedAddMeta.eligibilityNote}
                  </div>
                )}
                <div className="hearth-first-run-actions hearth-first-run-actions-split">
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => setAddImapStage("picker")}
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small primary"
                    onClick={() => setAddImapStage("signin")}
                  >
                    I have my app password
                  </button>
                </div>
              </>
            )}

            {addImapStage === "signin" && addImapPreset && selectedAddMeta && (
              <>
                <div className="hearth-account-inline-head">
                  <span className="hearth-account-inline-title">
                    Connect {selectedAddMeta.label}
                  </span>
                </div>
                <ImapAccountForm
                  key={addImapPreset}
                  preset={addImapPreset}
                  api={imapSetupApi}
                  submitLabel="Test & connect"
                  onBack={() =>
                    setAddImapStage(
                      selectedAddMeta.skipsAppPasswordGuide ? "picker" : "app_password",
                    )
                  }
                  onUseGoogleSignInAdvanced={
                    selectedAddMeta.isGoogle
                      ? () => {
                          setAddImapOpen(false);
                          setOauthOpenOverride(true);
                        }
                      : undefined
                  }
                  onConnected={(res) => {
                    setAddImapOpen(false);
                    setAddImapPreset(null);
                    setAddImapStage("picker");
                    setImapNotice(`Connected ${res.account.email}. The first sync is starting.`);
                    onAccountsChanged?.();
                    void reload();
                  }}
                />
              </>
            )}
          </div>
        )}

        {accounts.length === 0 ? (
          <p className="hearth-toggle-desc hearth-accounts-empty">
            {hearthOAuthAvailable
              ? "No mail account yet. Sign in with Google or click Add mail account to connect Gmail, Google Workspace, iCloud, Fastmail, Yahoo, or any IMAP server with an app password."
              : "No mail account yet. Click Add mail account to connect Gmail, Google Workspace, iCloud, Fastmail, Yahoo, or any IMAP server with an app password."}
          </p>
        ) : (
          <ul className="hearth-account-list">
            {accounts.map((a, idx) => {
              const h = byId.get(a.id);
              const isImap = a.provider === "imap";
              const isGmailOAuth = a.provider === "gmail";
              const oauthNeedsReconnect =
                isGmailOAuth &&
                Boolean(
                  h?.reconnect_required ||
                    h?.token === "reconnect_required" ||
                    h?.token === "expired" ||
                    h?.token === "missing",
                );
              const imapNeedsReconnect =
                isImap &&
                Boolean(
                  h?.reconnect_required ||
                    h?.token === "reconnect_required" ||
                    h?.token === "missing",
                );
              const needsAttention = Boolean(
                h?.needs_attention || imapNeedsReconnect || oauthNeedsReconnect,
              );
              const dotTone: HealthTone = needsAttention
                ? "error"
                : h
                  ? tokenTone(h.token)
                  : "neutral";
              const badgeText = accountProviderBadge(
                a,
                h?.imap_preset,
                h?.imap_host,
                h?.oauth_client_kind,
              );
              const detailText =
                (imapNeedsReconnect || oauthNeedsReconnect) && h?.reconnect_reason
                  ? h.reconnect_reason
                  : h?.detail ?? null;
              const isReconnectOpen = reconnectAccountId === a.id;
              const isSwitchOpen = switchAccountId === a.id;
              const reconnectPresetMeta = h?.imap_preset
                ? getImapPresetMeta(h.imap_preset)
                : null;

              return (
                <li key={a.id} className="hearth-account-item-wrap">
                  <div
                    className={`hearth-account-row${needsAttention ? " attention" : ""}`}
                    data-account-id={a.id}
                  >
                    <span
                      className={`hearth-status-dot ${TONE_CLASS[dotTone]}`}
                      aria-hidden="true"
                    />
                    <div className="hearth-account-main">
                      <div className="hearth-account-meta-row">
                        <span className="hearth-account-email">{a.email}</span>
                        <span className="hearth-badge hearth-badge-neutral">{badgeText}</span>
                      </div>
                      {detailText && <span className="hearth-account-detail">{detailText}</span>}
                    </div>
                    <div className="hearth-account-status">
                      {h && (
                        <>
                          <span className={`hearth-health-pill ${tokenTone(h.token)}`}>
                            {tokenLabel(h.token)}
                          </span>
                          <span
                            className={`hearth-health-pill ${
                              h.sync === "recent"
                                ? "ok"
                                : h.sync === "stale"
                                  ? "warn"
                                  : "neutral"
                            }`}
                          >
                            {syncLabel(h.sync, h.last_sync_at)}
                          </span>
                        </>
                      )}
                      {imapNeedsReconnect && (
                        <button
                          type="button"
                          className="hearth-btn small primary"
                          onClick={() =>
                            isReconnectOpen
                              ? setReconnectAccountId(null)
                              : openReconnectForm(a.id)
                          }
                        >
                          Reconnect
                        </button>
                      )}
                      {oauthNeedsReconnect && !h?.address_unknown && (() => {
                        const reconnectKind: GmailOAuthClientKind =
                          h?.oauth_client_kind === "bring_your_own"
                            ? "bring_your_own"
                            : hearthOAuthAvailable
                              ? "hearth"
                              : "bring_your_own";
                        return (
                          <button
                            type="button"
                            className="hearth-btn small primary"
                            data-testid={`settings-reconnect-gmail-btn-${a.id}`}
                            disabled={
                              (reconnectKind === "hearth"
                                ? !hearthOAuthAvailable
                                : !clientReady) || gmailSigningIn
                            }
                            onClick={() =>
                              void gmail.connect(
                                reconnectKind === "hearth" ? "hearth" : undefined,
                                a.id,
                              )
                            }
                          >
                            {gmailSigningIn && gmail.reconnectingAccountId === a.id
                              ? "Reconnecting…"
                              : "Reconnect"}
                          </button>
                        );
                      })()}
                      {isGmailOAuth && !h?.address_unknown && (
                        <button
                          type="button"
                          className="hearth-btn small"
                          onClick={() =>
                            isSwitchOpen ? setSwitchAccountId(null) : openSwitchForm(a.id)
                          }
                        >
                          Switch to app password
                        </button>
                      )}
                      {confirmDisconnect === a.id ? (
                        <>
                          <button
                            type="button"
                            className="hearth-btn small danger"
                            disabled={disconnectingId === a.id}
                            onClick={() => void disconnect(a.id, a.email)}
                          >
                            {disconnectingId === a.id
                              ? "Disconnecting…"
                              : `Disconnect ${a.email}`}
                          </button>
                          <button
                            type="button"
                            className="hearth-btn small"
                            disabled={disconnectingId === a.id}
                            onClick={() => setConfirmDisconnect(null)}
                          >
                            Cancel
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className={`hearth-btn small${h?.address_unknown ? " primary" : ""}`}
                          onClick={() => {
                            setConfirmDisconnect(a.id);
                            setDisconnectNotice(null);
                            setActionError(null);
                          }}
                        >
                          Disconnect
                        </button>
                      )}
                    </div>
                  </div>

                  <div
                    className="hearth-account-draft-sync-row"
                    data-testid={`settings-draft-sync-row-${a.id}`}
                    data-setting-id={idx === 0 ? "accounts-draft-sync" : undefined}
                  >
                    {isGmailOAuth ? (
                      <>
                        <div className="hearth-account-draft-sync-copy">
                          <span className="hearth-account-draft-sync-title">
                            Sync drafts with Gmail
                          </span>
                          <span className="hearth-account-draft-sync-desc">
                            Saves this account&rsquo;s drafts, including attachments and inline
                            images, to Gmail Drafts so they appear in Gmail and your other mail
                            apps. Turning this off keeps drafts on this device; drafts already in
                            Gmail stay there.
                          </span>
                        </div>
                        {(() => {
                          const setting = draftSyncById.get(a.id);
                          const enabled = setting ? setting.enabled : true;
                          return (
                            <button
                              type="button"
                              role="switch"
                              aria-checked={enabled}
                              aria-label={`Sync drafts with Gmail for ${a.email}`}
                              className={`hearth-switch${enabled ? " on" : ""}`}
                              data-testid={`settings-draft-sync-toggle-${a.id}`}
                              disabled={draftSyncBusyId === a.id}
                              onClick={() => void handleToggleDraftSync(a.id, !enabled)}
                            />
                          );
                        })()}
                      </>
                    ) : (
                      <>
                        <div className="hearth-account-draft-sync-copy">
                          <span className="hearth-account-draft-sync-title">
                            Sync drafts with the server
                          </span>
                          <span className="hearth-account-draft-sync-desc">
                            Coming later. Drafts for IMAP accounts stay on this device.
                          </span>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={false}
                          aria-disabled="true"
                          disabled
                          aria-label={`Sync drafts with the server for ${a.email} (coming later)`}
                          className="hearth-switch"
                          data-testid={`settings-draft-sync-toggle-${a.id}`}
                        />
                      </>
                    )}
                  </div>

                  {isReconnectOpen && (
                    <form
                      className="hearth-account-inline-panel"
                      data-testid={`reconnect-imap-form-${a.id}`}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitReconnect(a);
                      }}
                    >
                      <div className="hearth-account-inline-head">
                        <span className="hearth-account-inline-title">
                          Reconnect {a.email}
                        </span>
                        {reconnectPresetMeta?.appPasswordUrl && (
                          <button
                            type="button"
                            className="hearth-link-btn"
                            onClick={() =>
                              void imapSetupApi
                                .openUrl(reconnectPresetMeta.appPasswordUrl!)
                                .catch(() => {})
                            }
                          >
                            <span>
                              {reconnectPresetMeta.appPasswordLinkLabel ??
                                "Create a new app password"}
                            </span>
                            <Icon name="popout" size={14} />
                          </button>
                        )}
                      </div>
                      <p className="hearth-toggle-desc">
                        Paste a new app password for {a.email}. Spaces are stripped automatically
                        and the password is stored only in {secretStoreName()}.
                      </p>
                      <div className="hearth-password-input-wrap">
                        <input
                          type={showReconnectPassword ? "text" : "password"}
                          className="hearth-input hearth-mono"
                          aria-label={`New app password for ${a.email}`}
                          placeholder="Paste new app password…"
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="off"
                          autoCorrect="off"
                          disabled={reconnectBusy}
                          value={reconnectPassword}
                          onChange={(e) => {
                            setReconnectPassword(normalizeAppPassword(e.target.value));
                            setReconnectError(null);
                          }}
                        />
                        <button
                          type="button"
                          className="hearth-btn small"
                          aria-label={
                            showReconnectPassword ? "Hide app password" : "Show app password"
                          }
                          disabled={reconnectBusy}
                          onClick={() => setShowReconnectPassword((prev) => !prev)}
                        >
                          <Icon name={showReconnectPassword ? "eyeOff" : "eye"} size={14} />
                        </button>
                      </div>

                      {isGoogleAuthFailureResult(h?.imap_preset, reconnectTestResult) && (
                        <GoogleWorkspaceAuthFallback
                          onTryAgain={() => {
                            setReconnectTestResult(null);
                            setReconnectError(null);
                          }}
                          onUseGoogleSignInAdvanced={() => {
                            setReconnectAccountId(null);
                            setOauthOpenOverride(true);
                          }}
                        />
                      )}

                      {reconnectError && (
                        <div role="alert" className="hearth-alert-banner red">
                          {reconnectError}
                        </div>
                      )}

                      <div className="hearth-first-run-actions hearth-first-run-actions-split">
                        <button
                          type="button"
                          className="hearth-btn small"
                          disabled={reconnectBusy}
                          onClick={() => setReconnectAccountId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="hearth-btn small primary"
                          disabled={reconnectBusy || !normalizeAppPassword(reconnectPassword)}
                        >
                          {reconnectBusy ? "Testing & reconnecting…" : "Save & reconnect"}
                        </button>
                      </div>
                    </form>
                  )}

                  {isSwitchOpen && (
                    <form
                      className="hearth-account-inline-panel"
                      data-testid={`switch-app-password-form-${a.id}`}
                      onSubmit={(e) => {
                        e.preventDefault();
                        void submitSwitchToAppPassword(a);
                      }}
                    >
                      <div className="hearth-account-inline-head">
                        <span className="hearth-account-inline-title">
                          Switch {a.email} to an app password
                        </span>
                        <button
                          type="button"
                          className="hearth-link-btn"
                          onClick={() =>
                            void imapSetupApi.openUrl(GOOGLE_APP_PASSWORDS_URL).catch(() => {})
                          }
                        >
                          <span>Open Google App Passwords</span>
                          <Icon name="popout" size={14} />
                        </button>
                      </div>
                      <p className="hearth-toggle-desc">
                        Switch from your Google Cloud OAuth client to Gmail IMAP + app password.
                        Your existing threads stay intact because Gmail IMAP matches thread IDs via{" "}
                        <code className="hearth-mono">X-GM-THRID</code>.
                      </p>
                      <div className="hearth-password-input-wrap">
                        <input
                          type={showSwitchPassword ? "text" : "password"}
                          className="hearth-input hearth-mono"
                          aria-label={`Google app password for ${a.email}`}
                          placeholder="Paste 16-letter Google app password…"
                          autoComplete="off"
                          spellCheck={false}
                          autoCapitalize="off"
                          autoCorrect="off"
                          disabled={switchBusy}
                          value={switchPassword}
                          onChange={(e) => {
                            setSwitchPassword(normalizeAppPassword(e.target.value));
                            setSwitchError(null);
                          }}
                        />
                        <button
                          type="button"
                          className="hearth-btn small"
                          aria-label={
                            showSwitchPassword ? "Hide app password" : "Show app password"
                          }
                          disabled={switchBusy}
                          onClick={() => setShowSwitchPassword((prev) => !prev)}
                        >
                          <Icon name={showSwitchPassword ? "eyeOff" : "eye"} size={14} />
                        </button>
                      </div>

                      {isGoogleAuthFailureResult("gmail", switchTestResult) && (
                        <GoogleWorkspaceAuthFallback
                          onTryAgain={() => {
                            setSwitchTestResult(null);
                            setSwitchError(null);
                          }}
                        />
                      )}

                      {switchError && (
                        <div role="alert" className="hearth-alert-banner red">
                          {switchError}
                        </div>
                      )}

                      <div className="hearth-first-run-actions hearth-first-run-actions-split">
                        <button
                          type="button"
                          className="hearth-btn small"
                          disabled={switchBusy}
                          onClick={() => setSwitchAccountId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          className="hearth-btn small primary"
                          disabled={switchBusy || !normalizeAppPassword(switchPassword)}
                        >
                          {switchBusy ? "Testing & switching…" : "Test & switch"}
                        </button>
                      </div>
                    </form>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {imapNotice && (
          <div role="status" className="hearth-alert-banner green hearth-utility-banner">
            {imapNotice}
          </div>
        )}
        {disconnectNotice && (
          <div
            role={disconnectNotice.tone === "amber" ? "alert" : "status"}
            className={`hearth-alert-banner ${disconnectNotice.tone} hearth-utility-banner`}
          >
            {disconnectNotice.message}
          </div>
        )}
        {actionError && (
          <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
            {actionError}
          </div>
        )}
        {draftSyncError && (
          <div
            role="alert"
            className="hearth-alert-banner red hearth-utility-banner"
            data-testid="settings-draft-sync-error"
          >
            {draftSyncError}
          </div>
        )}
        {gmail.phase === "waiting" && (
          <div role="status" className="hearth-alert-banner hearth-utility-banner">
            Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
            Google's redirect.
          </div>
        )}
        {gmail.phase === "connected" && gmail.account && (
          <div role="status" className="hearth-alert-banner green hearth-utility-banner">
            Connected {gmail.account.email}. The first sync is starting.
          </div>
        )}
        {gmail.phase === "failed" && gmail.error && gmail.clientKind === "hearth" && (() => {
          const classified = classifyGoogleSignInError(gmail.error);
          return (
            <div
              role="alert"
              className="hearth-google-signin-fallback hearth-utility-banner"
              data-testid="settings-google-signin-error"
            >
              <div className="hearth-google-signin-fallback-title">{classified.title}</div>
              <p className="hearth-google-signin-fallback-msg">{classified.message}</p>
              <p className="hearth-google-signin-fallback-detail hearth-mono">{gmail.error}</p>
              <div className="hearth-workspace-fallback-actions">
                <button
                  type="button"
                  className="hearth-btn small primary"
                  onClick={() => {
                    gmail.reset();
                    setAddImapOpen(true);
                    setAddImapPreset("gmail");
                    setAddImapStage("app_password");
                  }}
                >
                  Use an app password instead
                </button>
                <button
                  type="button"
                  className="hearth-btn small"
                  onClick={() => void gmail.connect("hearth")}
                >
                  Try again
                </button>
              </div>
            </div>
          );
        })()}
        {gmail.phase === "failed" && gmail.error && gmail.clientKind !== "hearth" && (
          <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
            {gmail.error}
          </div>
        )}

        <details
          className="hearth-embedded-disclosure"
          open={oauthOpen}
          onToggle={(e) => {
            if (e.currentTarget.open !== oauthOpen) {
              setOauthOpenOverride(e.currentTarget.open);
            }
          }}
        >
          <summary
            className="hearth-disclosure-summary"
            data-setting-id="accounts-oauth"
          >
            <span className="hearth-disclosure-main">
              <span
                className={`hearth-status-dot ${TONE_CLASS[oauthTone]}`}
                aria-hidden="true"
              />
              <span className="hearth-disclosure-title">
                {hearthOAuthAvailable
                  ? "Custom Google OAuth client (Advanced)"
                  : "Google OAuth client (Desktop app)"}
              </span>
              <span className="hearth-disclosure-meta">{oauthLabel}</span>
            </span>
            <span className="hearth-disclosure-end">
              <span className="hearth-disclosure-action">
                {clientReady ? (oauthOpen ? "Hide" : "Manage") : oauthOpen ? "Hide" : "Set up"}
              </span>
              <span className="hearth-chevron" aria-hidden="true" />
            </span>
          </summary>
          <div className="hearth-disclosure-body">
            <GmailClientSetup
              api={gmailSetupApi}
              initialStatus={initialClientStatus}
              checklistOpen={false}
              showWorkspaceGuidance={true}
              onStatusChange={handleClientStatusChange}
            />
            {hearthOAuthAvailable && clientReady && (
              <div className="hearth-utility-banner">
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={gmailSigningIn}
                  onClick={() => void gmail.connect("bring_your_own")}
                >
                  {gmail.phase === "waiting" && gmail.clientKind === "bring_your_own"
                    ? "Waiting for Google…"
                    : "Connect Gmail (Custom OAuth)"}
                </button>
              </div>
            )}
          </div>
        </details>
      </div>

      {aliasesSection}

      <div className="hearth-subsection-label">Diagnostics &amp; setup</div>

      {config && onConfigChange && (
        <details
          className="hearth-disclosure-card"
          data-setting-id="accounts-ai-discovery"
        >
          <summary className="hearth-disclosure-summary">
            <span className="hearth-disclosure-main">
              <span className="hearth-disclosure-title">
                AI servers on this {deviceNoun()} &amp; your network
              </span>
              <span className="hearth-disclosure-meta">
                Local &amp; LAN discovery
              </span>
            </span>
            <span className="hearth-disclosure-end">
              <span className="hearth-disclosure-action">Discover</span>
              <span className="hearth-chevron" aria-hidden="true" />
            </span>
          </summary>
          <div className="hearth-disclosure-body">
            <AiServerDiscovery
              config={config}
              api={aiDiscoveryApi}
              onApply={(next) => onConfigChange(next)}
            />
          </div>
        </details>
      )}

      <details
        ref={diagnosticsRef}
        className="hearth-disclosure-card"
        aria-label="Connection health"
        data-setting-id="accounts-diagnostics"
      >
        <summary className="hearth-disclosure-summary">
          <span className="hearth-disclosure-main">
            <span
              className={`hearth-status-dot ${TONE_CLASS[healthTone]}`}
              aria-hidden="true"
            />
            <span className="hearth-disclosure-title">Connection diagnostics</span>
            <span className="hearth-disclosure-meta hearth-diagnostics-summary">
              {healthSummary}
            </span>
          </span>
          <span className="hearth-disclosure-end">
            <span className="hearth-disclosure-action">Details</span>
            <span className="hearth-chevron" aria-hidden="true" />
          </span>
        </summary>
        <div className="hearth-disclosure-body">
          <div className="hearth-health-bar" role="status">
            {chips.map((chip) => (
              <div key={chip.id} className={`hearth-health-chip ${TONE_CLASS[chip.tone]}`}>
                <span className="hearth-health-dot" aria-hidden="true" />
                <span className="hearth-health-label">{chip.label}</span>
                <span className="hearth-health-value">{chip.value}</span>
              </div>
            ))}
            {!health && !healthError && <span className="hearth-toggle-desc">Checking…</span>}
            {healthError && (
              <span className="hearth-toggle-desc">
                Could not read connection health: {healthError}
              </span>
            )}
            <div className="hearth-health-actions">
              {health?.classifier && !health.classifier.off && (
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={aiCheck === "checking"}
                  onClick={() => void testAi()}
                >
                  {aiCheck === "checking" ? "Testing…" : "Test sorting server"}
                </button>
              )}
              <button type="button" className="hearth-btn small" onClick={() => void reload()}>
                Refresh
              </button>
            </div>
          </div>
          {aiCheck && aiCheck !== "checking" && (
            <div
              role="status"
              className={`hearth-alert-banner hearth-connection-result hearth-utility-banner ${
                aiCheck.status === "healthy" ? "green" : "amber"
              }`}
            >
              {aiCheck.status === "healthy"
                ? `${aiCheck.provider_id} answered${
                    aiCheck.latency_ms != null ? ` in ${aiCheck.latency_ms} ms` : ""
                  }.`
                : `${aiCheck.provider_id}: ${aiCheck.message ?? aiCheck.status}`}
            </div>
          )}
        </div>
      </details>

      {onRerunSetup && (
        <div
          className="hearth-utility-card"
          data-setting-id="accounts-rerun-setup"
        >
          <div className="hearth-utility-row">
            <div className="hearth-utility-main">
              <div className="hearth-utility-title">First-run setup</div>
              <div className="hearth-utility-desc">
                Reset setup to run the onboarding wizard again.
              </div>
            </div>
            {confirmSetup ? (
              <div className="hearth-utility-confirm">
                <button
                  type="button"
                  className="hearth-btn small primary"
                  disabled={resettingSetup}
                  onClick={() => void rerunSetup()}
                >
                  {resettingSetup ? "Resetting…" : "Confirm reset"}
                </button>
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={resettingSetup}
                  onClick={() => {
                    setConfirmSetup(false);
                    setSetupError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => {
                  setConfirmSetup(true);
                  setSetupMessage(null);
                }}
              >
                Re-run first-run setup
              </button>
            )}
          </div>
          {confirmSetup && (
            <p className="hearth-utility-note">
              Reset first-run setup? Existing accounts and their data will not be removed.
            </p>
          )}
          {setupMessage && (
            <div role="status" className="hearth-alert-banner hearth-utility-banner">
              {setupMessage}
            </div>
          )}
          {setupError && (
            <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
              {setupError}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
