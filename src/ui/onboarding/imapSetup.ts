import {
  hearthApi,
  type ConnectImapAccountResult,
  type ImapAccountConfig,
  type ImapConnectionParams,
  type ImapConnectionTestResult,
  type ImapPreset,
  type ImapTestStep,
  type ImapTlsMode,
  type ReconnectImapAccountRequest,
  type ReconnectImapAccountResult,
  type SwitchAccountToAppPasswordRequest,
  type SwitchAccountToAppPasswordResult,
} from "../../contracts";
import { isTauriRuntime } from "./gmailSetup";
import { secretStoreName } from "../shared/platform";

export interface ImapAppPasswordStep {
  id: string;
  title: string;
  detail: string;
}

export interface ImapProviderPresetMeta {
  preset: ImapPreset;
  label: string;
  shortBadge: string;
  subtitle: string;
  isGoogle: boolean;
  /** True for "Other IMAP": skips the provider-specific app-password guide screen. */
  skipsAppPasswordGuide: boolean;
  imapHost: string;
  imapPort: number;
  imapTlsMode: ImapTlsMode;
  smtpHost: string;
  smtpPort: number;
  smtpTlsMode: ImapTlsMode;
  /** Optional alternate SMTP port/TLS note shown in the UI summary. */
  smtpAlternateNote?: string;
  appPasswordUrl?: string;
  appPasswordLinkLabel?: string;
  appPasswordSteps: readonly ImapAppPasswordStep[];
  /** Provider-specific eligibility note (Fastmail Basic, Yahoo availability, etc.). */
  eligibilityNote?: string;
}

/** Exact Google IMAP auth failure message required by Issue #98 AC 13. */
export const GOOGLE_IMAP_AUTH_FAILURE_MESSAGE =
  "Google didn't accept this app password. Common causes: the code was mistyped, 2-Step Verification is off, or your work or school admin blocks app passwords.";

/** Exact copyable Workspace admin note required by Issue #98 AC 13. */
export const WORKSPACE_ADMIN_NOTE =
  'Hi, I\'d like to use Hearth Mail with my work mail over IMAP. Could you check three things? (1) IMAP is on: Admin console → Apps → Google Workspace → Gmail → End User Access → POP and IMAP access → "Enable IMAP access", with "Allow any mail client". (2) 2-Step Verification is not enforced as "Only security key" for my account, since that disables app passwords. (3) My account can create app passwords.';

export const GOOGLE_APP_PASSWORDS_URL = "https://myaccount.google.com/apppasswords";

const GOOGLE_APP_PASSWORD_STEPS: readonly ImapAppPasswordStep[] = [
  {
    id: "2sv",
    title: "Turn on 2-Step Verification",
    detail: "Skip this step if 2-Step Verification is already enabled on your Google account.",
  },
  {
    id: "create",
    title: "Create an app password named Hearth Mail",
    detail: "Open Google's App Passwords page, enter Hearth Mail, and click Create.",
  },
  {
    id: "copy",
    title: "Copy the 16-letter code",
    detail: "Paste it on the next screen — spaces are removed automatically.",
  },
];

