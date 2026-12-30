// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, ClassifierProfile, DraftProfile } from "../../../contracts";
import { EMPTY_GMAIL_CLIENT_STATUS, browserGmailSetupApi } from "../../onboarding";
import { SelfAliasesSettings } from "../SelfAliasesSettings";
import {
  AccountsConnectionsSettings,
  DEFAULT_APP_CONFIG,
  KeychainSecretControl,
  LayoutSettings,
  SettingsPanel,
  addFallbackItem,
  deleteClassifierProfile,
  deleteDraftProfile,
  duplicateClassifierProfile,
  duplicateDraftProfile,
  isClassifierProfileBlockedByLocalOnly,
  moveFallbackItem,
  removeFallbackItem,
  reorderFallbackList,
  sanitizeClassifierProfile,
  sanitizeDraftProfile,
  stripSecretsFromConfig,
  upsertClassifierProfile,
  upsertDraftProfile,
  validateAppConfig,
} from "../index";

describe("Settings profile CRUD & secret stripping", () => {
  it("strips accidental secret fields from profiles and AppConfig (Hard Rule #2)", () => {
    const dirtyClassifier = {
      kind: "jev",
      model: "jev-latest",
      keychain_item: "hearth.jev",
      api_key: "sk-must-never-persist",
      secret: "top-secret",
      token: "oauth-token",
    } as unknown as ClassifierProfile;

    const cleanClassifier = sanitizeClassifierProfile(
      dirtyClassifier as ClassifierProfile & Record<string, unknown>,
    );
    expect(cleanClassifier).toEqual({
      kind: "jev",
      base_url: null,
      model: "jev-latest",
      keychain_item: "hearth.jev",
    });
    expect("api_key" in cleanClassifier).toBe(false);
    expect("secret" in cleanClassifier).toBe(false);
    expect("token" in cleanClassifier).toBe(false);

    const dirtyDraft = {
      kind: "openai_compatible",
      base_url: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      keychain_item: "hearth.draft.local",
      apiKey: "sk-leak",
    } as unknown as DraftProfile;

    const cleanDraft = sanitizeDraftProfile(
      dirtyDraft as DraftProfile & Record<string, unknown>,
    );
    expect("apiKey" in cleanDraft).toBe(false);

    const dirtyConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        profiles: {
          ...DEFAULT_APP_CONFIG.classifier.profiles,
          jev: dirtyClassifier,
        },
      },
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        profiles: {
          ...DEFAULT_APP_CONFIG.drafting.profiles,
          local: dirtyDraft,
        },
      },
    };

    const stripped = stripSecretsFromConfig(dirtyConfig);
    const serialized = JSON.stringify(stripped);
    expect(serialized).not.toContain("sk-must-never-persist");
    expect(serialized).not.toContain("top-secret");
    expect(serialized).not.toContain("oauth-token");
    expect(serialized).not.toContain("sk-leak");
    expect(stripped.classifier.profiles.jev.keychain_item).toBe("hearth.jev");
  });

  it("adds, renames, duplicates, and deletes classifier profiles cleanly", () => {
    const added = upsertClassifierProfile(DEFAULT_APP_CONFIG, "lan-backup", {
      kind: "jev_compatible",
      base_url: "http://192.0.2.5:8081",
      model: "clef-flash",
      keychain_item: null,
    });
    expect(added.classifier.profiles["lan-backup"]).toBeDefined();

    const renamed = upsertClassifierProfile(
      added,
      "lan-main",
      added.classifier.profiles["lan-backup"],
      "lan-backup",
    );
    expect(renamed.classifier.profiles["lan-backup"]).toBeUndefined();
    expect(renamed.classifier.profiles["lan-main"]).toBeDefined();

    const dup = duplicateClassifierProfile(renamed, "jev");
    expect(dup.newId).toBe("jev-copy");
    expect(dup.config.classifier.profiles["jev-copy"].keychain_item).toBe(
      "hearth.jev-copy",
    );

    const deleted = deleteClassifierProfile(dup.config, "local");
    expect(deleted.classifier.profiles.local).toBeUndefined();
    expect(deleted.classifier.active).toBe("off");
    expect(deleted.classifier.compare?.enabled).toBe(false);
  });

  it("duplicates and deletes drafting profiles cleanly", () => {
    const added = upsertDraftProfile(DEFAULT_APP_CONFIG, "strix", {
      kind: "openai_compatible",
      base_url: "http://192.0.2.10:8081/v1",
      model: "qwen2.5-14b-instruct",
      keychain_item: "hearth.draft.strix",
    });
    const dup = duplicateDraftProfile(added, "strix");
    expect(dup.newId).toBe("strix-copy");
    expect(dup.config.drafting.profiles["strix-copy"].keychain_item).toBe(
      "hearth.draft.strix-copy",
    );

    const afterDelete = deleteDraftProfile(dup.config, "strix-copy");
    expect(afterDelete.drafting.profiles["strix-copy"]).toBeUndefined();
  });
});

