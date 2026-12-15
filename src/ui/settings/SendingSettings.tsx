import { useEffect, useState } from "react";
import type { Account, AppConfig } from "../../contracts";
import {
  listAccountSignatures,
  setAccountSignature,
  subscribeAccountSignatures,
} from "../compose/signatureStore";
import {
  SEND_DELAY_OPTIONS,
  formatSendDelayLabel,
  resolveSendingDelaySeconds,
} from "./configUtils";
import { deviceNoun } from "../shared/platform";

export interface SendingSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  accounts?: readonly Account[];
}

export function SendingSettings({
  config,
  onChange,
  accounts,
}: SendingSettingsProps) {
  const delaySeconds = resolveSendingDelaySeconds(config);
  const isCustomDelay = !SEND_DELAY_OPTIONS.some(
    (opt) => opt.value === delaySeconds,
  );
  const [signatures, setSignatures] = useState<Record<string, string>>(() =>
    listAccountSignatures(),
  );

  useEffect(() => {
    return subscribeAccountSignatures(() => {
      setSignatures(listAccountSignatures());
    });
  }, []);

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

  return (
    <div>
      <h1 className="hearth-page-h1">Sending</h1>
      <p className="hearth-page-sub">
        Hold outgoing mail briefly in Outbox before it leaves your {deviceNoun()} so you
        can undo, edit, or send immediately.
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

      <div className="hearth-section-card" data-testid="sending-signatures-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Email signatures</span>
          <span className="hearth-badge hearth-badge-neutral">
            Stored on this {deviceNoun()}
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