/** Ordered provider tiles matching Issue #98 AC 1 & AC 2. */
export const IMAP_PROVIDER_PRESETS: readonly ImapProviderPresetMeta[] = [
  {
    preset: "gmail",
    label: "Google",
    shortBadge: "G",
    subtitle: "Gmail & Google Workspace",
    isGoogle: true,
    skipsAppPasswordGuide: false,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTlsMode: "tls",
    smtpAlternateNote: "587 STARTTLS",
    appPasswordUrl: GOOGLE_APP_PASSWORDS_URL,
    appPasswordLinkLabel: "Open Google App Passwords",
    appPasswordSteps: GOOGLE_APP_PASSWORD_STEPS,
  },
  {
    preset: "google_workspace",
    label: "Google Workspace",
    shortBadge: "W",
    subtitle: "Work or school domain",
    isGoogle: true,
    skipsAppPasswordGuide: false,
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpTlsMode: "tls",
    smtpAlternateNote: "587 STARTTLS",
    appPasswordUrl: GOOGLE_APP_PASSWORDS_URL,
    appPasswordLinkLabel: "Open Google App Passwords",
    appPasswordSteps: GOOGLE_APP_PASSWORD_STEPS,
    eligibilityNote:
      "If your work or school admin blocks app passwords, Hearth will give you a ready-to-send admin note.",
  },
  {
    preset: "icloud",
    label: "iCloud",
    shortBadge: "iC",
    subtitle: "@icloud.com, @me.com",
    isGoogle: false,
    skipsAppPasswordGuide: false,
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpTlsMode: "starttls",
    appPasswordUrl: "https://account.apple.com",
    appPasswordLinkLabel: "Open Apple Account",
    appPasswordSteps: [
      {
        id: "security",
        title: "Open Sign-In and Security",
        detail: "Sign in at account.apple.com and choose Sign-In and Security.",
      },
      {
        id: "generate",
        title: "Create an App-Specific Password",
        detail: "Open App-Specific Passwords, click +, and name it Hearth Mail.",
      },
      {
        id: "copy",
        title: "Copy the generated password",
        detail: "Paste it on the next screen — spaces are stripped automatically.",
      },
    ],
  },
  {
    preset: "fastmail",
    label: "Fastmail",
    shortBadge: "FM",
    subtitle: "IMAP & SMTP app password",
    isGoogle: false,
    skipsAppPasswordGuide: false,
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpTlsMode: "tls",
    smtpAlternateNote: "587 STARTTLS",
    appPasswordUrl: "https://app.fastmail.com/settings/security/devicekeys",
    appPasswordLinkLabel: "Open Fastmail App Passwords",
    appPasswordSteps: [
      {
        id: "security",
        title: "Open Privacy & Security",
        detail: "Go to Fastmail Settings → Privacy & Security → Integrations.",
      },
      {
        id: "create",
        title: "Create a Mail app password",
        detail: "Click New app password, select Mail (IMAP/POP/SMTP), and name it Hearth Mail.",
      },
      {
        id: "copy",
        title: "Copy the generated password",
        detail: "Paste it on the next screen — it is stored only in macOS Keychain.",
      },
    ],
    eligibilityNote:
      "Fastmail Basic plans do not include IMAP access. A Fastmail plan with third-party email client access is required.",
  },
  {
    preset: "yahoo",
    label: "Yahoo",
    shortBadge: "Y!",
    subtitle: "@yahoo.com",
    isGoogle: false,
    skipsAppPasswordGuide: false,
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpTlsMode: "tls",
    smtpAlternateNote: "or 587 TLS",
    appPasswordUrl: "https://login.yahoo.com/account/security",
    appPasswordLinkLabel: "Open Yahoo Account Security",
    appPasswordSteps: [
      {
        id: "security",
        title: "Open Account Security",
        detail: "Sign in to Yahoo Account Security and scroll to Other ways to sign in.",
      },
      {
        id: "generate",
        title: "Generate an app password",
        detail: "Select Generate app password, name it Hearth Mail, and click Generate.",
      },
      {
        id: "copy",
        title: "Copy the 16-letter code",
        detail: "Paste it on the next screen — spaces are stripped automatically.",
      },
    ],
    eligibilityNote:
      "Yahoo notes that app passwords aren't available on all accounts. If the option does not appear, Yahoo does not currently support app-password IMAP on that account.",
  },
  {
    preset: "other",
    label: "Other IMAP",
    shortBadge: "@",
    subtitle: "Any TLS IMAP & SMTP server",
    isGoogle: false,
    skipsAppPasswordGuide: true,
    imapHost: "",
    imapPort: 993,
    imapTlsMode: "tls",
    smtpHost: "",
    smtpPort: 465,
    smtpTlsMode: "tls",
    appPasswordSteps: [],
  },
];

/**
 * Provider tiles shown in onboarding and Settings → Accounts & Connections.
 * Gmail and Google Workspace share the exact same OAuth flow and IMAP/SMTP
 * servers, so they are combined into a single Google tile. `google_workspace`
 * remains in `IMAP_PROVIDER_PRESETS` for backwards compatibility with existing
 * accounts and preset lookups.
 */
export const PROVIDER_PICKER_PRESETS: readonly ImapProviderPresetMeta[] =
  IMAP_PROVIDER_PRESETS.filter((item) => item.preset !== "google_workspace");

export const IMAP_TLS_OPTIONS: ReadonlyArray<{ value: ImapTlsMode; label: string }> = [
  { value: "tls", label: "TLS (implicit)" },
  { value: "starttls", label: "STARTTLS" },
];

export function getImapPresetMeta(preset: ImapPreset): ImapProviderPresetMeta {
  const base =
    IMAP_PROVIDER_PRESETS.find((item) => item.preset === preset) ??
    IMAP_PROVIDER_PRESETS[IMAP_PROVIDER_PRESETS.length - 1];
  const storeName = secretStoreName();
  if (storeName === "macOS Keychain") {
    return base;
  }
  return {
    ...base,
    appPasswordSteps: base.appPasswordSteps.map((step) => ({
      ...step,
      detail: step.detail.replace(/macOS Keychain/g, storeName),
    })),
  };
}

export function isGooglePreset(preset: ImapPreset | null | undefined): boolean {
  return preset === "gmail" || preset === "google_workspace";
}