describe("Fallback chain reordering & validation", () => {
  it("reorders, moves, adds, and removes fallback items safely", () => {
    const initial = ["strix", "local", "jev"];
    expect(reorderFallbackList(initial, 0, 2)).toEqual([
      "local",
      "jev",
      "strix",
    ]);
    expect(moveFallbackItem(initial, 1, -1)).toEqual(["local", "strix", "jev"]);
    expect(moveFallbackItem(initial, 0, -1)).toEqual(initial);
    expect(addFallbackItem(initial, "off")).toEqual([
      "strix",
      "local",
      "jev",
      "off",
    ]);
    expect(addFallbackItem(initial, "local")).toEqual(initial);
    expect(removeFallbackItem(initial, 1)).toEqual(["strix", "jev"]);
  });

  it("validates AppConfig invariants and local_only_mode blocking", () => {
    expect(validateAppConfig(DEFAULT_APP_CONFIG)).toEqual([]);

    const badConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        min_confidence: 1.5,
        active: "missing-provider",
      },
    };
    const errors = validateAppConfig(badConfig);
    expect(errors.length).toBeGreaterThanOrEqual(2);

    const localOnlyConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      privacy: {
        ...DEFAULT_APP_CONFIG.privacy,
        local_only_mode: true,
      },
    };
    expect(
      isClassifierProfileBlockedByLocalOnly(
        localOnlyConfig,
        localOnlyConfig.classifier.profiles.jev,
      ),
    ).toBe(true);
    expect(
      isClassifierProfileBlockedByLocalOnly(
        localOnlyConfig,
        {
          kind: "jev_compatible",
          base_url: "http://studio.local:8081",
          model: "clef-flash",
          keychain_item: null,
        },
      ),
    ).toBe(false);
    expect(
      isClassifierProfileBlockedByLocalOnly(
        localOnlyConfig,
        localOnlyConfig.classifier.profiles.local,
      ),
    ).toBe(false);
  });
});

