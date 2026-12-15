// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hearthApi } from "../../../contracts";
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
      "Classifier",
      "General Intelligence",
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
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    act(() => {
      toggle.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const nextConfig = onChange.mock.calls[0][0];
    expect(nextConfig.drafting.auto_draft_on_reply).toBe(false);

    // Rerender with explicit false value and confirm aria-checked reflects false.
    act(() => {
      root.render(
        <AiDraftingSettings config={nextConfig} onChange={onChange} />,
      );
    });
    const updatedToggle = container.querySelector<HTMLButtonElement>(
      'button[role="switch"][aria-label="Auto-suggest ghost replies"]',
    )!;
    expect(updatedToggle.getAttribute("aria-checked")).toBe("false");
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

    await act(async () => {
      root.render(
        <SettingsPanel
          config={DEFAULT_APP_CONFIG}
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

    await act(async () => {
      root.render(
        <AiClassifierSettings config={DEFAULT_APP_CONFIG} onChange={vi.fn()} />,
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
      "[local] 2 classified · 2 categorized · 0 in Other · 0 failed (of 2 candidates)",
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
});
