// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  AccountHealth,
  AppConfig,
  ConnectionsHealth,
  GmailOAuthClientKind,
  GmailOAuthClientStatus,
  OAuthCompleteEvent,
  OAuthLoginStart,
} from "../../../contracts";
import { HEARTH_COMMANDS, HEARTH_EVENTS, hearthApi } from "../../../contracts";
import { AccountsConnectionsSettings, DEFAULT_APP_CONFIG } from "../../settings";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  browserImapSetupApi,
  classifyGoogleSignInError,
  summarizeHealth,
  tauriGmailSetupApi,
  type ConnectionsApi,
  type GmailSetupApi,
  type PreflightApi,
  type SecretApi,
} from "../index";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

let oauthCompleteListeners: Array<(ev: { payload: OAuthCompleteEvent }) => void> = [];

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(
    async (event: string, cb: (ev: { payload: OAuthCompleteEvent }) => void) => {
      if (event === HEARTH_EVENTS.OAUTH_COMPLETE) {
        oauthCompleteListeners.push(cb);
      }
      return () => {
        oauthCompleteListeners = oauthCompleteListeners.filter((fn) => fn !== cb);
      };
    },
  ),
}));

const NOW = "2026-12-15T12:00:00Z";

const OFFICIAL_CLIENT_STATUS: GmailOAuthClientStatus = {
  ...EMPTY_GMAIL_CLIENT_STATUS,
  configured: false,
  source: "none",
  hearth_oauth_available: true,
};

const DEV_CLIENT_STATUS: GmailOAuthClientStatus = {
  ...EMPTY_GMAIL_CLIENT_STATUS,
  configured: false,
  source: "none",
  hearth_oauth_available: false,
};

const SYNTHETIC_LOGIN_START: OAuthLoginStart = {
  provider: "gmail",
  authorize_url:
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=000000000000-synthetic.apps.googleusercontent.com&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fgmail.modify",
  loopback_redirect_uri: "http://127.0.0.1:43123/oauth/callback",
  state: "synthetic-state-token",
};

const SYNTHETIC_GMAIL_ACCOUNT: Account = {
  id: "acc-hearth-google-1",
  provider: "gmail",
  email: "sam@synthetic.example",
  display_name: "Sam Synthetic",
  created_at: NOW,
  updated_at: NOW,
};

function makeGmailApi(
  status: GmailOAuthClientStatus,
  overrides: Partial<GmailSetupApi> = {},
): GmailSetupApi {
  return {
    getStatus: vi.fn(async () => status),
    importJson: vi.fn(async () => status),
    setClientId: vi.fn(async () => status),
    clear: vi.fn(async () => status),
    openUrl: vi.fn(async () => {}),
    startGmailLogin: vi.fn(
      async (_clientKind?: GmailOAuthClientKind) => SYNTHETIC_LOGIN_START,
    ),
    ...overrides,
  };
}

const preflightApi: PreflightApi = {
  listAccounts: async () => [SYNTHETIC_GMAIL_ACCOUNT],
  triggerSync: async () => ({ threads_upserted: 5 }),
  checkAccountConnection: async () => ({ email: "sam@synthetic.example", latency_ms: 22 }),
  checkClassifierHealth: async () => ({ status: "healthy", latency_ms: 14 }),
  hasProviderSecret: async () => false,
};

const secretApi: SecretApi = {
  hasProviderSecret: async () => false,
  setProviderSecret: async () => {},
};

const saveEcho = async (cfg: AppConfig) => cfg;

function emitOAuthComplete(payload: OAuthCompleteEvent) {
  for (const listener of [...oauthCompleteListeners]) {
    listener({ payload });
  }
}

function makeAccountHealth(overrides: Partial<AccountHealth> = {}): AccountHealth {
  return {
    account_id: SYNTHETIC_GMAIL_ACCOUNT.id,
    email: SYNTHETIC_GMAIL_ACCOUNT.email,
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
    oauth_client_kind: "hearth",
    ...overrides,
  };
}

function makeConnectionsHealth(
  gmailClient: GmailOAuthClientStatus,
  accountsHealth: AccountHealth[] = [],
): ConnectionsHealth {
  return {
    accounts: accountsHealth,
    gmail_client: gmailClient,
    classifier: null,
    drafting: null,
    demo_mode: false,
    checked_at: NOW,
  };
}

