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
  DEFAULT_SEND_DELAY_SECONDS,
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
  const [confirmReset, setConfirmReset] = useState(false);
  const [selectedSigAccountId, setSelectedSigAccountId] = useState<string>(
    () => accounts?.[0]?.id ?? "",
  );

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

  const applyDelaySeconds = (nextSeconds: number) => {
    if (!Number.isFinite(nextSeconds) || nextSeconds < 0) return;
    onChange({
      ...config,
      sending: {
        delay_seconds: nextSeconds,
        background_send_helper_enabled: helperEnabled,
        scheduled_send_notice_seen: noticeSeen,
      },
    });
  };

  return (
    <div>
      <div className="hearth-page-head">
        <div>
          <h1 className="hearth-page-h1">Sending</h1>
          <p className="hearth-page-sub">
            Hold outgoing mail briefly in Outbox before it leaves your{" "}
            {effectiveDeviceNoun} so you can undo, edit, or send immediately.
          </p>
        </div>
        <div className="hearth-page-actions">
          {confirmReset ? (
            <div className="hearth-reset-confirm">
              <span className="hearth-reset-confirm-label">Reset delay?</span>
              <button
                type="button"
                className="hearth-btn small primary"
                data-testid="sending-reset-confirm-btn"
                onClick={() => {
                  applyDelaySeconds(DEFAULT_SEND_DELAY_SECONDS);
                  setConfirmReset(false);
                }}
              >
                Reset
              </button>
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="hearth-btn small"
              data-testid="sending-reset-btn"
              onClick={() => setConfirmReset(true)}
            >
              <Icon name="rotateCcw" size={12} />
              <span>Reset defaults</span>
            </button>
          )}
        </div>
      </div>

      <div className="hearth-section-card" data-setting-id="sending-delay">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Delay sending</span>
          <span
            className={`hearth-badge ${
              delaySeconds === 0 ? "hearth-badge-neutral" : "badge-mac"
            } hearth-tabular`}
          >
            {delaySeconds === 0
              ? "Immediate"
              : `${formatSendDelayLabel(delaySeconds)} undo window`}
          </span>
        </div>

        <p className="hearth-section-copy">
          {delaySeconds === 0
            ? "Messages send immediately when you click Send."
            : `Messages wait ${formatSendDelayLabel(delaySeconds)} in Outbox before sending. You can undo, edit, or send now at any time during the countdown.`}
        </p>

        <div
          className="hearth-delay-pills"
          role="group"
          aria-label="Delay sending"
          data-testid="sending-delay-pills"
        >
          {SEND_DELAY_OPTIONS.map((option) => {
            const active = delaySeconds === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                data-testid={`sending-delay-pill-${option.value}`}
                className={`hearth-delay-pill${active ? " active" : ""}`}
                onClick={() => applyDelaySeconds(option.value)}
              >
                {option.label}
              </button>
            );
          })}
          {isCustomDelay && (
            <button
              type="button"
              aria-pressed={true}
              data-testid="sending-delay-pill-custom"
              className="hearth-delay-pill active"
              onClick={() => applyDelaySeconds(delaySeconds)}
            >
              {formatSendDelayLabel(delaySeconds)} (custom)
            </button>
          )}
        </div>
      </div>

      <div
        className="hearth-section-card"
        data-testid="sending-scheduled-card"
        data-setting-id="sending-background-helper"
      >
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

      {(() => {
        const accountList = accounts ?? [];
        const activeSigCount = accountList.filter(
          (a) => (signatures[a.id] ?? "").trim().length > 0,
        ).length;
        const selectedSigAccount =
          accountList.length > 0
            ? accountList.find((a) => a.id === selectedSigAccountId) ?? accountList[0]
            : null;
        const sigValue = selectedSigAccount
          ? signatures[selectedSigAccount.id] ?? ""
          : "";
        const trimmedSig = sigValue.trim();
        const hasSig = trimmedSig.length > 0;
        const sigHasDivider =
          trimmedSig === "--" ||
          trimmedSig.startsWith("--\n") ||
          trimmedSig.startsWith("-- \n");
        const donorAccounts = selectedSigAccount
          ? accountList.filter(
              (a) =>
                a.id !== selectedSigAccount.id &&
                (signatures[a.id] ?? "").trim().length > 0,
            )
          : [];
        const fieldId = selectedSigAccount
          ? `sending-signature-${selectedSigAccount.id}`
          : "sending-signature";

        return (
          <div
            className="hearth-section-card"
            data-testid="sending-signatures-card"
            data-setting-id="sending-signatures"
          >
            <div className="hearth-section-head">
              <span className="hearth-section-title">Email signatures</span>
              <div className="hearth-signature-actions">
                {accountList.length > 0 && (
                  <span
                    className={`hearth-badge ${
                      activeSigCount > 0 ? "badge-mac" : "hearth-badge-neutral"
                    } hearth-tabular`}
                  >
                    {activeSigCount} of {accountList.length} active
                  </span>
                )}
                <span className="hearth-badge hearth-badge-neutral">
                  Stored on this {effectiveDeviceNoun}
                </span>
              </div>
            </div>

            <p className="hearth-section-copy">
              Automatically insert a signature at the bottom of new messages and
              replies. You can edit or remove it in the composer like normal
              text.
            </p>

            {selectedSigAccount ? (
              <>
                <div
                  className="hearth-sig-tabs"
                  role="tablist"
                  aria-label="Accounts for email signatures"
                  data-testid="sending-signature-tabs"
                >
                  {accountList.map((account) => {
                    const isSelected = account.id === selectedSigAccount.id;
                    const acctHasSig =
                      (signatures[account.id] ?? "").trim().length > 0;
                    return (
                      <button
                        key={account.id}
                        type="button"
                        role="tab"
                        aria-selected={isSelected}
                        data-testid={`sending-signature-account-${account.id}`}
                        className={`hearth-sig-tab${isSelected ? " active" : ""}`}
                        onClick={() => setSelectedSigAccountId(account.id)}
                      >
                        <span
                          className={`hearth-sig-dot${
                            acctHasSig ? " is-active" : ""
                          }`}
                          aria-hidden="true"
                        />
                        <span className="hearth-sig-tab-email">
                          {account.email}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="hearth-sig-workspace" role="tabpanel">
                  <div className="hearth-sig-editor-pane">
                    <div className="hearth-sig-pane-head">
                      <label
                        htmlFor={fieldId}
                        className="hearth-sig-account-title"
                      >
                        <span>
                          {selectedSigAccount.display_name ||
                            selectedSigAccount.email}
                        </span>
                        {selectedSigAccount.display_name && (
                          <span className="hearth-sig-email-sub">
                            {selectedSigAccount.email}
                          </span>
                        )}
                      </label>
                      <div className="hearth-signature-actions">
                        {donorAccounts.length === 1 && (
                          <button
                            type="button"
                            className="hearth-btn small"
                            data-testid="sending-signature-copy-from"
                            onClick={() =>
                              handleSignatureChange(
                                selectedSigAccount.id,
                                signatures[donorAccounts[0].id] ?? "",
                              )
                            }
                          >
                            Copy from{" "}
                            {donorAccounts[0].display_name ||
                              donorAccounts[0].email}
                          </button>
                        )}
                        {donorAccounts.length > 1 && (
                          <select
                            aria-label="Copy signature from another account"
                            data-testid="sending-signature-copy-from"
                            className="hearth-select hearth-sig-copy-select"
                            value=""
                            onChange={(e) => {
                              if (e.target.value) {
                                handleSignatureChange(
                                  selectedSigAccount.id,
                                  signatures[e.target.value] ?? "",
                                );
                              }
                            }}
                          >
                            <option value="">Copy from…</option>
                            {donorAccounts.map((donor) => (
                              <option key={donor.id} value={donor.id}>
                                {donor.display_name || donor.email}
                              </option>
                            ))}
                          </select>
                        )}
                        {hasSig && (
                          <button
                            type="button"
                            className="hearth-btn small"
                            data-testid={`sending-signature-clear-${selectedSigAccount.id}`}
                            onClick={() =>
                              handleSignatureChange(selectedSigAccount.id, "")
                            }
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>

                    <textarea
                      id={fieldId}
                      data-testid={`sending-signature-input-${selectedSigAccount.id}`}
                      className="hearth-textarea hearth-sig-textarea"
                      rows={4}
                      placeholder={"Best,\nAlex"}
                      value={sigValue}
                      onChange={(e) =>
                        handleSignatureChange(
                          selectedSigAccount.id,
                          e.target.value,
                        )
                      }
                    />
                    <span className="hearth-sig-hint">
                      Added automatically below a -- divider unless you already
                      include one.
                    </span>
                  </div>

                  <div
                    className="hearth-sig-preview-pane"
                    data-testid={`sending-signature-preview-pane-${selectedSigAccount.id}`}
                  >
                    <div className="hearth-sig-preview-chrome">
                      <span className="hearth-signature-preview-label">
                        Live preview
                      </span>
                      <span
                        className={`hearth-badge ${
                          hasSig ? "badge-mac" : "hearth-badge-neutral"
                        }`}
                      >
                        {hasSig ? "Active" : "None"}
                      </span>
                    </div>
                    <div className="hearth-sig-mail-mock">
                      <div className="hearth-sig-mail-from">
                        <span className="hearth-sig-mail-from-label">From</span>
                        <span className="hearth-sig-mail-from-val">
                          {selectedSigAccount.display_name
                            ? `${selectedSigAccount.display_name} <${selectedSigAccount.email}>`
                            : selectedSigAccount.email}
                        </span>
                      </div>
                      <div
                        className="hearth-sig-mail-body-lines"
                        aria-hidden="true"
                      >
                        <div className="hearth-sig-mail-skeleton" />
                        <div className="hearth-sig-mail-skeleton is-short" />
                      </div>
                      {hasSig ? (
                        <div
                          className="hearth-sig-mail-footer"
                          data-testid={`sending-signature-preview-${selectedSigAccount.id}`}
                        >
                          {!sigHasDivider && (
                            <div className="hearth-sig-mail-sep" aria-hidden="true">
                              --
                            </div>
                          )}
                          <pre className="hearth-signature-preview-body">
                            {trimmedSig}
                          </pre>
                        </div>
                      ) : (
                        <p
                          className="hearth-sig-mail-empty"
                          data-testid={`sending-signature-empty-${selectedSigAccount.id}`}
                        >
                          No signature will be appended for this account.
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </>
            ) : (
              <p className="hearth-section-copy">
                Connect an account in Accounts &amp; Connections to configure
                per-account signatures.
              </p>
            )}
          </div>
        );
      })()}
    </div>
  );
}
