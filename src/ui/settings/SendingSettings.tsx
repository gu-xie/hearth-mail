import type { AppConfig } from "../../contracts";
import {
  SEND_DELAY_OPTIONS,
  formatSendDelayLabel,
  resolveSendingDelaySeconds,
} from "./configUtils";
import { deviceNoun } from "../shared/platform";

export interface SendingSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
}

export function SendingSettings({ config, onChange }: SendingSettingsProps) {
  const delaySeconds = resolveSendingDelaySeconds(config);
  const isCustomDelay = !SEND_DELAY_OPTIONS.some(
    (opt) => opt.value === delaySeconds,
  );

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
    </div>
  );
}
