import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import "./connectionMotion.css";
import type {
  Account,
  AppConfig,
  ConnectionsHealth,
  GmailOAuthClientStatus,
  ProviderHealth,
} from "../../contracts";
import { clearAccountLocalDrafts } from "../compose/localDraftStore";
import {
  AiServerDiscovery,
  GmailClientSetup,
  accountHealthById,
  defaultConnectionsApi,
  defaultGmailSetupApi,
  summarizeHealth,
  syncLabel,
  tokenLabel,
  tokenTone,
  useGmailConnect,
  type AiDiscoveryApi,
  type ConnectionsApi,
  type GmailSetupApi,
  type HealthTone,
} from "../onboarding";

export interface AccountsConnectionsSettingsProps {
  accounts: readonly Account[];
  gmailSetupApi?: GmailSetupApi;
  /** Initial OAuth client status (tests / SSR). */
  initialClientStatus?: GmailOAuthClientStatus;
  /** With both set, the tab also shows AI server discovery. */
  config?: AppConfig;
  onConfigChange?: (next: AppConfig) => void;
  aiDiscoveryApi?: AiDiscoveryApi;
  connectionsApi?: ConnectionsApi;
  /** Initial health snapshot (tests / SSR); otherwise loaded from the backend. */
  initialHealth?: ConnectionsHealth;
  /** Called after an account is removed so the inbox can refresh. */
  onAccountsChanged?: () => void;
  onRerunSetup?: () => Promise<"opened" | "accounts">;
  /** Optional aliases disclosure card rendered cleanly between Mail accounts and Diagnostics. */
  aliasesSection?: ReactNode;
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

export function AccountsConnectionsSettings({
  accounts,
  gmailSetupApi = defaultGmailSetupApi(),
  initialClientStatus,
  config,
  onConfigChange,
  aiDiscoveryApi,
  connectionsApi,
  initialHealth,
  onAccountsChanged,
  onRerunSetup,
  aliasesSection,
}: AccountsConnectionsSettingsProps) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? null,
  );
  const [oauthOpen, setOauthOpen] = useState<boolean>(
    !(initialClientStatus?.configured ?? false),
  );
  const [oauthTouched, setOauthTouched] = useState(false);
  const gmail = useGmailConnect(gmailSetupApi);
  const clientReady = clientStatus?.configured ?? false;
  const gmailAccounts = accounts.filter((a) => a.provider === "gmail");

  const handleClientStatusChange = useCallback(
    (next: GmailOAuthClientStatus) => {
      setClientStatus(next);
      if (!oauthTouched) {
        setOauthOpen(!next.configured);
      }
    },
    [oauthTouched],
  );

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
      setHealth(await api.getHealth());
      setHealthError(null);
    } catch (err) {
      setHealthError(err instanceof Error ? err.message : String(err));
    }
  }, [api]);

  // Reload on mount, when accounts or config change, and after a sign-in finishes.
  const accountKey = accounts.map((a) => `${a.id}:${a.last_sync_at ?? ""}`).join(",");
  const configKey = config
    ? `${config.classifier.active}|${config.drafting.active}|${config.privacy.local_only_mode}`
    : "";
  useEffect(() => {
    if (initialHealth) return;
    void reload();
  }, [reload, initialHealth, accountKey, configKey, gmail.phase, clientStatus?.configured]);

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
      : "Stored in Keychain"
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

  return (
    <div>
      <h1 className="hearth-page-h1">Accounts &amp; Connections</h1>
      <p className="hearth-page-sub">
        Mail accounts, Google OAuth credentials, and local AI discovery. Tokens
        stay in macOS Keychain, never in{" "}
        <code className="hearth-mono">config.toml</code>.
      </p>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Mail accounts</span>
          <button
            type="button"
            className="hearth-btn small primary"
            disabled={!clientReady || gmail.phase === "starting" || gmail.phase === "waiting"}
            onClick={() => void gmail.connect()}
          >
            {gmail.phase === "waiting" ? "Waiting for Google…" : "Connect Gmail"}
          </button>
        </div>
        {gmailAccounts.length === 0 ? (
          <p className="hearth-toggle-desc hearth-accounts-empty">
            {clientReady
              ? "No Gmail account yet. Connect Gmail opens Google's sign-in page in your browser."
              : "Set up your Google OAuth client below first to connect Gmail."}
          </p>
        ) : (
          <ul className="hearth-account-list">
            {gmailAccounts.map((a) => {
              const h = byId.get(a.id);
              const signedOut = h?.token === "expired" || h?.token === "missing";
              const dotTone: HealthTone = h?.needs_attention
                ? "error"
                : h
                  ? tokenTone(h.token)
                  : "neutral";
              return (
                <li
                  key={a.id}
                  className={`hearth-account-row${h?.needs_attention ? " attention" : ""}`}
                >
                  <span
                    className={`hearth-status-dot ${TONE_CLASS[dotTone]}`}
                    aria-hidden="true"
                  />
                  <div className="hearth-account-main">
                    <span className="hearth-account-email">{a.email}</span>
                    {h && <span className="hearth-account-detail">{h.detail}</span>}
                  </div>
                  <div className="hearth-account-status">
                    {h && (
                      <>
                        <span className={`hearth-health-pill ${tokenTone(h.token)}`}>
                          {tokenLabel(h.token)}
                        </span>
                        <span
                          className={`hearth-health-pill ${
                            h.sync === "recent" ? "ok" : h.sync === "stale" ? "warn" : "neutral"
                          }`}
                        >
                          {syncLabel(h.sync, h.last_sync_at)}
                        </span>
                      </>
                    )}
                    {signedOut && !h?.address_unknown && (
                      <button
                        type="button"
                        className="hearth-btn small primary"
                        disabled={!clientReady || gmail.phase === "waiting"}
                        onClick={() => void gmail.connect()}
                      >
                        Reconnect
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
                </li>
              );
            })}
          </ul>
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
        {gmail.phase === "failed" && gmail.error && (
          <div role="alert" className="hearth-alert-banner red hearth-utility-banner">
            {gmail.error}
          </div>
        )}

        <details
          className="hearth-embedded-disclosure"
          open={oauthOpen}
          onToggle={(e) => {
            setOauthTouched(true);
            setOauthOpen(e.currentTarget.open);
          }}
        >
          <summary className="hearth-disclosure-summary">
            <span className="hearth-disclosure-main">
              <span
                className={`hearth-status-dot ${TONE_CLASS[oauthTone]}`}
                aria-hidden="true"
              />
              <span className="hearth-disclosure-title">
                Google OAuth client (Desktop app)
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
              onStatusChange={handleClientStatusChange}
            />
          </div>
        </details>
      </div>

      {aliasesSection}

      <div className="hearth-subsection-label">Diagnostics &amp; setup</div>

      {config && onConfigChange && (
        <details className="hearth-disclosure-card">
          <summary className="hearth-disclosure-summary">
            <span className="hearth-disclosure-main">
              <span className="hearth-disclosure-title">
                AI servers on this Mac &amp; your network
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

      <details className="hearth-disclosure-card" aria-label="Connection health">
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
        <div className="hearth-utility-card">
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
