import { useCallback, useEffect, useState } from "react";
import {
  hearthApi,
  type Account,
  type AppConfig,
  type BackgroundSendHelperStatus,
} from "../../contracts";
import { browserFallbackBackgroundHelperApi } from "../../demoFallback";
import {
  listAccountSignatures,
  setAccountSignature,
  subscribeAccountSignatures,
} from "../compose/signatureStore";
import { Icon } from "../shared/Icon";
import { deviceNoun, isWindows } from "../shared/platform";
import {
  SEND_DELAY_OPTIONS,
  formatSendDelayLabel,
  resolveBackgroundSendHelperEnabled,
  resolveScheduledSendNoticeSeen,
  resolveSendingDelaySeconds,
} from "./configUtils";

export interface BackgroundSendHelperApi {
  getStatus: () => Promise<BackgroundSendHelperStatus>;
  setEnabled: (enabled: boolean) => Promise<BackgroundSendHelperStatus>;
  openOsSettings: () => Promise<void>;
}

export interface SendingSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  accounts?: readonly Account[];
  /** Optional override for background send helper OS integration (tests / demo). */
  backgroundHelperApi?: BackgroundSendHelperApi;
  /** Called whenever background helper status refreshes or changes. */
  onBackgroundHelperStatusChange?: (status: BackgroundSendHelperStatus) => void;
}

