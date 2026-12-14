import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  Account,
  AppConfig,
  GmailOAuthClientStatus,
  PrivacyScope,
} from "../../contracts";
import { AiServerDiscovery } from "./AiServerDiscovery";
import { defaultAiDiscoveryApi, type AiDiscoveryApi } from "./aiDiscovery";
import { GmailClientSetup } from "./GmailClientSetup";
import { defaultGmailSetupApi, errorMessage, type GmailSetupApi } from "./gmailSetup";
import {
  aiModeOptions,
  applyAiMode,
  currentAiMode,
  initialPreflightChecks,
  markOnboardingCompleted,
  modeOfProfile,
  preflightPassed,
  runPreflight,
  tauriPreflightApi,
  type AiMode,
  type PreflightApi,
  type PreflightCheck,
} from "./firstRun";
import { useGmailConnect } from "./useGmailConnect";
import "../privacy/privacy.css";
import "../settings/settings.css";
import "./onboarding.css";
import "./stepMotion.css";

const BADGE_CLASS: Record<PrivacyScope, string> = {
  on_this_mac: "badge-mac",
  on_your_network: "badge-lan",
  external_host: "badge-cloud",
};

export type FirstRunStep = "ai" | "mail" | "check";

const STEPS: ReadonlyArray<{ id: FirstRunStep; label: string }> = [
  { id: "ai", label: "AI & privacy" },
  { id: "mail", label: "Mail account" },
  { id: "check", label: "Health check" },
];

export interface FirstRunWizardProps {
  config: AppConfig;
  accounts: readonly Account[];
  /** Persists config.toml; resolves with the saved config. */
  onSaveConfig: (next: AppConfig) => Promise<AppConfig>;
  /** Setup is finished or skipped (and `[onboarding] completed` is saved): show the inbox. */
  onFinish: () => void;
  /** Show the built-in sample inbox for this session only; nothing is saved. */
  onExploreDemo: () => void;
  gmailSetupApi?: GmailSetupApi;
  preflightApi?: PreflightApi;
  aiDiscoveryApi?: AiDiscoveryApi;
  initialStep?: FirstRunStep;
  /** Initial OAuth client status (tests / SSR). */
  initialClientStatus?: GmailOAuthClientStatus;
}

/**
 * First-run setup: pick where AI sorting runs, connect Gmail, then a live pre-flight check.
 * Skippable at every step, either to an empty inbox or to the demo inbox.
 */
