// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  AccountHealth,
  AppConfig,
  ConnectImapAccountResult,
  ConnectionsHealth,
  ImapAccountConfig,
  ImapConnectionParams,
  ImapConnectionTestResult,
} from "../../../contracts";
import { AccountsConnectionsSettings, DEFAULT_APP_CONFIG } from "../../settings";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  GOOGLE_APP_PASSWORDS_URL,
  GOOGLE_IMAP_AUTH_FAILURE_MESSAGE,
  IMAP_PROVIDER_PRESETS,
  WORKSPACE_ADMIN_NOTE,
  browserGmailSetupApi,
  buildImapConnectionParams,
  getImapPresetMeta,
  initialImapFormValues,
  normalizeAppPassword,
  summarizeHealth,
  tokenLabel,
  tokenTone,
  type ConnectionsApi,
  type ImapSetupApi,
  type PreflightApi,
  type SecretApi,
} from "../index";

const NOW = "2026-12-15T12:00:00Z";

function setInputValue(input: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function okTestResult(params: ImapConnectionParams): ImapConnectionTestResult {
  const meta = getImapPresetMeta(params.preset);
  return {
    ok: true,
    steps: [
      { step: "imap_connect", ok: true, latency_ms: 15, error: null },
      { step: "imap_auth", ok: true, latency_ms: 28, error: null },
      { step: "imap_folders", ok: true, latency_ms: 19, error: null },
      { step: "smtp_connect", ok: true, latency_ms: 16, error: null },
      { step: "smtp_auth", ok: true, latency_ms: 22, error: null },
    ],
    failed_step: null,
    error: null,
    is_google_auth_failure: false,
    is_auth_failure: false,
    supports_idle: true,
    is_gmail_ext: meta.isGoogle,
    resolved_imap_host: params.imap_host ?? meta.imapHost,
    resolved_imap_port: params.imap_port ?? meta.imapPort,
    resolved_imap_tls_mode: params.imap_tls_mode ?? meta.imapTlsMode,
    resolved_smtp_host: params.smtp_host ?? meta.smtpHost,
    resolved_smtp_port: params.smtp_port ?? meta.smtpPort,
    resolved_smtp_tls_mode: params.smtp_tls_mode ?? meta.smtpTlsMode,
    folders: {
      inbox: "INBOX",
      sent: meta.isGoogle ? "[Gmail]/Sent Mail" : "Sent",
      trash: meta.isGoogle ? "[Gmail]/Trash" : "Trash",
      junk: meta.isGoogle ? "[Gmail]/Spam" : "Junk",
      all_mail: meta.isGoogle ? "[Gmail]/All Mail" : null,
      drafts: meta.isGoogle ? "[Gmail]/Drafts" : "Drafts",
      folder_count: 6,
    },
  };
}

function makeImapConfig(accountId: string, params: ImapConnectionParams): ImapAccountConfig {
  const meta = getImapPresetMeta(params.preset);
  return {
    account_id: accountId,
    preset: params.preset,
    imap_host: params.imap_host ?? meta.imapHost,
    imap_port: params.imap_port ?? meta.imapPort,
    imap_tls_mode: params.imap_tls_mode ?? meta.imapTlsMode,
    smtp_host: params.smtp_host ?? meta.smtpHost,
    smtp_port: params.smtp_port ?? meta.smtpPort,
    smtp_tls_mode: params.smtp_tls_mode ?? meta.smtpTlsMode,
    username: params.email,
    reconnect_required: false,
    reconnect_reason: null,
    failed_auth_timestamps: [],
    updated_at: NOW,
  };
}

function makeImapApi(overrides: Partial<ImapSetupApi> = {}): ImapSetupApi {
  return {
    testConnection: vi.fn(async (req) => okTestResult(req)),
    connectAccount: vi.fn(async (req): Promise<ConnectImapAccountResult> => {
      const account: Account = {
        id: "acc-imap-1",
        provider: "imap",
        email: req.email,
        display_name: req.email,
        created_at: NOW,
        updated_at: NOW,
      };
      return {
        account,
        imap_config: makeImapConfig(account.id, req),
        test_result: okTestResult(req),
      };
    }),
    reconnectAccount: vi.fn(async (req) => {
      const account: Account = {
        id: req.account_id,
        provider: "imap",
        email: "alex@synthetic.example",
        display_name: "Alex",
        created_at: NOW,
        updated_at: NOW,
      };
      const params: ImapConnectionParams = {
        preset: "gmail",
        email: account.email,
        app_password: req.app_password,
      };
      return {
        ok: true,
        account,
        imap_config: makeImapConfig(account.id, params),
        test_result: okTestResult(params),
      };
    }),
    switchToAppPassword: vi.fn(async (req) => {
      const account: Account = {
        id: req.account_id,
        provider: "imap",
        email: "alex@synthetic.example",
        display_name: "Alex",
        created_at: NOW,
        updated_at: NOW,
      };
      const params: ImapConnectionParams = {
        preset: req.preset ?? "gmail",
        email: account.email,
        app_password: req.app_password,
      };
      return {
        ok: true,
        account,
        imap_config: makeImapConfig(account.id, params),
        test_result: okTestResult(params),
      };
    }),
    listConfigs: vi.fn(async () => []),
    openUrl: vi.fn(async () => {}),
    ...overrides,
  };
}

const preflightApi: PreflightApi = {
  listAccounts: async () => [],
  triggerSync: async () => ({ threads_upserted: 0 }),
  checkAccountConnection: async () => ({ email: "alex@synthetic.example", latency_ms: 20 }),
  checkClassifierHealth: async () => ({ status: "healthy", latency_ms: 15 }),
  hasProviderSecret: async () => false,
};

const secretApi: SecretApi = {
  hasProviderSecret: async () => false,
  setProviderSecret: async () => {},
};

const saveEcho = async (cfg: AppConfig) => cfg;

describe("AC 2: IMAP provider preset table & app password sanitization", () => {
  it("matches the exact hosts, ports, and TLS modes for all presets from Issue #98", () => {
    expect(IMAP_PROVIDER_PRESETS.map((p) => p.preset)).toEqual([
      "gmail",
      "google_workspace",
      "icloud",
      "fastmail",
      "yahoo",
      "other",
    ]);

    const gmail = buildImapConnectionParams({
      ...initialImapFormValues("gmail", "alex@synthetic.example"),
      appPassword: "abcd efgh ijkl mnop",
    });
    expect(gmail).toMatchObject({
      preset: "gmail",
      imap_host: "imap.gmail.com",
      imap_port: 993,
      imap_tls_mode: "tls",
      smtp_host: "smtp.gmail.com",
      smtp_port: 465,
      smtp_tls_mode: "tls",
      app_password: "abcdefghijklmnop",
    });

    const workspace = buildImapConnectionParams({
      ...initialImapFormValues("google_workspace", "alex@northstar.example"),
      appPassword: "qrst uvwx yzab cdef",
    });
    expect(workspace).toMatchObject({
      preset: "google_workspace",
      imap_host: "imap.gmail.com",
      imap_port: 993,
      imap_tls_mode: "tls",
      smtp_host: "smtp.gmail.com",
      smtp_port: 465,
      smtp_tls_mode: "tls",
      app_password: "qrstuvwxyzabcdef",
    });

    const icloud = buildImapConnectionParams({
      ...initialImapFormValues("icloud", "alex@icloud.example"),
      appPassword: "aaaa-bbbb-cccc-dddd",
    });
    expect(icloud).toMatchObject({
      preset: "icloud",
      imap_host: "imap.mail.me.com",
      imap_port: 993,
      imap_tls_mode: "tls",
      smtp_host: "smtp.mail.me.com",
      smtp_port: 587,
      smtp_tls_mode: "starttls",
    });

    const fastmail = buildImapConnectionParams({
      ...initialImapFormValues("fastmail", "alex@fastmail.example"),
      appPassword: "fm-secret-code",
    });
    expect(fastmail).toMatchObject({
      preset: "fastmail",
      imap_host: "imap.fastmail.com",
      imap_port: 993,
      imap_tls_mode: "tls",
      smtp_host: "smtp.fastmail.com",
      smtp_port: 465,
      smtp_tls_mode: "tls",
    });

    const yahoo = buildImapConnectionParams({
      ...initialImapFormValues("yahoo", "alex@yahoo.example"),
      appPassword: "yh-secret-code",
    });
    expect(yahoo).toMatchObject({
      preset: "yahoo",
      imap_host: "imap.mail.yahoo.com",
      imap_port: 993,
      imap_tls_mode: "tls",
      smtp_host: "smtp.mail.yahoo.com",
      smtp_port: 465,
      smtp_tls_mode: "tls",
    });
  });

  it("strips all spaces and whitespace from pasted app passwords", () => {
    expect(normalizeAppPassword(" abcd efgh\tijkl\nmnop ")).toBe("abcdefghijklmnop");
  });

  it("includes Fastmail Basic plan note and Yahoo eligibility note", () => {
    expect(getImapPresetMeta("fastmail").eligibilityNote).toContain("Basic");
    expect(getImapPresetMeta("yahoo").eligibilityNote).toContain("not");
    expect(getImapPresetMeta("gmail").appPasswordUrl).toBe(GOOGLE_APP_PASSWORDS_URL);
    expect(getImapPresetMeta("icloud").appPasswordUrl).toBe("https://account.apple.com");
  });
});

describe("AC 1, AC 3, AC 5, AC 13: No-setup onboarding wizard interactive flows", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function mountWizard(imapApi: ImapSetupApi) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    const onAccountConnected = vi.fn();
    act(() => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[]}
          onSaveConfig={saveEcho}
          onFinish={() => {}}
          onExploreDemo={() => {}}
          onAccountConnected={onAccountConnected}
          gmailSetupApi={browserGmailSetupApi}
          imapSetupApi={imapApi}
          preflightApi={preflightApi}
          secretApi={secretApi}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        />,
      );
    });
    return { onAccountConnected };
  }

  it("AC 1 & AC 3: fresh install shows provider tiles first (0 Cloud Console steps), connects Gmail in <=4 mail steps, and preserves local-by-default AI", async () => {
    const imapApi = makeImapApi();
    const { onAccountConnected } = mountWizard(imapApi);

    // AC 1: Provider tiles shown first, no Cloud Console step on default path, room left for future Sign in with Google
    expect(document.querySelector("h1")?.textContent).toContain("Connect your mail");
    expect(document.querySelector('[data-provider-picker-slot="primary-auth"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("Google Cloud checklist");
    expect(document.body.textContent).not.toContain("Use Google sign-in (Advanced)");

    const tiles = [...document.querySelectorAll<HTMLButtonElement>("[data-provider-preset]")];
    expect(tiles.map((t) => t.dataset.providerPreset)).toEqual([
      "gmail",
      "icloud",
      "fastmail",
      "yahoo",
      "other",
    ]);

    // Mail Step 1: Pick Gmail
    await act(async () => {
      tiles[0].click();
    });
    expect(document.querySelector("h1")?.textContent).toContain("Get an app password for Google");
    expect(document.body.textContent).toContain("Turn on 2-Step Verification");
    expect(document.body.textContent).toContain("Create an app password named Hearth Mail");
    expect(document.body.textContent).toContain("Copy the 16-letter code");

    // Clicking Open Google App Passwords opens Google's URL via allow-listed openUrl
    const openGoogleBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Open Google App Passwords"),
    )!;
    await act(async () => {
      openGoogleBtn.click();
    });
    expect(imapApi.openUrl).toHaveBeenCalledWith(GOOGLE_APP_PASSWORDS_URL);

    // Mail Step 2: Proceed to Sign in
    const havePasswordBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("I have my app password"),
    )!;
    await act(async () => {
      havePasswordBtn.click();
    });
    expect(document.querySelector("h1")?.textContent).toContain("Sign in to Google");
    expect(document.querySelector('[data-testid="imap-preset-servers"]')?.textContent).toContain(
      "imap.gmail.com:993 TLS",
    );
    expect(document.querySelector('[data-testid="imap-preset-servers"]')?.textContent).toContain(
      "smtp.gmail.com:465 TLS",
    );

    const emailInput = document.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!;
    const pwInput = document.querySelector<HTMLInputElement>('input[aria-label="App password"]')!;
    expect(pwInput.type).toBe("password");
    expect(pwInput.autocomplete).toBe("off");

    // Mail Step 3: Enter email + pasted spaced app password, test & connect -> advances straight to Classifier!
    await act(async () => {
      setInputValue(emailInput, "alex@synthetic.example");
      setInputValue(pwInput, "abcd efgh ijkl mnop");
    });
    expect(pwInput.value).toBe("abcdefghijklmnop");

    const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submitBtn.click();
    });

    expect(imapApi.testConnection).toHaveBeenCalledTimes(1);
    expect(imapApi.connectAccount).toHaveBeenCalledTimes(1);
    expect(imapApi.connectAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: "gmail",
        email: "alex@synthetic.example",
        app_password: "abcdefghijklmnop",
        imap_host: "imap.gmail.com",
        imap_port: 993,
        imap_tls_mode: "tls",
        smtp_host: "smtp.gmail.com",
        smtp_port: 465,
        smtp_tls_mode: "tls",
      }),
    );
    expect(onAccountConnected).toHaveBeenCalledTimes(1);

    // Stays on the Mail step picker showing the connected mailbox so users can add additional accounts
    expect(document.querySelector("h1")?.textContent).toContain("Connect your mail");
    expect(document.body.textContent).toContain("Connected mailbox");
    const continueBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Continue to Sorter"),
    )!;
    expect(continueBtn).toBeDefined();
    await act(async () => {
      continueBtn.click();
    });

    // Classifier step reached after clicking Continue with AI sorting off by default
    expect(document.querySelector("h1")?.textContent).toContain("Choose your AI Sorter");
    const offRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("No AI sorting"),
    )!;
    expect(offRadio.getAttribute("aria-checked")).toBe("true");
    const cloudRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("TypeSafe Jev Cloud"),
    )!;
    expect(cloudRadio.getAttribute("aria-checked")).toBe("false");
  });

  it("AC 5: wrong password shows inline error and saves nothing (connectAccount never called)", async () => {
    const imapApi = makeImapApi({
      testConnection: vi.fn(async (req): Promise<ImapConnectionTestResult> => ({
        ok: false,
        steps: [
          { step: "imap_connect", ok: true, latency_ms: 12, error: null },
          { step: "imap_auth", ok: false, latency_ms: 25, error: "Authentication failed" },
        ],
        failed_step: "imap_auth",
        error: "Authentication failed",
        is_google_auth_failure: false,
        is_auth_failure: true,
        supports_idle: false,
        is_gmail_ext: false,
        resolved_imap_host: req.imap_host ?? "imap.fastmail.com",
        resolved_imap_port: 993,
        resolved_imap_tls_mode: "tls",
        resolved_smtp_host: req.smtp_host ?? "smtp.fastmail.com",
        resolved_smtp_port: 465,
        resolved_smtp_tls_mode: "tls",
        folders: null,
      })),
    });
    mountWizard(imapApi);

    // Pick Fastmail -> check Basic plan note -> sign in -> wrong password
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="fastmail"]')!.click();
    });
    expect(document.body.textContent).toContain("Fastmail Basic plans do not include IMAP");

    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("I have my app password"))!
        .click();
    });

    await act(async () => {
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!,
        "alex@fastmail.example",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="App password"]')!,
        "wrong-pass",
      );
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(imapApi.testConnection).toHaveBeenCalledTimes(1);
    expect(imapApi.connectAccount).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="imap-test-error"]')?.textContent).toContain(
      "IMAP login failed",
    );
    expect(document.querySelector('[data-testid="imap-connection-test-steps"]')).not.toBeNull();
  });

  it("AC 13: Google Workspace IMAP auth failure shows exact explanation, copies admin note, and opens Advanced OAuth with Internal client guidance", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const imapApi = makeImapApi({
      testConnection: vi.fn(async (): Promise<ImapConnectionTestResult> => ({
        ok: false,
        steps: [
          { step: "imap_connect", ok: true, latency_ms: 14, error: null },
          { step: "imap_auth", ok: false, latency_ms: 33, error: "AUTHENTICATIONFAILED" },
        ],
        failed_step: "imap_auth",
        error: "AUTHENTICATIONFAILED",
        is_google_auth_failure: true,
        is_auth_failure: true,
        supports_idle: false,
        is_gmail_ext: true,
        resolved_imap_host: "imap.gmail.com",
        resolved_imap_port: 993,
        resolved_imap_tls_mode: "tls",
        resolved_smtp_host: "smtp.gmail.com",
        resolved_smtp_port: 465,
        resolved_smtp_tls_mode: "tls",
        folders: null,
      })),
    });
    mountWizard(imapApi);

    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!
        .click();
    });
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("I have my app password"))!
        .click();
    });
    await act(async () => {
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!,
        "alex@northstar.example",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="App password"]')!,
        "abcd efgh ijkl mnop",
      );
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(imapApi.connectAccount).not.toHaveBeenCalled();

    const fallback = document.querySelector('[data-testid="google-imap-auth-fallback"]');
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain(GOOGLE_IMAP_AUTH_FAILURE_MESSAGE);

    // 1. Ask your admin copies the exact admin note to clipboard
    const askAdminBtn = [...fallback!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Ask your admin"),
    )!;
    await act(async () => {
      askAdminBtn.click();
    });
    expect(writeText).toHaveBeenCalledWith(WORKSPACE_ADMIN_NOTE);
    expect(document.body.textContent).toContain("Admin note copied to clipboard.");
    expect(document.querySelector('[data-testid="workspace-admin-note-box"]')?.textContent).toContain(
      WORKSPACE_ADMIN_NOTE,
    );

    // 2. No BYO/Advanced Google OAuth button is offered
    const advancedBtn = [...fallback!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Use Google sign-in (Advanced)"),
    );
    expect(advancedBtn).toBeUndefined();
  });

  it("Other IMAP skips Step 2 and enforces TLS/STARTTLS only (no plaintext option)", async () => {
    const imapApi = makeImapApi();
    mountWizard(imapApi);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="other"]')!.click();
    });

    // Skips Step 2 straight to Sign in with custom host/port/TLS fields
    expect(document.querySelector("h1")?.textContent).toContain("Sign in to Other IMAP");
    const imapTlsSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="IMAP TLS mode"]',
    )!;
    const smtpTlsSelect = document.querySelector<HTMLSelectElement>(
      'select[aria-label="SMTP TLS mode"]',
    )!;
    expect([...imapTlsSelect.options].map((o) => o.value)).toEqual(["tls", "starttls"]);
    expect([...smtpTlsSelect.options].map((o) => o.value)).toEqual(["tls", "starttls"]);

    await act(async () => {
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!,
        "alex@custom-mail.example",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="App password"]')!,
        "custom-app-pass",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="IMAP host"]')!,
        "imap.custom-mail.example",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="IMAP port"]')!,
        "993",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="SMTP host"]')!,
        "smtp.custom-mail.example",
      );
      setInputValue(
        document.querySelector<HTMLInputElement>('input[aria-label="SMTP port"]')!,
        "587",
      );
      setInputValue(smtpTlsSelect, "starttls");
    });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(imapApi.connectAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: "other",
        imap_host: "imap.custom-mail.example",
        imap_port: 993,
        imap_tls_mode: "tls",
        smtp_host: "smtp.custom-mail.example",
        smtp_port: 587,
        smtp_tls_mode: "starttls",
      }),
    );
  });
});