function makeConnectionsApi(health: ConnectionsHealth): ConnectionsApi {
  return {
    getHealth: vi.fn(async () => health),
    removeAccount: vi.fn(async () => ({
      account_id: SYNTHETIC_GMAIL_ACCOUNT.id,
      revoked: true,
      revoke_error: null,
    })),
    checkClassifier: vi.fn(async (id: string) => ({
      provider_id: id,
      status: "healthy" as const,
      checked_at: NOW,
    })),
  };
}

describe("Tauri start_oauth_login clientKind IPC contract", () => {
  afterEach(() => {
    invokeMock.mockReset();
  });

  it("passes camelCase clientKind to start_oauth_login when specified and omits it when undefined", async () => {
    invokeMock.mockResolvedValue(SYNTHETIC_LOGIN_START);

    await tauriGmailSetupApi.startGmailLogin("hearth");
    expect(invokeMock).toHaveBeenLastCalledWith(HEARTH_COMMANDS.START_OAUTH_LOGIN, {
      provider: "gmail",
      clientKind: "hearth",
    });

    await hearthApi.startOAuthLogin("gmail", "bring_your_own");
    expect(invokeMock).toHaveBeenLastCalledWith(HEARTH_COMMANDS.START_OAUTH_LOGIN, {
      provider: "gmail",
      clientKind: "bring_your_own",
    });

    await tauriGmailSetupApi.startGmailLogin();
    expect(invokeMock).toHaveBeenLastCalledWith(HEARTH_COMMANDS.START_OAUTH_LOGIN, {
      provider: "gmail",
    });
  });
});

describe("classifyGoogleSignInError", () => {
  it("classifies user cap, org restriction, cancellation, timeout, unavailable, and network errors", () => {
    const cap = classifyGoogleSignInError(
      "access_denied: This app has not completed the Google verification process (Testing mode 100-user limit)",
    );
    expect(cap.kind).toBe("user_cap");
    expect(cap.recommendAppPassword).toBe(true);
    expect(cap.message.toLowerCase()).toContain("app password");

    const org = classifyGoogleSignInError("admin_policy_enforced: blocked by Workspace admin");
    expect(org.kind).toBe("org_restricted");
    expect(org.recommendAppPassword).toBe(true);

    const cancelled = classifyGoogleSignInError("Google OAuth error: access_denied");
    expect(cancelled.kind).toBe("cancelled");
    expect(cancelled.recommendAppPassword).toBe(true);

    const timeout = classifyGoogleSignInError("OAuth sign-in timed out waiting for loopback callback");
    expect(timeout.kind).toBe("timeout");
    expect(timeout.recommendAppPassword).toBe(true);

    const unavailable = classifyGoogleSignInError("Official Hearth OAuth client is not available in this build");
    expect(unavailable.kind).toBe("unavailable");
    expect(unavailable.recommendAppPassword).toBe(true);

    const other = classifyGoogleSignInError("network connection reset");
    expect(other.kind).toBe("other");
    expect(other.recommendAppPassword).toBe(true);
  });
});

