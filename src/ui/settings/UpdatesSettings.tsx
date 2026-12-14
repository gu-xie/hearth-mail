import type { AppConfig, UpdateCheckResult } from "../../contracts";
import {
  UPDATE_ENDPOINT,
  describeUpdateStatus,
  formatVersion,
  shouldShowUpdatePill,
  updateChecksAllowed,
} from "../updates/updateUtils";

export interface UpdatesSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  status?: UpdateCheckResult | null;
  checking?: boolean;
  installing?: boolean;
  installError?: string | null;
  onCheckNow?: () => void;
  /** Only invoked from the user's explicit "Download & Restart" click. */
  onInstall?: () => void;
}

export function UpdatesSettings({
  config,
  onChange,
  status = null,
  checking = false,
  installing = false,
  installError = null,
  onCheckNow,
  onInstall,
}: UpdatesSettingsProps) {
  const allowed = updateChecksAllowed(config);
  const autoCheck = config.updates?.auto_check ?? true;
  const showInstall = shouldShowUpdatePill(status, config);

  return (
    <div>
      <h1 className="hearth-page-h1">Updates</h1>
      <p className="hearth-page-sub">
        Hearth Mail can check GitHub Releases for signed updates. Mirrors{" "}
        <code className="hearth-mono">[updates]</code> in{" "}
        <code className="hearth-mono">config.toml</code>.
      </p>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Software Update</span>
          <span
            className={`hearth-badge ${
              allowed ? "hearth-badge-neutral" : "badge-mac"
            } hearth-tabular`}
          >
            {status?.current_version
              ? formatVersion(status.current_version)
              : allowed
                ? "Enabled"
                : "Local-Only"}
          </span>
        </div>

        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">
              Check for updates automatically (
              <code className="hearth-mono">auto_check</code>)
            </div>
            <div className="hearth-toggle-desc">
              Checks shortly after launch and once a day. Updates are only
              installed when you click “Download &amp; Restart”.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={allowed && autoCheck}
            aria-label="Check for updates automatically"
            disabled={!allowed}
            className={`hearth-switch ${allowed && autoCheck ? "on" : ""}`}
            onClick={() =>
              onChange({
                ...config,
                updates: { ...config.updates, auto_check: !autoCheck },
              })
            }
          />
        </div>

        <div
          role="status"
          aria-live="polite"
          style={{
            margin: "var(--space-3) 0",
            fontSize: "var(--text-md)",
            color: installError ? "var(--red)" : "var(--text-secondary)",
          }}
        >
          {installError
            ? `Update failed: ${installError}`
            : describeUpdateStatus(status, config, { checking, installing })}
        </div>

        <div style={{ display: "flex", gap: "var(--space-2)", flexWrap: "wrap" }}>
          <button
            type="button"
            className="hearth-btn"
            disabled={!allowed || checking || installing || !onCheckNow}
            onClick={() => onCheckNow?.()}
          >
            {checking ? "Checking…" : "Check for updates now"}
          </button>
          {showInstall && status && (
            <button
              type="button"
              className="hearth-btn primary"
              disabled={installing || !onInstall}
              onClick={() => onInstall?.()}
            >
              {installing
                ? "Installing…"
                : `Download & Restart (${formatVersion(status.available_version ?? "")})`}
            </button>
          )}
        </div>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">What an update check sends</span>
        </div>
        <p
          style={{
            margin: 0,
            fontSize: "var(--text-md)",
            color: "var(--text-secondary)",
          }}
        >
          One request to{" "}
          <code className="hearth-mono">{UPDATE_ENDPOINT}</code> with no
          account, device or usage identifiers. Every check and download is
          listed in What Left My Mac. Downloads are verified against the
          Hearth Mail signing key before they are installed.
          {!allowed && " Checks are off while local-only mode is on."}
        </p>
      </div>
    </div>
  );
}