describe("SettingsPanel SSR smoke tests", () => {
  it("renders 2-column SettingsPanel with unified AI sidebar tab and Classifier details", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "ai",
        autoSave: false,
      }),
    );
    expect(html).toContain("Back to Inbox");
    expect(html).toContain("General");
    expect(html).toContain("Privacy &amp; App");
    expect(html).toContain(">AI<");
    expect(html).not.toContain("AI Classification");
    expect(html).not.toContain("AI Drafting");
    expect(html).toContain("Sorter");
    expect(html).toContain("Drafting");
    expect(html).toContain("Notifications");
    expect(html).toContain("Appearance &amp; Shortcuts");
    expect(html).toContain(">Privacy<");
    expect(html).toContain("What Left My Mac");
    expect(html).toContain("Updates");
    expect(html.slice(0, html.indexOf("</header>"))).not.toContain("config.toml");
    expect(html).toContain("Stays on this Mac");
    expect(html).not.toContain("Stays on your network");
    expect(html).toContain("Sends email text");
    expect(html).not.toContain("Sends email text to ");
    expect(html).toContain("api.openai.com");
    expect(html).toContain("Save to Keychain");
    expect(html).toContain("Test connection");

    const lanHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: {
          ...DEFAULT_APP_CONFIG,
          classifier: {
            ...DEFAULT_APP_CONFIG.classifier,
            profiles: {
              ...DEFAULT_APP_CONFIG.classifier.profiles,
              homelab: {
                kind: "jev_compatible",
                base_url: "http://studio.local:8081",
                model: "clef-flash",
                keychain_item: null,
              },
            },
          },
        },
        initialTab: "ai",
        autoSave: false,
      }),
    );
    expect(lanHtml).toContain("Stays on your network");
  });

  it("maps legacy initialTab='classification' and 'drafting' to the unified AI section", () => {
    const clfHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "classification",
        autoSave: false,
      }),
    );
    expect(clfHtml).toContain("Classifier Profiles");
    expect(clfHtml).toContain("Stays on this Mac");

    const draftHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "drafting",
        autoSave: false,
      }),
    );
    expect(draftHtml).toContain("Manual Send Only");
    expect(draftHtml).toContain("Auto-suggest ghost replies");
    expect(draftHtml).toContain("openai_compatible");
    expect(draftHtml).toContain("qwen2.5:7b");
    expect(draftHtml).toContain("Test connection");
  });

  it("renders Notifications, Layout & Shortcuts (including Ctrl+` and Ctrl+1..9), and Privacy & Controls tabs", () => {
    const notifHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "notifications",
        autoSave: false,
      }),
    );
    expect(notifHtml).toContain("Quiet Hours");
    expect(notifHtml).toContain("needs-reply");

    const layoutHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "layout",
        autoSave: false,
      }),
    );
    expect(layoutHtml).not.toContain("data-palette=");
    expect(layoutHtml).not.toContain('name="color-palette"');
    expect(layoutHtml).toContain("Smoked Glass &amp; Graphite");
    expect(layoutHtml).toContain("Frosted Glass &amp; Mist Grey");
    expect(layoutHtml).toContain("Previous / Next category");
    expect(layoutHtml).toContain("Ctrl+`");
    expect(layoutHtml).toContain("Ctrl+1–9");
    expect(layoutHtml).toContain("Split Inbox tabs");
    expect(layoutHtml).toContain("Group mail into AI-classified categories in the sidebar.");
    for (const keycap of [
      "/",
      "⌘K",
      "←",
      "→",
      "X",
      "Shift+J",
      "Shift+K",
      "Delete",
      "D",
      "V",
      "R",
      "A",
      "F",
      "Space",
      "Shift+Space",
      "C",
      "S",
      "U",
      "L",
      "?",
      "⌘,",
    ]) {
      expect(layoutHtml).toContain(`>${keycap}<`);
    }

    const privacyHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "privacy_controls",
        autoSave: false,
      }),
    );
    expect(privacyHtml).toContain("local_only_mode");
    expect(privacyHtml).toContain("Load remote images automatically");
    expect(privacyHtml).toContain("load_remote_images_by_default");
    expect(privacyHtml).toContain("Open What Left My Mac");

    const networkHtml = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "network_log",
        networkEntries: [],
        autoSave: false,
      }),
    );
    expect(networkHtml).toContain("What Left My Mac");
    expect(networkHtml).toContain("hearth-settings-content is-wide");
    expect(networkHtml).toContain("hearth-settings-content-inner is-wide");
    expect(networkHtml).toContain("Total Requests");
    expect(networkHtml).toContain("Inspect recent requests");
    expect(networkHtml).toContain("No outbound network requests recorded yet.");
  });

  it("renders KeychainSecretControl status without leaking secrets", () => {
    const storedHtml = renderToStaticMarkup(
      createElement(KeychainSecretControl, {
        itemKey: "hearth.jev",
        suggestedItemKey: "hearth.jev",
        initialHasSecret: true,
      }),
    );
    expect(storedHtml).toContain("Stored in Keychain");
    expect(storedHtml).toContain("Remove Keychain secret");
    expect(storedHtml).toContain("hearth.jev");

    const unsetHtml = renderToStaticMarkup(
      createElement(KeychainSecretControl, {
        itemKey: null,
        suggestedItemKey: "hearth.strix",
        initialHasSecret: false,
      }),
    );
    expect(unsetHtml).toContain("Not set");
    expect(unsetHtml).toContain("Save to Keychain");
  });

  it("compartments OAuth setup, aliases, and diagnostics cleanly in Accounts & Connections", () => {
    const unconfiguredHtml = renderToStaticMarkup(
      createElement(AccountsConnectionsSettings, {
        accounts: [],
        gmailSetupApi: browserGmailSetupApi,
        initialClientStatus: EMPTY_GMAIL_CLIENT_STATUS,
        config: DEFAULT_APP_CONFIG,
        onConfigChange: () => {},
        onRerunSetup: async () => "opened" as const,
      }),
    );
    expect(unconfiguredHtml).not.toContain("hearth-embedded-disclosure");
    expect(unconfiguredHtml).not.toContain("hearth-checklist-steps");
    expect(unconfiguredHtml).toContain("Connection diagnostics");
    expect(unconfiguredHtml).toContain("Re-run first-run setup");

    const configuredHtml = renderToStaticMarkup(
      createElement(AccountsConnectionsSettings, {
        accounts: [],
        gmailSetupApi: browserGmailSetupApi,
        initialClientStatus: { hearth_oauth_available: true },
        aliasesSection: createElement(SelfAliasesSettings),
      }),
    );
    expect(configuredHtml).toContain("Sign in with Google");
    expect(configuredHtml).not.toContain("Custom Google OAuth");
    expect(configuredHtml).toContain('<details class="hearth-disclosure-card">');
    expect(configuredHtml).toContain("Your other email addresses");
  });
});