describe("Official Hearth 'Sign in with Google' onboarding (Issue #103)", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    oauthCompleteListeners = [];
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function mountWizard({
    gmailApi,
    initialClientStatus,
    tauriRuntime = true,
  }: {
    gmailApi: GmailSetupApi;
    initialClientStatus?: GmailOAuthClientStatus;
    tauriRuntime?: boolean;
  }) {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    if (tauriRuntime) {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: {},
      });
    }
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    const onAccountConnected = vi.fn();
    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[]}
          onSaveConfig={saveEcho}
          onFinish={() => {}}
          onExploreDemo={() => {}}
          onAccountConnected={onAccountConnected}
          gmailSetupApi={gmailApi}
          imapSetupApi={browserImapSetupApi}
          preflightApi={preflightApi}
          secretApi={secretApi}
          initialClientStatus={initialClientStatus}
        />,
      );
    });
    return { onAccountConnected };
  }

  it("official build (fetched on mount): Gmail shows side-by-side choices, Sign in with Google invokes startGmailLogin('hearth') in 2 clicks and advances on connect", async () => {
    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    const { onAccountConnected } = await mountWizard({ gmailApi });

    expect(gmailApi.getStatus).toHaveBeenCalledTimes(1);

    // Click 1: Gmail provider tile
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!.click();
    });

    // Side-by-side choices visible, no Cloud Console import required
    expect(document.querySelector('[data-testid="google-signin-choice"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="google-choice-hearth-oauth"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="google-choice-app-password"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Sign in with Google");
    expect(document.body.textContent).toContain("Use an app password");
    expect(document.body.textContent).toContain("Use custom OAuth (Advanced)");
    expect(document.body.textContent).not.toContain("client_secret_");

    // Click 2: Sign in with Google
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="hearth-google-signin-btn"]')!
        .click();
    });

    expect(gmailApi.startGmailLogin).toHaveBeenCalledTimes(1);
    expect(gmailApi.startGmailLogin).toHaveBeenCalledWith("hearth");
    expect(gmailApi.openUrl).toHaveBeenCalledWith(SYNTHETIC_LOGIN_START.authorize_url);
    expect(document.querySelector('[data-testid="google-signin-waiting"]')).not.toBeNull();

    // Complete OAuth callback -> calls onAccountConnected and advances to Classifier
    await act(async () => {
      emitOAuthComplete({
        provider: "gmail",
        status: "connected",
        account: SYNTHETIC_GMAIL_ACCOUNT,
      });
    });

    expect(onAccountConnected).toHaveBeenCalledWith(SYNTHETIC_GMAIL_ACCOUNT);
    expect(document.querySelector("h1")?.textContent).toContain("Choose your AI Classifier");
  });

  it("official build: Google Workspace also offers side-by-side choice, Use an app password opens guide, and Advanced opens BYO OAuth", async () => {
    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    await mountWizard({ gmailApi, initialClientStatus: OFFICIAL_CLIENT_STATUS });

    // Pick Google Workspace -> side-by-side choice screen
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-provider-preset="google_workspace"]')!
        .click();
    });
    expect(document.querySelector("h1")?.textContent).toContain("Connect Google Workspace");
    expect(document.querySelector('[data-testid="hearth-google-signin-btn"]')).not.toBeNull();

    // Choose Use an app password -> opens #110 3-step guide for Google Workspace
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="google-choice-app-password-btn"]')!
        .click();
    });
    expect(document.querySelector("h1")?.textContent).toContain(
      "Get an app password for Google Workspace",
    );

    // Back returns to Google choice screen
    const backBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Back",
    )!;
    await act(async () => {
      backBtn.click();
    });
    expect(document.querySelector('[data-testid="google-signin-choice"]')).not.toBeNull();

    // Clicking Use custom OAuth (Advanced) opens BYO OAuth setup step
    const advancedBtn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Use custom OAuth (Advanced)"),
    )!;
    await act(async () => {
      advancedBtn.click();
    });
    expect(document.querySelector("h1")?.textContent).toContain("Set up Google OAuth");
  });

  it("error / cancellation / user-cap fallback shows plain message, supports Try again, and transitions directly to app password", async () => {
    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    await mountWizard({ gmailApi, initialClientStatus: OFFICIAL_CLIENT_STATUS });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!.click();
    });
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="hearth-google-signin-btn"]')!
        .click();
    });

    // Simulate Google Testing-mode user-cap / access_denied failure
    await act(async () => {
      emitOAuthComplete({
        provider: "gmail",
        status: "failed",
        error: "access_denied: Testing mode 100-user cap reached",
      });
    });

    const fallback = document.querySelector('[data-testid="google-signin-error-fallback"]');
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain("app password");
    expect(fallback!.textContent).toContain("Use an app password instead");

    // Try again retries Hearth OAuth
    const tryAgainBtn = [...fallback!.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Try again",
    )!;
    await act(async () => {
      tryAgainBtn.click();
    });
    expect(gmailApi.startGmailLogin).toHaveBeenCalledTimes(2);
    expect(gmailApi.startGmailLogin).toHaveBeenLastCalledWith("hearth");

    // Simulate user cancellation
    await act(async () => {
      emitOAuthComplete({
        provider: "gmail",
        status: "failed",
        error: "access_denied",
      });
    });
    expect(document.querySelector('[data-testid="google-signin-error-fallback"]')).not.toBeNull();

    // Clicking "Use an app password instead" jumps directly into the #110 app-password guide
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="google-signin-fallback-app-password"]')!
        .click();
    });
    expect(document.querySelector("h1")?.textContent).toContain("Get an app password for Gmail");
  });

  it("handles immediate startGmailLogin network error with app-password fallback", async () => {
    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS, {
      startGmailLogin: vi.fn(async () => {
        throw new Error("Could not bind loopback listener");
      }),
    });
    await mountWizard({ gmailApi, initialClientStatus: OFFICIAL_CLIENT_STATUS });

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!.click();
    });
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="hearth-google-signin-btn"]')!
        .click();
    });

    const fallback = document.querySelector('[data-testid="google-signin-error-fallback"]');
    expect(fallback).not.toBeNull();
    expect(fallback!.textContent).toContain("Could not bind loopback listener");
    expect(fallback!.textContent).toContain("Use an app password instead");
  });

  it("dev/fork build (hearth_oauth_available: false): hides Sign in with Google, Gmail goes straight to app password, BYO stays under Advanced", async () => {
    const gmailApi = makeGmailApi(DEV_CLIENT_STATUS);
    await mountWizard({ gmailApi, initialClientStatus: DEV_CLIENT_STATUS });

    expect(document.body.textContent).not.toContain("Sign in with Google");
    expect(document.body.textContent).toContain("Use Google sign-in (Advanced)");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-provider-preset="gmail"]')!.click();
    });

    expect(document.querySelector('[data-testid="google-signin-choice"]')).toBeNull();
    expect(document.querySelector("h1")?.textContent).toContain("Get an app password for Gmail");
    expect(document.body.textContent).not.toContain("Sign in with Google");
  });
});

