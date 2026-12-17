// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, AppConfig, Space } from "../../../contracts";
import { clearAccountLocalDrafts } from "../../compose/localDraftStore";
import { setAccountSignature } from "../../compose/signatureStore";
import {
  buildCommandPaletteItems,
  filterCommandPaletteItems,
} from "../../inbox/commandPaletteModel";
import { DEFAULT_SPLIT_CATEGORIES } from "../../inbox/inboxState";
import { EMPTY_GMAIL_CLIENT_STATUS, browserGmailSetupApi } from "../../onboarding";
import { setPlatformOverrideForTest } from "../../shared/platform";
import { AiSettings } from "../AiSettings";
import { AccountsConnectionsSettings } from "../AccountsConnectionsSettings";
import { LayoutSettings } from "../LayoutSettings";
import { NotificationsSettings } from "../NotificationsSettings";
import { PrivacyControlsSettings } from "../PrivacyControlsSettings";
import { SendingSettings } from "../SendingSettings";
import { SettingsPanel } from "../SettingsPanel";
import { SpacesSettings, type SpacesSettingsApi } from "../SpacesSettings";
import { DEFAULT_APP_CONFIG } from "../configUtils";
import { getSettingsSearchItems, searchSettingsIndex } from "../settingsIndex";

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

const SAMPLE_ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function setControlValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("Settings UX Overhaul", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("localStorage", createMemoryStorage());
    setPlatformOverrideForTest("macos");
    Element.prototype.scrollIntoView = vi.fn();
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
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("filters platform-specific settings in the search catalog across macOS and Windows", () => {
    const macIds = getSettingsSearchItems("macos").map((i) => i.id);
    const winIds = getSettingsSearchItems("windows").map((i) => i.id);

    expect(macIds).toContain("contacts-macos");
    expect(macIds).not.toContain("layout-windows-tray");

    expect(winIds).toContain("layout-windows-tray");
    expect(winIds).not.toContain("contacts-macos");

    const winNetMatches = searchSettingsIndex("What Left My PC", "windows");
    expect(winNetMatches[0]?.id).toBe("network-log-root");
    expect(
      winNetMatches.every(
        (item) =>
          !item.title.includes("Mac") && !item.description.includes("macOS"),
      ),
    ).toBe(true);
  });

  it("supports / and Cmd+F search, ArrowDown/Enter jump with disclosure auto-open & highlight, and two-step Escape", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="layout"
          autoSave={false}
          onClose={onClose}
        />,
      );
    });

    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="settings-search-input"]',
    )!;
    expect(searchInput).not.toBeNull();

    // "/" focuses search input
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "/", cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(searchInput);

    // Search for aliases -> jumps into Accounts & auto-opens collapsed <details>
    await act(async () => {
      setControlValue(searchInput, "aliases");
    });
    const resultsBox = container.querySelector(
      '[data-testid="settings-search-results"]',
    )!;
    expect(resultsBox).not.toBeNull();
    expect(resultsBox.textContent).toContain("Your other email addresses");

    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    // Switched to Accounts & Connections and updated topbar breadcrumb
    expect(
      container.querySelector('[data-testid="settings-topbar-crumb"]')
        ?.textContent,
    ).toBe("Accounts & Connections");
    const aliasesSummary = container.querySelector<HTMLElement>(
      '[data-setting-id="accounts-aliases"]',
    )!;
    expect(aliasesSummary).not.toBeNull();
    const aliasesDetails = aliasesSummary.closest("details")!;
    expect(aliasesDetails).not.toBeNull();
    expect(aliasesDetails.open).toBe(true);
    expect(aliasesDetails.classList.contains("is-jump-highlight")).toBe(true);

    // Cmd+F focuses search, typing query + first Escape clears search without closing
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "f",
          metaKey: true,
          cancelable: true,
        }),
      );
    });
    expect(document.activeElement).toBe(searchInput);

    await act(async () => {
      setControlValue(searchInput, "ghost");
    });
    expect(
      container.querySelector('[data-testid="settings-search-results"]'),
    ).not.toBeNull();

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(searchInput.value).toBe("");

    // Second Escape closes Settings
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("jumps directly into AI General Intelligence subtab from search and shows breadcrumb without config.toml", async () => {
    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="accounts"
          autoSave={false}
        />,
      );
    });

    const headerText =
      container.querySelector("header.hearth-settings-topbar")?.textContent ?? "";
    expect(headerText).not.toContain("config.toml");

    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="settings-search-input"]',
    )!;
    await act(async () => {
      setControlValue(searchInput, "ghost replies");
    });

    const ghostResult = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-search-result-ai-drafting-ghost"]',
    )!;
    expect(ghostResult).not.toBeNull();

    await act(async () => {
      ghostResult.click();
    });

    expect(
      container.querySelector('[data-testid="settings-topbar-crumb"]')
        ?.textContent,
    ).toBe("AI · General Intelligence");
    expect(
      container
        .querySelector('[data-setting-id="ai-drafting-ghost"]')
        ?.classList.contains("is-jump-highlight"),
    ).toBe(true);
  });

  it("supports session Undo (button & Cmd+Z), save error Retry, and scroll-to-top on tab switch", async () => {
    let failOnce = true;
    const onSave = vi.fn(async (cfg: AppConfig) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("Disk busy");
      }
      return cfg;
    });

    function ControlledSettings() {
      const [cfg, setCfg] = useState<AppConfig>(DEFAULT_APP_CONFIG);
      return (
        <SettingsPanel
          config={cfg}
          initialTab="notifications"
          autoSave={true}
          onConfigChange={setCfg}
          onSave={onSave}
        />
      );
    }

    await act(async () => {
      root.render(<ControlledSettings />);
    });

    const masterSwitch = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Enable desktop notifications"]',
    )!;
    await act(async () => {
      masterSwitch.click();
    });

    // Save failed -> Retry button visible & recovers
    const retryBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Retry",
    );
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
    });
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Saved");

    // Undo button restores notifications.enabled = true
    const undoBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-undo-btn"]',
    )!;
    expect(undoBtn).not.toBeNull();
    await act(async () => {
      undoBtn.click();
    });
    expect(
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Enable desktop notifications"]',
        )
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    // Make another change then undo via Cmd+Z (ignored inside editable targets)
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Enable desktop notifications"]',
        )!
        .click();
    });
    const searchInput = container.querySelector<HTMLInputElement>(
      '[data-testid="settings-search-input"]',
    )!;
    searchInput.focus();
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    // Still off because focus was inside searchInput
    expect(
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Enable desktop notifications"]',
        )
        ?.getAttribute("aria-checked"),
    ).toBe("false");

    searchInput.blur();
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "z",
          metaKey: true,
          cancelable: true,
        }),
      );
    });
    expect(
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Enable desktop notifications"]',
        )
        ?.getAttribute("aria-checked"),
    ).toBe("true");

    // Scroll resets to 0 on tab switch
    const main = container.querySelector<HTMLElement>(
      "main.hearth-settings-content",
    )!;
    main.scrollTop = 240;
    const sendingTab = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".hearth-settings-tab"),
    ).find(
      (b) => b.querySelector(".hearth-settings-tab-label")?.textContent === "Sending",
    )!;
    await act(async () => {
      sendingTab.click();
    });
    expect(main.scrollTop).toBe(0);
  });

  it("renders visual density cards, segmented presets, filterable shortcuts with Snooze/Spaces, and inline Reset in LayoutSettings", () => {
    function Controlled() {
      const [cfg, setCfg] = useState<AppConfig>({
        ...DEFAULT_APP_CONFIG,
        layout: {
          ...DEFAULT_APP_CONFIG.layout,
          density: "compact",
          shortcut_map: "superhuman",
        },
      });
      return <LayoutSettings config={cfg} onChange={setCfg} />;
    }

    act(() => {
      root.render(<Controlled />);
    });

    const spaciousRadio = container.querySelector<HTMLInputElement>(
      '[data-testid="layout-density-spacious"] input[type="radio"]',
    )!;
    act(() => {
      spaciousRadio.click();
    });
    expect(spaciousRadio.checked).toBe(true);

    const gmailPreset = container.querySelector<HTMLButtonElement>(
      '[data-testid="shortcut-preset-gmail"]',
    )!;
    act(() => {
      gmailPreset.click();
    });
    expect(gmailPreset.getAttribute("aria-checked")).toBe("true");
    expect(container.textContent).toContain("Shift+U");

    // Filter shortcuts to Snooze
    const filterInput = container.querySelector<HTMLInputElement>(
      '[data-testid="shortcuts-filter-input"]',
    )!;
    act(() => {
      setControlValue(filterInput, "snooze");
    });
    expect(container.textContent).toContain("Snooze thread");
    expect(container.textContent).not.toContain("Reply All");

    // Reset defaults via inline confirmation
    act(() => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="layout-reset-btn"]')!
        .click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="layout-reset-confirm-btn"]',
        )!
        .click();
    });
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="layout-density-comfortable"] input[type="radio"]',
      )?.checked,
    ).toBe(true);
    expect(
      container
        .querySelector<HTMLButtonElement>('[data-testid="shortcut-preset-hearth"]')
        ?.getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("renders delay pills without redundant dropdown and supports account-switched signatures workspace with copy-from and live preview", () => {
    const twoAccounts: Account[] = [
      ...SAMPLE_ACCOUNTS,
      {
        id: "acc-2",
        provider: "imap",
        email: "sam@studio.example.com",
        display_name: "Sam Studio",
        created_at: "2026-12-14T09:05:00Z",
        updated_at: "2026-12-14T09:05:00Z",
      },
    ];
    setAccountSignature("acc-1", "Best,\nAlex");
    setAccountSignature("acc-2", "");

    function Controlled() {
      const [cfg, setCfg] = useState<AppConfig>(DEFAULT_APP_CONFIG);
      return (
        <SendingSettings
          config={cfg}
          accounts={twoAccounts}
          onChange={setCfg}
        />
      );
    }

    act(() => {
      root.render(<Controlled />);
    });

    expect(
      container.querySelector('[data-testid="sending-delay-select"]'),
    ).toBeNull();

    const pill60 = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-delay-pill-60"]',
    )!;
    act(() => {
      pill60.click();
    });
    expect(pill60.getAttribute("aria-pressed")).toBe("true");

    const preview1 = container.querySelector(
      '[data-testid="sending-signature-preview-acc-1"]',
    )!;
    expect(preview1).not.toBeNull();
    expect(preview1.textContent).toContain("Best,");

    // Switch to acc-2, verify empty preview, then Copy from acc-1
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sending-signature-account-acc-2"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="sending-signature-empty-acc-2"]'),
    ).not.toBeNull();

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sending-signature-copy-from"]',
        )!
        .click();
    });
    const preview2 = container.querySelector(
      '[data-testid="sending-signature-preview-acc-2"]',
    )!;
    expect(preview2).not.toBeNull();
    expect(preview2.textContent).toContain("Best,");

    // Switch back to acc-1 and Clear, verifying empty state appears
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sending-signature-account-acc-1"]',
        )!
        .click();
    });
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="sending-signature-clear-acc-1"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="sending-signature-preview-acc-1"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="sending-signature-empty-acc-1"]'),
    ).not.toBeNull();

    setAccountSignature("acc-1", "");
    setAccountSignature("acc-2", "");
    clearAccountLocalDrafts("acc-1");
  });

  it("updates Notifications summary strip, presets, and muted card state", () => {
    function Controlled() {
      const [cfg, setCfg] = useState<AppConfig>(DEFAULT_APP_CONFIG);
      return (
        <NotificationsSettings
          config={cfg}
          accounts={SAMPLE_ACCOUNTS}
          onChange={setCfg}
        />
      );
    }

    act(() => {
      root.render(<Controlled />);
    });

    expect(
      container.querySelector('[data-testid="notifications-summary-strip"]')
        ?.textContent,
    ).toContain("2 categories · All accounts · Quiet hours off");

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="notifications-preset-all"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="notifications-summary-strip"]')
        ?.textContent,
    ).toContain("categories");

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          'button[aria-label="Enable desktop notifications"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="notifications-summary-strip"]')
        ?.textContent,
    ).toContain("Desktop notifications are paused");
    expect(
      container
        .querySelector('[data-setting-id="notifications-categories"]')
        ?.classList.contains("is-muted-card"),
    ).toBe(true);
  });

  it("renders Privacy posture strip, AI posture overview bar + confidence slider, and Spaces live preview", async () => {
    const onOpenNetworkLog = vi.fn();
    act(() => {
      root.render(
        <PrivacyControlsSettings
          config={DEFAULT_APP_CONFIG}
          networkLogCount={14}
          onChange={vi.fn()}
          onOpenNetworkLog={onOpenNetworkLog}
        />,
      );
    });
    const auditTile = container.querySelector<HTMLButtonElement>(
      '[data-testid="privacy-posture-audit-btn"]',
    )!;
    expect(auditTile.textContent).toContain("14 logged");
    act(() => {
      auditTile.click();
    });
    expect(onOpenNetworkLog).toHaveBeenCalledTimes(1);

    function ControlledAi() {
      const [cfg, setCfg] = useState<AppConfig>(DEFAULT_APP_CONFIG);
      return <AiSettings config={cfg} onChange={setCfg} />;
    }
    act(() => {
      root.render(<ControlledAi />);
    });
    expect(
      container.querySelector('[data-testid="ai-posture-strip"]')?.textContent,
    ).toContain("clef-flash");

    const slider = container.querySelector<HTMLInputElement>(
      '[data-testid="classifier-confidence-slider"]',
    )!;
    act(() => {
      setControlValue(slider, "0.85");
    });
    expect(
      container.querySelector('[data-testid="classifier-confidence-badge"]')
        ?.textContent,
    ).toBe("85%");
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="classifier-confidence-input"]',
      )?.value,
    ).toBe("0.85");

    // Spaces live preview
    const spacesApi: SpacesSettingsApi = {
      listSpaces: async () => [],
      createSpace: async (req) => ({
        id: "sp-1",
        name: req.name,
        color_preset: req.color_preset,
        sort_order: 0,
        created_at: "2026-12-16T00:00:00Z",
        account_ids: [],
      }),
      updateSpace: async (req) => ({
        id: req.id,
        name: req.name,
        color_preset: req.color_preset,
        sort_order: 0,
        created_at: "2026-12-16T00:00:00Z",
        account_ids: [],
      }),
      deleteSpace: async () => {},
    };
    await act(async () => {
      root.render(
        <SpacesSettings
          accounts={SAMPLE_ACCOUNTS}
          spaces={[] as Space[]}
          spacesApi={spacesApi}
        />,
      );
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="spaces-new-btn"]')!
        .click();
    });
    const spaceNameInput = container.querySelector<HTMLInputElement>(
      '[data-testid="spaces-create-name-input"]',
    )!;
    await act(async () => {
      setControlValue(spaceNameInput, "Studio");
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="spaces-create-color-emerald"]',
        )!
        .click();
    });
    const livePreview = container.querySelector(
      '[data-testid="spaces-live-preview"]',
    )!;
    expect(livePreview.textContent).toContain("Studio");
    expect(livePreview.className).toContain("space-preset-emerald");
  });

  it("wires Accounts overview strip Diagnostics button and Command Palette Settings deep-links", async () => {
    await act(async () => {
      root.render(
        <AccountsConnectionsSettings
          accounts={SAMPLE_ACCOUNTS}
          gmailSetupApi={browserGmailSetupApi}
          initialClientStatus={{
            ...EMPTY_GMAIL_CLIENT_STATUS,
            configured: true,
            source: "keychain",
          }}
          config={DEFAULT_APP_CONFIG}
        />,
      );
    });

    const overviewStrip = container.querySelector(
      '[data-testid="accounts-overview-strip"]',
    )!;
    expect(overviewStrip.textContent).toContain("1 account connected");
    const diagBtn = Array.from(overviewStrip.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Diagnostics",
    )!;
    await act(async () => {
      diagBtn.click();
    });
    expect(
      container.querySelector<HTMLDetailsElement>(
        '[data-setting-id="accounts-diagnostics"]',
      )?.open,
    ).toBe(true);

    // Command Palette direct section deep-links
    const onOpenSettingsTab = vi.fn();
    const paletteItems = buildCommandPaletteItems({
      selectedThread: null,
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: SAMPLE_ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onOpenSettingsTab,
      onToggleTheme: vi.fn(),
    });

    const privacyMatches = filterCommandPaletteItems(
      paletteItems,
      "Settings: Privacy",
    );
    expect(privacyMatches[0]?.id).toBe("settings-privacy");
    privacyMatches[0].run();
    expect(onOpenSettingsTab).toHaveBeenCalledWith("privacy_controls");

    const classifierMatch = paletteItems.find(
      (item) => item.id === "settings-ai-classifier",
    )!;
    classifierMatch.run();
    expect(onOpenSettingsTab).toHaveBeenCalledWith("classification");
  });
});
