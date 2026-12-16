// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../../App";
import {
  hearthApi,
  type ContactIndexState,
  type ContactSourcesStatus,
  type ForgottenContact,
} from "../../../contracts";
import { saveSelfAliases } from "../../compose/selfAliases";
import {
  ContactsSettings,
  DEFAULT_APP_CONFIG,
  DEFAULT_CONTACT_SOURCES_STATUS,
  SettingsPanel,
  type ContactsSettingsApi,
} from "../index";
import { SelfAliasesSettings } from "../SelfAliasesSettings";
import { setPlatformOverrideForTest } from "../../shared/platform";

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

function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeForgotten(): ForgottenContact[] {
  return [
    {
      email: "nora.quinn@example.com",
      display_name: "Nora Quinn",
      account_ids: ["acc-byo"],
      last_seen_at: 1765000000,
    },
    {
      email: "archive-bot@example.com",
      display_name: null,
      account_ids: ["acc-byo"],
      last_seen_at: null,
    },
  ];
}

function makeIndexStates(): ContactIndexState[] {
  return [
    {
      account_id: "acc-byo",
      last_indexed_rowid: 420,
      backfill_complete: true,
      indexed_message_count: 128,
      updated_at: 1765000000,
    },
  ];
}

function makeSourcesStatus(
  overrides?: Partial<ContactSourcesStatus>,
): ContactSourcesStatus {
  return {
    macos_contacts: {
      supported: true,
      enabled: false,
      permission: "not_determined",
      synced_count: 0,
      last_synced_at: null,
      last_error: null,
    },
    google_people: [
      {
        account_id: "acc-builtin",
        email: "sam.work@example.com",
        eligible: true,
        ineligible_reason: null,
        enabled: false,
        authorized: true,
        saved_contacts_granted: true,
        other_contacts_granted: true,
        synced_count: 0,
        last_synced_at: null,
        last_error: null,
      },
      {
        account_id: "acc-not-granted",
        email: "alex.personal@example.com",
        eligible: true,
        ineligible_reason: null,
        enabled: false,
        authorized: false,
        saved_contacts_granted: false,
        other_contacts_granted: false,
        synced_count: 0,
        last_synced_at: null,
        last_error: null,
      },
    ],
    google_contacts_reconnect_prompt: {
      should_show: false,
      dismissed: false,
      accounts: [],
    },
    ...overrides,
  };
}

function createMockContactsApi(
  overrides: Partial<ContactsSettingsApi> = {},
): ContactsSettingsApi {
  return {
    listForgottenContacts: vi.fn(async () => []),
    restoreContact: vi.fn(async () => true),
    getContactIndexStatus: vi.fn(async () => []),
    getContactSourcesStatus: vi.fn(async () => makeSourcesStatus()),
    setMacosContactsEnabled: vi.fn(async () => makeSourcesStatus()),
    refreshMacosContacts: vi.fn(async () => makeSourcesStatus()),
    setGooglePeopleContactsEnabled: vi.fn(async () => makeSourcesStatus()),
    refreshGooglePeopleContacts: vi.fn(async () => makeSourcesStatus()),
    grantGooglePeopleContactsAccess: vi.fn(async () => makeSourcesStatus()),
    ...overrides,
  };
}