describe("Appearance theme & backward-compatible config.layout.palette", () => {
  it("defaults theme to system and renders System, Dark, and Light theme choices without a palette picker", () => {
    expect(DEFAULT_APP_CONFIG.layout.theme).toBe("system");

    for (const theme of ["system", "dark", "light"] as const) {
      const config = stripSecretsFromConfig({
        ...DEFAULT_APP_CONFIG,
        layout: { ...DEFAULT_APP_CONFIG.layout, theme },
      });
      expect(config.layout.theme).toBe(theme);

      const html = renderToStaticMarkup(
        createElement(LayoutSettings, { config, onChange: () => {} }),
      );
      expect(html).not.toContain('name="color-palette"');
      expect(html).not.toContain("data-palette=");

      const radios = html.match(/<input[^>]+name="appearance-theme"[^>]*>/g) ?? [];
      expect(radios).toHaveLength(3);
      const checked = radios.filter((input) => input.includes("checked"));
      expect(checked).toHaveLength(1);
      expect(checked[0]).toContain(`value="${theme}"`);
    }
  });

  it("passes legacy config.layout.palette values through cleanly when present or absent", () => {
    for (const palette of ["hearth", "pine", "indigo"] as const) {
      const candidate: AppConfig = {
        ...DEFAULT_APP_CONFIG,
        layout: { ...DEFAULT_APP_CONFIG.layout, palette },
      };
      const sanitized = stripSecretsFromConfig(candidate);
      expect(sanitized.layout.palette).toBe(palette);
      expect(validateAppConfig(sanitized)).toEqual([]);
    }

    const layoutWithoutPalette = { ...DEFAULT_APP_CONFIG.layout };
    delete layoutWithoutPalette.palette;
    const sanitizedOmitted = stripSecretsFromConfig({
      ...DEFAULT_APP_CONFIG,
      layout: layoutWithoutPalette,
    });
    expect(sanitizedOmitted.layout.palette).toBe("indigo");
    expect(validateAppConfig(sanitizedOmitted)).toEqual([]);
  });

  it("defaults classifier and drafting to off with no cloud fallback and auto_draft_on_reply to false while preserving existing saved settings", () => {
    expect(DEFAULT_APP_CONFIG.classifier.active).toBe("off");
    expect(DEFAULT_APP_CONFIG.classifier.fallback).toEqual([]);
    expect(DEFAULT_APP_CONFIG.drafting.active).toBe("off");
    expect(DEFAULT_APP_CONFIG.drafting.fallback).toEqual([]);
    expect(DEFAULT_APP_CONFIG.drafting.auto_draft_on_reply).toBe(false);
    expect(DEFAULT_APP_CONFIG.privacy.load_remote_images_by_default).toBe(true);

    const legacyDrafting = {
      ...DEFAULT_APP_CONFIG.drafting,
    } as Partial<AppConfig["drafting"]>;
    delete legacyDrafting.auto_draft_on_reply;
    const legacyPrivacy = {
      ...DEFAULT_APP_CONFIG.privacy,
    } as Partial<AppConfig["privacy"]>;
    delete legacyPrivacy.load_remote_images_by_default;

    const hydrated = stripSecretsFromConfig({
      ...DEFAULT_APP_CONFIG,
      drafting: legacyDrafting as AppConfig["drafting"],
      privacy: legacyPrivacy as AppConfig["privacy"],
    });
    expect(hydrated.drafting.auto_draft_on_reply).toBe(false);
    expect(hydrated.privacy.load_remote_images_by_default).toBe(true);

    // Existing saved install with cloud classifier + auto_draft_on_reply: true retains its settings
    const existingSaved = stripSecretsFromConfig({
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        active: "jev",
        fallback: ["jev"],
      },
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        auto_draft_on_reply: true,
      },
      privacy: {
        ...DEFAULT_APP_CONFIG.privacy,
        load_remote_images_by_default: false,
      },
    });
    expect(existingSaved.classifier.active).toBe("jev");
    expect(existingSaved.classifier.fallback).toEqual(["jev"]);
    expect(existingSaved.drafting.auto_draft_on_reply).toBe(true);
    expect(existingSaved.privacy.load_remote_images_by_default).toBe(false);
  });
});

