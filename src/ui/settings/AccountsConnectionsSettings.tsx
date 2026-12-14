import { useState } from "react";
import type { Account, AppConfig, GmailOAuthClientStatus } from "../../contracts";
import {
  AiServerDiscovery,
  GmailClientSetup,
  defaultGmailSetupApi,
  useGmailConnect,
  type AiDiscoveryApi,
  type GmailSetupApi,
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
}

export function AccountsConnectionsSettings({
  accounts,
  gmailSetupApi = defaultGmailSetupApi(),
  initialClientStatus,
  config,
  onConfigChange,
  aiDiscoveryApi,
}: AccountsConnectionsSettingsProps) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? null,
  );
  const gmail = useGmailConnect(gmailSetupApi);
  const clientReady = clientStatus?.configured ?? false;
  const gmailAccounts = accounts.filter((a) => a.provider === "gmail");

  return (
    <div>
      <h1 className="hearth-page-h1">Accounts &amp; Connections</h1>
      <p className="hearth-page-sub">
        Your mail accounts, the Google OAuth client they sign in with, and the AI
        servers Hearth Mail can use. Client
        credentials and tokens live only in the macOS Keychain, never in{" "}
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
          <p className="hearth-toggle-desc">
            {clientReady
              ? "No Gmail account yet. Connect Gmail opens Google's sign-in page in your browser."
              : "Import your Google OAuth client below first."}
          </p>
        ) : (
          <ul className="hearth-account-list">
            {gmailAccounts.map((a) => (
              <li key={a.id} className="hearth-account-row">
                <span className="hearth-account-email">{a.email}</span>
                <span className="hearth-badge hearth-badge-neutral">Gmail</span>
              </li>
            ))}
          </ul>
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
