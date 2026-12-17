import { Icon } from "../shared/Icon";
import {
  deviceNoun,
  secretStoreName,
  secretStoreShortName,
  whatLeftMyDeviceTitle,
} from "../shared/platform";
import { useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type ExportedSettingsProfile,
  type ImportSettingsProfileResult,
} from "../../contracts";
import { PRIVACY_POLICY_URL, openPrivacyPolicy } from "../privacy/privacyBadge";
import { stripSecretsFromConfig } from "./configUtils";
import { ProfilePortabilityCard } from "./ProfilePortabilityCard";

export interface PrivacyControlsSettingsProps {
  config: AppConfig;
  networkLogCount?: number;
  onChange: (nextConfig: AppConfig) => void;
  onOpenNetworkLog?: () => void;
  onOpenExternalUrl?: (url: string) => Promise<void>;
  /** Optional hook to override default sanitized JSON export behavior. */
  onExportData?: (payload: {
    exportedAt: string;
    config: AppConfig;
  }) => Promise<void> | void;
  /** Optional hooks for portable hearth-profile.toml export/import (tests / previews). */
  onExportProfile?: () => Promise<ExportedSettingsProfile>;
  onImportProfile?: (tomlContent: string) => Promise<ImportSettingsProfileResult>;
}

export function PrivacyControlsSettings({
  config,
  networkLogCount,
  onChange,
  onOpenNetworkLog,
  onOpenExternalUrl,
  onExportData,
  onExportProfile,
  onImportProfile,
}: PrivacyControlsSettingsProps) {
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  async function handleExport() {
    setExporting(true);
    setExportStatus(null);
    try {
      const sanitizedConfig = stripSecretsFromConfig(config);
      const exportedAt = new Date().toISOString();

      if (onExportData) {
        await onExportData({ exportedAt, config: sanitizedConfig });
        setExportStatus("Exported sanitized settings & audit bundle.");
        return;
      }

      let networkLog: unknown[] = [];
      if (
        typeof window !== "undefined" &&
        "__TAURI_INTERNALS__" in window
      ) {
        try {
          networkLog = await hearthApi.listNetworkLog(500);
        } catch {
          networkLog = [];
        }
      }

      const bundle = JSON.stringify(
        {
          exported_at: exportedAt,
          config: sanitizedConfig,
          network_log: networkLog,
        },
        null,
        2,
      );

      if (typeof document !== "undefined" && typeof URL !== "undefined") {
        const blob = new Blob([bundle], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `hearth-mail-export-${exportedAt.slice(0, 10)}.json`;
        a.click();
        URL.revokeObjectURL(url);
      }

      setExportStatus(
        `Exported sanitized config & network log JSON (zero ${secretStoreShortName()} secrets included).`,
      );
    } catch (err) {
      setExportStatus(
        `Export failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <h1 className="hearth-page-h1">Privacy &amp; Controls</h1>
      <p className="hearth-page-sub">
        Enforce strict local-only AI boundaries, cloud fallback prompts, and
        transparent network auditing on this {deviceNoun()}.
      </p>

      <div
        className="hearth-posture-grid hearth-section-gap"
        data-setting-id="privacy-posture"
        data-testid="privacy-posture-strip"
      >
        <div className="hearth-posture-tile">
          <div className="hearth-posture-label">
            <Icon name="lock" size={12} />
            <span>Local Storage</span>
          </div>
          <div className="hearth-posture-value">AES-256 Encrypted</div>
        </div>

        <div className="hearth-posture-tile">
          <div className="hearth-posture-label">
            <Icon name="shield" size={12} />
            <span>Network Policy</span>
          </div>
          <div className="hearth-posture-value">
            {config.privacy.local_only_mode ? "Local-Only" : "Standard"}
          </div>
        </div>

        <button
          type="button"
          className="hearth-posture-tile is-interactive"
          data-testid="privacy-posture-audit-btn"
          onClick={onOpenNetworkLog}
        >
          <div className="hearth-posture-label">
            <Icon name="activity" size={12} />
            <span>{whatLeftMyDeviceTitle()}</span>
          </div>
          <div className="hearth-posture-value hearth-tabular">
            {networkLogCount !== undefined
              ? `${networkLogCount} logged`
              : "Inspect log"}
          </div>
        </button>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Global Privacy Guardrails</span>
          <span
            className={`hearth-badge ${
              config.privacy.local_only_mode ? "badge-mac" : "hearth-badge-neutral"
            }`}
          >
            {config.privacy.local_only_mode ? "Local-Only Enforced" : "Standard"}
          </span>
        </div>

        <p
          className="hearth-privacy-encryption-line"
          data-testid="local-encryption-status"
        >
          <Icon name="lock" size={14} />
          <span>Mail stored on this device is encrypted.</span>
        </p>

        <div className="hearth-toggle-row" data-setting-id="privacy-local-only">
          <div>
            <div className="hearth-toggle-title">
              Local-only mode{" "}
              <code className="hearth-config-key-hint">local_only_mode</code>
            </div>
            <div className="hearth-toggle-desc">
              Blocks all external cloud AI hosts and GitHub update checks. Only
              loopback (<code className="hearth-mono">127.0.0.1</code> /{" "}
              <code className="hearth-mono">localhost</code>) and RFC1918 /{" "}
              <code className="hearth-mono">*.local</code> LAN endpoints are
              permitted.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.privacy.local_only_mode}
            aria-label="Enable local-only mode"
            className={`hearth-switch ${
              config.privacy.local_only_mode ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                privacy: {
                  ...config.privacy,
                  local_only_mode: !config.privacy.local_only_mode,
                },
              })
            }
          />
        </div>

        <div
          className="hearth-toggle-row"
          data-setting-id="privacy-remote-images"
        >
          <div>
            <div className="hearth-toggle-title">
              Load remote images automatically{" "}
              <code className="hearth-config-key-hint">
                load_remote_images_by_default
              </code>
            </div>
            <div className="hearth-toggle-desc">
              Show remote images in HTML emails by default. Turn off to block
              remote images until you click Load images on each message.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.privacy.load_remote_images_by_default ?? true}
            aria-label="Load remote images automatically"
            className={`hearth-switch ${
              (config.privacy.load_remote_images_by_default ?? true) ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                privacy: {
                  ...config.privacy,
                  load_remote_images_by_default: !(
                    config.privacy.load_remote_images_by_default ?? true
                  ),
                },
              })
            }
          />
        </div>

        <div
          className="hearth-toggle-row"
          data-setting-id="privacy-cloud-fallback"
        >
          <div>
            <div className="hearth-toggle-title">
              Ask before falling back to cloud{" "}
              <code className="hearth-config-key-hint">
                ask_before_cloud_fallback
              </code>
            </div>
            <div className="hearth-toggle-desc">
              Prompts for explicit user approval before any local or LAN AI
              workflow escalates to an external host.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.privacy.ask_before_cloud_fallback}
            aria-label="Ask before falling back to cloud globally"
            className={`hearth-switch ${
              config.privacy.ask_before_cloud_fallback ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                privacy: {
                  ...config.privacy,
                  ask_before_cloud_fallback:
                    !config.privacy.ask_before_cloud_fallback,
                },
              })
            }
          />
        </div>
      </div>

      <div
        className="hearth-section-card"
        data-setting-id="privacy-network-log"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">{whatLeftMyDeviceTitle()}</span>
          {networkLogCount !== undefined && (
            <span className="hearth-badge hearth-badge-neutral hearth-tabular">
              {networkLogCount} entries
            </span>
          )}
        </div>
        <p className="hearth-section-copy">
          Inspect every outbound mail sync, AI classification, draft request,
          OAuth exchange, and manual send recorded in the local encrypted audit log.
        </p>
        <button
          type="button"
          className="hearth-btn primary"
          onClick={onOpenNetworkLog}
        >
          <span>Open {whatLeftMyDeviceTitle()}</span>
          <Icon name="forward" size={14} />
        </button>
      </div>

      <div data-setting-id="privacy-profile-portability">
        <ProfilePortabilityCard
          config={config}
          onProfileImported={onChange}
          onExportProfile={onExportProfile}
          onImportProfile={onImportProfile}
        />
      </div>

      <div
        className="hearth-section-card"
        data-setting-id="privacy-data-export"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Data Export &amp; {secretStoreShortName()} Hygiene
          </span>
        </div>
        <p className="hearth-section-copy">
          Export your sanitized configuration and network audit log as JSON.
          API keys and OAuth tokens remain solely in {secretStoreName()} (
          <code className="hearth-mono">com.hearthmail.app</code>) and are
          never included.
        </p>
        <button
          type="button"
          className="hearth-btn"
          disabled={exporting}
          onClick={() => void handleExport()}
        >
          {exporting ? "Exporting..." : "Export Config & Network Audit JSON"}
        </button>
        {exportStatus && (
          <div role="status" className="hearth-export-status">
            {exportStatus}
          </div>
        )}
      </div>

      <div className="hearth-section-card" data-setting-id="privacy-policy">
        <div className="hearth-section-head">
          <span className="hearth-section-title">About &amp; Privacy Policy</span>
        </div>
        <p className="hearth-section-copy">
          Hearth Mail runs locally on your {deviceNoun()} with no Hearth servers,
          telemetry, or analytics. Read the full policy for how Google API data,
          local storage, optional AI providers, and account disconnection work.
        </p>
        <a
          href={PRIVACY_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="hearth-btn"
          onClick={(e) => {
            e.preventDefault();
            void openPrivacyPolicy(onOpenExternalUrl).catch(() => {});
          }}
        >
          <span>Privacy policy</span>
          <Icon name="forward" size={14} />
        </a>
      </div>
    </div>
  );
}