describe("SettingsPanel keyboard navigation", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function activeTabLabel(): string | null {
    const active = container.querySelector<HTMLButtonElement>(
      '.hearth-settings-tab[aria-current="page"] .hearth-settings-tab-label',
    );
    return active?.textContent ?? null;
  }

  it("cycles through all Settings sections with ArrowDown and ArrowUp and keeps the active tab in view", async () => {
    const scrollIntoViewMock = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          config: DEFAULT_APP_CONFIG,
          initialTab: "accounts",
          autoSave: false,
        }),
      );
    });

    expect(activeTabLabel()).toBe("Accounts & Connections");

    const expectedOrder = [
      "Spaces",
      "Calendar",
      "Contacts",
      "Sending",
      "AI",
      "Notifications",
      "Appearance & Shortcuts",
      "Privacy",
      "What Left My Mac",
      "Updates",
      "Accounts & Connections",
    ];

    for (const label of expectedOrder) {
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true }),
        );
      });
      expect(activeTabLabel()).toBe(label);
    }

    expect(scrollIntoViewMock).toHaveBeenCalledWith({ block: "nearest" });

    // ArrowUp wraps back to Updates
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowUp", cancelable: true }),
      );
    });
    expect(activeTabLabel()).toBe("Updates");
  });

  it("ignores ArrowDown and ArrowUp while focus is inside input, textarea, select, or contenteditable", async () => {
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          config: DEFAULT_APP_CONFIG,
          initialTab: "ai",
          autoSave: false,
        }),
      );
    });

    expect(activeTabLabel()).toBe("AI");

    const input = container.querySelector<HTMLInputElement>(
      "#classifier-timeout-input",
    )!;
    const select = container.querySelector<HTMLSelectElement>(
      "#classifier-active-select",
    )!;
    const editable = document.createElement("div");
    editable.setAttribute("contenteditable", "true");
    editable.tabIndex = 0;
    container.appendChild(editable);

    for (const el of [input, select, editable]) {
      el.focus();
      act(() => {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(activeTabLabel()).toBe("AI");
    }

    // Also test textarea on Accounts tab (SelfAliasesSettings)
    await act(async () => {
      root.render(
        createElement(SettingsPanel, {
          config: DEFAULT_APP_CONFIG,
          initialTab: "accounts",
          autoSave: false,
        }),
      );
    });
    const textarea = container.querySelector<HTMLTextAreaElement>("#self-aliases")!;
    textarea.focus();
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(activeTabLabel()).toBe("Accounts & Connections");
  });

  it("closes Settings on Escape unless defaultPrevented by a nested dialog/picker", () => {
    const onClose = vi.fn();

    act(() => {
      root.render(
        createElement(SettingsPanel, {
          config: DEFAULT_APP_CONFIG,
          initialTab: "layout",
          autoSave: false,
          onClose,
        }),
      );
    });

    const handledEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    handledEvent.preventDefault();
    act(() => {
      window.dispatchEvent(handledEvent);
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