export function formatImapPresetLabel(preset: ImapPreset | null | undefined): string {
  if (!preset) return "IMAP";
  return getImapPresetMeta(preset).label;
}

export function formatTlsModeLabel(mode: ImapTlsMode): string {
  return mode === "starttls" ? "STARTTLS" : "TLS";
}

/** Strips all whitespace from pasted app passwords (e.g. "abcd efgh ijkl mnop"). */
export function normalizeAppPassword(raw: string): string {
  return raw.replace(/\s+/g, "");
}

export interface ImapFormValues {
  preset: ImapPreset;
  email: string;
  appPassword: string;
  imapHost: string;
  imapPort: string;
  imapTlsMode: ImapTlsMode;
  smtpHost: string;
  smtpPort: string;
  smtpTlsMode: ImapTlsMode;
}

export function initialImapFormValues(preset: ImapPreset, email = ""): ImapFormValues {
  const meta = getImapPresetMeta(preset);
  return {
    preset,
    email,
    appPassword: "",
    imapHost: meta.imapHost,
    imapPort: String(meta.imapPort),
    imapTlsMode: meta.imapTlsMode,
    smtpHost: meta.smtpHost,
    smtpPort: String(meta.smtpPort),
    smtpTlsMode: meta.smtpTlsMode,
  };
}

export function buildImapConnectionParams(values: ImapFormValues): ImapConnectionParams {
  const meta = getImapPresetMeta(values.preset);
  const email = values.email.trim();
  const app_password = normalizeAppPassword(values.appPassword);

  if (values.preset !== "other") {
    return {
      preset: values.preset,
      email,
      username: email,
      app_password,
      imap_host: meta.imapHost,
      imap_port: meta.imapPort,
      imap_tls_mode: meta.imapTlsMode,
      smtp_host: meta.smtpHost,
      smtp_port: meta.smtpPort,
      smtp_tls_mode: meta.smtpTlsMode,
    };
  }

  const parsedImapPort = Number.parseInt(values.imapPort.trim(), 10);
  const parsedSmtpPort = Number.parseInt(values.smtpPort.trim(), 10);
  return {
    preset: "other",
    email,
    username: email,
    app_password,
    imap_host: values.imapHost.trim(),
    imap_port: Number.isFinite(parsedImapPort) ? parsedImapPort : 993,
    imap_tls_mode: values.imapTlsMode,
    smtp_host: values.smtpHost.trim(),
    smtp_port: Number.isFinite(parsedSmtpPort) ? parsedSmtpPort : 465,
    smtp_tls_mode: values.smtpTlsMode,
  };
}

export function validateImapFormValues(values: ImapFormValues): string | null {
  const email = values.email.trim();
  if (!email || !email.includes("@") || email.startsWith("@") || email.endsWith("@")) {
    return "Enter your full email address.";
  }
  const password = normalizeAppPassword(values.appPassword);
  if (!password) {
    return "Enter your app password.";
  }
  if (values.preset === "other") {
    if (!values.imapHost.trim()) return "Enter an IMAP server host.";
    const imapPort = Number.parseInt(values.imapPort.trim(), 10);
    if (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535) {
      return "Enter a valid IMAP port (1–65535).";
    }
    if (values.imapTlsMode !== "tls" && values.imapTlsMode !== "starttls") {
      return "IMAP requires TLS or STARTTLS (plaintext is not allowed).";
    }
    if (!values.smtpHost.trim()) return "Enter an SMTP server host.";
    const smtpPort = Number.parseInt(values.smtpPort.trim(), 10);
    if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
      return "Enter a valid SMTP port (1–65535).";
    }
    if (values.smtpTlsMode !== "tls" && values.smtpTlsMode !== "starttls") {
      return "SMTP requires TLS or STARTTLS (plaintext is not allowed).";
    }
  }
  return null;
}

export const IMAP_TEST_STEP_LABELS: Record<ImapTestStep, string> = {
  imap_connect: "Connect to IMAP (TLS)",
  imap_auth: "IMAP login",
  imap_folders: "List mailbox folders",
  smtp_connect: "Connect to SMTP (TLS)",
  smtp_auth: "SMTP login (no mail sent)",
};

export function formatImapTestStepLabel(step: ImapTestStep): string {
  return IMAP_TEST_STEP_LABELS[step];
}

export function isGoogleAuthFailureResult(
  preset: ImapPreset | null | undefined,
  result: ImapConnectionTestResult | null | undefined,
): boolean {
  if (!result || result.ok) return false;
  if (result.is_google_auth_failure) return true;
  return Boolean(isGooglePreset(preset) && result.is_auth_failure);
}

