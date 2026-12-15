// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../../App";
import { hearthApi, type ContactSourcesStatus } from "../../../contracts";
import { DEFAULT_APP_CONFIG } from "../../settings";
import {
  GoogleContactsReconnectBanner,
  type GoogleContactsReconnectBannerApi,
} from "../GoogleContactsReconnectBanner";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async () => () => {},
    startDragging: async () => {},
    isFullscreen: async () => false,
    onResized: async () => () => {},
  }),
}));

function makeStatusWithPrompt(
  accounts: Array<{ account_id: string; email: string }>,
  opts?: { should_show?: boolean; dismissed?: boolean; lastErrorById?: Record<string, string | null> },
): ContactSourcesStatus {
  const dismissed = opts?.dismissed ?? false;
  const shouldShow =
    opts?.should_show ?? (!dismissed && accounts.length > 0);
  return {
    macos_contacts: {
      supported: true,
      enabled: false,
      permission: "not_determined",
      synced_count: 0,
      last_synced_at: null,
      last_error: null,
    },
    google_people: accounts.map((acct) => ({
      account_id: acct.account_id,
      email: acct.email,
      eligible: true,
      ineligible_reason: null,
      enabled: false,
      authorized: false,
      saved_contacts_granted: false,
      other_contacts_granted: false,
      synced_count: 0,
      last_synced_at: null,
      last_error: opts?.lastErrorById?.[acct.account_id] ?? null,
    })),
    google_contacts_reconnect_prompt: {
      should_show: shouldShow,
      dismissed,
      accounts,
    },
  };
}

