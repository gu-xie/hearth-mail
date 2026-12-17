import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type {
  Account,
  AppConfig,
  GmailOAuthClientStatus,
  ImapPreset,
} from "../../contracts";
import { badgeClassForScope } from "../privacy/PrivacyBadge.tsx";
import {
  PRIVACY_POLICY_URL,
  cloudProviderDisplayName,
  offlinePrivacyBadge,
  safeClassifyEndpointPrivacy,
} from "../privacy/privacyBadge";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";
import {
  deviceNoun,
  onThisDeviceLabel,
  secretStoreName,
  secretStoreShortName,
} from "../shared/platform";
import {
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../shared/windowDrag";
import {
  WindowControls,
  isWindowsCustomChromeActive,
} from "../shared/WindowControls";
import { AiServerDiscovery } from "./AiServerDiscovery";
import { defaultAiDiscoveryApi, type AiDiscoveryApi } from "./aiDiscovery";
import { GmailClientSetup } from "./GmailClientSetup";
import { GoogleSignInButton, GoogleSignInDisclosure } from "./GoogleSignInControl";
import { defaultGmailSetupApi, errorMessage, type GmailSetupApi } from "./gmailSetup";
import { ImapAccountForm } from "./ImapAccountForm";
import {
  IMAP_PROVIDER_PRESETS,
  defaultImapSetupApi,
  getImapPresetMeta,
  type ImapSetupApi,
} from "./imapSetup";
import {
  applyClassifierChoice,
  applyDraftingChoice,
  defaultClassifierChoice,
  defaultDraftingChoice,
  defaultSecretApi,
  describeConfiguredClassifier,
  describeConfiguredDrafting,
  initialClassifierLocalInputs,
  initialDraftingInputs,
  initialPreflightChecks,
  jevClassifierProfileInfo,
  markOnboardingCompleted,
  preflightPassed,
  runPreflight,
  tauriPreflightApi,
  type ClassifierChoice,
  type DraftingChoice,
  type PreflightApi,
  type PreflightCheck,
  type SecretApi,
} from "./firstRun";
import { classifyGoogleSignInError, useGmailConnect } from "./useGmailConnect";
import "../privacy/privacy.css";
import "../settings/settings.css";
import "./onboarding.css";
import "./stepMotion.css";

export type FirstRunStep = "mail" | "oauth" | "gmail" | "classifier" | "general" | "check";
export type InitialFirstRunStep = FirstRunStep | "ai";

export function normalizeFirstRunStep(
  step?: InitialFirstRunStep,
  _initialClientStatus?: GmailOAuthClientStatus,
): FirstRunStep {
  if (!step || step === "mail") {
    return "mail";
  }
  return step === "ai" ? "classifier" : step;
}

const DEFAULT_STEPS: ReadonlyArray<{ id: FirstRunStep; label: string }> = [
  { id: "mail", label: "Mail account" },
  { id: "classifier", label: "Classifier" },
  { id: "general", label: "Intelligence" },
  { id: "check", label: "Ready" },
];

const OAUTH_STEPS: ReadonlyArray<{ id: FirstRunStep; label: string }> = [
  { id: "oauth", label: "Google OAuth" },
  { id: "gmail", label: "Sign in" },
  { id: "classifier", label: "Classifier" },
  { id: "general", label: "Intelligence" },
  { id: "check", label: "Ready" },
];

function staggerStyle(index: number): CSSProperties {
  return { "--stagger": index } as CSSProperties;
}

export interface FirstRunWizardProps {
  config: AppConfig;
  accounts: readonly Account[];
  /** Persists config.toml; resolves with the saved config. */
  onSaveConfig: (next: AppConfig) => Promise<AppConfig>;
  /** Setup is finished or skipped (and `[onboarding] completed` is saved): show the inbox. */
  onFinish: () => void;
  /** Show the built-in sample inbox for this session only; nothing is saved. */
  onExploreDemo: () => void;
  /** Optional notification when an account is connected during onboarding. */
  onAccountConnected?: (account: Account) => void;
  gmailSetupApi?: GmailSetupApi;
  imapSetupApi?: ImapSetupApi;
  preflightApi?: PreflightApi;
  aiDiscoveryApi?: AiDiscoveryApi;
  secretApi?: SecretApi;
  initialStep?: InitialFirstRunStep;
  /** Initial OAuth client status (tests / SSR). */
  initialClientStatus?: GmailOAuthClientStatus;
  /** Number of `mailto:` links queued while waiting for an account during onboarding. */
  pendingMailtoCount?: number;
}

/**
 * First-run setup: 1. Mail account (IMAP + app password by default; bring-your-own Google OAuth
 * under Advanced) → 2. AI Classifier (local by default) → 3. General Intelligence → 4. Ready &
 * Health Check.
 */
export function FirstRunWizard({
  config,
  accounts,
  onSaveConfig,
  onFinish,
  onExploreDemo,
  onAccountConnected: onAccountConnectedProp,
  gmailSetupApi = defaultGmailSetupApi(),
  imapSetupApi = defaultImapSetupApi(),
  preflightApi = tauriPreflightApi,
  aiDiscoveryApi = defaultAiDiscoveryApi(),
  secretApi = defaultSecretApi(),
  initialStep,
  initialClientStatus,
  pendingMailtoCount = 0,
}: FirstRunWizardProps) {
  const [workingConfig, setWorkingConfig] = useState<AppConfig>(config);
  useEffect(() => {
    setWorkingConfig(config);
  }, [config]);

  const [step, setStep] = useState<FirstRunStep>(() =>
    normalizeFirstRunStep(initialStep, initialClientStatus),
  );
  const [usingAdvancedOAuth, setUsingAdvancedOAuth] = useState<boolean>(() => {
    const initial = normalizeFirstRunStep(initialStep, initialClientStatus);
    return initial === "oauth" || initial === "gmail";
  });
  const [clientStatus, setClientStatus] = useState<GmailOAuthClientStatus | null>(
    initialClientStatus ?? null,
  );
  const [lastMailStep, setLastMailStep] = useState<"mail" | "oauth" | "gmail">(() => {
    const initial = normalizeFirstRunStep(initialStep, initialClientStatus);
    if (initial === "oauth" || initial === "gmail") return initial;
    return "mail";
  });
  const [sessionAccounts, setSessionAccounts] = useState<Account[]>([]);
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  const [hasMoved, setHasMoved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const mergedAccounts = useMemo(() => {
    const list: Account[] = [...accounts];
    for (const acc of sessionAccounts) {
      if (!list.some((existing) => existing.id === acc.id)) {
        list.push(acc);
      }
    }
    return list;
  }, [accounts, sessionAccounts]);

  const handleAccountConnected = useCallback(
    (account: Account) => {
      setSessionAccounts((prev) =>
        prev.some((existing) => existing.id === account.id) ? prev : [...prev, account],
      );
      onAccountConnectedProp?.(account);
    },
    [onAccountConnectedProp],
  );

  useEffect(() => {
    if (initialClientStatus) {
      setClientStatus(initialClientStatus);
      return;
    }
    let active = true;
    gmailSetupApi
      .getStatus()
      .then((s) => {
        if (active) setClientStatus(s);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [gmailSetupApi, initialClientStatus]);

  const hearthOAuthAvailable = Boolean(clientStatus?.hearth_oauth_available);

  const activeSteps = usingAdvancedOAuth ? OAUTH_STEPS : DEFAULT_STEPS;

  const moveTo = useCallback(
    (next: FirstRunStep) => {
      const stepsForCalc =
        next === "oauth" || next === "gmail"
          ? OAUTH_STEPS
          : next === "mail"
            ? DEFAULT_STEPS
            : activeSteps;
      const currentIdx = stepsForCalc.findIndex((s) => s.id === step);
      const nextIdx = stepsForCalc.findIndex((s) => s.id === next);
      if (next === "oauth" || next === "gmail") {
        setUsingAdvancedOAuth(true);
        setLastMailStep(next);
      } else if (next === "mail") {
        setUsingAdvancedOAuth(false);
        setLastMailStep("mail");
      }
      setDirection(currentIdx >= 0 && nextIdx >= 0 && nextIdx < currentIdx ? "back" : "forward");
      setHasMoved(true);
      setError(null);
      setStep(next);
    },
    [step, activeSteps],
  );

  const themeAttr =
    workingConfig.layout.theme === "light"
      ? "light"
      : workingConfig.layout.theme === "dark"
        ? "dark"
        : undefined;
  const stepIndex = activeSteps.findIndex((s) => s.id === step);

  const save = useCallback(
    async (next: AppConfig, then: () => void) => {
      setBusy(true);
      setError(null);
      try {
        const saved = await onSaveConfig(next);
        setWorkingConfig(saved ?? next);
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
    () => void save(markOnboardingCompleted(workingConfig), onFinish),
    [save, workingConfig, onFinish],
  );
  const hasWindowsChrome = isWindowsCustomChromeActive();

  return (
    <div
      className="hearth-settings-root hearth-first-run"
      data-theme={themeAttr}
    >
      <header
        className="hearth-settings-topbar hearth-first-run-topbar"
        data-tauri-drag-region
        data-windows-chrome={hasWindowsChrome ? "true" : undefined}
        onMouseDown={startWindowDragOnMouseDown}
        onDoubleClick={toggleWindowMaximizeOnDoubleClick}
      >
        <div className="hearth-settings-topbar-left">
          <HearthEmblem />
          <span className="hearth-settings-topbar-title">Set up Hearth Mail</span>
        </div>
        <div className="hearth-settings-topbar-right">
          <button
            type="button"
            className="hearth-btn hearth-topbar-ghost"
            onClick={onExploreDemo}
            disabled={busy}
          >
            Explore the demo inbox
          </button>
          <button
            type="button"
            className="hearth-btn hearth-topbar-ghost"
            onClick={finish}
            disabled={busy}
          >
            Skip setup
          </button>
        </div>
        {hasWindowsChrome && <WindowControls />}
      </header>

      <main className="hearth-first-run-body">
        <div className="hearth-wizard-stage">
          <div className="hearth-wizard-card">
            <nav aria-label="Setup progress" className="hearth-wizard-stepper-wrap">
              <ol className="hearth-first-run-steps" aria-label="Setup steps">
                {activeSteps.map((s, i) => {
                  const isCurrent = i === stepIndex;
                  const isDone = i < stepIndex;
                  const cls = isCurrent ? "current" : isDone ? "done" : undefined;
                  return (
                    <li
                      key={s.id}
                      className={cls}
                      aria-current={isCurrent ? "step" : undefined}
                    >
                      {i > 0 && (
                        <span
                          className={`hearth-step-connector${i <= stepIndex ? " active" : ""}`}
                          aria-hidden="true"
                        />
                      )}
                      {isDone ? (
                        <button
                          type="button"
                          className="hearth-step-pill"
                          disabled={busy}
                          onClick={() => moveTo(s.id)}
                        >
                          <span className="hearth-first-run-step-num">
                            <Icon name="check" size={14} />
                          </span>
                          <span>{s.label}</span>
                        </button>
                      ) : (
                        <span className="hearth-step-pill">
                          <span className="hearth-first-run-step-num tabular">{i + 1}</span>
                          <span>{s.label}</span>
                        </span>
                      )}
                    </li>
                  );
                })}
              </ol>
            </nav>

            {pendingMailtoCount > 0 && (
              <div
                role="status"
                aria-live="polite"
                className="hearth-alert-banner amber"
                data-testid="onboarding-mailto-queued-notice"
              >
                Your email link will open after you add an account.
              </div>
            )}

            {error && (
              <div role="alert" className="hearth-alert-banner red">
                {error}
              </div>
            )}

            <div
              key={step}
              className={hasMoved ? "hearth-step-enter" : undefined}
              data-direction={hasMoved ? direction : undefined}
            >
              {step === "mail" && (
                <MailAccountStep
                  accounts={mergedAccounts}
                  imapApi={imapSetupApi}
                  gmailApi={gmailSetupApi}
                  hearthOAuthAvailable={hearthOAuthAvailable}
                  onAccountConnected={(account) => {
                    handleAccountConnected(account);
                    setLastMailStep("mail");
                    moveTo("classifier");
                  }}
                  onUseGoogleSignInAdvanced={() => moveTo("oauth")}
                  onContinue={() => {
                    setLastMailStep("mail");
                    moveTo("classifier");
                  }}
                  onSkipMail={() => {
                    setLastMailStep("mail");
                    moveTo("classifier");
                  }}
                  onExploreDemo={onExploreDemo}
                />
              )}

              {step === "oauth" && (
                <OAuthStep
                  api={gmailSetupApi}
                  clientStatus={clientStatus}
                  initialClientStatus={initialClientStatus}
                  onClientStatusChange={setClientStatus}
                  onBackToProviders={() => moveTo("mail")}
                  onContinue={() => {
                    setLastMailStep("gmail");
                    moveTo("gmail");
                  }}
                  onSkipMail={() => {
                    setLastMailStep("oauth");
                    moveTo("classifier");
                  }}
                  onExploreDemo={onExploreDemo}
                />
              )}

              {step === "gmail" && (
                <GmailStep
                  accounts={mergedAccounts}
                  api={gmailSetupApi}
                  clientStatus={clientStatus}
                  onAccountConnected={handleAccountConnected}
                  onBack={() => moveTo("oauth")}
                  onManageOAuth={() => moveTo("oauth")}
                  onContinue={() => {
                    setLastMailStep("gmail");
                    moveTo("classifier");
                  }}
                  onSkipGmail={() => {
                    setLastMailStep("gmail");
                    moveTo("classifier");
                  }}
                />
              )}

              {step === "classifier" && (
                <ClassifierStep
                  config={workingConfig}
                  busy={busy}
                  discoveryApi={aiDiscoveryApi}
                  secretApi={secretApi}
                  onBack={() => moveTo(lastMailStep)}
                  onSaveDiscovered={async (next) => {
                    setError(null);
                    const saved = await onSaveConfig(next);
                    setWorkingConfig(saved ?? next);
                  }}
                  onSaveAndContinue={async (next) => {
                    await save(next, () => moveTo("general"));
                  }}
                  onError={setError}
                />
              )}

              {step === "general" && (
                <GeneralStep
                  config={workingConfig}
                  busy={busy}
                  discoveryApi={aiDiscoveryApi}
                  secretApi={secretApi}
                  onBack={() => moveTo("classifier")}
                  onSaveDiscovered={async (next) => {
                    setError(null);
                    const saved = await onSaveConfig(next);
                    setWorkingConfig(saved ?? next);
                  }}
                  onSaveAndContinue={async (next) => {
                    await save(next, () => moveTo("check"));
                  }}
                  onError={setError}
                />
              )}

              {step === "check" && (
                <CheckStep
                  config={workingConfig}
                  accounts={mergedAccounts}
                  api={preflightApi}
                  gmailApi={gmailSetupApi}
                  hearthOAuthAvailable={hearthOAuthAvailable}
                  busy={busy}
                  onBack={() => moveTo("general")}
                  onFinish={finish}
                />
              )}
            </div>
          </div>
          <footer className="hearth-wizard-footer">
            <span>Local-first on this {deviceNoun()}. No Hearth servers or telemetry.</span>
            <a
              href={PRIVACY_POLICY_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="hearth-link-btn hearth-wizard-footer-link"
              onClick={(e) => {
                e.preventDefault();
                void gmailSetupApi.openUrl(PRIVACY_POLICY_URL).catch(() => {});
              }}
            >
              Privacy policy
            </a>
          </footer>
        </div>
      </main>
    </div>
  );
}

function MailAccountStep({
  accounts,
  imapApi,
  gmailApi,
  hearthOAuthAvailable,
  onAccountConnected,
  onUseGoogleSignInAdvanced,
  onContinue,
  onSkipMail,
  onExploreDemo,
}: {
  accounts: readonly Account[];
  imapApi: ImapSetupApi;
  gmailApi: GmailSetupApi;
  hearthOAuthAvailable: boolean;
  onAccountConnected: (account: Account) => void;
  onUseGoogleSignInAdvanced: () => void;
  onContinue: () => void;
  onSkipMail: () => void;
  onExploreDemo: () => void;
}) {
  const [stage, setStage] = useState<"picker" | "google_choice" | "app_password" | "signin">(
    "picker",
  );
  const [selectedPreset, setSelectedPreset] = useState<ImapPreset | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const gmail = useGmailConnect(gmailApi);
  const handledAccountIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (gmail.phase === "connected" && gmail.account) {
      if (handledAccountIdRef.current !== gmail.account.id) {
        handledAccountIdRef.current = gmail.account.id;
        onAccountConnected(gmail.account);
      }
    }
  }, [gmail.phase, gmail.account, onAccountConnected]);

  const meta = selectedPreset ? getImapPresetMeta(selectedPreset) : null;

  const handleSelectProvider = (preset: ImapPreset) => {
    const info = getImapPresetMeta(preset);
    setSelectedPreset(preset);
    setOpenError(null);
    gmail.reset();
    if (hearthOAuthAvailable && info.isGoogle) {
      setStage("google_choice");
      return;
    }
    setStage(info.skipsAppPasswordGuide ? "signin" : "app_password");
  };

  if (stage === "google_choice" && selectedPreset && meta && hearthOAuthAvailable) {
    const signingIn = gmail.phase === "starting" || gmail.phase === "waiting";
    const classifiedError =
      gmail.phase === "failed" && gmail.error
        ? classifyGoogleSignInError(gmail.error)
        : null;

    return (
      <section aria-labelledby="first-run-google-choice" data-testid="google-signin-choice">
        <div className="hearth-wizard-step-head hearth-hero-animate">
          <h1 id="first-run-google-choice" className="hearth-page-h1">
            Connect {meta.label}
          </h1>
          <p className="hearth-page-sub">
            Choose how to connect your {meta.label} account. Both options sync directly from Google
            to this {deviceNoun()} — no Google Cloud Console setup needed.
          </p>
        </div>

        <div
          className="hearth-google-choice-grid hearth-stagger-item"
          style={staggerStyle(0)}
          role="group"
          aria-label={`Choose how to connect ${meta.label}`}
        >
          <div
            className="hearth-google-choice-card primary"
            data-testid="google-choice-hearth-oauth"
          >
            <div className="hearth-google-choice-head">
              <span className="hearth-google-choice-title">Sign in with Google</span>
              <span className="hearth-recommended-pill">Recommended</span>
            </div>
            <p className="hearth-google-choice-desc">
              Authorize in your browser with Hearth Mail&apos;s official Google sign-in. OAuth
              tokens stay only in {secretStoreName()}.
            </p>
            <GoogleSignInDisclosure
              onOpenExternalUrl={(url) => gmailApi.openUrl(url)}
              testId="wizard-google-signin-disclosure"
            />
            <GoogleSignInButton
              testId="hearth-google-signin-btn"
              fullWidth={true}
              disabled={signingIn}
              label={
                gmail.phase === "starting"
                  ? "Opening Google…"
                  : gmail.phase === "waiting"
                    ? "Waiting for Google…"
                    : "Sign in with Google"
              }
              onClick={() => void gmail.connect("hearth")}
            />
          </div>

          <div className="hearth-google-choice-card" data-testid="google-choice-app-password">
            <div className="hearth-google-choice-head">
              <span className="hearth-google-choice-title">Use an app password</span>
            </div>
            <p className="hearth-google-choice-desc">
              Connect over IMAP &amp; SMTP with a 16-letter Google app password. Works offline-first
              without OAuth tokens.
            </p>
            <button
              type="button"
              className="hearth-btn hearth-google-choice-btn"
              data-testid="google-choice-app-password-btn"
              onClick={() => {
                gmail.reset();
                setStage("app_password");
              }}
            >
              <span>Use an app password</span>
              <Icon name="forward" size={14} />
            </button>
          </div>
        </div>

        {gmail.phase === "waiting" && (
          <div
            role="status"
            className="hearth-alert-banner hearth-gmail-banner"
            data-testid="google-signin-waiting"
          >
            Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
            Google&apos;s redirect.
          </div>
        )}

        {classifiedError && gmail.error && (
          <div
            role="alert"
            className="hearth-google-signin-fallback"
            data-testid="google-signin-error-fallback"
          >
            <div className="hearth-google-signin-fallback-title">{classifiedError.title}</div>
            <p className="hearth-google-signin-fallback-msg">{classifiedError.message}</p>
            <p className="hearth-google-signin-fallback-detail hearth-mono">{gmail.error}</p>
            <div className="hearth-workspace-fallback-actions">
              <button
                type="button"
                className="hearth-btn small primary"
                data-testid="google-signin-fallback-app-password"
                onClick={() => {
                  gmail.reset();
                  setStage("app_password");
                }}
              >
                Use an app password instead
              </button>
              <button
                type="button"
                className="hearth-btn small"
                onClick={() => void gmail.connect("hearth")}
              >
                Try again
              </button>
            </div>
          </div>
        )}

        <div className="hearth-provider-advanced-bar hearth-stagger-item" style={staggerStyle(1)}>
          <span className="hearth-provider-advanced-copy">
            Have your own Google Cloud OAuth client?
          </span>
          <button
            type="button"
            className="hearth-link-btn"
            onClick={() => {
              gmail.reset();
              onUseGoogleSignInAdvanced();
            }}
          >
            Use custom OAuth (Advanced)
          </button>
        </div>

        <div className="hearth-first-run-actions hearth-first-run-actions-split">
          <button
            type="button"
            className="hearth-btn"
            onClick={() => {
              gmail.reset();
              setStage("picker");
            }}
          >
            Back
          </button>
        </div>
      </section>
    );
  }

  if (stage === "app_password" && meta) {
    return (
      <section aria-labelledby="first-run-app-password">
        <div className="hearth-wizard-step-head hearth-hero-animate">
          <h1 id="first-run-app-password" className="hearth-page-h1">
            Get an app password for {meta.label}
          </h1>
          <p className="hearth-page-sub">
            App passwords let Hearth Mail sync directly over TLS without sharing your main password
            or setting up Google Cloud Console.
          </p>
        </div>

        <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(0)}>
          {meta.appPasswordUrl && (
            <div className="hearth-app-password-open-row">
              <span className="hearth-section-title">3 quick steps</span>
              <button
                type="button"
                className="hearth-btn primary"
                onClick={() => {
                  setOpenError(null);
                  void imapApi
                    .openUrl(meta.appPasswordUrl!)
                    .catch((err) => setOpenError(errorMessage(err)));
                }}
              >
                <span>{meta.appPasswordLinkLabel ?? `Open ${meta.label}`}</span>
                <Icon name="popout" size={14} />
              </button>
            </div>
          )}

          <ol className="hearth-checklist-steps">
            {meta.appPasswordSteps.map((s) => (
              <li key={s.id}>
                <div className="hearth-checklist-copy">
                  <div className="hearth-checklist-title">{s.title}</div>
                  <div className="hearth-checklist-detail">{s.detail}</div>
                </div>
              </li>
            ))}
          </ol>

          {meta.eligibilityNote && (
            <div className="hearth-provider-note" role="note">
              {meta.eligibilityNote}
            </div>
          )}

          {openError && (
            <div role="alert" className="hearth-alert-banner red hearth-gmail-banner">
              {openError}
            </div>
          )}
        </div>

        <div className="hearth-first-run-actions hearth-first-run-actions-split">
          <button
            type="button"
            className="hearth-btn"
            onClick={() => {
              setOpenError(null);
              setStage(hearthOAuthAvailable && meta.isGoogle ? "google_choice" : "picker");
            }}
          >
            Back
          </button>
          <button
            type="button"
            className="hearth-btn primary"
            onClick={() => setStage("signin")}
          >
            <span>I have my app password</span>
            <Icon name="forward" size={14} />
          </button>
        </div>
      </section>
    );
  }

  if (stage === "signin" && selectedPreset && meta) {
    return (
      <section aria-labelledby="first-run-imap-signin">
        <div className="hearth-wizard-step-head hearth-hero-animate">
          <h1 id="first-run-imap-signin" className="hearth-page-h1">
            Sign in to {meta.label}
          </h1>
          <p className="hearth-page-sub">
            Hearth runs a connection test (IMAP login, folder list, and SMTP login — sends nothing)
            before saving your account.
          </p>
        </div>

        <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(0)}>
          <ImapAccountForm
            key={selectedPreset}
            preset={selectedPreset}
            api={imapApi}
            submitLabel="Test & connect"
            onConnected={(result) => onAccountConnected(result.account)}
            onBack={() => setStage(meta.skipsAppPasswordGuide ? "picker" : "app_password")}
            onUseGoogleSignInAdvanced={meta.isGoogle ? onUseGoogleSignInAdvanced : undefined}
          />
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="first-run-mail">
      <div className="hearth-wizard-hero hearth-hero-animate">
        <div className="hearth-hero-emblem-wrap" aria-hidden="true">
          <span className="hearth-hero-glow" />
          <span className="hearth-hero-emblem-ring">
            <HearthEmblem />
          </span>
        </div>
        <h1 id="first-run-mail" className="hearth-page-h1 hearth-hero-title">
          Connect your mail
        </h1>
        <p className="hearth-page-sub hearth-hero-sub">
          {hearthOAuthAvailable
            ? `Choose your mail provider to connect directly from this ${deviceNoun()}. Credentials stay only in your ${secretStoreName()}.`
            : `Choose your mail provider to connect directly from this ${deviceNoun()} over TLS. App passwords stay only in your ${secretStoreName()}.`}
        </p>
      </div>

      {accounts.length > 0 && (
        <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(0)}>
          <div className="hearth-section-head">
            <span className="hearth-section-title">
              {accounts.length === 1
                ? "Connected mailbox"
                : `Connected mailboxes (${accounts.length})`}
            </span>
            <span className="hearth-badge badge-mac">Ready to sync</span>
          </div>
          <ul className="hearth-account-list">
            {accounts.map((a) => (
              <li key={a.id} className="hearth-account-row">
                <span className="hearth-account-email">{a.email}</span>
                <span className="hearth-badge hearth-badge-neutral">
                  {a.provider === "gmail" ? "Gmail" : a.provider === "imap" ? "IMAP" : "Outlook"}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div
        className="hearth-provider-picker-group hearth-stagger-item"
        style={staggerStyle(1)}
        data-provider-picker-slot="primary-auth"
      >
        <div className="hearth-provider-picker-slot">
          <span className="hearth-provider-picker-label">
            {hearthOAuthAvailable
              ? "Choose a provider"
              : "Choose a provider (IMAP + app password)"}
          </span>
          <span className="hearth-provider-picker-hint">
            {hearthOAuthAvailable
              ? "Google sign-in or app password — no Cloud Console setup"
              : "No Cloud Console setup required"}
          </span>
        </div>
        <div className="hearth-provider-grid" role="group" aria-label="Mail providers">
          {IMAP_PROVIDER_PRESETS.map((provider) => (
            <button
              key={provider.preset}
              type="button"
              className="hearth-provider-tile"
              data-provider-preset={provider.preset}
              onClick={() => handleSelectProvider(provider.preset)}
            >
              <span className="hearth-provider-tile-head">
                <span className="hearth-provider-tile-badge" aria-hidden="true">
                  {provider.shortBadge}
                </span>
                <Icon name="forward" size={14} />
              </span>
              <span className="hearth-provider-tile-title">{provider.label}</span>
              <span className="hearth-provider-tile-sub">{provider.subtitle}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="hearth-provider-advanced-bar hearth-stagger-item" style={staggerStyle(2)}>
        <span className="hearth-provider-advanced-copy">
          Have your own Google Cloud OAuth client or Workspace Internal app?
        </span>
        <button
          type="button"
          className="hearth-link-btn"
          onClick={onUseGoogleSignInAdvanced}
        >
          Use Google sign-in (Advanced)
        </button>
      </div>

      <div className="hearth-first-run-actions hearth-first-run-actions-split">
        <div className="hearth-first-run-secondary-actions">
          <button type="button" className="hearth-link-btn" onClick={onSkipMail}>
            Skip mail for now
          </button>
          <button type="button" className="hearth-link-btn" onClick={onExploreDemo}>
            Explore demo inbox
          </button>
        </div>
        {accounts.length > 0 && (
          <button type="button" className="hearth-btn primary" onClick={onContinue}>
            <span>Continue to Classifier</span>
            <Icon name="forward" size={14} />
          </button>
        )}
      </div>
    </section>
  );
}

function OAuthStep({
  api,
  clientStatus,
  initialClientStatus,
  onClientStatusChange,
  onBackToProviders,
  onContinue,
  onSkipMail,
  onExploreDemo,
}: {
  api: GmailSetupApi;
  clientStatus: GmailOAuthClientStatus | null;
  initialClientStatus?: GmailOAuthClientStatus;
  onClientStatusChange: (status: GmailOAuthClientStatus) => void;
  onBackToProviders: () => void;
  onContinue: () => void;
  onSkipMail: () => void;
  onExploreDemo: () => void;
}) {
  const clientReady = clientStatus?.configured ?? false;

  return (
    <section aria-labelledby="first-run-oauth">
      <div className="hearth-wizard-hero hearth-hero-animate">
        <div className="hearth-hero-emblem-wrap" aria-hidden="true">
          <span className="hearth-hero-glow" />
          <span className="hearth-hero-emblem-ring">
            <HearthEmblem />
          </span>
        </div>
        <h1 id="first-run-oauth" className="hearth-page-h1 hearth-hero-title">
          Set up Google OAuth
        </h1>
        <p className="hearth-page-sub hearth-hero-sub">
          Hearth Mail signs in with your own Google OAuth client, so mail travels straight from
          Google to this {deviceNoun()}. Credentials stay in your {secretStoreName()}.
        </p>
      </div>

      <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(0)}>
        <div className="hearth-section-head">
          <span className="hearth-section-title">Google OAuth client (Desktop app)</span>
          {clientReady && <span className="hearth-badge badge-mac">Ready</span>}
        </div>
        {clientReady && (
          <div role="status" className="hearth-alert-banner green">
            {clientStatus?.source === "env"
              ? "Google OAuth client ready from environment."
              : `Google OAuth client ready in ${secretStoreShortName()}.`}
          </div>
        )}
        <GmailClientSetup
          api={api}
          initialStatus={clientStatus ?? initialClientStatus}
          checklistOpen={false}
          showWorkspaceGuidance={true}
          onStatusChange={onClientStatusChange}
        />
      </div>

      <div className="hearth-first-run-actions hearth-first-run-actions-split">
        <div className="hearth-first-run-secondary-actions">
          <button type="button" className="hearth-btn" onClick={onBackToProviders}>
            Back to providers
          </button>
          <button type="button" className="hearth-link-btn" onClick={onSkipMail}>
            Skip mail for now
          </button>
          <button type="button" className="hearth-link-btn" onClick={onExploreDemo}>
            Explore demo inbox
          </button>
        </div>
        <button
          type="button"
          className="hearth-btn primary"
          disabled={!clientReady}
          onClick={onContinue}
        >
          Continue to Gmail sign-in
          <Icon name="forward" size={14} />
        </button>
      </div>
    </section>
  );
}

function GmailStep({
  accounts,
  api,
  clientStatus,
  onAccountConnected,
  onBack,
  onManageOAuth,
  onContinue,
  onSkipGmail,
}: {
  accounts: readonly Account[];
  api: GmailSetupApi;
  clientStatus: GmailOAuthClientStatus | null;
  onAccountConnected: (account: Account) => void;
  onBack: () => void;
  onManageOAuth: () => void;
  onContinue: () => void;
  onSkipGmail: () => void;
}) {
  const gmail = useGmailConnect(api);
  useEffect(() => {
    if (gmail.account) {
      onAccountConnected(gmail.account);
    }
  }, [gmail.account, onAccountConnected]);

  const connected: Account[] = [...accounts];
  if (gmail.account && !connected.some((a) => a.id === gmail.account?.id)) {
    connected.push(gmail.account);
  }
  const clientReady = clientStatus?.configured ?? false;
  const signingIn = gmail.phase === "starting" || gmail.phase === "waiting";
  const connectLabel =
    gmail.phase === "starting"
      ? "Opening Google…"
      : gmail.phase === "waiting"
        ? "Waiting for Google…"
        : "Connect Gmail";

  return (
    <section aria-labelledby="first-run-gmail">
      <div className="hearth-wizard-step-head hearth-hero-animate">
        <h1 id="first-run-gmail" className="hearth-page-h1">
          Sign in to Gmail
        </h1>
        <p className="hearth-page-sub">
          Authorize one or more Gmail accounts in your browser. Mail syncs straight from Google to
          this {deviceNoun()}, and your OAuth tokens stay in {secretStoreName()}.
        </p>
      </div>

      <div className="hearth-oauth-status-pill hearth-stagger-item" style={staggerStyle(0)}>
        <span className="hearth-oauth-status-pill-text">
          {clientReady ? (
            <>
              <span className="hearth-oauth-pill-check" aria-hidden="true">
                <Icon name="check" size={14} />
              </span>
              <span>
                {clientStatus?.source === "env"
                  ? "Google OAuth client from environment"
                  : `Google OAuth client in ${secretStoreShortName()}`}
              </span>
            </>
          ) : (
            <span>Google OAuth client not configured yet</span>
          )}
        </span>
        <button type="button" className="hearth-link-btn" onClick={onManageOAuth}>
          {clientReady ? "Manage" : "Set up"}
        </button>
      </div>

      {connected.length > 0 ? (
        <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(1)}>
          <div className="hearth-section-head">
            <span className="hearth-section-title">
              {connected.length === 1
                ? "Connected mailbox"
                : `Connected mailboxes (${connected.length})`}
            </span>
            <span className="hearth-badge badge-mac">Ready to sync</span>
          </div>
          <ul className="hearth-account-list">
            {connected.map((a) => (
              <li key={a.id} className="hearth-account-row">
                <span className="hearth-account-email">{a.email}</span>
                <span className="hearth-badge hearth-badge-neutral">
                  {a.provider === "gmail" ? "Gmail" : a.provider === "imap" ? "IMAP" : "Outlook"}
                </span>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="hearth-add-account-btn"
            disabled={!clientReady || signingIn}
            onClick={() => void gmail.connect()}
          >
            <Icon name="mail" size={14} />
            <span>{signingIn ? connectLabel : "Add another account"}</span>
          </button>
          {gmail.phase === "waiting" && (
            <div role="status" className="hearth-alert-banner hearth-gmail-banner">
              Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
              Google's redirect.
            </div>
          )}
          {gmail.phase === "failed" && gmail.error && (
            <div role="alert" className="hearth-alert-banner red hearth-gmail-banner">
              {gmail.error}
            </div>
          )}
        </div>
      ) : (
        <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(1)}>
          <div className="hearth-section-head">
            <span className="hearth-section-title">Gmail account</span>
            <button
              type="button"
              className="hearth-btn primary"
              disabled={!clientReady || signingIn}
              onClick={() => void gmail.connect()}
            >
              {connectLabel}
            </button>
          </div>
          <p className="hearth-toggle-desc">
            {clientReady
              ? "Opens Google's sign-in page in your browser. Come back here when it says you can close the tab."
              : "Set up your Google OAuth client first so Hearth Mail can sign in."}
          </p>
          {gmail.phase === "waiting" && (
            <div role="status" className="hearth-alert-banner hearth-gmail-banner">
              Finish signing in in your browser. Hearth Mail is listening on 127.0.0.1 for
              Google's redirect.
            </div>
          )}
          {gmail.phase === "failed" && gmail.error && (
            <div role="alert" className="hearth-alert-banner red hearth-gmail-banner">
              {gmail.error}
            </div>
          )}
        </div>
      )}

      <div className="hearth-first-run-actions hearth-first-run-actions-split">
        <div className="hearth-first-run-secondary-actions">
          <button type="button" className="hearth-btn" onClick={onBack}>
            Back
          </button>
          {connected.length === 0 && (
            <button type="button" className="hearth-link-btn" onClick={onSkipGmail}>
              Skip for now
            </button>
          )}
        </div>
        <button
          type="button"
          className="hearth-btn primary"
          disabled={connected.length === 0}
          onClick={onContinue}
        >
          Continue to Classifier
          <Icon name="forward" size={14} />
        </button>
      </div>
    </section>
  );
}

function ClassifierStep({
  config,
  busy,
  discoveryApi,
  secretApi,
  onBack,
  onSaveDiscovered,
  onSaveAndContinue,
  onError,
}: {
  config: AppConfig;
  busy: boolean;
  discoveryApi: AiDiscoveryApi;
  secretApi: SecretApi;
  onBack: () => void;
  onSaveDiscovered: (next: AppConfig) => Promise<void>;
  onSaveAndContinue: (next: AppConfig) => Promise<void>;
  onError: (msg: string | null) => void;
}) {
  const jevInfo = useMemo(() => jevClassifierProfileInfo(config), [config]);
  const localDefaults = useMemo(() => initialClassifierLocalInputs(config), [config]);

  const [localOnly, setLocalOnly] = useState<boolean>(config.privacy.local_only_mode);
  const [choice, setChoice] = useState<ClassifierChoice>(() => defaultClassifierChoice(config));

  const [jevHasSecret, setJevHasSecret] = useState<boolean>(false);
  const [jevApiKey, setJevApiKey] = useState("");
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretNotice, setSecretNotice] = useState<string | null>(null);

  const [localProfileId, setLocalProfileId] = useState(localDefaults.profileId);
  const [localBaseUrl, setLocalBaseUrl] = useState(localDefaults.baseUrl);
  const [localModel, setLocalModel] = useState(localDefaults.model);

  useEffect(() => {
    let active = true;
    void secretApi
      .hasProviderSecret(jevInfo.keychainItem)
      .then((exists) => {
        if (active) setJevHasSecret(exists);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [secretApi, jevInfo.keychainItem]);

  const localBadge = useMemo(() => safeClassifyEndpointPrivacy(localBaseUrl), [localBaseUrl]);
  const offBadge = useMemo(() => offlinePrivacyBadge(), []);
  const cloudProviderName = useMemo(
    () => cloudProviderDisplayName(jevInfo.badge.host, jevInfo.profile.kind),
    [jevInfo.badge.host, jevInfo.profile.kind],
  );
  const cloudKeyReady = jevHasSecret || jevApiKey.trim().length > 0;
  const cloudMissingKey = choice === "cloud" && !localOnly && !cloudKeyReady;

  const saveJevKey = async (): Promise<boolean> => {
    const trimmed = jevApiKey.trim();
    if (!trimmed) return true;
    setSavingSecret(true);
    setSecretNotice(null);
    onError(null);
    try {
      await secretApi.setProviderSecret(jevInfo.keychainItem, trimmed);
      setJevApiKey("");
      setJevHasSecret(true);
      setSecretNotice(`API key saved to ${secretStoreName()}.`);
      return true;
    } catch (err) {
      onError(errorMessage(err));
      return false;
    } finally {
      setSavingSecret(false);
    }
  };

  const handleContinue = async () => {
    onError(null);
    if (choice === "cloud" && !localOnly) {
      if (!jevHasSecret && !jevApiKey.trim()) {
        onError(
          `Enter your own ${cloudProviderName} API key to activate Cloud AI. With no key entered, cloud AI stays inactive.`,
        );
        return;
      }
      if (jevApiKey.trim()) {
        const ok = await saveJevKey();
        if (!ok) return;
      }
    }
    try {
      const next = applyClassifierChoice(config, {
        choice,
        localOnly,
        localProfileId,
        localBaseUrl,
        localModel,
      });
      await onSaveAndContinue(next);
    } catch (err) {
      onError(errorMessage(err));
    }
  };

  return (
    <section aria-labelledby="first-run-classifier">
      <div className="hearth-wizard-step-head hearth-hero-animate">
        <h1 id="first-run-classifier" className="hearth-page-h1">
          Choose your AI Classifier
        </h1>
        <p className="hearth-page-sub">
          Hearth hosts no classifier. Split Inbox sorting defaults to a local model on this {deviceNoun()} or
          your own LAN server. Optional cloud AI activates only after you enter your own API key.
        </p>
      </div>

      <div className="hearth-wizard-choice-list" role="radiogroup" aria-label="AI Classifier">
        {/* 1. On this Mac / Local Network — default on fresh installs */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "local" ? " selected" : ""
          }`}
          style={staggerStyle(0)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "local"}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("local")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-first-run-option-title">
                {onThisDeviceLabel()} / Local Network
              </span>
              <span
                className={`hearth-badge ${
                  localBadge
                    ? badgeClassForScope(localBadge.scope, localBadge.host)
                    : "hearth-badge-neutral"
                }`}
              >
                {localBadge ? localBadge.label : "Enter endpoint URL"}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              Run Ollama, LM Studio, llama.cpp, or vLLM locally on this {deviceNoun()} or on your LAN. Mail
              text never leaves your device or local network.
            </span>
            <span className="hearth-first-run-option-host hearth-mono">
              {localProfileId} · {localBadge?.host ?? localBaseUrl}
            </span>
          </button>

          {choice === "local" && (
            <div className="hearth-reveal-panel">
              <div className="hearth-wizard-field-grid">
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">Endpoint URL</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Local or LAN classifier endpoint URL"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="http://127.0.0.1:11434"
                    value={localBaseUrl}
                    onChange={(e) => setLocalBaseUrl(e.target.value)}
                  />
                </label>
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">Model</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Local or LAN classifier model"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="clef-flash"
                    value={localModel}
                    onChange={(e) => setLocalModel(e.target.value)}
                  />
                </label>
              </div>

              <div className="hearth-wizard-discovery-box">
                <div className="hearth-wizard-discovery-title">Find an AI server</div>
                <AiServerDiscovery
                  config={config}
                  api={discoveryApi}
                  useFilter="classification"
                  onApply={async (next, use, profileId) => {
                    await onSaveDiscovered(next);
                    if (use === "classification") {
                      const prof = next.classifier.profiles[profileId];
                      if (prof) {
                        setLocalProfileId(profileId);
                        if (prof.base_url) setLocalBaseUrl(prof.base_url);
                        if (prof.model) setLocalModel(prof.model);
                      }
                    }
                  }}
                />
              </div>
            </div>
          )}
        </div>

        {/* 2. Optional Cloud AI — activates only once the user enters their own API key */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "cloud" && !localOnly ? " selected" : ""
          }${localOnly ? " disabled" : ""}`}
          style={staggerStyle(1)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "cloud" && !localOnly}
            disabled={localOnly}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("cloud")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-wizard-option-title-group">
                <span className="hearth-first-run-option-title">
                  {cloudProviderName} (Optional)
                </span>
              </span>
              <span className={`hearth-badge ${badgeClassForScope(jevInfo.badge.scope, jevInfo.badge.host)}`}>
                {jevInfo.badge.label}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              {localOnly
                ? `Blocked by local-only mode. Turn off local-only mode below to opt into ${cloudProviderName}.`
                : `Optional cloud AI that activates only after you enter your own ${cloudProviderName} API key. Hearth hosts no classifier.`}
            </span>
            <span className="hearth-first-run-option-host hearth-mono">
              {jevInfo.profileId} · {jevInfo.badge.host}
            </span>
          </button>

          {choice === "cloud" && !localOnly && (
            <div className="hearth-reveal-panel">
              <div
                className="hearth-alert-banner hearth-section-gap-sm"
                data-testid="cloud-classifier-disclosure"
              >
                <strong>Cloud AI opt-in ({cloudProviderName}):</strong> Hearth hosts no classifier.
                Cloud AI stays inactive until you enter your own API key. Once activated, mail goes
                straight from your {deviceNoun()} to {cloudProviderName} (
                <span className="hearth-mono">{jevInfo.badge.host}</span>). What{" "}
                {cloudProviderName} receives per classified message: subject plus up to 1,200 body
                characters, sender domain, and bulk flag.
              </div>
              <div className="hearth-wizard-keychain-head">
                <span
                  className={`hearth-badge ${jevHasSecret ? "badge-mac" : "hearth-badge-neutral"}`}
                >
                  {jevHasSecret ? `Stored in ${secretStoreShortName()}` : "API key required"}
                </span>
                <span className="hearth-first-run-option-host hearth-mono">
                  {secretStoreShortName()} item: {jevInfo.keychainItem}
                </span>
              </div>
              <div className="hearth-wizard-inline-form">
                <input
                  type="password"
                  className="hearth-input"
                  aria-label="Jev API key"
                  autoComplete="off"
                  placeholder={
                    jevHasSecret
                      ? `Replace Jev API key in ${secretStoreShortName()}…`
                      : `Enter your own Jev API key (${secretStoreShortName()} only)…`
                  }
                  value={jevApiKey}
                  disabled={busy || savingSecret}
                  onChange={(e) => setJevApiKey(e.target.value)}
                />
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={busy || savingSecret || !jevApiKey.trim()}
                  onClick={() => void saveJevKey()}
                >
                  {savingSecret ? "Saving…" : `Save to ${secretStoreShortName()}`}
                </button>
              </div>
              {cloudMissingKey && (
                <div role="status" className="hearth-wizard-inline-note is-warn">
                  Enter your own {cloudProviderName} API key above to activate Cloud AI, or select{" "}
                  {onThisDeviceLabel()} / Local Network.
                </div>
              )}
              {secretNotice && (
                <div role="status" className="hearth-wizard-inline-note">
                  {secretNotice}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 3. No AI sorting */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "off" ? " selected" : ""
          }`}
          style={staggerStyle(2)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "off"}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("off")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-first-run-option-title">No AI sorting</span>
              <span className={`hearth-badge ${badgeClassForScope(offBadge.scope, offBadge.host)}`}>
                {offBadge.label}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              Keep the Split Inbox manual with local rules only. You can turn AI on later in
              Settings.
            </span>
          </button>
        </div>
      </div>

      <div
        className="hearth-section-card hearth-local-only-card hearth-stagger-item"
        style={staggerStyle(3)}
      >
        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">Local-only mode</div>
            <div className="hearth-toggle-desc">
              Block every cloud AI call. Only this {deviceNoun()} and your local network are allowed, and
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
              if (next && choice === "cloud") setChoice("local");
            }}
          />
        </div>
      </div>

      <div className="hearth-first-run-actions">
        <button type="button" className="hearth-btn" disabled={busy || savingSecret} onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className="hearth-btn primary"
          disabled={busy || savingSecret || cloudMissingKey}
          onClick={() => void handleContinue()}
        >
          {busy ? "Saving…" : "Continue to General Intelligence"}
        </button>
      </div>
    </section>
  );
}

function GeneralStep({
  config,
  busy,
  discoveryApi,
  secretApi,
  onBack,
  onSaveDiscovered,
  onSaveAndContinue,
  onError,
}: {
  config: AppConfig;
  busy: boolean;
  discoveryApi: AiDiscoveryApi;
  secretApi: SecretApi;
  onBack: () => void;
  onSaveDiscovered: (next: AppConfig) => Promise<void>;
  onSaveAndContinue: (next: AppConfig) => Promise<void>;
  onError: (msg: string | null) => void;
}) {
  const localOnly = config.privacy.local_only_mode;
  const defaults = useMemo(() => initialDraftingInputs(config), [config]);

  const [choice, setChoice] = useState<DraftingChoice>(() => defaultDraftingChoice(config));

  const [localProfileId, setLocalProfileId] = useState(defaults.localProfileId);
  const [localBaseUrl, setLocalBaseUrl] = useState(defaults.localBaseUrl);
  const [localModel, setLocalModel] = useState(defaults.localModel);

  const [cloudBaseUrl, setCloudBaseUrl] = useState(defaults.cloudBaseUrl);
  const [cloudModel, setCloudModel] = useState(defaults.cloudModel);
  const [cloudHasSecret, setCloudHasSecret] = useState(false);
  const [cloudApiKey, setCloudApiKey] = useState("");
  const [savingSecret, setSavingSecret] = useState(false);
  const [secretNotice, setSecretNotice] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void secretApi
      .hasProviderSecret(defaults.cloudKeychainItem)
      .then((exists) => {
        if (active) setCloudHasSecret(exists);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [secretApi, defaults.cloudKeychainItem]);

  const localBadge = useMemo(() => safeClassifyEndpointPrivacy(localBaseUrl), [localBaseUrl]);
  const cloudBadge = useMemo(() => safeClassifyEndpointPrivacy(cloudBaseUrl), [cloudBaseUrl]);
  const offBadge = useMemo(() => offlinePrivacyBadge(), []);
  const cloudProviderName = useMemo(
    () => cloudProviderDisplayName(cloudBadge?.host, "openai_compatible"),
    [cloudBadge?.host],
  );
  const cloudDraftKeyReady = cloudHasSecret || cloudApiKey.trim().length > 0;
  const cloudDraftMissingKey = choice === "cloud" && !localOnly && !cloudDraftKeyReady;

  const saveCloudKey = async (): Promise<boolean> => {
    const trimmed = cloudApiKey.trim();
    if (!trimmed) return true;
    setSavingSecret(true);
    setSecretNotice(null);
    onError(null);
    try {
      await secretApi.setProviderSecret(defaults.cloudKeychainItem, trimmed);
      setCloudApiKey("");
      setCloudHasSecret(true);
      setSecretNotice(`API key saved to ${secretStoreName()}.`);
      return true;
    } catch (err) {
      onError(errorMessage(err));
      return false;
    } finally {
      setSavingSecret(false);
    }
  };

  const handleContinue = async () => {
    onError(null);
    if (choice === "cloud" && !localOnly) {
      if (!cloudHasSecret && !cloudApiKey.trim()) {
        onError(
          `Enter your own ${cloudProviderName} API key to activate cloud drafting. With no key entered, cloud drafting stays inactive.`,
        );
        return;
      }
      if (cloudApiKey.trim()) {
        const ok = await saveCloudKey();
        if (!ok) return;
      }
    }
    try {
      const next = applyDraftingChoice(config, {
        choice,
        localProfileId,
        localBaseUrl,
        localModel,
        cloudProfileId: defaults.cloudProfileId,
        cloudBaseUrl,
        cloudModel,
        cloudKeychainItem: defaults.cloudKeychainItem,
      });
      await onSaveAndContinue(next);
    } catch (err) {
      onError(errorMessage(err));
    }
  };

  return (
    <section aria-labelledby="first-run-general">
      <div className="hearth-wizard-step-head hearth-hero-animate">
        <h1 id="first-run-general" className="hearth-page-h1">
          Set up General Intelligence
        </h1>
        <p className="hearth-page-sub">
          Choose the LLM used for reply drafting and thread assistance. Drafts are always
          review-only—Hearth Mail never sends anything without your click.
        </p>
      </div>

      <div className="hearth-wizard-choice-list" role="radiogroup" aria-label="General Intelligence">
        {/* 1. Local / LAN Server */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "local" ? " selected" : ""
          }`}
          style={staggerStyle(0)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "local"}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("local")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-first-run-option-title">Local / LAN Server</span>
              <span
                className={`hearth-badge ${
                  localBadge
                    ? badgeClassForScope(localBadge.scope, localBadge.host)
                    : "hearth-badge-neutral"
                }`}
              >
                {localBadge ? localBadge.label : "Enter endpoint URL"}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              Point drafting at Ollama, LM Studio, or an OpenAI-compatible server on this {deviceNoun()} or
              your local network.
            </span>
            <span className="hearth-first-run-option-host hearth-mono">
              {localProfileId} · {localModel || "model"} · {localBadge?.host ?? localBaseUrl}
            </span>
          </button>

          {choice === "local" && (
            <div className="hearth-reveal-panel">
              <div className="hearth-wizard-field-grid">
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">OpenAI-compatible URL</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Local or LAN drafting endpoint URL"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="http://127.0.0.1:11434/v1"
                    value={localBaseUrl}
                    onChange={(e) => setLocalBaseUrl(e.target.value)}
                  />
                </label>
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">Model</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Local or LAN drafting model"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="qwen2.5:7b"
                    value={localModel}
                    onChange={(e) => setLocalModel(e.target.value)}
                  />
                </label>
              </div>

              <div className="hearth-wizard-discovery-box">
                <div className="hearth-wizard-discovery-title">Scan for a local or LAN server</div>
                <AiServerDiscovery
                  config={config}
                  api={discoveryApi}
                  useFilter="drafting"
                  onApply={async (next, use, profileId) => {
                    await onSaveDiscovered(next);
                    if (use === "drafting") {
                      const prof = next.drafting.profiles[profileId];
                      if (prof) {
                        setLocalProfileId(profileId);
                        if (prof.base_url) setLocalBaseUrl(prof.base_url);
                        if (prof.model) setLocalModel(prof.model);
                      }
                    }
                  }}
                />
              </div>
            </div>
          )}
        </div>

        {/* 2. Cloud OpenAI-Compatible API */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "cloud" && !localOnly ? " selected" : ""
          }${localOnly ? " disabled" : ""}`}
          style={staggerStyle(1)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "cloud" && !localOnly}
            disabled={localOnly}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("cloud")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-first-run-option-title">Cloud OpenAI-Compatible API</span>
              <span
                className={`hearth-badge ${
                  cloudBadge
                    ? badgeClassForScope(cloudBadge.scope, cloudBadge.host)
                    : "badge-cloud"
                }`}
              >
                {cloudBadge ? cloudBadge.label : "Enter endpoint URL"}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              {localOnly
                ? "Blocked by local-only mode. Turn off local-only mode in AI Classifier to use a cloud endpoint."
                : `Use OpenAI or any OpenAI-compatible API endpoint. Your API key is stored only in ${secretStoreName()}.`}
            </span>
            <span className="hearth-first-run-option-host hearth-mono">
              {defaults.cloudProfileId} · {cloudModel || "model"} ·{" "}
              {cloudBadge?.host ?? cloudBaseUrl}
            </span>
          </button>

          {choice === "cloud" && !localOnly && (
            <div className="hearth-reveal-panel">
              <div
                className="hearth-alert-banner hearth-section-gap-sm"
                data-testid="cloud-drafting-disclosure"
              >
                <strong>Cloud AI opt-in ({cloudProviderName}):</strong> Hearth hosts no AI model.
                Optional cloud drafting activates only once you enter your own API key. Mail context
                then goes straight from your {deviceNoun()} to {cloudProviderName} (
                <span className="hearth-mono">{cloudBadge?.host ?? cloudBaseUrl}</span>). Auto-suggest
                remains off by default until you turn it on in Settings.
              </div>
              <div className="hearth-wizard-field-grid">
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">Endpoint URL</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Cloud drafting endpoint URL"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="https://api.openai.com/v1"
                    value={cloudBaseUrl}
                    onChange={(e) => setCloudBaseUrl(e.target.value)}
                  />
                </label>
                <label className="hearth-wizard-field">
                  <span className="hearth-config-field-label">Model</span>
                  <input
                    type="text"
                    className="hearth-input hearth-mono"
                    aria-label="Cloud drafting model"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    placeholder="gpt-4o-mini"
                    value={cloudModel}
                    onChange={(e) => setCloudModel(e.target.value)}
                  />
                </label>
              </div>

              <div className="hearth-wizard-keychain-head">
                <span
                  className={`hearth-badge ${cloudHasSecret ? "badge-mac" : "hearth-badge-neutral"}`}
                >
                  {cloudHasSecret ? `Stored in ${secretStoreShortName()}` : `${secretStoreShortName()} only`}
                </span>
                <span className="hearth-first-run-option-host hearth-mono">
                  {secretStoreShortName()} item: {defaults.cloudKeychainItem}
                </span>
              </div>
              <div className="hearth-wizard-inline-form">
                <input
                  type="password"
                  className="hearth-input"
                  aria-label="Cloud drafting API key"
                  autoComplete="off"
                  placeholder={
                    cloudHasSecret
                      ? `Replace API key in ${secretStoreShortName()}…`
                      : `Enter API key (${secretStoreShortName()} only)…`
                  }
                  value={cloudApiKey}
                  disabled={busy || savingSecret}
                  onChange={(e) => setCloudApiKey(e.target.value)}
                />
                <button
                  type="button"
                  className="hearth-btn small"
                  disabled={busy || savingSecret || !cloudApiKey.trim()}
                  onClick={() => void saveCloudKey()}
                >
                  {savingSecret ? "Saving…" : `Save to ${secretStoreShortName()}`}
                </button>
              </div>
              {cloudDraftMissingKey && (
                <div role="status" className="hearth-wizard-inline-note is-warn">
                  Enter your own {cloudProviderName} API key above to activate cloud drafting, or
                  select Local / LAN Server or Off.
                </div>
              )}
              {secretNotice && (
                <div role="status" className="hearth-wizard-inline-note">
                  {secretNotice}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 3. Off — draft manually */}
        <div
          className={`hearth-wizard-option-card hearth-stagger-item${
            choice === "off" ? " selected" : ""
          }`}
          style={staggerStyle(2)}
        >
          <button
            type="button"
            role="radio"
            aria-checked={choice === "off"}
            className="hearth-wizard-option-trigger"
            onClick={() => setChoice("off")}
          >
            <span className="hearth-first-run-option-head">
              <span className="hearth-first-run-option-title">Off — draft manually</span>
              <span className={`hearth-badge ${badgeClassForScope(offBadge.scope, offBadge.host)}`}>
                {offBadge.label}
              </span>
            </span>
            <span className="hearth-first-run-option-detail">
              Write replies yourself with no AI drafting calls. You can turn this on later in
              Settings.
            </span>
          </button>
        </div>
      </div>

      <div className="hearth-first-run-actions">
        <button type="button" className="hearth-btn" disabled={busy || savingSecret} onClick={onBack}>
          Back
        </button>
        <button
          type="button"
          className="hearth-btn primary"
          disabled={busy || savingSecret || cloudDraftMissingKey}
          onClick={() => void handleContinue()}
        >
          {busy ? "Saving…" : "Continue to Health Check"}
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
  accounts,
  api,
  gmailApi,
  hearthOAuthAvailable,
  busy,
  onBack,
  onFinish,
}: {
  config: AppConfig;
  accounts: readonly Account[];
  api: PreflightApi;
  gmailApi: GmailSetupApi;
  hearthOAuthAvailable: boolean;
  busy: boolean;
  onBack: () => void;
  onFinish: () => void;
}) {
  const [checks, setChecks] = useState<PreflightCheck[]>(initialPreflightChecks);
  const [running, setRunning] = useState(true);
  const [runId, setRunId] = useState(0);
  const gmail = useGmailConnect(gmailApi);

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

  useEffect(() => {
    if (gmail.phase === "connected") {
      setRunId((n) => n + 1);
    }
  }, [gmail.phase]);

  const passed = !running && preflightPassed(checks);
  const classifierSummary = useMemo(() => describeConfiguredClassifier(config), [config]);
  const draftingSummary = useMemo(() => describeConfiguredDrafting(config), [config]);
  const accountCheck = checks.find((c) => c.id === "account");
  const syncCheck = checks.find((c) => c.id === "sync");
  const accountReady = accountCheck?.status === "ok";
  const syncErrorKind = syncCheck?.errorKind ?? null;
  const syncRateLimited = !running && accountReady && syncErrorKind === "rate_limited";
  const syncAuthDeadToken = !running && accountReady && syncErrorKind === "auth_dead_token";
  const syncTimedOut = !running && accountReady && syncErrorKind === "timeout";
  const syncOtherFailure =
    !running &&
    accountReady &&
    syncCheck?.status === "fail" &&
    !syncAuthDeadToken &&
    !syncTimedOut;
  const primaryGmailAccount = accounts.find((a) => a.provider === "gmail") ?? null;
  const gmailSigningIn = gmail.phase === "starting" || gmail.phase === "waiting";
  // Mail sync runs in the background, so the inbox can open as soon as an account is connected.
  const canOpenInbox = !busy && (passed || accountReady);
  const mailDetail =
    accounts.length > 0
      ? accounts.map((a) => a.email).join(", ")
      : accountCheck?.status === "ok"
        ? accountCheck.detail
        : "Not connected yet";

  return (
    <section aria-labelledby="first-run-check">
      <div className="hearth-wizard-step-head hearth-hero-animate">
        <h1 id="first-run-check" className="hearth-page-h1">
          Ready &amp; Health Check
        </h1>
        <p className="hearth-page-sub">
          Here is your Hearth Mail setup across Mail, AI Classifier, and General Intelligence.
        </p>
      </div>

      <div className="hearth-summary-grid">
        <div className="hearth-summary-card hearth-stagger-item" style={staggerStyle(0)}>
          <div className="hearth-summary-card-head">
            <span className="hearth-summary-icon">
              <Icon name="mail" size={16} />
            </span>
            <span className="hearth-summary-label">Mail</span>
          </div>
          <div className="hearth-summary-value">
            {accounts.length > 0 || accountCheck?.status === "ok" ? "Connected" : "Skipped"}
          </div>
          <div className="hearth-summary-detail">{mailDetail}</div>
        </div>

        <div className="hearth-summary-card hearth-stagger-item" style={staggerStyle(1)}>
          <div className="hearth-summary-card-head">
            <span className="hearth-summary-icon">
              <Icon name="sparkle" size={16} />
            </span>
            <span className="hearth-summary-label">AI Classifier</span>
          </div>
          <div className="hearth-summary-value">{classifierSummary.title}</div>
          <div className="hearth-summary-detail">{classifierSummary.detail}</div>
          <span
            className={`hearth-badge ${badgeClassForScope(classifierSummary.badge.scope, classifierSummary.badge.host)}`}
          >
            {classifierSummary.badge.label}
          </span>
        </div>

        <div className="hearth-summary-card hearth-stagger-item" style={staggerStyle(2)}>
          <div className="hearth-summary-card-head">
            <span className="hearth-summary-icon">
              <Icon name="server" size={16} />
            </span>
            <span className="hearth-summary-label">General Intelligence</span>
          </div>
          <div className="hearth-summary-value">{draftingSummary.title}</div>
          <div className="hearth-summary-detail">{draftingSummary.detail}</div>
          <span
            className={`hearth-badge ${badgeClassForScope(draftingSummary.badge.scope, draftingSummary.badge.host)}`}
          >
            {draftingSummary.badge.label}
          </span>
        </div>
      </div>

      <div className="hearth-section-card hearth-stagger-item" style={staggerStyle(3)}>
        <div className="hearth-section-head">
          <span className="hearth-section-title">Live preflight check</span>
          {config.privacy.local_only_mode && (
            <span className="hearth-badge badge-mac">Local-only mode on</span>
          )}
        </div>
        <ul className="hearth-preflight-list" aria-live="polite">
          {checks.map((c, idx) => (
            <li
              key={c.id}
              className={`hearth-preflight-row ${c.status} hearth-stagger-item`}
              style={staggerStyle(idx)}
            >
              <span className="hearth-preflight-indicator" aria-hidden="true">
                {c.status === "ok" ? (
                  <span className="hearth-preflight-check">
                    <Icon name="check" size={14} />
                  </span>
                ) : (
                  <span className="hearth-preflight-dot" />
                )}
              </span>
              <span className="hearth-preflight-title">{c.title}</span>
              <span className="hearth-preflight-detail tabular">{c.detail}</span>
              <span className="hearth-preflight-status tabular">{STATUS_LABEL[c.status]}</span>
            </li>
          ))}
        </ul>
        {syncRateLimited && (
          <div
            role="status"
            className="hearth-alert-banner amber hearth-gmail-banner"
            data-testid="preflight-rate-limited-banner"
          >
            {syncCheck?.retryAfterSecs && syncCheck.retryAfterSecs > 0
              ? `Rate limited, retrying in ${syncCheck.retryAfterSecs} s.`
              : "Rate limited, retrying shortly."}{" "}
            You can still open Hearth Mail — sync keeps retrying in the background.
          </div>
        )}
        {syncAuthDeadToken && (
          <div
            role="alert"
            className="hearth-alert-banner red hearth-gmail-banner"
            data-testid="preflight-auth-dead-token-banner"
          >
            <span>
              Sign-in expired for this account. Reconnect to resume syncing — your local mail is
              kept.
            </span>{" "}
            {primaryGmailAccount && (
              <button
                type="button"
                className="hearth-btn small primary"
                data-testid="preflight-reconnect-btn"
                disabled={gmailSigningIn}
                onClick={() =>
                  void gmail.connect(
                    hearthOAuthAvailable ? "hearth" : undefined,
                    primaryGmailAccount.id,
                  )
                }
              >
                {gmailSigningIn ? "Reconnecting…" : "Reconnect"}
              </button>
            )}
          </div>
        )}
        {syncTimedOut && (
          <div
            role="status"
            className="hearth-alert-banner hearth-gmail-banner"
            data-testid="preflight-timeout-banner"
          >
            Your mail server didn&apos;t answer just now. You can still open Hearth Mail — sync
            keeps retrying in the background.
          </div>
        )}
        {syncOtherFailure && (
          <div
            role="status"
            className="hearth-alert-banner hearth-gmail-banner"
            data-testid="preflight-sync-error-banner"
          >
            Could not reach your mail server just now. You can still open Hearth Mail — sync keeps
            retrying in the background.
          </div>
        )}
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
        {!running && !accountReady && (
          <button type="button" className="hearth-btn" disabled={busy} onClick={onFinish}>
            Open without mail
          </button>
        )}
        <button
          type="button"
          className="hearth-btn primary"
          disabled={!canOpenInbox}
          onClick={onFinish}
        >
          {busy ? "Saving…" : "Open Hearth Mail"}
        </button>
      </div>
    </section>
  );
}
