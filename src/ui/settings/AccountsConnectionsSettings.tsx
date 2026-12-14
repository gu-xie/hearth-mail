import { useCallback, useEffect, useMemo, useState } from "react";
import "./connectionMotion.css";
import type {
  Account,
  AppConfig,
  ConnectionsHealth,
  GmailOAuthClientStatus,
  ProviderHealth,
} from "../../contracts";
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
}

const TONE_CLASS: Record<HealthTone, string> = {
  ok: "ok",
  warn: "warn",
  error: "error",
  neutral: "neutral",
};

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
}: AccountsConnectionsSettingsProps) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? null,
  );
  const gmail = useGmailConnect(gmailSetupApi);
  const clientReady = clientStatus?.configured ?? false;
  const gmailAccounts = accounts.filter((a) => a.provider === "gmail");

  const api = useMemo(
    () => connectionsApi ?? defaultConnectionsApi(accounts, config),
    [connectionsApi, accounts, config],
  );
  const [health, setHealth] = useState<ConnectionsHealth | null>(initialHealth ?? null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [aiCheck, setAiCheck] = useState<ProviderHealth | "checking" | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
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

  const remove = async (accountId: string) => {
    setActionError(null);
    try {
      await api.removeAccount(accountId);
      setConfirmRemove(null);
      onAccountsChanged?.();
      await reload();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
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
        Your mail accounts, the Google OAuth client they sign in with, and the AI
        servers Hearth Mail can use. Client credentials and tokens live only in the
        macOS Keychain, never in <code className="hearth-mono">config.toml</code>.
      </p>

      {onRerunSetup && <div className="hearth-section-card">
        <div className="hearth-section-head"><span className="hearth-section-title">First-run setup</span></div>
        <p className="hearth-toggle-desc">Reset setup to run the first-run wizard again.</p>
        {confirmSetup ? <div>
          <p>Reset first-run setup? Existing accounts and their data will not be removed.</p>
          <button type="button" className="hearth-btn primary" disabled={resettingSetup} onClick={() => void rerunSetup()}>{resettingSetup ? "Resetting…" : "Confirm reset"}</button>{" "}
          <button type="button" className="hearth-btn" disabled={resettingSetup} onClick={() => { setConfirmSetup(false); setSetupError(null); }}>Cancel</button>
        </div> : <button type="button" className="hearth-btn" onClick={() => { setConfirmSetup(true); setSetupMessage(null); }}>Re-run first-run setup</button>}
        {setupMessage && <div role="status" className="hearth-alert-banner">{setupMessage}</div>}
        {setupError && <div role="alert" className="hearth-alert-banner red">{setupError}</div>}
      </div>}

      <div className="hearth-health-bar" role="status" aria-label="Connection health">
        {chips.map((chip) => (
          <div key={chip.id} className={`hearth-health-chip ${TONE_CLASS[chip.tone]}`}>
            <span className="hearth-health-dot" aria-hidden="true" />
            <span className="hearth-health-label">{chip.label}</span>
            <span className="hearth-health-value">{chip.value}</span>
          </div>
        ))}
        {!health && !healthError && <span className="hearth-toggle-desc">Checking…</span>}
        {healthError && (
          <span className="hearth-toggle-desc">Could not read connection health: {healthError}</span>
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
          className={`hearth-alert-banner hearth-connection-result ${aiCheck.status === "healthy" ? "green" : "amber"}`}
        >
          {aiCheck.status === "healthy"
            ? `${aiCheck.provider_id} answered${
                aiCheck.latency_ms != null ? ` in ${aiCheck.latency_ms} ms` : ""
              }.`
            : `${aiCheck.provider_id}: ${aiCheck.message ?? aiCheck.status}`}
        </div>
      )}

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
          <p className="hearth-toggle-desc">
            {clientReady
              ? "No Gmail account yet. Connect Gmail opens Google's sign-in page in your browser."
              : "Import your Google OAuth client below first."}
          </p>
        ) : (
          <ul className="hearth-account-list">
            {gmailAccounts.map((a) => {
              const h = byId.get(a.id);
              const signedOut = h?.token === "expired" || h?.token === "missing";
              return (
                <li
                  key={a.id}
                  className={`hearth-account-row${h?.needs_attention ? " attention" : ""}`}
                >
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
                    {confirmRemove === a.id ? (
                      <>
                        <button
                          type="button"
                          className="hearth-btn small danger"
                          onClick={() => void remove(a.id)}
                        >
                          Remove {a.email}
                        </button>
                        <button
                          type="button"
                          className="hearth-btn small"
                          onClick={() => setConfirmRemove(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`hearth-btn small${h?.address_unknown ? " primary" : ""}`}
                        onClick={() => setConfirmRemove(a.id)}
                      >
                        Remove
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {actionError && (
          <div role="alert" className="hearth-alert-banner red">
            {actionError}
          </div>
        )}
        {gmail.phase === "waiting" && (
          <div role="status" className="hearth-alert-banner">
            Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
            Google's redirect.
          </div>
        )}
        {gmail.phase === "connected" && gmail.account && (
          <div role="status" className="hearth-alert-banner green">
            Connected {gmail.account.email}. The first sync is starting.
          </div>
        )}
        {gmail.phase === "failed" && gmail.error && (
          <div role="alert" className="hearth-alert-banner red">
            {gmail.error}
          </div>
        )}
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Google OAuth client (Desktop app)</span>
        </div>
        <GmailClientSetup
          api={gmailSetupApi}
          initialStatus={initialClientStatus}
          onStatusChange={setClientStatus}
        />
      </div>

      {config && onConfigChange && (
        <div className="hearth-section-card">
          <div className="hearth-section-head">
            <span className="hearth-section-title">AI servers on this Mac &amp; your network</span>
          </div>
          <AiServerDiscovery
            config={config}
            api={aiDiscoveryApi}
            onApply={(next) => onConfigChange(next)}
          />
        </div>
      )}
    </div>
  );
}