describe("Settings → Contacts & Self-Alias Sync (#102)", () => {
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
    setPlatformOverrideForTest(null);
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders Settings → Contacts tab inside SettingsPanel and via SSR", async () => {
    const html = renderToStaticMarkup(
      <SettingsPanel
        config={DEFAULT_APP_CONFIG}
        initialTab="contacts"
        autoSave={false}
      />,
    );
    expect(html).toContain("Contacts");
    expect(html).toContain("Local Mail Index");
    expect(html).toContain("Optional Contact Sources");
    expect(html).toContain("macOS Contacts");
    expect(html).toContain("Google contacts");
    expect(html).toContain("Forgotten Addresses");
    expect(html).toContain("Off by default");
    expect(html).not.toContain("BYO Google only");
    expect(html).not.toContain("bring-your-own");
    expect(html).not.toContain(
      "Available only for accounts signed in with your own Google OAuth client.",
    );

    const api = createMockContactsApi();
    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="contacts"
          autoSave={false}
          contactsApi={api}
        />,
      );
    });

    const activeTab = container.querySelector<HTMLButtonElement>(
      '.hearth-settings-tab[aria-current="page"]',
    );
    expect(activeTab?.textContent).toContain("Contacts");
    expect(container.querySelector("h1")?.textContent).toBe("Contacts");
  });

  it("hides the macOS Contacts block on Windows while keeping Local Mail Index, Google contacts, and macOS unchanged", async () => {
    const windowsStatus: ContactSourcesStatus = {
      ...makeSourcesStatus(),
      macos_contacts: {
        supported: false,
        enabled: false,
        permission: "unsupported",
        synced_count: 0,
        last_synced_at: null,
        last_error: null,
      },
    };

    setPlatformOverrideForTest("windows");
    const winHtml = renderToStaticMarkup(
      <ContactsSettings initialSourcesStatus={windowsStatus} />,
    );
    expect(winHtml).toContain("Local Mail Index");
    expect(winHtml).toContain("Stays on this PC");
    expect(winHtml).toContain("Google contacts");
    expect(winHtml).toContain("Forgotten Addresses");
    expect(winHtml).not.toContain('data-contact-source="macos_contacts"');
    expect(winHtml).not.toContain("macOS Contacts");
    expect(winHtml).not.toContain("macOS only");
    expect(winHtml).not.toMatch(/\bmacOS\b|\bMac\b/);

    const api = createMockContactsApi({
      getContactSourcesStatus: vi.fn(async () => windowsStatus),
    });
    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });
    expect(
      container.querySelector('[data-contact-source="macos_contacts"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-contact-source="google_people"]'),
    ).not.toBeNull();
    expect(container.textContent).not.toMatch(/\bmacOS\b|\bMac\b/);

    // Verify macOS still renders the macOS Contacts block unchanged.
    setPlatformOverrideForTest("macos");
    const macHtml = renderToStaticMarkup(
      <ContactsSettings initialSourcesStatus={makeSourcesStatus()} />,
    );
    expect(macHtml).toContain('data-contact-source="macos_contacts"');
    expect(macHtml).toContain("macOS Contacts");
    expect(macHtml).toContain("Stays on this Mac");
  });

  it("lists forgotten addresses and restores them with confirmation feedback (AC 9)", async () => {
    const forgottenRows = makeForgotten();
    const listForgottenContacts = vi.fn(async () => forgottenRows);
    const restoreContact = vi.fn(async () => true);
    const getContactIndexStatus = vi.fn(async () => makeIndexStates());
    const api = createMockContactsApi({
      listForgottenContacts,
      restoreContact,
      getContactIndexStatus,
    });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    expect(listForgottenContacts).toHaveBeenCalledTimes(1);
    expect(getContactIndexStatus).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("128 synced messages indexed");
    expect(container.textContent).toContain("2 hidden");
    expect(container.textContent).toContain("Nora Quinn");
    expect(container.textContent).toContain("nora.quinn@example.com");
    expect(container.textContent).toContain("archive-bot@example.com");

    const restoreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Restore nora.quinn@example.com"]',
    )!;
    expect(restoreBtn).not.toBeNull();

    await act(async () => {
      restoreBtn.click();
    });

    expect(restoreContact).toHaveBeenCalledWith("nora.quinn@example.com");
    expect(container.textContent).toContain("1 hidden");
    expect(
      container.querySelector(
        'button[aria-label="Restore nora.quinn@example.com"]',
      ),
    ).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Restored Nora Quinn (nora.quinn@example.com) to recipient suggestions.",
    );
    expect(container.textContent).toContain("archive-bot@example.com");
  });

  it("handles forgotten contacts loading, empty, load error + retry, and restore error states", async () => {
    let resolveFirst!: (rows: ForgottenContact[]) => void;
    let shouldFailLoad = false;
    const listForgottenContacts = vi.fn(() => {
      if (shouldFailLoad) {
        return Promise.reject(new Error("SQLite database busy"));
      }
      return new Promise<ForgottenContact[]>((resolve) => {
        resolveFirst = resolve;
      });
    });
    const restoreContact = vi.fn(async () => {
      throw new Error("Could not update contact row");
    });

    const api = createMockContactsApi({
      listForgottenContacts,
      restoreContact,
    });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    expect(container.textContent).toContain("Loading forgotten addresses…");

    await act(async () => {
      resolveFirst([]);
    });
    expect(container.textContent).toContain("No forgotten addresses.");

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    shouldFailLoad = true;

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "SQLite database busy",
    );

    shouldFailLoad = false;
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    )!;
    await act(async () => {
      retryBtn.click();
    });
    await act(async () => {
      resolveFirst([makeForgotten()[0]]);
    });
    expect(container.textContent).toContain("nora.quinn@example.com");

    const restoreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Restore nora.quinn@example.com"]',
    )!;
    await act(async () => {
      restoreBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not update contact row",
    );
    expect(
      container.querySelector(
        'button[aria-label="Restore nora.quinn@example.com"]',
      ),
    ).not.toBeNull();
  });

  it("defaults optional sources to off and handles macOS Contacts enable, refresh, disable, and permission denied flows (AC 13)", async () => {
    const initial = makeSourcesStatus();
    const enabledStatus: ContactSourcesStatus = {
      ...initial,
      macos_contacts: {
        supported: true,
        enabled: true,
        permission: "authorized",
        synced_count: 14,
        last_synced_at: "2026-12-15T14:00:00Z",
        last_error: null,
      },
    };
    const refreshedStatus: ContactSourcesStatus = {
      ...enabledStatus,
      macos_contacts: {
        ...enabledStatus.macos_contacts,
        synced_count: 19,
        last_synced_at: "2026-12-15T14:05:00Z",
      },
    };
    const disabledStatus: ContactSourcesStatus = {
      ...initial,
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "authorized",
        synced_count: 0,
        last_synced_at: null,
        last_error: null,
      },
    };

    const setMacosContactsEnabled = vi.fn(async (enabled: boolean) =>
      enabled ? enabledStatus : disabledStatus,
    );
    const refreshMacosContacts = vi.fn(async () => refreshedStatus);
    const api = createMockContactsApi({
      getContactSourcesStatus: vi.fn(async () => initial),
      setMacosContactsEnabled,
      refreshMacosContacts,
    });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    // Both optional sources default to off and no permission/enable call occurs on mount
    const macSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Enable macOS Contacts"]',
    )!;
    expect(macSwitch.getAttribute("aria-checked")).toBe("false");
    expect(setMacosContactsEnabled).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Off by default");
    expect(container.textContent).toContain(
      "Reads names and email addresses only",
    );
    expect(
      container.querySelector('button[aria-label="Refresh macOS Contacts"]'),
    ).toBeNull();

    // Toggle ON → requests permission & syncs
    await act(async () => {
      macSwitch.click();
    });
    expect(setMacosContactsEnabled).toHaveBeenCalledWith(true);
    expect(macSwitch.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Authorized");
    expect(container.textContent).toContain("14 addresses imported");
    expect(container.textContent).toContain("1 enabled");

    // Refresh while enabled
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh macOS Contacts"]',
    )!;
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn.click();
    });
    expect(refreshMacosContacts).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("19 addresses imported");

    // Toggle OFF → deletes imported rows
    await act(async () => {
      macSwitch.click();
    });
    expect(setMacosContactsEnabled).toHaveBeenCalledWith(false);
    expect(macSwitch.getAttribute("aria-checked")).toBe("false");
    expect(
      container.querySelector('button[aria-label="Refresh macOS Contacts"]'),
    ).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "macOS Contacts turned off and imported contacts removed.",
    );

    // Permission denied keeps toggle OFF and shows System Settings guidance
    setMacosContactsEnabled.mockResolvedValueOnce({
      ...initial,
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "denied",
        synced_count: 0,
        last_synced_at: null,
        last_error: "macOS Contacts access was denied.",
      },
    });
    await act(async () => {
      macSwitch.click();
    });
    expect(macSwitch.getAttribute("aria-checked")).toBe("false");
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("macOS Contacts access was denied.");
    expect(alert?.textContent).toContain("System Settings");
  });

  it("handles Google contacts On, Off, Not granted + Grant access, partial scope, and error states without BYO-only copy (#135)", async () => {
    const initial = makeSourcesStatus();
    const enabledStatus: ContactSourcesStatus = {
      ...initial,
      google_people: [
        {
          ...initial.google_people[0],
          enabled: true,
          authorized: true,
          saved_contacts_granted: true,
          other_contacts_granted: true,
          synced_count: 27,
          last_synced_at: "2026-12-15T14:10:00Z",
        },
        initial.google_people[1],
      ],
    };
    const refreshedStatus: ContactSourcesStatus = {
      ...enabledStatus,
      google_people: [
        {
          ...enabledStatus.google_people[0],
          synced_count: 31,
          last_synced_at: "2026-12-15T14:15:00Z",
        },
        initial.google_people[1],
      ],
    };
    const grantedStatus: ContactSourcesStatus = {
      ...initial,
      google_people: [
        initial.google_people[0],
        {
          ...initial.google_people[1],
          enabled: true,
          authorized: true,
          saved_contacts_granted: true,
          other_contacts_granted: true,
          synced_count: 15,
          last_synced_at: "2026-12-15T14:20:00Z",
          last_error: null,
        },
      ],
    };

    const setGooglePeopleContactsEnabled = vi.fn(
      async (_accountId: string, enabled: boolean) =>
        enabled ? enabledStatus : initial,
    );
    const refreshGooglePeopleContacts = vi.fn(async () => refreshedStatus);
    const grantGooglePeopleContactsAccess = vi.fn(async () => grantedStatus);
    const api = createMockContactsApi({
      getContactSourcesStatus: vi.fn(async () => initial),
      setGooglePeopleContactsEnabled,
      refreshGooglePeopleContacts,
      grantGooglePeopleContactsAccess,
    });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    // No BYO-only strings anywhere in Settings → Contacts
    expect(container.textContent).toContain("Google contacts");
    expect(container.textContent).not.toContain("BYO Google only");
    expect(container.textContent).not.toContain("bring-your-own");
    expect(container.textContent).not.toContain(
      "Available only for accounts signed in with your own Google OAuth client.",
    );
    expect(container.textContent).toContain("contacts.readonly");
    expect(container.textContent).toContain("contacts.other.readonly");

    const grantedOffSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Enable Google contacts for sam.work@example.com"]',
    )!;
    const notGrantedSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Enable Google contacts for alex.personal@example.com"]',
    )!;

    // Authorized + Off: toggle is interactive
    expect(grantedOffSwitch.getAttribute("aria-checked")).toBe("false");
    expect(grantedOffSwitch.disabled).toBe(false);

    // Not granted: shows Not granted + Grant access; toggle is disabled and does not start an import
    expect(notGrantedSwitch.getAttribute("aria-checked")).toBe("false");
    expect(notGrantedSwitch.disabled).toBe(true);
    expect(container.textContent).toContain("Not granted");
    expect(container.textContent).toContain("Contacts access not granted");

    await act(async () => {
      notGrantedSwitch.click();
    });
    expect(setGooglePeopleContactsEnabled).not.toHaveBeenCalled();

    // Turning Off → On when scopes are already granted re-imports without browser consent
    await act(async () => {
      grantedOffSwitch.click();
    });
    expect(setGooglePeopleContactsEnabled).toHaveBeenCalledWith(
      "acc-builtin",
      true,
    );
    expect(grantedOffSwitch.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("27 addresses imported");

    // Refresh while On
    const refreshBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh Google contacts for sam.work@example.com"]',
    )!;
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn.click();
    });
    expect(refreshGooglePeopleContacts).toHaveBeenCalledWith("acc-builtin");
    expect(container.textContent).toContain("31 addresses imported");

    // Turn On → Off
    await act(async () => {
      grantedOffSwitch.click();
    });
    expect(setGooglePeopleContactsEnabled).toHaveBeenCalledWith(
      "acc-builtin",
      false,
    );
    expect(grantedOffSwitch.getAttribute("aria-checked")).toBe("false");
    expect(
      container.querySelector(
        'button[aria-label="Refresh Google contacts for sam.work@example.com"]',
      ),
    ).toBeNull();
    expect(container.textContent).toContain(
      "Google contacts turned off and imported contacts removed.",
    );

    // Grant access on Not granted account invokes incremental consent and transitions to On
    const grantBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Grant Google contacts access for alex.personal@example.com"]',
    )!;
    expect(grantBtn).not.toBeNull();
    expect(grantBtn.textContent?.trim()).toBe("Grant access");
    await act(async () => {
      grantBtn.click();
    });
    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledWith(
      "acc-not-granted",
    );
    expect(notGrantedSwitch.getAttribute("aria-checked")).toBe("true");
    expect(notGrantedSwitch.disabled).toBe(false);
    expect(container.textContent).toContain("15 addresses imported");
  });

  it("renders partial scope grants clearly and surfaces last_error messages (#135)", async () => {
    const partialAndErrorStatus = makeSourcesStatus({
      google_people: [
        {
          account_id: "acc-saved-only",
          email: "saved.only@example.com",
          eligible: true,
          ineligible_reason: null,
          enabled: true,
          authorized: true,
          saved_contacts_granted: true,
          other_contacts_granted: false,
          synced_count: 12,
          last_synced_at: "2026-12-15T14:00:00Z",
          last_error: null,
        },
        {
          account_id: "acc-other-only",
          email: "other.only@example.com",
          eligible: true,
          ineligible_reason: null,
          enabled: true,
          authorized: true,
          saved_contacts_granted: false,
          other_contacts_granted: true,
          synced_count: 8,
          last_synced_at: "2026-12-15T14:00:00Z",
          last_error: null,
        },
        {
          account_id: "acc-err",
          email: "mismatch@example.com",
          eligible: true,
          ineligible_reason: null,
          enabled: false,
          authorized: false,
          saved_contacts_granted: false,
          other_contacts_granted: false,
          synced_count: 0,
          last_synced_at: null,
          last_error: "Signed in as a different account",
        },
      ],
    });

    const grantGooglePeopleContactsAccess = vi.fn(async () => ({
      ...partialAndErrorStatus,
      google_people: partialAndErrorStatus.google_people.map((acct) =>
        acct.account_id === "acc-err"
          ? {
              ...acct,
              last_error:
                "Google People API returned 429 Too Many Requests. Try again later.",
            }
          : acct,
      ),
    }));

    const api = createMockContactsApi({
      getContactSourcesStatus: vi.fn(async () => partialAndErrorStatus),
      grantGooglePeopleContactsAccess,
    });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    expect(container.textContent).toContain("Partial access");
    expect(container.textContent).toContain(
      "Other contacts not granted (contacts.other.readonly)",
    );
    expect(container.textContent).toContain(
      "Saved contacts not granted (contacts.readonly)",
    );
    expect(
      container.querySelector(
        'button[aria-label="Grant Google contacts access for saved.only@example.com"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        'button[aria-label="Grant Google contacts access for other.only@example.com"]',
      ),
    ).not.toBeNull();

    // Initial error text rendered in alert
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Signed in as a different account",
    );

    // Retrying Grant access updates error cleanly
    const grantErrBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Grant Google contacts access for mismatch@example.com"]',
    )!;
    await act(async () => {
      grantErrBtn.click();
    });
    expect(grantGooglePeopleContactsAccess).toHaveBeenCalledWith("acc-err");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "429 Too Many Requests",
    );
  });

  it("handles optional-source load errors and retries cleanly", async () => {
    const getContactSourcesStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error("Could not read contact source status"))
      .mockResolvedValueOnce(makeSourcesStatus());

    const api = createMockContactsApi({ getContactSourcesStatus });

    await act(async () => {
      root.render(<ContactsSettings contactsApi={api} />);
    });

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Could not read contact source status",
    );

    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    )!;
    await act(async () => {
      retryBtn.click();
    });

    expect(getContactSourcesStatus).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector(
        'button[role="switch"][aria-label="Enable macOS Contacts"]',
      ),
    ).not.toBeNull();
  });

  it("syncs persisted self-aliases on App startup in Tauri runtime (AC 7)", async () => {
    saveSelfAliases(["startup.alias@example.com", "work.alias@example.com"]);
    (
      window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }
    ).__TAURI_INTERNALS__ = {};

    const syncSpy = vi
      .spyOn(hearthApi, "setContactSelfAliases")
      .mockResolvedValue([
        "startup.alias@example.com",
        "work.alias@example.com",
      ]);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(DEFAULT_APP_CONFIG);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.11.2",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });

    await act(async () => {
      root.render(<App />);
    });

    expect(syncSpy).toHaveBeenCalledWith([
      "startup.alias@example.com",
      "work.alias@example.com",
    ]);
  });

  it("wires default Tauri runtime calls directly to hearthApi commands without logging addresses", async () => {
    (
      window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }
    ).__TAURI_INTERNALS__ = {};
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const listForgottenSpy = vi
      .spyOn(hearthApi, "listForgottenContacts")
      .mockResolvedValue([makeForgotten()[0]]);
    const restoreSpy = vi
      .spyOn(hearthApi, "restoreContact")
      .mockResolvedValue(true);
    const indexStatusSpy = vi
      .spyOn(hearthApi, "getContactIndexStatus")
      .mockResolvedValue(makeIndexStates());
    const sourcesStatusSpy = vi
      .spyOn(hearthApi, "getContactSourcesStatus")
      .mockResolvedValue(DEFAULT_CONTACT_SOURCES_STATUS);
    const setMacosSpy = vi
      .spyOn(hearthApi, "setMacosContactsEnabled")
      .mockResolvedValue({
        ...DEFAULT_CONTACT_SOURCES_STATUS,
        macos_contacts: {
          ...DEFAULT_CONTACT_SOURCES_STATUS.macos_contacts,
          enabled: true,
          permission: "authorized",
          synced_count: 5,
        },
      });

    await act(async () => {
      root.render(<ContactsSettings />);
    });

    expect(listForgottenSpy).toHaveBeenCalledTimes(1);
    expect(indexStatusSpy).toHaveBeenCalledTimes(1);
    expect(sourcesStatusSpy).toHaveBeenCalledTimes(1);

    const macSwitch = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Enable macOS Contacts"]',
    )!;
    await act(async () => {
      macSwitch.click();
    });
    expect(setMacosSpy).toHaveBeenCalledWith(true);

    const restoreBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Restore nora.quinn@example.com"]',
    )!;
    await act(async () => {
      restoreBtn.click();
    });
    expect(restoreSpy).toHaveBeenCalledWith("nora.quinn@example.com");

    const loggedText = [...logSpy.mock.calls, ...errorSpy.mock.calls]
      .flat()
      .map(String)
      .join(" ");
    expect(loggedText).not.toContain("nora.quinn@example.com");
  });

  it("syncs declared self-aliases to setContactSelfAliases when saved in SelfAliasesSettings (AC 7)", async () => {
    const syncSpy = vi
      .spyOn(hearthApi, "setContactSelfAliases")
      .mockResolvedValue(["me.alias@example.com", "team.alias@example.com"]);
    (
      window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }
    ).__TAURI_INTERNALS__ = {};

    await act(async () => {
      root.render(<SelfAliasesSettings />);
    });

    const textarea =
      container.querySelector<HTMLTextAreaElement>("#self-aliases")!;
    const saveBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Save aliases",
    )!;

    await act(async () => {
      setControlValue(
        textarea,
        "me.alias@example.com\nteam.alias@example.com",
      );
    });
    await act(async () => {
      saveBtn.click();
    });

    expect(syncSpy).toHaveBeenCalledWith([
      "me.alias@example.com",
      "team.alias@example.com",
    ]);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Aliases saved.",
    );
  });

  it("calls custom onSyncAliases callback and surfaces sync errors without losing local aliases", async () => {
    saveSelfAliases(["existing@example.com"]);
    const onSyncAliases = vi
      .fn()
      .mockResolvedValueOnce(["updated@example.com"])
      .mockRejectedValueOnce(new Error("backend unavailable"));

    await act(async () => {
      root.render(<SelfAliasesSettings onSyncAliases={onSyncAliases} />);
    });

    const textarea =
      container.querySelector<HTMLTextAreaElement>("#self-aliases")!;
    expect(textarea.value).toBe("existing@example.com");

    const saveBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Save aliases",
    )!;

    await act(async () => {
      setControlValue(textarea, "updated@example.com");
    });
    await act(async () => {
      saveBtn.click();
    });
    expect(onSyncAliases).toHaveBeenCalledWith(["updated@example.com"]);

    await act(async () => {
      setControlValue(textarea, "fallback@example.com");
    });
    await act(async () => {
      saveBtn.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Aliases saved locally, but failed to sync to the contact index.",
    );
  });
});