function buildFallbackHelperStatus(enabled: boolean): BackgroundSendHelperStatus {
  const platform = isWindows() ? "windows" : "macos";
  return {
    platform,
    enabled,
    state: enabled ? "registered" : "disabled_by_user",
    registered: enabled,
    os_disabled: false,
    detail: null,
  };
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function SendingSettings({
  config,
  onChange,
  accounts,
  backgroundHelperApi,
  onBackgroundHelperStatusChange,
}: SendingSettingsProps) {
  const delaySeconds = resolveSendingDelaySeconds(config);
  const helperEnabled = resolveBackgroundSendHelperEnabled(config);
  const noticeSeen = resolveScheduledSendNoticeSeen(config);
  const isCustomDelay = !SEND_DELAY_OPTIONS.some(
    (opt) => opt.value === delaySeconds,
  );
  const [signatures, setSignatures] = useState<Record<string, string>>(() =>
    listAccountSignatures(),
  );
  const [helperStatus, setHelperStatus] = useState<BackgroundSendHelperStatus>(
    () => buildFallbackHelperStatus(helperEnabled),
  );
  const [helperBusy, setHelperBusy] = useState(false);
  const [helperError, setHelperError] = useState<string | null>(null);

  useEffect(() => {
    return subscribeAccountSignatures(() => {
      setSignatures(listAccountSignatures());
    });
  }, []);

  const refreshHelperStatus = useCallback(async () => {
    if (backgroundHelperApi) {
      try {
        const next = await backgroundHelperApi.getStatus();
        setHelperStatus(next);
        setHelperError(null);
        onBackgroundHelperStatusChange?.(next);
      } catch (err) {
        setHelperError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    if (isTauriRuntime() && typeof hearthApi.getBackgroundSendHelperStatus === "function") {
      try {
        const next = await hearthApi.getBackgroundSendHelperStatus();
        setHelperStatus(next);
        setHelperError(null);
        onBackgroundHelperStatusChange?.(next);
      } catch (err) {
        setHelperError(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    try {
      const next = await browserFallbackBackgroundHelperApi.getStatus();
      setHelperStatus(next);
      setHelperError(null);
      onBackgroundHelperStatusChange?.(next);
    } catch {
      const fallback = buildFallbackHelperStatus(helperEnabled);
      setHelperStatus(fallback);
      setHelperError(null);
    }
  }, [backgroundHelperApi, helperEnabled, onBackgroundHelperStatusChange]);

  useEffect(() => {
    void refreshHelperStatus();
  }, [refreshHelperStatus]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onFocus = () => {
      void refreshHelperStatus();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshHelperStatus]);

  const handleToggleBackgroundHelper = async () => {
    if (helperBusy) return;
    const nextEnabled = !helperEnabled;
    setHelperBusy(true);
    setHelperError(null);
    try {
      let nextStatus: BackgroundSendHelperStatus;
      if (backgroundHelperApi) {
        nextStatus = await backgroundHelperApi.setEnabled(nextEnabled);
      } else if (
        isTauriRuntime() &&
        typeof hearthApi.setBackgroundSendHelperEnabled === "function"
      ) {
        nextStatus = await hearthApi.setBackgroundSendHelperEnabled(nextEnabled);
      } else {
        nextStatus = await browserFallbackBackgroundHelperApi.setEnabled(nextEnabled);
      }
      setHelperStatus(nextStatus);
      onBackgroundHelperStatusChange?.(nextStatus);
      onChange({
        ...config,
        sending: {
          delay_seconds: delaySeconds,
          background_send_helper_enabled: nextEnabled,
          scheduled_send_notice_seen: noticeSeen,
        },
      });
    } catch (err) {
      setHelperError(err instanceof Error ? err.message : String(err));
    } finally {
      setHelperBusy(false);
    }
  };

  const handleOpenOsSettings = async () => {
    try {
      if (backgroundHelperApi) {
        await backgroundHelperApi.openOsSettings();
      } else if (
        isTauriRuntime() &&
        typeof hearthApi.openBackgroundHelperOsSettings === "function"
      ) {
        await hearthApi.openBackgroundHelperOsSettings();
      } else {
        await browserFallbackBackgroundHelperApi.openOsSettings();
      }
    } catch (err) {
      setHelperError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSignatureChange = (accountId: string, nextValue: string) => {
    setSignatures((prev) => {
      const next = { ...prev };
      if (nextValue.trim().length === 0) {
        delete next[accountId];
      } else {
        next[accountId] = nextValue;
      }
      return next;
    });
    setAccountSignature(accountId, nextValue);
  };

  const effectivePlatform: "macos" | "windows" =
    helperStatus.platform === "windows"
      ? "windows"
      : helperStatus.platform === "macos"
        ? "macos"
        : isWindows()
          ? "windows"
          : "macos";
  const effectiveDeviceNoun = effectivePlatform === "windows" ? "PC" : deviceNoun();
  const isOsDisabled =
    helperEnabled &&
    (helperStatus.os_disabled || helperStatus.state === "disabled_in_os");
  const isUnsupported = helperEnabled && helperStatus.state === "unsupported";
  const isErrorState = Boolean(helperError) || helperStatus.state === "error";

  const osSettingsButtonLabel =
    effectivePlatform === "windows" ? "Open Startup Apps" : "Open Login Items";

  return (
    <div>
      <h1 className="hearth-page-h1">Sending</h1>
      <p className="hearth-page-sub">
        Hold outgoing mail briefly in Outbox before it leaves your {effectiveDeviceNoun}{" "}
        so you can undo, edit, or send immediately.
      </p>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Delay sending</span>
          <span className="hearth-badge hearth-badge-neutral hearth-mono">
            [sending]
          </span>
        </div>

        <p className="hearth-section-copy">
          {delaySeconds === 0
            ? "Messages send immediately when you click Send."
            : `Messages wait ${formatSendDelayLabel(delaySeconds)} in Outbox before sending. You can undo, edit, or send now at any time during the countdown.`}
        </p>

        <div className="hearth-config-grid">
          <div className="hearth-config-field">
            <label
              htmlFor="sending-delay-select"
              className="hearth-config-field-label"
            >
              Delay sending
            </label>
            <select
              id="sending-delay-select"
              data-testid="sending-delay-select"
              className="hearth-select"
              value={String(delaySeconds)}
              onChange={(e) => {
                const nextSeconds = Number.parseInt(e.target.value, 10);
                if (!Number.isFinite(nextSeconds) || nextSeconds < 0) return;
                onChange({
                  ...config,
                  sending: {
                    delay_seconds: nextSeconds,
                    background_send_helper_enabled: helperEnabled,
                    scheduled_send_notice_seen: noticeSeen,
                  },
                });
              }}
            >
              {SEND_DELAY_OPTIONS.map((option) => (
                <option key={option.value} value={String(option.value)}>
                  {option.label}
                </option>
              ))}
              {isCustomDelay && (
                <option value={String(delaySeconds)}>
                  {formatSendDelayLabel(delaySeconds)}
                </option>
              )}
            </select>
          </div>
        </div>
      </div>

      <div className="hearth-section-card" data-testid="sending-scheduled-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Scheduled send</span>
        </div>

        <div className="hearth-toggle-row sending-helper-toggle-row">
          <div className="sending-helper-copy">
            <div className="hearth-toggle-title">
              Send scheduled messages while Hearth is closed
            </div>
            <div className="hearth-toggle-desc">
              Lets a small Hearth background helper send scheduled messages on
              time when Hearth is quit. It starts when you sign in to this{" "}
              {effectiveDeviceNoun}, shows no window, and only sends messages you
              scheduled.
            </div>

            {isOsDisabled ? (
              <div
                className="sending-helper-status is-warn"
                role="status"
                data-testid="sending-background-helper-status"
              >
                <Icon name="warning" size={14} />
                <span className="sending-helper-status-text">
                  Off in system settings
                </span>
                <button
                  type="button"
                  className="hearth-btn small"
                  data-testid="sending-open-os-settings"
                  onClick={() => void handleOpenOsSettings()}
                >
                  {osSettingsButtonLabel}
                </button>
                <span className="sending-helper-status-sub">
                  Scheduled messages will send the next time you open Hearth
                  until re-enabled in system settings.
                </span>
              </div>
            ) : isErrorState ? (
              <div
                className="sending-helper-status is-error"
                role="alert"
                data-testid="sending-background-helper-status"
              >
                <Icon name="alertCircle" size={14} />
                <span className="sending-helper-status-text">
                  {helperError ||
                    helperStatus.detail ||
                    "Couldn't update the background helper."}
                </span>
              </div>
            ) : helperEnabled && isUnsupported ? (
              <div
                className="sending-helper-status"
                data-testid="sending-background-helper-status"
              >
                <Icon name="clock" size={14} />
                <span className="sending-helper-status-text">
                  {helperStatus.detail ||
                    "Scheduled messages send while Hearth is open, or the next time you open Hearth."}
                </span>
              </div>
            ) : helperEnabled ? (
              <div
                className="sending-helper-status is-ok"
                data-testid="sending-background-helper-status"
              >
                <Icon name="check" size={14} />
                <span className="sending-helper-status-text">
                  {effectivePlatform === "windows"
                    ? "On · helper registered as a scheduled task."
                    : "On · helper registered as a login item."}
                </span>
              </div>
            ) : (
              <div
                className="sending-helper-status"
                data-testid="sending-background-helper-status"
              >
                <Icon name="clock" size={14} />
                <span className="sending-helper-status-text">
                  Off · scheduled messages send the next time you open Hearth.
                </span>
              </div>
            )}
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={helperEnabled}
            aria-label="Send scheduled messages while Hearth is closed"
            data-testid="sending-background-helper-toggle"
            className={`hearth-switch${helperEnabled ? " on" : ""}`}
            disabled={helperBusy}
            onClick={() => void handleToggleBackgroundHelper()}
          />
        </div>
      </div>

      <div className="hearth-section-card" data-testid="sending-signatures-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Email signatures</span>
          <span className="hearth-badge hearth-badge-neutral">
            Stored on this {effectiveDeviceNoun}
          </span>
        </div>

        <p className="hearth-section-copy">
          Automatically insert a signature at the bottom of new messages and
          replies. You can edit or remove it in the composer like normal text.
        </p>

        {accounts && accounts.length > 0 ? (
          <div className="hearth-config-grid">
            {accounts.map((account) => {
              const sigValue = signatures[account.id] ?? "";
              const fieldId = `sending-signature-${account.id}`;
              const label = account.display_name
                ? `${account.display_name} (${account.email})`
                : account.email;
              return (
                <div key={account.id} className="hearth-config-field">
                  <label htmlFor={fieldId} className="hearth-config-field-label">
                    {label}
                  </label>
                  <textarea
                    id={fieldId}
                    data-testid={`sending-signature-input-${account.id}`}
                    className="hearth-textarea"
                    rows={3}
                    placeholder="No signature (leave blank to omit)"
                    value={sigValue}
                    onChange={(e) =>
                      handleSignatureChange(account.id, e.target.value)
                    }
                  />
                </div>
              );
            })}
          </div>
        ) : (
          <p className="hearth-section-copy">
            Connect an account in Accounts &amp; Connections to configure
            per-account signatures.
          </p>
        )}
      </div>
    </div>
  );
}
