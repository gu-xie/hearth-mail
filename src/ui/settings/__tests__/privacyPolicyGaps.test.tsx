// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, ConnectionsHealth } from "../../../contracts";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  browserGmailSetupApi,
  type ConnectionsApi,
  type GmailSetupApi,
} from "../../onboarding";
import { PRIVACY_POLICY_URL } from "../../privacy";
import {
  AccountsConnectionsSettings,
  DEFAULT_APP_CONFIG,
  PrivacyControlsSettings,
} from "../index";

const NOW = "2026-12-15T12:00:00Z";

function sampleAccount(): Account {
  return {
    id: "acc-1",
    provider: "gmail",
    email: "one@synthetic.example",
    display_name: null,
    created_at: NOW,
    updated_at: NOW,
    last_sync_at: NOW,
  };
}

function sampleHealth(): ConnectionsHealth {
  return {
    accounts: [
      {
        account_id: "acc-1",
        email: "one@synthetic.example",
        provider: "gmail",
        token: "valid",
        sync: "recent",
        last_sync_at: NOW,
        address_unknown: false,
        needs_attention: false,
        detail: "Connected and syncing.",
        reconnect_required: false,
      },
    ],
    gmail_client: { ...EMPTY_GMAIL_CLIENT_STATUS, configured: true, source: "keychain" },
    classifier: {
      domain: "classification",
      profile_id: "local",
      kind: "jev_compatible",
      base_url: "http://127.0.0.1:11434",
      model: "clef-flash",
      badge: {
        scope: "on_this_mac",
        host: "127.0.0.1",
        label: "Stays on this Mac",
        leaves_device: false,
        is_cloud: false,
      },
      off: false,
      blocked_by_local_only: false,
      needs_attention: false,
      detail: "Stays on this Mac",
    },
    drafting: {
      domain: "drafting",
      profile_id: "off",
      kind: "off",
      off: true,
      blocked_by_local_only: false,
      needs_attention: false,
      detail: "AI drafting is off.",
    },
    demo_mode: false,
    checked_at: NOW,
  };
}

describe("Privacy policy gaps: Disconnect flow & Privacy Policy links", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Disconnects an account, revokes OAuth via backend, and reports success", async () => {
    const removeAccount = vi.fn(async (accountId: string) => ({
      account_id: accountId,
      revoked: true,
      revoke_error: null,
    }));
    const onAccountsChanged = vi.fn();
    const api: ConnectionsApi = {
      getHealth: async () => ({ ...sampleHealth(), accounts: [] }),
      removeAccount,
      checkClassifier: async (id) => ({
        provider_id: id,
        status: "healthy",
        checked_at: NOW,
      }),
    };

    await act(async () => {
      root.render(
        <AccountsConnectionsSettings
          accounts={[sampleAccount()]}
          gmailSetupApi={browserGmailSetupApi}
          initialClientStatus={{ ...EMPTY_GMAIL_CLIENT_STATUS, configured: true, source: "keychain" }}
          connectionsApi={api}
          initialHealth={sampleHealth()}
          onAccountsChanged={onAccountsChanged}
        />,
      );
    });

    const disconnectBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Disconnect",
    );
    expect(disconnectBtn).toBeTruthy();

    await act(async () => {
      disconnectBtn!.click();
    });

    const confirmBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Disconnect one@synthetic.example",
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn!.click();
    });

    expect(removeAccount).toHaveBeenCalledWith("acc-1");
    expect(onAccountsChanged).toHaveBeenCalledTimes(1);
    const status = container.querySelector('[role="status"]');
    expect(status?.textContent).toContain("Disconnected one@synthetic.example");
    expect(status?.textContent).toContain("revoked Google OAuth access");
  });

  it("informs the user when OAuth token revocation fails while local cleanup still completes", async () => {
    const removeAccount = vi.fn(async (accountId: string) => ({
      account_id: accountId,
      revoked: false,
      revoke_error: "OAuth endpoint returned HTTP 500",
    }));
    const onAccountsChanged = vi.fn();
    const api: ConnectionsApi = {
      getHealth: async () => ({ ...sampleHealth(), accounts: [] }),
      removeAccount,
      checkClassifier: async (id) => ({
        provider_id: id,
        status: "healthy",
        checked_at: NOW,
      }),
    };

    await act(async () => {
      root.render(
        <AccountsConnectionsSettings
          accounts={[sampleAccount()]}
          gmailSetupApi={browserGmailSetupApi}
          initialClientStatus={{ ...EMPTY_GMAIL_CLIENT_STATUS, configured: true, source: "keychain" }}
          connectionsApi={api}
          initialHealth={sampleHealth()}
          onAccountsChanged={onAccountsChanged}
        />,
      );
    });

    const disconnectBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Disconnect",
    );
    await act(async () => {
      disconnectBtn!.click();
    });

    const confirmBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Disconnect one@synthetic.example",
    );
    await act(async () => {
      confirmBtn!.click();
    });

    expect(removeAccount).toHaveBeenCalledWith("acc-1");
    expect(onAccountsChanged).toHaveBeenCalledTimes(1);
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("cleared local data");
    expect(alert?.textContent).toContain("revoking Google OAuth access failed");
    expect(alert?.textContent).toContain("OAuth endpoint returned HTTP 500");
    expect(alert?.textContent).toContain("myaccount.google.com/permissions");
  });

  it("renders Privacy policy link in Settings -> Privacy and opens it in the default browser", async () => {
    const openExternalUrl = vi.fn(async (_url: string) => {});
    await act(async () => {
      root.render(
        <PrivacyControlsSettings
          config={DEFAULT_APP_CONFIG}
          onChange={() => {}}
          onOpenExternalUrl={openExternalUrl}
        />,
      );
    });

    const link = container.querySelector<HTMLAnchorElement>(
      `a[href="${PRIVACY_POLICY_URL}"]`,
    );
    expect(link).toBeTruthy();
    expect(link?.textContent).toContain("Privacy policy");

    await act(async () => {
      link!.click();
    });
    expect(openExternalUrl).toHaveBeenCalledWith("https://hearthmail.app/privacy.html");
  });

  it("renders Privacy policy link in onboarding footer and opens it via gmailSetupApi.openUrl", async () => {
    const openUrl = vi.fn(async (_url: string) => {});
    const gmailApi: GmailSetupApi = {
      ...browserGmailSetupApi,
      openUrl,
    };
    await act(async () => {
      root.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[]}
          onSaveConfig={async (next) => next}
          onFinish={() => {}}
          onExploreDemo={() => {}}
          gmailSetupApi={gmailApi}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        />,
      );
    });

    const footerLink = container.querySelector<HTMLAnchorElement>(
      `footer.hearth-wizard-footer a[href="${PRIVACY_POLICY_URL}"]`,
    );
    expect(footerLink).toBeTruthy();
    expect(footerLink?.textContent).toContain("Privacy policy");

    await act(async () => {
      footerLink!.click();
    });
    expect(openUrl).toHaveBeenCalledWith("https://hearthmail.app/privacy.html");
  });
});
