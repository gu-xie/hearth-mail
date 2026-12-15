import type { AppConfig, UpdateCheckResult } from "../../contracts";
import { whatLeftMyDeviceTitle } from "../shared/platform";
import {
  ReleaseNotes,
  useReleaseNotes,
  type ReleaseNotesFetcher,
} from "../updates/ReleaseNotes";
import {
  RELEASES_API_ENDPOINT,
  UPDATE_ENDPOINT,
  describeUpdateStatus,
  formatVersion,
  shouldShowUpdatePill,
  updateChecksAllowed,
  type ReleaseNotesLinkHandlers,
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
  /** Reopens the "What's new" sheet for the currently installed version. */
  onOpenReleaseNotes?: () => void;
  fetchReleaseNotes?: ReleaseNotesFetcher;
  linkHandlers?: ReleaseNotesLinkHandlers;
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
  onOpenReleaseNotes,
  fetchReleaseNotes,
  linkHandlers,
}: UpdatesSettingsProps) {
  const allowed = updateChecksAllowed(config);
  const autoCheck = config.updates?.auto_check ?? true;
  const showInstall = shouldShowUpdatePill(status, config);
  const availableVersion = status?.available_version ?? "";

  const { loading: notesLoading, result: notesResult } = useReleaseNotes({
    enabled: showInstall && Boolean(availableVersion),
    fromVersion: status?.current_version ?? null,
    toVersion: availableVersion || null,
    fallbackNotes: status?.notes ?? null,
    fallbackPubDate: status?.pub_date ?? null,
    localOnly: !allowed,
    fetchReleaseNotes,
  });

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
          className={`hearth-status-line${installError ? " error" : ""}`}
        >
          {installError
            ? `Update failed: ${installError}`
            : describeUpdateStatus(status, config, { checking, installing })}
        </div>

        {showInstall && availableVersion && (
          <div className="hearth-settings-release-notes">
            <ReleaseNotes
              toVersion={availableVersion}
              loading={notesLoading}
              result={notesResult}
              linkHandlers={linkHandlers}
            />
          </div>
        )}

        <div className="hearth-btn-row">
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
          <button
            type="button"
            className="hearth-btn"
            disabled={!onOpenReleaseNotes}
            onClick={() => onOpenReleaseNotes?.()}
          >
            Release notes
          </button>
        </div>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">What an update check sends</span>
        </div>
        <p className="hearth-section-copy-tight">
          Update checks make one request to{" "}
          <code className="hearth-mono">{UPDATE_ENDPOINT}</code>, and viewing
          release notes fetches{" "}
          <code className="hearth-mono">{RELEASES_API_ENDPOINT}</code> (at most
          once per version per session) with no account, device or usage
          identifiers. Every check, release-notes request and download is listed
          in {whatLeftMyDeviceTitle()}. Downloads are verified against the Hearth Mail
          signing key before they are installed.
          {!allowed && " Checks are off while local-only mode is on."}
        </p>
      </div>
    </div>
  );
}