describe("GoogleContactsReconnectBanner (#135)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    window.localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders a single non-blocking banner listing all affected accounts and reconnects them sequentially", async () => {
    const affected = [
      { account_id: "acc-1", email: "alex.one@example.com" },
      { account_id: "acc-2", email: "sam.two@example.com" },
    ];
    const initial = makeStatusWithPrompt(affected);
    const afterFirst = makeStatusWithPrompt([affected[1]]);
    const afterSecond = makeStatusWithPrompt([], { should_show: false });

    const grantGooglePeopleContactsAccess = vi
      .fn<GoogleContactsReconnectBannerApi["grantGooglePeopleContactsAccess"]>()
      .mockResolvedValueOnce(afterFirst)
      .mockResolvedValueOnce(afterSecond);
    const dismissGoogleContactsReconnectBanner = vi.fn(async () =>
      makeStatusWithPrompt(affected, { dismissed: true, should_show: false }),
    );
    const api: GoogleContactsReconnectBannerApi = {
      getContactSourcesStatus: vi.fn(async () => initial),
      grantGooglePeopleContactsAccess,
      dismissGoogleContactsReconnectBanner,
    };

    await act(async () => {
      root.render(<GoogleContactsReconnectBanner api={api} />);
    });

    const banners = container.querySelectorAll(
      ".hearth-contacts-reconnect-banner",
    );
    expect(banners).toHaveLength(1);
    const banner = banners[0];
    // Non-blocking: not a modal dialog
    expect(banner.getAttribute("role")).toBe("region");
    expect(banner.getAttribute("aria-modal")).toBeNull();
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    expect(banner.textContent).toContain("Reconnect to add your Google contacts");
    expect(banner.textContent).toContain("alex.one@example.com");
    expect(banner.textContent).toContain("sam.two@example.com");

    const reconnectBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Reconnect",
    )!;
    expect(reconnectBtn).not.toBeNull();

    await act(async () => {
      reconnectBtn.click();
    });

    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledTimes(2);
    expect(grantGooglePeopleContactsAccess).toHaveBeenNthCalledWith(1, "acc-1");
    expect(grantGooglePeopleContactsAccess).toHaveBeenNthCalledWith(2, "acc-2");
    expect(dismissGoogleContactsReconnectBanner).not.toHaveBeenCalled();
    expect(
      container.querySelector(".hearth-contacts-reconnect-banner"),
    ).toBeNull();
  });

  it("allows reconnecting an individual account chip when multiple accounts are affected", async () => {
    const affected = [
      { account_id: "acc-1", email: "alex.one@example.com" },
      { account_id: "acc-2", email: "sam.two@example.com" },
    ];
    const initial = makeStatusWithPrompt(affected);
    const afterSecondOnly = makeStatusWithPrompt([affected[0]]);

    const grantGooglePeopleContactsAccess = vi.fn(async () => afterSecondOnly);
    const api: GoogleContactsReconnectBannerApi = {
      getContactSourcesStatus: vi.fn(async () => initial),
      grantGooglePeopleContactsAccess,
      dismissGoogleContactsReconnectBanner: vi.fn(async () =>
        makeStatusWithPrompt(affected, { dismissed: true, should_show: false }),
      ),
    };

    await act(async () => {
      root.render(<GoogleContactsReconnectBanner api={api} />);
    });

    const secondAccountBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Reconnect sam.two@example.com"]',
    )!;
    expect(secondAccountBtn).not.toBeNull();

    await act(async () => {
      secondAccountBtn.click();
    });

    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledTimes(1);
    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledWith("acc-2");
    expect(container.textContent).toContain("alex.one@example.com");
    expect(container.textContent).not.toContain("sam.two@example.com");
  });

  it("surfaces incremental consent errors cleanly and stops remaining reconnects", async () => {
    const affected = [
      { account_id: "acc-1", email: "alex.one@example.com" },
      { account_id: "acc-2", email: "sam.two@example.com" },
    ];
    const initial = makeStatusWithPrompt(affected);
    const mismatchResult = makeStatusWithPrompt(affected, {
      lastErrorById: { "acc-1": "Signed in as a different account" },
    });

    const grantGooglePeopleContactsAccess = vi.fn(async () => mismatchResult);
    const api: GoogleContactsReconnectBannerApi = {
      getContactSourcesStatus: vi.fn(async () => initial),
      grantGooglePeopleContactsAccess,
      dismissGoogleContactsReconnectBanner: vi.fn(async () =>
        makeStatusWithPrompt(affected, { dismissed: true, should_show: false }),
      ),
    };

    await act(async () => {
      root.render(<GoogleContactsReconnectBanner api={api} />);
    });

    const reconnectBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Reconnect",
    )!;
    await act(async () => {
      reconnectBtn.click();
    });

    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledTimes(1);
    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledWith("acc-1");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Signed in as a different account",
    );
    expect(
      container.querySelector(".hearth-contacts-reconnect-banner"),
    ).not.toBeNull();
  });

  it("calls dismiss command on Not now and permanently hides the banner", async () => {
    const affected = [{ account_id: "acc-1", email: "alex@example.com" }];
    const initial = makeStatusWithPrompt(affected);
    const dismissedStatus = makeStatusWithPrompt(affected, {
      dismissed: true,
      should_show: false,
    });

    const dismissGoogleContactsReconnectBanner = vi.fn(
      async () => dismissedStatus,
    );
    const api: GoogleContactsReconnectBannerApi = {
      getContactSourcesStatus: vi.fn(async () => initial),
      grantGooglePeopleContactsAccess: vi.fn(async () => initial),
      dismissGoogleContactsReconnectBanner,
    };

    await act(async () => {
      root.render(<GoogleContactsReconnectBanner api={api} />);
    });

    expect(container.textContent).toContain("Reconnect to add your Google contacts");
    expect(container.textContent).toContain("alex@example.com");

    const notNowBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Not now",
    )!;
    expect(notNowBtn).not.toBeNull();

    await act(async () => {
      notNowBtn.click();
    });

    expect(dismissGoogleContactsReconnectBanner).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(".hearth-contacts-reconnect-banner"),
    ).toBeNull();

    // Re-mounting after relaunch with persisted dismissed=true stays hidden
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    const relaunchApi: GoogleContactsReconnectBannerApi = {
      getContactSourcesStatus: vi.fn(async () => dismissedStatus),
      grantGooglePeopleContactsAccess: vi.fn(async () => dismissedStatus),
      dismissGoogleContactsReconnectBanner,
    };
    await act(async () => {
      root.render(<GoogleContactsReconnectBanner api={relaunchApi} />);
    });
    expect(
      container.querySelector(".hearth-contacts-reconnect-banner"),
    ).toBeNull();
  });

  it("mounts cleanly in App main window and dismisses via hearthApi", async () => {
    (
      window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }
    ).__TAURI_INTERNALS__ = {};

    const affected = [{ account_id: "acc-1", email: "existing@example.com" }];
    const promptStatus = makeStatusWithPrompt(affected);
    const dismissedStatus = makeStatusWithPrompt(affected, {
      dismissed: true,
      should_show: false,
    });

    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue([
      {
        id: "acc-1",
        provider: "gmail",
        email: "existing@example.com",
        display_name: "Existing User",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-15T10:00:00Z",
        last_sync_at: "2026-12-15T10:00:00Z",
      },
    ]);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...DEFAULT_APP_CONFIG,
      onboarding: { ...DEFAULT_APP_CONFIG.onboarding, completed: true },
    });
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.11.12",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    const getStatusSpy = vi
      .spyOn(hearthApi, "getContactSourcesStatus")
      .mockResolvedValue(promptStatus);
    const dismissSpy = vi
      .spyOn(hearthApi, "dismissGoogleContactsReconnectBanner")
      .mockResolvedValue(dismissedStatus);

    await act(async () => {
      root.render(<App />);
    });

    expect(getStatusSpy).toHaveBeenCalledTimes(1);
    const banner = container.querySelector(
      ".app-frame .hearth-contacts-reconnect-banner",
    );
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(
      "Reconnect to add your Google contacts",
    );
    expect(banner?.textContent).toContain("existing@example.com");

    const notNowBtn = Array.from(banner!.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Not now",
    )!;
    await act(async () => {
      notNowBtn.click();
    });

    expect(dismissSpy).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector(".app-frame .hearth-contacts-reconnect-banner"),
    ).toBeNull();
  });
});