export function FirstRunWizard({
  config,
  accounts,
  onSaveConfig,
  onFinish,
  onExploreDemo,
  gmailSetupApi = defaultGmailSetupApi(),
  preflightApi = tauriPreflightApi,
  aiDiscoveryApi = defaultAiDiscoveryApi(),
  initialStep = "ai",
  initialClientStatus,
}: FirstRunWizardProps) {
  const [step, setStep] = useState<FirstRunStep>(initialStep);
  const [hasMoved, setHasMoved] = useState(false);
  const moveTo = (next: FirstRunStep) => { setHasMoved(true); setStep(next); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const themeAttr =
    config.layout.theme === "light" ? "light" : config.layout.theme === "dark" ? "dark" : undefined;
  const stepIndex = STEPS.findIndex((s) => s.id === step);

  const save = useCallback(
    async (next: AppConfig, then: () => void) => {
      setBusy(true);
      setError(null);
      try {
        await onSaveConfig(next);
        then();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(false);
      }
    },
    [onSaveConfig],
  );

  const finish = useCallback(
    () => void save(markOnboardingCompleted(config), onFinish),
    [save, config, onFinish],
  );

  return (
    <div className="hearth-settings-root hearth-first-run" data-theme={themeAttr} data-palette={config.layout.palette}>
      <header className="hearth-settings-topbar" data-tauri-drag-region>
        <div className="hearth-settings-topbar-left">
          <span className="hearth-settings-topbar-title">Set up Hearth Mail</span>
        </div>
        <div className="hearth-settings-topbar-right">
          <button type="button" className="hearth-btn" onClick={onExploreDemo} disabled={busy}>
            Explore the demo inbox
          </button>
          <button type="button" className="hearth-btn" onClick={finish} disabled={busy}>
            Skip setup
          </button>
        </div>
      </header>

      <main className="hearth-first-run-body">
        <div className="hearth-first-run-inner">
          <ol className="hearth-first-run-steps" aria-label="Setup steps">
            {STEPS.map((s, i) => (
              <li
                key={s.id}
                className={i === stepIndex ? "current" : i < stepIndex ? "done" : undefined}
                aria-current={i === stepIndex ? "step" : undefined}
              >
                <span className="hearth-first-run-step-num">{i + 1}</span>
                {s.label}
              </li>
            ))}
          </ol>

          {error && (
            <div role="alert" className="hearth-alert-banner red">
              {error}
            </div>
          )}

          <div key={step} className={hasMoved ? "hearth-step-enter" : undefined}>
          {step === "ai" && (
            <AiStep
              config={config}
              busy={busy}
              discoveryApi={aiDiscoveryApi}
              onSaveDiscovered={async (next) => {
                setError(null);
                await onSaveConfig(next);
              }}
              onContinue={(mode, localOnly) => {
                let next: AppConfig;
                try {
                  next = applyAiMode(config, mode, localOnly);
                } catch (err) {
                  setError(errorMessage(err));
                  return;
                }
                void save(next, () => moveTo("mail"));
              }}
            />
          )}

          {step === "mail" && (
            <MailStep
              accounts={accounts}
              api={gmailSetupApi}
              initialClientStatus={initialClientStatus}
              onBack={() => moveTo("ai")}
              onContinue={() => moveTo("check")}
              onExploreDemo={onExploreDemo}
            />
          )}

          {step === "check" && (
            <CheckStep
              config={config}
              api={preflightApi}
              busy={busy}
              onBack={() => moveTo("mail")}
              onFinish={finish}
            />
          )}
          </div>
        </div>
      </main>
    </div>
  );
}

function AiStep({
  config,
  busy,
  discoveryApi,
  onSaveDiscovered,
  onContinue,
}: {
  config: AppConfig;
  busy: boolean;
  discoveryApi: AiDiscoveryApi;
  onSaveDiscovered: (next: AppConfig) => Promise<void>;
  onContinue: (mode: AiMode, localOnly: boolean) => void;
}) {
  const options = useMemo(() => aiModeOptions(config), [config]);
  const [mode, setMode] = useState<AiMode>(() => currentAiMode(config) ?? "this_mac");
  const [localOnly, setLocalOnly] = useState<boolean>(config.privacy.local_only_mode);

  return (
    <section aria-labelledby="first-run-ai">
      <h1 id="first-run-ai" className="hearth-page-h1">
        Where should AI sorting run?
      </h1>
      <p className="hearth-page-sub">
        Hearth Mail sorts new mail into the Split Inbox. Pick where that happens; the badge shows
        exactly where your mail text goes. You can change this any time in Settings.
      </p>

      <div className="hearth-first-run-options" role="radiogroup" aria-label="AI sorting">
        {options.map((opt) => {
          const disabled = !opt.profileId || (localOnly && opt.mode === "cloud");
          const selected = mode === opt.mode;
          return (
            <button
              key={opt.mode}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              className={`hearth-first-run-option${selected ? " selected" : ""}`}
              onClick={() => setMode(opt.mode)}
            >
              <span className="hearth-first-run-option-head">
                <span className="hearth-first-run-option-title">{opt.title}</span>
                {opt.badge && opt.mode !== "off" && (
                  <span className={`hearth-badge ${BADGE_CLASS[opt.badge.scope]}`}>
                    {opt.badge.label}
                  </span>
                )}
              </span>
              <span className="hearth-first-run-option-detail">
                {!opt.profileId
                  ? "No profile for this yet. Add one in Settings → AI Classification."
                  : localOnly && opt.mode === "cloud"
                    ? "Blocked by local-only mode."
                    : opt.detail}
              </span>
              {opt.profileId && opt.badge && opt.mode !== "off" && (
                <span className="hearth-first-run-option-host hearth-mono">
                  {opt.profileId} · {opt.badge.host}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Find an AI server</span>
        </div>
        <AiServerDiscovery
          config={config}
          api={discoveryApi}
          onApply={async (next, use, profileId) => {
            await onSaveDiscovered(next);
            const profile = next.classifier.profiles[profileId];
            const found = use === "classification" && profile ? modeOfProfile(profile) : null;
            if (found) setMode(found);
          }}
        />
      </div>

      <div className="hearth-section-card">
        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">Local-only mode</div>
            <div className="hearth-toggle-desc">
              Block every cloud AI call. Only this Mac and your local network are allowed, and
              automatic update checks are paused.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={localOnly}
            aria-label="Local-only mode"
            className={`hearth-switch ${localOnly ? "on" : ""}`}
            onClick={() => {
              const next = !localOnly;
              setLocalOnly(next);
              if (next && mode === "cloud") setMode("this_mac");
            }}
          />
        </div>
      </div>

      <div className="hearth-first-run-actions">
        <button
          type="button"
          className="hearth-btn primary"
          disabled={busy}
          onClick={() => onContinue(mode, localOnly)}
        >
          {busy ? "Saving…" : "Continue"}
        </button>
      </div>
    </section>
  );
}

function MailStep({
  accounts,
  api,
  initialClientStatus,
  onBack,
  onContinue,
  onExploreDemo,
}: {
  accounts: readonly Account[];
  api: GmailSetupApi;
  initialClientStatus?: GmailOAuthClientStatus;
  onBack: () => void;
  onContinue: () => void;
  onExploreDemo: () => void;
}) {
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? null,
  );
  const gmail = useGmailConnect(api);
  const connected: Account[] = [...accounts];
  if (gmail.account && !connected.some((a) => a.id === gmail.account?.id)) {
    connected.push(gmail.account);
  }
  const clientReady = clientStatus?.configured ?? false;
  const signingIn = gmail.phase === "starting" || gmail.phase === "waiting";

  return (
    <section aria-labelledby="first-run-mail">
      <h1 id="first-run-mail" className="hearth-page-h1">
        Connect your Gmail
      </h1>
      <p className="hearth-page-sub">
        Hearth Mail signs in with your own Google OAuth client, so mail goes straight from Google
        to this Mac. The client and your tokens are kept only in the macOS Keychain.
      </p>

      {connected.length > 0 ? (
        <div className="hearth-section-card">
          <div className="hearth-section-head">
            <span className="hearth-section-title">Connected</span>
          </div>
          <ul className="hearth-account-list">
            {connected.map((a) => (
              <li key={a.id} className="hearth-account-row">
                <span className="hearth-account-email">{a.email}</span>
                <span className="hearth-badge hearth-badge-neutral">
                  {a.provider === "gmail" ? "Gmail" : "Outlook"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <>
          <div className="hearth-section-card">
            <div className="hearth-section-head">
              <span className="hearth-section-title">1. Google OAuth client (Desktop app)</span>
            </div>
            <GmailClientSetup
              api={api}
              initialStatus={initialClientStatus}
              onStatusChange={setClientStatus}
            />
          </div>

          <div className="hearth-section-card">
            <div className="hearth-section-head">
              <span className="hearth-section-title">2. Sign in to Gmail</span>
              <button
                type="button"
                className="hearth-btn small primary"
                disabled={!clientReady || signingIn}
                onClick={() => void gmail.connect()}
              >
                {gmail.phase === "waiting" ? "Waiting for Google…" : "Connect Gmail"}
              </button>
            </div>
            <p className="hearth-toggle-desc">
              {clientReady
                ? "Opens Google's sign-in page in your browser. Come back here when it says you can close the tab."
                : "Import your OAuth client above first."}
            </p>
            {gmail.phase === "waiting" && (
              <div role="status" className="hearth-alert-banner">
                Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
                Google's redirect.
              </div>
            )}
            {gmail.phase === "failed" && gmail.error && (
              <div role="alert" className="hearth-alert-banner red">
                {gmail.error}
              </div>
            )}
          </div>
        </>
      )}

      <div className="hearth-first-run-actions">
        <button type="button" className="hearth-btn" onClick={onBack}>
          Back
        </button>
        {connected.length === 0 && (
          <button type="button" className="hearth-btn" onClick={onExploreDemo}>
            Not now — explore the demo inbox
          </button>
        )}
        <button
          type="button"
          className="hearth-btn primary"
          disabled={connected.length === 0}
          onClick={onContinue}
        >
          Continue
        </button>
      </div>
    </section>
  );
}

const STATUS_LABEL: Record<PreflightCheck["status"], string> = {
  pending: "…",
  ok: "OK",
  warn: "Check",
  fail: "Failed",
};

function CheckStep({
  config,
  api,
  busy,
  onBack,
  onFinish,
}: {
  config: AppConfig;
  api: PreflightApi;
  busy: boolean;
  onBack: () => void;
  onFinish: () => void;
}) {
  const [checks, setChecks] = useState<PreflightCheck[]>(initialPreflightChecks);
  const [running, setRunning] = useState(true);
  const [runId, setRunId] = useState(0);

  useEffect(() => {
    let active = true;
    setRunning(true);
    setChecks(initialPreflightChecks());
    void runPreflight(api, config, (next) => {
      if (active) setChecks(next);
    }).finally(() => {
      if (active) setRunning(false);
    });
    return () => {
      active = false;
    };
    // Re-run only on explicit "Run again"; config edits during the check are not expected.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, runId]);

  const passed = !running && preflightPassed(checks);

  return (
    <section aria-labelledby="first-run-check">
      <h1 id="first-run-check" className="hearth-page-h1">
        Pre-flight check
      </h1>
      <p className="hearth-page-sub">
        A live check of your account, the first sync and the AI server you picked.
      </p>

      <div className="hearth-section-card">
        <ul className="hearth-preflight-list" aria-live="polite">
          {checks.map((c) => (
            <li key={c.id} className={`hearth-preflight-row ${c.status}`}>
              <span className="hearth-preflight-dot" aria-hidden="true" />
              <span className="hearth-preflight-title">{c.title}</span>
              <span className="hearth-preflight-detail">{c.detail}</span>
              <span className="hearth-preflight-status">{STATUS_LABEL[c.status]}</span>
            </li>
          ))}
        </ul>
      </div>

      <div className="hearth-first-run-actions">
        <button type="button" className="hearth-btn" onClick={onBack} disabled={running}>
          Back
        </button>
        <button
          type="button"
          className="hearth-btn"
          onClick={() => setRunId((n) => n + 1)}
          disabled={running}
        >
          Run again
        </button>
        <button
          type="button"
          className="hearth-btn primary"
          disabled={!passed || busy}
          onClick={onFinish}
        >
          {busy ? "Saving…" : "Open my inbox"}
        </button>
      </div>
    </section>
  );
}
