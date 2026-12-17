import { useRef, useState } from "react";
import type {
  ConnectImapAccountResult,
  ImapConnectionTestResult,
  ImapPreset,
  ImapTlsMode,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { secretStoreName } from "../shared/platform";
import { errorMessage } from "./gmailSetup";
import {
  GOOGLE_IMAP_AUTH_FAILURE_MESSAGE,
  IMAP_TLS_OPTIONS,
  WORKSPACE_ADMIN_NOTE,
  buildImapConnectionParams,
  copyTextToClipboard,
  defaultImapSetupApi,
  formatImapTestStepLabel,
  formatTlsModeLabel,
  getImapPresetMeta,
  initialImapFormValues,
  isGoogleAuthFailureResult,
  normalizeAppPassword,
  validateImapFormValues,
  type ImapFormValues,
  type ImapSetupApi,
} from "./imapSetup";

export interface GoogleWorkspaceAuthFallbackProps {
  onTryAgain: () => void;
  onUseGoogleSignInAdvanced?: () => void;
}

/**
 * Exact Google / Workspace IMAP auth failure fallback required by Issue #98 AC 13:
 * exact explanation, Try again, Ask your admin (copies exact note), and Use Google sign-in (Advanced).
 */
export function GoogleWorkspaceAuthFallback({
  onTryAgain,
  onUseGoogleSignInAdvanced,
}: GoogleWorkspaceAuthFallbackProps) {
  const [adminNoteOpen, setAdminNoteOpen] = useState(false);
  const [copied, setCopied] = useState(false);

  const handleAskAdmin = async () => {
    setAdminNoteOpen(true);
    const ok = await copyTextToClipboard(WORKSPACE_ADMIN_NOTE);
    setCopied(ok);
  };

  return (
    <div
      role="alert"
      className="hearth-workspace-fallback"
      data-testid="google-imap-auth-fallback"
    >
      <p className="hearth-workspace-fallback-msg">{GOOGLE_IMAP_AUTH_FAILURE_MESSAGE}</p>

      <div className="hearth-workspace-fallback-actions">
        <button type="button" className="hearth-btn small primary" onClick={onTryAgain}>
          Try again
        </button>
        <button
          type="button"
          className="hearth-btn small"
          onClick={() => void handleAskAdmin()}
        >
          <Icon name="copy" size={14} />
          <span>Ask your admin</span>
        </button>
        {onUseGoogleSignInAdvanced && (
          <button
            type="button"
            className="hearth-btn small"
            onClick={onUseGoogleSignInAdvanced}
          >
            Use Google sign-in (Advanced)
          </button>
        )}
      </div>

      {adminNoteOpen && (
        <div className="hearth-admin-note-box" data-testid="workspace-admin-note-box">
          {copied && (
            <div role="status" className="hearth-wizard-inline-note">
              Admin note copied to clipboard.
            </div>
          )}
          <p className="hearth-admin-note-text">{WORKSPACE_ADMIN_NOTE}</p>
        </div>
      )}
    </div>
  );
}

export interface ImapAccountFormProps {
  preset: ImapPreset;
  initialEmail?: string;
  api?: ImapSetupApi;
  submitLabel?: string;
  onConnected: (result: ConnectImapAccountResult) => void;
  onBack?: () => void;
  onUseGoogleSignInAdvanced?: () => void;
}

export function ImapAccountForm({
  preset,
  initialEmail = "",
  api = defaultImapSetupApi(),
  submitLabel = "Test & connect",
  onConnected,
  onBack,
  onUseGoogleSignInAdvanced,
}: ImapAccountFormProps) {
  const meta = getImapPresetMeta(preset);
  const [values, setValues] = useState<ImapFormValues>(() =>
    initialImapFormValues(preset, initialEmail),
  );
  const [showPassword, setShowPassword] = useState(false);
  const [phase, setPhase] = useState<"idle" | "testing" | "connecting">("idle");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ImapConnectionTestResult | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);

  const busy = phase !== "idle";
  const showGoogleFallback = isGoogleAuthFailureResult(preset, testResult);

  const updateField = <K extends keyof ImapFormValues>(key: K, next: ImapFormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: next }));
    setValidationError(null);
    setConnectError(null);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const invalid = validateImapFormValues(values);
    if (invalid) {
      setValidationError(invalid);
      return;
    }

    const params = buildImapConnectionParams(values);
    setPhase("testing");
    setValidationError(null);
    setConnectError(null);
    setTestResult(null);

    try {
      const tested = await api.testConnection(params);
      setTestResult(tested);
      if (!tested.ok) {
        setPhase("idle");
        return;
      }

      setPhase("connecting");
      const connected = await api.connectAccount(params);
      setValues((prev) => ({ ...prev, appPassword: "" }));
      setPhase("idle");
      onConnected(connected);
    } catch (err) {
      setConnectError(errorMessage(err));
      setPhase("idle");
    }
  };

  const handleTryAgain = () => {
    setTestResult(null);
    setConnectError(null);
    setValidationError(null);
    passwordInputRef.current?.focus();
    passwordInputRef.current?.select();
  };

  return (
    <form className="hearth-imap-form" onSubmit={(e) => void handleSubmit(e)} noValidate>
      <label className="hearth-wizard-field">
        <span className="hearth-config-field-label">Email address</span>
        <input
          type="email"
          className="hearth-input"
          aria-label="Email address"
          placeholder={
            preset === "icloud"
              ? "you@icloud.com"
              : preset === "fastmail"
                ? "you@fastmail.com"
                : preset === "yahoo"
                  ? "you@yahoo.com"
                  : preset === "google_workspace"
                    ? "you@company.com"
                    : "you@gmail.com"
          }
          autoComplete="email"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          disabled={busy}
          value={values.email}
          onChange={(e) => updateField("email", e.target.value)}
        />
      </label>

      <label className="hearth-wizard-field">
        <span className="hearth-config-field-label">App password</span>
        <div className="hearth-password-input-wrap">
          <input
            ref={passwordInputRef}
            type={showPassword ? "text" : "password"}
            className="hearth-input hearth-mono"
            aria-label="App password"
            placeholder="Paste your app password (spaces stripped automatically)"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={busy}
            value={values.appPassword}
            onChange={(e) => updateField("appPassword", normalizeAppPassword(e.target.value))}
          />
          <button
            type="button"
            className="hearth-btn small"
            aria-label={showPassword ? "Hide app password" : "Show app password"}
            onClick={() => setShowPassword((prev) => !prev)}
            disabled={busy}
          >
            <Icon name={showPassword ? "eyeOff" : "eye"} size={14} />
          </button>
        </div>
        <span className="hearth-toggle-desc">
          Stored only in your {secretStoreName()} — never written to config.toml or SQLite.
        </span>
      </label>

      {preset !== "other" ? (
        <div
          className="hearth-preset-server-pill hearth-mono"
          data-testid="imap-preset-servers"
        >
          <span>
            IMAP: {meta.imapHost}:{meta.imapPort} {formatTlsModeLabel(meta.imapTlsMode)}
          </span>
          <span>
            SMTP: {meta.smtpHost}:{meta.smtpPort} {formatTlsModeLabel(meta.smtpTlsMode)}
            {meta.smtpAlternateNote ? ` (${meta.smtpAlternateNote})` : ""}
          </span>
        </div>
      ) : (
        <>
          <div className="hearth-imap-server-group">
            <span className="hearth-imap-server-group-title">Incoming IMAP (TLS required)</span>
            <div className="hearth-imap-server-grid">
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">IMAP host</span>
                <input
                  type="text"
                  className="hearth-input hearth-mono"
                  aria-label="IMAP host"
                  placeholder="imap.example.com"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  disabled={busy}
                  value={values.imapHost}
                  onChange={(e) => updateField("imapHost", e.target.value)}
                />
              </label>
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">Port</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="hearth-input hearth-mono"
                  aria-label="IMAP port"
                  placeholder="993"
                  disabled={busy}
                  value={values.imapPort}
                  onChange={(e) => updateField("imapPort", e.target.value)}
                />
              </label>
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">Security</span>
                <select
                  className="hearth-select"
                  aria-label="IMAP TLS mode"
                  disabled={busy}
                  value={values.imapTlsMode}
                  onChange={(e) => updateField("imapTlsMode", e.target.value as ImapTlsMode)}
                >
                  {IMAP_TLS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>

          <div className="hearth-imap-server-group">
            <span className="hearth-imap-server-group-title">Outgoing SMTP (TLS required)</span>
            <div className="hearth-imap-server-grid">
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">SMTP host</span>
                <input
                  type="text"
                  className="hearth-input hearth-mono"
                  aria-label="SMTP host"
                  placeholder="smtp.example.com"
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  disabled={busy}
                  value={values.smtpHost}
                  onChange={(e) => updateField("smtpHost", e.target.value)}
                />
              </label>
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">Port</span>
                <input
                  type="text"
                  inputMode="numeric"
                  className="hearth-input hearth-mono"
                  aria-label="SMTP port"
                  placeholder="465"
                  disabled={busy}
                  value={values.smtpPort}
                  onChange={(e) => updateField("smtpPort", e.target.value)}
                />
              </label>
              <label className="hearth-wizard-field">
                <span className="hearth-config-field-label">Security</span>
                <select
                  className="hearth-select"
                  aria-label="SMTP TLS mode"
                  disabled={busy}
                  value={values.smtpTlsMode}
                  onChange={(e) => updateField("smtpTlsMode", e.target.value as ImapTlsMode)}
                >
                  {IMAP_TLS_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </div>
        </>
      )}

      {validationError && (
        <div role="alert" className="hearth-alert-banner red">
          {validationError}
        </div>
      )}

      {testResult && testResult.steps.length > 0 && (
        <div className="hearth-conn-test-card" data-testid="imap-connection-test-steps">
          <ul className="hearth-preflight-list" aria-live="polite">
            {testResult.steps.map((s) => (
              <li
                key={s.step}
                className={`hearth-preflight-row ${s.ok ? "ok" : "fail"}`}
              >
                <span className="hearth-preflight-indicator" aria-hidden="true">
                  {s.ok ? (
                    <span className="hearth-preflight-check">
                      <Icon name="check" size={14} />
                    </span>
                  ) : (
                    <span className="hearth-preflight-dot" />
                  )}
                </span>
                <span className="hearth-preflight-title">
                  {formatImapTestStepLabel(s.step)}
                </span>
                <span className="hearth-preflight-detail">
                  {s.ok
                    ? `${s.latency_ms} ms`
                    : s.error || "Failed"}
                </span>
                <span className="hearth-preflight-status tabular">
                  {s.ok ? "OK" : "Failed"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {showGoogleFallback && (
        <GoogleWorkspaceAuthFallback
          onTryAgain={handleTryAgain}
          onUseGoogleSignInAdvanced={onUseGoogleSignInAdvanced}
        />
      )}

      {testResult && !testResult.ok && !showGoogleFallback && (
        <div role="alert" className="hearth-alert-banner red" data-testid="imap-test-error">
          {testResult.failed_step
            ? `${formatImapTestStepLabel(testResult.failed_step)} failed: ${
                testResult.error || "check your email, app password, and server settings."
              }`
            : testResult.error || "Connection test failed. Nothing was saved."}
        </div>
      )}

      {connectError && (
        <div role="alert" className="hearth-alert-banner red">
          {connectError}
        </div>
      )}

      <div className="hearth-first-run-actions hearth-first-run-actions-split">
        <div>
          {onBack && (
            <button type="button" className="hearth-btn" disabled={busy} onClick={onBack}>
              Back
            </button>
          )}
        </div>
        <button type="submit" className="hearth-btn primary" disabled={busy}>
          {phase === "testing"
            ? "Testing connection…"
            : phase === "connecting"
              ? "Connecting…"
              : submitLabel}
        </button>
      </div>
    </form>
  );
}