describe("Settings AccountsConnectionsSettings: official Hearth 'Sign in with Google'", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    oauthCompleteListeners = [];
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows 'Sign in with Google' when hearth_oauth_available is true (loaded on mount), collapses BYO disclosure, shows account badge, and handles failure fallback", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    const health = makeConnectionsHealth(OFFICIAL_CLIENT_STATUS, [
      makeAccountHealth({ oauth_client_kind: "hearth" }),
      makeAccountHealth({
        account_id: "acc-byo-1",
        email: "byo@synthetic.example",
        oauth_client_kind: "bring_your_own",
      }),
    ]);
    const connectionsApi = makeConnectionsApi(health);
    const accounts: Account[] = [
      SYNTHETIC_GMAIL_ACCOUNT,
      { ...SYNTHETIC_GMAIL_ACCOUNT, id: "acc-byo-1", email: "byo@synthetic.example" },
    ];

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={accounts}
          gmailSetupApi={gmailApi}
          imapSetupApi={browserImapSetupApi}
          connectionsApi={connectionsApi}
        />,
      );
    });

    const signInBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="settings-hearth-google-signin-btn"]',
    );
    expect(signInBtn).not.toBeNull();
    expect(signInBtn!.disabled).toBe(false);
    expect(signInBtn!.textContent).toContain("Sign in with Google");

    // BYO disclosure is collapsed under Custom Google OAuth client (Advanced)
    const disclosure = document.querySelector<HTMLDetailsElement>(
      "details.hearth-embedded-disclosure",
    );
    expect(disclosure).not.toBeNull();
    expect(disclosure!.open).toBe(false);
    expect(disclosure!.textContent).toContain("Custom Google OAuth client (Advanced)");

    // Account badges distinguish official Google sign-in vs Custom OAuth
    expect(document.body.textContent).toContain("Gmail (Google sign-in)");
    expect(document.body.textContent).toContain("Gmail (Custom OAuth)");

    // Clicking Sign in with Google calls startGmailLogin("hearth")
    await act(async () => {
      signInBtn!.click();
    });
    expect(gmailApi.startGmailLogin).toHaveBeenCalledWith("hearth");
    expect(gmailApi.openUrl).toHaveBeenCalledWith(SYNTHETIC_LOGIN_START.authorize_url);

    // On failure/cancellation, displays plain fallback suggesting app password
    await act(async () => {
      emitOAuthComplete({
        provider: "gmail",
        status: "failed",
        error: "access_denied",
      });
    });

    const errBanner = document.querySelector('[data-testid="settings-google-signin-error"]');
    expect(errBanner).not.toBeNull();
    expect(errBanner!.textContent).toContain("Use an app password instead");

    const switchToAppPwBtn = [...errBanner!.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Use an app password instead"),
    )!;
    await act(async () => {
      switchToAppPwBtn.click();
    });
    expect(document.querySelector('[data-testid="settings-add-imap-panel"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Get an app password for Gmail");
  });

  it("hides 'Sign in with Google' when hearth_oauth_available is false", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const gmailApi = makeGmailApi(DEV_CLIENT_STATUS);
    const health = makeConnectionsHealth(DEV_CLIENT_STATUS, []);
    const connectionsApi = makeConnectionsApi(health);

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[]}
          gmailSetupApi={gmailApi}
          imapSetupApi={browserImapSetupApi}
          connectionsApi={connectionsApi}
          initialHealth={health}
          initialClientStatus={DEV_CLIENT_STATUS}
        />,
      );
    });

    expect(
      document.querySelector('[data-testid="settings-hearth-google-signin-btn"]'),
    ).toBeNull();
    expect(document.body.textContent).not.toContain("Sign in with Google");
    expect(document.body.textContent).toContain("Connect Gmail");
  });

  it("routes signed-out Gmail Reconnect with missing token (omitted oauth_client_kind) to Hearth sign-in on official builds", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    const missingTokenHealth = makeConnectionsHealth(OFFICIAL_CLIENT_STATUS, [
      makeAccountHealth({
        token: "missing",
        needs_attention: true,
        oauth_client_kind: undefined,
      }),
    ]);
    const connectionsApi = makeConnectionsApi(missingTokenHealth);

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[SYNTHETIC_GMAIL_ACCOUNT]}
          gmailSetupApi={gmailApi}
          imapSetupApi={browserImapSetupApi}
          connectionsApi={connectionsApi}
          initialHealth={missingTokenHealth}
          initialClientStatus={OFFICIAL_CLIENT_STATUS}
        />,
      );
    });

    const reconnectBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Reconnect",
    )!;
    expect(reconnectBtn).toBeTruthy();
    expect(reconnectBtn.disabled).toBe(false);

    await act(async () => {
      reconnectBtn.click();
    });
    expect(gmailApi.startGmailLogin).toHaveBeenCalledWith("hearth", SYNTHETIC_GMAIL_ACCOUNT.id);
  });

  it("shows Reconnect button and reason for dead-token Gmail OAuth account (reconnect_required) and invokes Hearth sign-in with accountId", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const gmailApi = makeGmailApi(OFFICIAL_CLIENT_STATUS);
    const deadTokenHealth = makeConnectionsHealth(OFFICIAL_CLIENT_STATUS, [
      makeAccountHealth({
        token: "reconnect_required",
        reconnect_required: true,
        reconnect_reason: "Refresh token was revoked (invalid_grant).",
        needs_attention: true,
        oauth_client_kind: "hearth",
      }),
    ]);
    const connectionsApi = makeConnectionsApi(deadTokenHealth);

    await act(async () => {
      root!.render(
        <AccountsConnectionsSettings
          accounts={[SYNTHETIC_GMAIL_ACCOUNT]}
          gmailSetupApi={gmailApi}
          imapSetupApi={browserImapSetupApi}
          connectionsApi={connectionsApi}
          initialHealth={deadTokenHealth}
          initialClientStatus={OFFICIAL_CLIENT_STATUS}
        />,
      );
    });

    expect(document.body.textContent).toContain("Refresh token was revoked (invalid_grant).");
    const reconnectBtn = document.querySelector<HTMLButtonElement>(
      `[data-testid="settings-reconnect-gmail-btn-${SYNTHETIC_GMAIL_ACCOUNT.id}"]`,
    )!;
    expect(reconnectBtn).toBeTruthy();
    expect(reconnectBtn.textContent).toBe("Reconnect");
    expect(reconnectBtn.disabled).toBe(false);

    await act(async () => {
      reconnectBtn.click();
    });
    expect(gmailApi.startGmailLogin).toHaveBeenCalledWith("hearth", SYNTHETIC_GMAIL_ACCOUNT.id);
  });

  it("summarizes built-in Hearth Google sign-in as healthy without requiring a BYO client", () => {
    const chips = summarizeHealth(
      makeConnectionsHealth(OFFICIAL_CLIENT_STATUS, [
        makeAccountHealth({ oauth_client_kind: "hearth" }),
      ]),
    );
    expect(chips[1]).toMatchObject({
      id: "client",
      value: "Built-in Google sign-in",
      tone: "ok",
    });
  });
});
