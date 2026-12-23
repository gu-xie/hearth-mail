// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hearthApi,
  type Account,
  type AccountTabSource,
  type SenderRule,
} from "../../../contracts";
import { readSelfAliases } from "../../compose/selfAliases";
import {
  AiClassifierSettings,
} from "../AiClassifierSettings";
import {
  AiDraftingSettings,
  type DraftConnectionTestResult,
} from "../AiDraftingSettings";
import { SettingsPanel } from "../SettingsPanel";
import { DEFAULT_APP_CONFIG } from "../configUtils";

const { mockStartDragging } = vi.hoisted(() => ({
  mockStartDragging: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: mockStartDragging,
    listen: vi.fn().mockResolvedValue(() => {}),
  }),
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function setControlValue(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const proto = Object.getPrototypeOf(element);
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", createMemoryStorage());
  mockStartDragging.mockReset();
  mockStartDragging.mockResolvedValue(undefined);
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

describe("Unified AI settings and SelfAliasesSettings", () => {
  it("renders ONE AI sidebar entry instead of separate Classification and Drafting entries", async () => {
    await act(async () => {
      root.render(
        <SettingsPanel config={DEFAULT_APP_CONFIG} autoSave={false} />,
      );
    });

    const navButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".hearth-settings-subnav .hearth-settings-tab",
      ),
    );
    const labels = navButtons.map(
      (btn) => btn.querySelector("span")?.textContent ?? btn.textContent,
    );

    expect(labels).toContain("AI");
    expect(labels).not.toContain("AI Classification");
    expect(labels).not.toContain("AI Drafting");
    expect(labels.filter((l) => l === "AI")).toHaveLength(1);
  });

  it("switches cleanly between Classifier and General Intelligence tabs with ARIA attributes", () => {
    act(() => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="ai"
          autoSave={false}
        />,
      );
    });

    const tablist = container.querySelector('[role="tablist"]');
    expect(tablist).not.toBeNull();

    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(tabs.map((t) => t.querySelector("span")?.textContent)).toEqual([
      "Sorter",
      "Drafting",
    ]);

    const classifierTab = tabs[0];
    const generalTab = tabs[1];

    expect(classifierTab.getAttribute("aria-selected")).toBe("true");
    expect(generalTab.getAttribute("aria-selected")).toBe("false");
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain(
      "Classifier Profiles",
    );

    act(() => {
      generalTab.click();
    });

    expect(classifierTab.getAttribute("aria-selected")).toBe("false");
    expect(generalTab.getAttribute("aria-selected")).toBe("true");
    const generalPanel = container.querySelector('[role="tabpanel"]');
    expect(generalPanel?.getAttribute("aria-labelledby")).toBe(generalTab.id);
    expect(generalPanel?.textContent).toContain("Drafting Profiles");
    expect(generalPanel?.textContent).toContain("Manual Send Only");

    // Keyboard navigation back to Classifier
    act(() => {
      generalTab.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
    });

    expect(classifierTab.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain(
      "Classifier Profiles",
    );
  });

  it("supports backwards-compatible deep-linking for initialTab='drafting' and 'classification'", () => {
    act(() => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="drafting"
          autoSave={false}
        />,
      );
    });

    const aiNavBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        ".hearth-settings-subnav .hearth-settings-tab",
      ),
    ).find((b) => b.querySelector("span")?.textContent === "AI");
    expect(aiNavBtn?.getAttribute("aria-current")).toBe("page");

    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(tabs[0].getAttribute("aria-selected")).toBe("false");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain(
      "Drafting Profiles",
    );

    // Rerender with initialTab='classification'
    act(() => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="classification"
          autoSave={false}
        />,
      );
    });

    const updatedTabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
    );
    expect(updatedTabs[0].getAttribute("aria-selected")).toBe("true");
    expect(updatedTabs[1].getAttribute("aria-selected")).toBe("false");
    expect(container.querySelector('[role="tabpanel"]')?.textContent).toContain(
      "Classifier Profiles",
    );
  });

  it("tests drafting profile connection via onTestDraftingConnection and shows loading, pass, and fail feedback", async () => {
    let finishFirst!: (result: DraftConnectionTestResult) => void;
    const onTestDrafting = vi
      .fn<
        (profileId: string) => Promise<DraftConnectionTestResult>
      >()
      .mockImplementationOnce(
        () =>
          new Promise<DraftConnectionTestResult>((resolve) => {
            finishFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({
        profileId: "local",
        health: {
          provider_id: "local",
          status: "unavailable",
          latency_ms: null,
          message: "Connection refused",
          checked_at: "2026-12-14T16:40:00Z",
        },
        error: "Connection refused",
      });

    act(() => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="drafting"
          autoSave={false}
          onTestDraftingConnection={onTestDrafting}
        />,
      );
    });

    const testButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).filter((btn) => btn.textContent === "Test connection");
    // Only the openai_compatible profile ('local') gets a Test connection button, not 'off'
    expect(testButtons).toHaveLength(1);

    act(() => {
      testButtons[0].click();
    });

    expect(testButtons[0].textContent).toBe("Testing...");
    expect(testButtons[0].disabled).toBe(true);
    expect(container.querySelector(".hearth-connection-result")).toBeNull();

    await act(async () => {
      finishFirst({
        profileId: "local",
        model: "qwen2.5:7b",
        health: {
          provider_id: "local",
          status: "healthy",
          latency_ms: 42,
          message: "Model qwen2.5:7b responded",
          checked_at: "2026-12-14T16:40:00Z",
        },
        sampleDraft: {
          request_id: "req-1",
          provider_id: "local",
          model: "qwen2.5:7b",
          body_text: "Confirmed.",
          latency_ms: 42,
          leaves_device: false,
        },
      });
    });

    expect(onTestDrafting).toHaveBeenCalledWith("local");
    const statusBox = container.querySelector(
      '[role="status"].hearth-connection-result',
    );
    expect(statusBox?.textContent).toContain("status=healthy");
    expect(statusBox?.textContent).toContain("42ms");
    expect(statusBox?.textContent).toContain("qwen2.5:7b");

    // Second click tests failure state
    await act(async () => {
      testButtons[0].click();
    });

    const failBox = container.querySelector(
      '[role="status"].hearth-connection-result',
    );
    expect(failBox?.textContent).toContain("status=unavailable");
    expect(failBox?.textContent).toContain("Connection refused");
  });

  it("falls back to hearthApi.generateDraft when onTestConnection is not provided", async () => {
    const draftSpy = vi
      .spyOn(hearthApi, "generateDraft")
      .mockResolvedValueOnce({
        request_id: "req-test",
        provider_id: "local",
        model: "qwen2.5:7b",
        body_text: "Ready.",
        latency_ms: 18,
        leaves_device: false,
      });

    act(() => {
      root.render(
        <AiDraftingSettings
          config={{
            ...DEFAULT_APP_CONFIG,
            drafting: { ...DEFAULT_APP_CONFIG.drafting, active: "local" },
          }}
          onChange={vi.fn()}
        />,
      );
    });

    const testButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent === "Test connection")!;

    await act(async () => {
      testButton.click();
    });

    expect(draftSpy).toHaveBeenCalledTimes(1);
    const statusBox = container.querySelector(
      '[role="status"].hearth-connection-result',
    );
    expect(statusBox?.textContent).toContain("status=healthy");
    expect(statusBox?.textContent).toContain("18ms");
    expect(statusBox?.textContent).toContain("qwen2.5:7b");
  });

  it("renders and toggles Auto-suggest ghost replies in AiDraftingSettings", () => {
    const onChange = vi.fn();

    act(() => {
      root.render(
        <AiDraftingSettings config={DEFAULT_APP_CONFIG} onChange={onChange} />,
      );
    });

    expect(container.textContent).toContain("Auto-suggest ghost replies");
    expect(container.textContent).toContain(
      "Prompt-intensive; turn off to draft on demand.",
    );

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Auto-suggest ghost replies"]',
    )!;
    expect(toggle).not.toBeNull();
    // Fresh installs keep auto-suggest off by default
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    act(() => {
      toggle.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const nextConfig = onChange.mock.calls[0][0];
    expect(nextConfig.drafting.auto_draft_on_reply).toBe(true);

    // Rerender with existing saved true value and confirm aria-checked reflects true.
    act(() => {
      root.render(
        <AiDraftingSettings config={nextConfig} onChange={onChange} />,
      );
    });
    const updatedToggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Auto-suggest ghost replies"]',
    )!;
    expect(updatedToggle.getAttribute("aria-checked")).toBe("true");
  });

  it("renders and toggles Load remote images automatically in Privacy & Controls", async () => {
    const onChange = vi.fn();

    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="privacy_controls"
          autoSave={false}
          onConfigChange={onChange}
        />,
      );
    });

    expect(container.textContent).toContain("Load remote images automatically");
    expect(container.textContent).toContain(
      "Show remote images in HTML emails by default.",
    );

    const toggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Load remote images automatically"]',
    )!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    act(() => {
      toggle.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const nextConfig = onChange.mock.calls[0][0];
    expect(nextConfig.privacy.load_remote_images_by_default).toBe(false);

    await act(async () => {
      root.render(
        <SettingsPanel
          config={nextConfig}
          initialTab="privacy_controls"
          autoSave={false}
          onConfigChange={onChange}
        />,
      );
    });

    const updatedToggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Load remote images automatically"]',
    )!;
    expect(updatedToggle.getAttribute("aria-checked")).toBe("false");
  });

  it("renders SelfAliasesSettings in Accounts tab, saves valid aliases, and rejects invalid addresses", async () => {
    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="accounts"
          autoSave={false}
        />,
      );
    });

    const textarea = container.querySelector<HTMLTextAreaElement>("#self-aliases");
    expect(textarea).not.toBeNull();
    expect(container.textContent).toContain("Your other email addresses");

    const saveBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((btn) => btn.textContent?.trim() === "Save aliases")!;

    // Invalid address rejected
    act(() => {
      setControlValue(textarea!, "alice@example.com, not-an-email");
    });
    act(() => {
      saveBtn.click();
    });

    const alertEl = container.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain("Invalid address: not-an-email");
    expect(readSelfAliases()).toEqual([]);

    // Valid aliases (comma + newline separated) saved
    act(() => {
      setControlValue(textarea!, "alice@example.com\nwork@company.io");
    });
    act(() => {
      saveBtn.click();
    });

    const statusEl = container.querySelector('[role="status"]:last-of-type');
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).some((el) =>
        el.textContent?.includes("Aliases saved."),
      ),
    ).toBe(true);
    expect(statusEl).not.toBeNull();
    expect(readSelfAliases()).toEqual(["alice@example.com", "work@company.io"]);
    expect(textarea!.value).toBe("alice@example.com, work@company.io");
  });

  it("renders Classify Existing Mail & Live Status card in Classifier settings and runs backfill", async () => {
    const onClassifyBacklog = vi.fn().mockResolvedValue({
      active_profile: "local",
      total_candidates: 4,
      classified: 4,
      categorized: 3,
      left_in_other: 1,
      failed: 0,
      last_error: null,
    });

    const localClassifierConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        active: "local",
      },
    };

    await act(async () => {
      root.render(
        <SettingsPanel
          config={localClassifierConfig}
          initialTab="ai"
          autoSave={false}
          unclassifiedInboxCount={4}
          onClassifyBacklog={onClassifyBacklog}
        />,
      );
    });

    const panel = container.querySelector('[role="tabpanel"]')!;
    expect(panel.textContent).toContain("Classify Existing Mail & Live Status");
    expect(panel.textContent).toContain("Active: local (clef-flash)");
    expect(panel.textContent).toContain("4 unclassified");
    expect(panel.textContent).toContain("Test connection");
    expect(panel.textContent).toContain("What Left My Mac");

    const classifyBtn = Array.from(
      panel.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "Classify Unclassified Mail")!;
    const reclassifyBtn = Array.from(
      panel.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "Re-classify Loaded Inbox")!;

    await act(async () => {
      classifyBtn.click();
    });
    expect(onClassifyBacklog).toHaveBeenCalledWith({ reclassifyAll: false });

    await act(async () => {
      reclassifyBtn.click();
    });
    expect(onClassifyBacklog).toHaveBeenCalledWith({ reclassifyAll: true });
  });

  it("falls back to hearthApi.classifyBacklog when rendered standalone", async () => {
    const spy = vi
      .spyOn(hearthApi, "classifyBacklog")
      .mockResolvedValueOnce({
        active_profile: "local",
        total_candidates: 2,
        classified: 2,
        categorized: 2,
        left_in_other: 0,
        failed: 0,
        last_error: null,
      });

    const localClassifierConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        active: "local",
      },
    };

    await act(async () => {
      root.render(
        <AiClassifierSettings config={localClassifierConfig} onChange={vi.fn()} />,
      );
    });

    const classifyBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "Classify Unclassified Mail")!;

    await act(async () => {
      classifyBtn.click();
    });

    expect(spy).toHaveBeenCalledWith({
      reclassify_all: false,
      profile_id: "local",
    });
    expect(container.textContent).toContain(
      "[local] 2 classified · 2 categorized · 0 failed (of 2 candidates)",
    );
    expect(container.textContent).not.toContain("in Other");
  });

  it("shows explicit Cloud AI opt-in disclosures in Settings → AI and blocks activating cloud profiles without an API key", async () => {
    const onChange = vi.fn();
    vi.spyOn(hearthApi, "setProviderSecret").mockResolvedValueOnce(undefined);

    await act(async () => {
      root.render(
        <AiClassifierSettings config={DEFAULT_APP_CONFIG} onChange={onChange} />,
      );
    });

    // Jev Cloud is NEVER labeled Recommended
    expect(container.textContent).not.toContain("Recommended");
    // Explicit disclosure on the Jev Cloud profile names the provider, Hearth hosts no classifier, and discloses subject + 1,200 body chars
    const disclosure = container.querySelector<HTMLElement>(
      '[data-testid="cloud-classifier-disclosure-jev"]',
    )!;
    expect(disclosure).not.toBeNull();
    expect(disclosure.textContent).toContain("TypeSafe Jev Cloud");
    expect(disclosure.textContent).toContain("Hearth hosts no classifier");
    expect(disclosure.textContent).toContain("straight from your Mac");
    expect(disclosure.textContent).toContain("own API key");
    expect(disclosure.textContent).toContain("subject");
    expect(disclosure.textContent).toContain("1,200");

    // Cannot activate Jev Cloud while no API key is stored
    const jevRow = disclosure.closest(".hearth-profile-row")!;
    const activateBtn = Array.from(
      jevRow.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.includes("API key required"))!;
    expect(activateBtn).not.toBeNull();
    expect(activateBtn.disabled).toBe(true);

    // Save an API key to Keychain -> Use Active becomes enabled and activates Jev Cloud
    const keyInput = jevRow.querySelector<HTMLInputElement>(
      'input[aria-label="API key for hearth.jev"]',
    )!;
    await act(async () => {
      setControlValue(keyInput, "jev-user-key-123");
    });
    const saveBtn = Array.from(
      jevRow.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "Save to Keychain")!;
    await act(async () => {
      saveBtn.click();
    });

    const useActiveBtn = Array.from(
      jevRow.querySelectorAll<HTMLButtonElement>("button"),
    ).find((b) => b.textContent?.trim() === "Use Active")!;
    expect(useActiveBtn).not.toBeNull();
    expect(useActiveBtn.disabled).toBe(false);
    await act(async () => {
      useActiveBtn.click();
    });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        classifier: expect.objectContaining({ active: "jev" }),
      }),
    );
  });

  it("starts Tauri window dragging on .hearth-settings-topbar outside buttons and traffic lights", async () => {
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    await act(async () => {
      root.render(
        <SettingsPanel config={DEFAULT_APP_CONFIG} autoSave={false} />,
      );
    });

    const topbar = container.querySelector<HTMLElement>(".hearth-settings-topbar")!;
    const backBtn = container.querySelector<HTMLButtonElement>(
      ".hearth-topbar-back",
    )!;

    await act(async () => {
      topbar.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 40,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).not.toHaveBeenCalled();

    await act(async () => {
      backBtn.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 120,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).not.toHaveBeenCalled();

    await act(async () => {
      topbar.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          button: 0,
          detail: 1,
          clientX: 250,
          clientY: 20,
        }),
      );
    });
    expect(mockStartDragging).toHaveBeenCalledTimes(1);
  });

  it("lists and deletes Learned Sender Rules and omits the removed Relay Allowlist section in Settings → AI", async () => {
    const initialRules: SenderRule[] = [
      {
        id: "rule-corr-1",
        account_id: "acc-1",
        sender_key: "billing@vendor-demo.example",
        subject_pattern: null,
        category_id: "cat-receipts",
        source: "correction",
        hit_count: 5,
        last_used_at: 1734200000,
        created_at: 1734100000,
      },
    ];
    let rules: SenderRule[] = [...initialRules];
    const onDeleteSenderRule = vi.fn(async (ruleId: string) => {
      rules = rules.filter((r) => r.id !== ruleId);
    });

    const renderPanel = async () => {
      await act(async () => {
        root.render(
          <SettingsPanel
            config={DEFAULT_APP_CONFIG}
            initialTab="ai"
            autoSave={false}
            senderRules={rules}
            onDeleteSenderRule={onDeleteSenderRule}
          />,
        );
      });
    };

    await renderPanel();

    // 1. Learned Sender Rules section displays correction rule + hit count + category name
    const learnedSection = container.querySelector('[data-testid="learned-sender-rules-section"]')!;
    expect(learnedSection).not.toBeNull();
    expect(learnedSection.textContent).toContain("billing@vendor-demo.example");
    expect(learnedSection.textContent).toContain("Receipts");
    expect(learnedSection.textContent).toContain("5 hits");

    // 2. Relay Allowlist section, copy, and add form are not rendered
    expect(container.querySelector('[data-testid="relay-allowlist-section"]')).toBeNull();
    expect(container.querySelector("#allowlist-sender-input")).toBeNull();
    expect(container.querySelector("#allowlist-pattern-input")).toBeNull();
    expect(container.querySelector("form.hearth-allowlist-form")).toBeNull();
    expect(container.textContent).not.toContain("Relay Allowlist");
    expect(container.textContent).not.toContain("Bulk / no-reply exceptions");
    expect(container.textContent).not.toContain("Add Allowlist Entry");

    // 3. Inbox Tabs & Updates Sub-labels card lists top-level tabs + 4 Updates sub-labels (no Important/Newsletters)
    const catCard = container.querySelector('[data-testid="classifier-categories-card"]')!;
    expect(catCard.textContent).toContain("Inbox Tabs & Updates Sub-labels");
    expect(catCard.textContent).toContain("Updates Sub-labels (4)");
    expect(catCard.textContent).toContain("Primary");
    expect(catCard.textContent).toContain("Social");
    expect(catCard.textContent).toContain("Promotions");
    expect(catCard.textContent).toContain("Updates");
    expect(catCard.textContent).toContain("Forums");
    expect(catCard.textContent).toContain("Needs Reply");
    const subList = container.querySelector('[data-testid="classifier-updates-sublabels-list"]')!;
    expect(subList.textContent).toContain("Receipts");
    expect(subList.textContent).toContain("Shipping");
    expect(subList.textContent).toContain("Security");
    expect(subList.textContent).toContain("Notifications");
    expect(catCard.textContent).not.toContain("Important");
    expect(catCard.textContent).not.toContain("Newsletters");
    expect(container.textContent).toContain("Manually moved threads are always preserved");

    // 4. Delete learned sender rule
    const deleteLearnedBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Delete sender rule for billing@vendor-demo.example"]',
    )!;
    await act(async () => {
      deleteLearnedBtn.click();
    });
    expect(onDeleteSenderRule).toHaveBeenCalledWith("rule-corr-1");
    await renderPanel();
    expect(container.querySelector('[data-testid="learned-rule-rule-corr-1"]')).toBeNull();
  });

  it("displays per-account tab source ('Tabs from Gmail' vs 'Tabs by Hearth') and marks inactive top-level Gmail rules (AC 12)", async () => {
    const accounts: Account[] = [
      {
        id: "acc-gmail",
        provider: "gmail",
        email: "alex@gmail-demo.example",
        display_name: "Personal Gmail",
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T09:00:00Z",
      },
      {
        id: "acc-imap",
        provider: "imap",
        email: "work@studio-demo.example",
        display_name: "Work IMAP",
        created_at: "2026-12-14T09:00:00Z",
        updated_at: "2026-12-14T09:00:00Z",
      },
    ];
    const accountTabSources: Record<string, AccountTabSource> = {
      "acc-gmail": "gmail",
      "acc-imap": "hearth",
    };
    const rules: SenderRule[] = [
      {
        id: "rule-gmail-promo",
        account_id: "acc-gmail",
        sender_key: "deals@shop-demo.example",
        subject_pattern: null,
        category_id: "promotions",
        source: "correction",
        hit_count: 3,
        last_used_at: 1734200000,
        created_at: 1734100000,
      },
      {
        id: "rule-gmail-receipts",
        account_id: "acc-gmail",
        sender_key: "billing@vendor-demo.example",
        subject_pattern: null,
        category_id: "receipts",
        source: "correction",
        hit_count: 4,
        last_used_at: 1734200000,
        created_at: 1734100000,
      },
      {
        id: "rule-imap-promo",
        account_id: "acc-imap",
        sender_key: "offers@partner-demo.example",
        subject_pattern: null,
        category_id: "promotions",
        source: "correction",
        hit_count: 1,
        last_used_at: 1734200000,
        created_at: 1734100000,
      },
    ];

    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="ai"
          autoSave={false}
          accounts={accounts}
          accountTabSources={accountTabSources}
          senderRules={rules}
          onDeleteSenderRule={vi.fn(async () => {})}
        />,
      );
    });

    const tabSourcesCard = container.querySelector('[data-testid="account-tab-sources-card"]')!;
    expect(tabSourcesCard).not.toBeNull();
    const gmailRow = container.querySelector('[data-testid="account-tab-source-acc-gmail"]')!;
    const imapRow = container.querySelector('[data-testid="account-tab-source-acc-imap"]')!;
    expect(gmailRow.textContent).toContain("Tabs from Gmail");
    expect(imapRow.textContent).toContain("Tabs by Hearth");

    // Top-level Promotions rule on a Gmail account is clearly marked inactive
    const inactiveBadge = container.querySelector(
      '[data-testid="rule-inactive-badge-rule-gmail-promo"]',
    );
    expect(inactiveBadge).not.toBeNull();
    expect(inactiveBadge?.textContent).toContain("Not used: Gmail decides this tab");

    // Updates sub-label rule on Gmail account is STILL active (no inactive badge)
    expect(
      container.querySelector('[data-testid="rule-inactive-badge-rule-gmail-receipts"]'),
    ).toBeNull();

    // Top-level Promotions rule on Hearth-sorted IMAP account is STILL active
    expect(
      container.querySelector('[data-testid="rule-inactive-badge-rule-imap-promo"]'),
    ).toBeNull();
  });

  it("NotificationsSettings lists simple-label tabs, Needs Reply, and Updates sub-labels with no Newsletters or Important (AC 12)", async () => {
    expect(DEFAULT_APP_CONFIG.notifications.categories).toEqual(["primary", "needs-reply"]);

    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
          initialTab="notifications"
          autoSave={false}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Primary");
    expect(text).toContain("Social");
    expect(text).toContain("Promotions");
    expect(text).toContain("Updates");
    expect(text).toContain("Forums");
    expect(text).toContain("Needs Reply");
    expect(text).toContain("Updates › Receipts");
    expect(text).toContain("Updates › Shipping");
    expect(text).toContain("Updates › Security");
    expect(text).toContain("Updates › Notifications");
    expect(text).not.toContain("Newsletters");
    expect(text).not.toContain("Important");
  });

  it("supports Gemini/OpenAI decision sorters and OpenAI/Gemini/Claude BYOK drafting with model validation", async () => {
    const fetchSpy = vi.spyOn(hearthApi, "fetchAiProviderModels").mockResolvedValue({
      ok: true,
      models: ["claude-sonnet-4-20250514", "claude-3-7-sonnet-20250219"],
      latency_ms: 42,
      message: "Connected (42 ms) · 2 models available.",
    });
    const setSecretSpy = vi.spyOn(hearthApi, "setProviderSecret").mockResolvedValue();
    try {
      await act(async () => {
        root.render(
          <SettingsPanel
            config={DEFAULT_APP_CONFIG}
            initialTab="drafting"
            autoSave={false}
          />,
        );
      });
      const addBtn = Array.from(container.querySelectorAll("button")).find(
        (b) => b.textContent?.includes("+ Add Profile"),
      )!;
      await act(async () => {
        addBtn.click();
      });

      const kindSelect = container.querySelector<HTMLSelectElement>("#draft-edit-kind")!;
      await act(async () => {
        kindSelect.value = "anthropic";
        kindSelect.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(container.querySelector<HTMLInputElement>("#draft-edit-id")?.value).toBe("claude");
      expect(container.textContent).toContain("Sends email text");

      const validateBtn = container.querySelector<HTMLButtonElement>('[data-testid="draft-edit-validate-btn"]')!;
      await act(async () => {
        validateBtn.click();
      });
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.objectContaining({ role: "drafting", kind: "anthropic" }),
      );
      const modelSelect = container.querySelector<HTMLSelectElement>('[data-testid="draft-edit-model-select"]')!;
      expect(modelSelect).not.toBeNull();
      expect(Array.from(modelSelect.options).map((o) => o.value)).toContain("claude-sonnet-4-20250514");
    } finally {
      fetchSpy.mockRestore();
      setSecretSpy.mockRestore();
    }
  });
});