/** Swappable backend interface for IMAP setup, tests, and browser demo preview. */
export interface ImapSetupApi {
  testConnection: (req: ImapConnectionParams) => Promise<ImapConnectionTestResult>;
  connectAccount: (req: ImapConnectionParams) => Promise<ConnectImapAccountResult>;
  reconnectAccount: (
    req: ReconnectImapAccountRequest,
  ) => Promise<ReconnectImapAccountResult>;
  switchToAppPassword: (
    req: SwitchAccountToAppPasswordRequest,
  ) => Promise<SwitchAccountToAppPasswordResult>;
  listConfigs: () => Promise<ImapAccountConfig[]>;
  openUrl: (url: string) => Promise<void>;
}

export const tauriImapSetupApi: ImapSetupApi = {
  testConnection: (req) => hearthApi.testImapConnection(req),
  connectAccount: (req) => hearthApi.connectImapAccount(req),
  reconnectAccount: (req) => hearthApi.reconnectImapAccount(req),
  switchToAppPassword: (req) => hearthApi.switchAccountToAppPassword(req),
  listConfigs: () => hearthApi.listImapAccountConfigs(),
  openUrl: (url) => hearthApi.openExternalUrl(url),
};

const desktopOnlyImap = () =>
  Promise.reject(
    new Error("IMAP account connections are available in the Hearth Mail desktop app."),
  );

export const browserImapSetupApi: ImapSetupApi = {
  testConnection: async (req) => {
    const meta = getImapPresetMeta(req.preset);
    const imapHost = req.imap_host?.trim() || meta.imapHost || "imap.example.test";
    const imapPort = req.imap_port ?? meta.imapPort;
    const imapTls = req.imap_tls_mode ?? meta.imapTlsMode;
    const smtpHost = req.smtp_host?.trim() || meta.smtpHost || "smtp.example.test";
    const smtpPort = req.smtp_port ?? meta.smtpPort;
    const smtpTls = req.smtp_tls_mode ?? meta.smtpTlsMode;
    const normalized = normalizeAppPassword(req.app_password);
    if (!normalized) {
      return {
        ok: false,
        steps: [
          { step: "imap_connect", ok: true, latency_ms: 14, error: null },
          { step: "imap_auth", ok: false, latency_ms: 18, error: "Invalid credentials" },
        ],
        failed_step: "imap_auth",
        error: "Invalid credentials",
        is_google_auth_failure: isGooglePreset(req.preset),
        is_auth_failure: true,
        supports_idle: true,
        is_gmail_ext: isGooglePreset(req.preset),
        resolved_imap_host: imapHost,
        resolved_imap_port: imapPort,
        resolved_imap_tls_mode: imapTls,
        resolved_smtp_host: smtpHost,
        resolved_smtp_port: smtpPort,
        resolved_smtp_tls_mode: smtpTls,
        folders: null,
      };
    }
    return {
      ok: true,
      steps: [
        { step: "imap_connect", ok: true, latency_ms: 18, error: null },
        { step: "imap_auth", ok: true, latency_ms: 34, error: null },
        { step: "imap_folders", ok: true, latency_ms: 21, error: null },
        { step: "smtp_connect", ok: true, latency_ms: 19, error: null },
        { step: "smtp_auth", ok: true, latency_ms: 26, error: null },
      ],
      failed_step: null,
      error: null,
      is_google_auth_failure: false,
      is_auth_failure: false,
      supports_idle: true,
      is_gmail_ext: isGooglePreset(req.preset),
      resolved_imap_host: imapHost,
      resolved_imap_port: imapPort,
      resolved_imap_tls_mode: imapTls,
      resolved_smtp_host: smtpHost,
      resolved_smtp_port: smtpPort,
      resolved_smtp_tls_mode: smtpTls,
      folders: {
        inbox: "INBOX",
        sent: isGooglePreset(req.preset) ? "[Gmail]/Sent Mail" : "Sent",
        trash: isGooglePreset(req.preset) ? "[Gmail]/Trash" : "Trash",
        junk: isGooglePreset(req.preset) ? "[Gmail]/Spam" : "Junk",
        all_mail: isGooglePreset(req.preset) ? "[Gmail]/All Mail" : null,
        drafts: isGooglePreset(req.preset) ? "[Gmail]/Drafts" : "Drafts",
        folder_count: 6,
      },
    };
  },
  connectAccount: desktopOnlyImap,
  reconnectAccount: desktopOnlyImap,
  switchToAppPassword: desktopOnlyImap,
  listConfigs: async () => [],
  openUrl: async (url) => {
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  },
};

export function defaultImapSetupApi(): ImapSetupApi {
  return isTauriRuntime() ? tauriImapSetupApi : browserImapSetupApi;
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