describe("AC 11 & Settings: IMAP accounts, Reconnect UI, Switch to app password, Add IMAP account", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const oauthAccount: Account = {
    id: "acc-oauth-1",
    provider: "gmail",
    email: "oauth-user@synthetic.example",
    display_name: "OAuth User",
    created_at: NOW,
    updated_at: NOW,
  };

  const imapAccount: Account = {
    id: "acc-imap-revoked",
    provider: "imap",
    email: "imap-user@synthetic.example",
    display_name: "IMAP User",
    created_at: NOW,
    updated_at: NOW,
  };

  function makeHealth(accountsHealth: AccountHealth[]): ConnectionsHealth {
    return {
      accounts: accountsHealth,
      gmail_client: EMPTY_GMAIL_CLIENT_STATUS,
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: NOW,
    };
  }

  it("summarizes IMAP-only accounts without marking unconfigured OAuth client as an error", () => {
    expect(tokenLabel("reconnect_required")).toBe("Reconnect required");
    expect(tokenTone("reconnect_required")).toBe("error");

    const chips = summarizeHealth(
      makeHealth([
        {
          account_id: "acc-imap-1",
          email: "imap@synthetic.example",
          provider: "imap",
          token: "valid",
          sync: "recent",
          last_sync_at: NOW,
          address_unknown: false,
          needs_attention: false,
          detail: "Connected and syncing.",
          imap_preset: "icloud",
          imap_host: "imap.mail.me.com",
          smtp_host: "smtp.mail.me.com",
          reconnect_required: false,
          reconnect_reason: null,
        },
      ]),
    );
    expect(chips[0]).toMatchObject({ id: "mail", value: "1 account OK", tone: "ok" });
    expect(chips[1]).toMatchObject({ id: "client", value: "Not included in this build", tone: "neutral" });
  });

  it("AC 11: shows Reconnect banner/button for revoked IMAP app password and submits reconnectImapAccount", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const imapApi = makeImapApi();
    const onAccountsChanged = vi.fn();
    const health = makeHealth([
      {
        account_id: imapAccount.id,
        email: imapAccount.email,
        provider: "imap",
        token: "reconnect_required",
        sync: "stale",
        last_sync_at: NOW,
        address_unknown: false,
        needs_attention: true,
        detail: "App password revoked — reconnect required.",
        imap_preset: "gmail",
        imap_host: "imap.gmail.com",
        smtp_host: "smtp.gmail.com",
        reconnect_required: true,
        reconnect_reason: "App password was revoked by provider.",
      },
    ]);

    const connectionsApi: ConnectionsApi = {
      getHealth: vi.fn(async () => health),
      removeAccount: vi.fn(async () => {}),
      checkClassifier: vi.fn(async (id: string) => ({
        provider_id: id,
        status: "healthy" as const,
        checked_at: NOW,
      })),
    };

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[imapAccount]}
          gmailSetupApi={browserGmailSetupApi}
          imapSetupApi={imapApi}
          connectionsApi={connectionsApi}
          initialHealth={health}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
          onAccountsChanged={onAccountsChanged}
        />,
      );
    });

    expect(document.body.textContent).toContain("imap-user@synthetic.example");
    expect(document.body.textContent).toContain("Google (IMAP)");
    expect(document.body.textContent).toContain("Reconnect required");
    expect(document.body.textContent).toContain("App password was revoked by provider.");

    // Open inline Reconnect form
    const reconnectBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Reconnect",
    )!;
    await act(async () => {
      reconnectBtn.click();
    });

    const form = document.querySelector(`[data-testid="reconnect-imap-form-${imapAccount.id}"]`)!;
    expect(form).not.toBeNull();
    const pwInput = form.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(pwInput.autocomplete).toBe("off");

    await act(async () => {
      setInputValue(pwInput, "newa ppwd 1234 5678");
    });
    expect(pwInput.value).toBe("newappwd12345678");

    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => {
      submit.click();
    });

    expect(imapApi.reconnectAccount).toHaveBeenCalledWith({
      account_id: imapAccount.id,
      app_password: "newappwd12345678",
    });
    expect(onAccountsChanged).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(`Reconnected ${imapAccount.email}`);
  });

  it("offers Switch to app password for existing Gmail OAuth accounts and calls switchAccountToAppPassword", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const imapApi = makeImapApi();
    const onAccountsChanged = vi.fn();
    const health = makeHealth([
      {
        account_id: oauthAccount.id,
        email: oauthAccount.email,
        provider: "gmail",
        token: "valid",
        sync: "recent",
        last_sync_at: NOW,
        address_unknown: false,
        needs_attention: false,
        detail: "Connected and syncing.",
        imap_preset: null,
        imap_host: null,
        smtp_host: null,
        reconnect_required: false,
        reconnect_reason: null,
      },
    ]);

    const connectionsApi: ConnectionsApi = {
      getHealth: vi.fn(async () => health),
      removeAccount: vi.fn(async () => {}),
      checkClassifier: vi.fn(async (id: string) => ({
        provider_id: id,
        status: "healthy" as const,
        checked_at: NOW,
      })),
    };

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[oauthAccount]}
          gmailSetupApi={browserGmailSetupApi}
          imapSetupApi={imapApi}
          connectionsApi={connectionsApi}
          initialHealth={health}
          initialClientStatus={{ hearth_oauth_available: true }}
          onAccountsChanged={onAccountsChanged}
        />,
      );
    });

    const switchBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Switch to app password",
    )!;
    expect(switchBtn).toBeTruthy();

    await act(async () => {
      switchBtn.click();
    });

    const form = document.querySelector(
      `[data-testid="switch-app-password-form-${oauthAccount.id}"]`,
    )!;
    expect(form).not.toBeNull();
    expect(form.textContent).toContain("X-GM-THRID");

    const pwInput = form.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      setInputValue(pwInput, "xxxx yyyy zzzz wwww");
    });

    await act(async () => {
      form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(imapApi.switchToAppPassword).toHaveBeenCalledWith({
      account_id: oauthAccount.id,
      app_password: "xxxxyyyyzzzzwwww",
      preset: "gmail",
    });
    expect(onAccountsChanged).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("threads remain intact");
  });

  it("allows adding a new IMAP account directly from Settings", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const imapApi = makeImapApi();
    const onAccountsChanged = vi.fn();
    const health = makeHealth([]);

    const connectionsApi: ConnectionsApi = {
      getHealth: vi.fn(async () => health),
      removeAccount: vi.fn(async () => {}),
      checkClassifier: vi.fn(async (id: string) => ({
        provider_id: id,
        status: "healthy" as const,
        checked_at: NOW,
      })),
    };

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[]}
          gmailSetupApi={browserGmailSetupApi}
          imapSetupApi={imapApi}
          connectionsApi={connectionsApi}
          initialHealth={health}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
          onAccountsChanged={onAccountsChanged}
        />,
      );
    });

    const addBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Add mail account",
    )!;
    await act(async () => {
      addBtn.click();
    });

    const panel = document.querySelector('[data-testid="settings-add-imap-panel"]')!;
    expect(panel).not.toBeNull();
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('[data-provider-preset="icloud"]')!.click();
    });
    await act(async () => {
      [...panel.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("I have my app password"))!
        .click();
    });
    await act(async () => {
      setInputValue(
        panel.querySelector<HTMLInputElement>('input[aria-label="Email address"]')!,
        "alex@icloud.example",
      );
      setInputValue(
        panel.querySelector<HTMLInputElement>('input[aria-label="App password"]')!,
        "iclo-udap-ppwd-1234",
      );
    });
    await act(async () => {
      panel.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(imapApi.connectAccount).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: "icloud",
        email: "alex@icloud.example",
        imap_host: "imap.mail.me.com",
        imap_port: 993,
        imap_tls_mode: "tls",
        smtp_host: "smtp.mail.me.com",
        smtp_port: 587,
        smtp_tls_mode: "starttls",
      }),
    );
    expect(onAccountsChanged).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain("Connected alex@icloud.example");
  });
});
