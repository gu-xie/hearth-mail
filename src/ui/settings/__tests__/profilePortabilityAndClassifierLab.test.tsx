// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProfilePortabilityCard } from "../ProfilePortabilityCard";
import {
  CLASSIFIER_LAB_PRESETS,
  ClassifierTestLab,
} from "../ClassifierTestLab";
import { DEFAULT_APP_CONFIG } from "../configUtils";
import type {
  ExportedSettingsProfile,
  ImportSettingsProfileResult,
  PrivacyBadge,
  TestClassifySampleResult,
} from "../../../contracts";

const LOCAL_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  label: "Stays on this Mac",
  host: "127.0.0.1",
  leaves_device: false,
  is_cloud: false,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  if (typeof URL.createObjectURL !== "function") {
    Object.defineProperty(URL, "createObjectURL", {
      writable: true,
      value: vi.fn(() => "blob:hearth-test"),
    });
  }
  if (typeof URL.revokeObjectURL !== "function") {
    Object.defineProperty(URL, "revokeObjectURL", {
      writable: true,
      value: vi.fn(),
    });
  }
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function setNativeValue(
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

function findButtonByText(text: RegExp): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll("button"));
  const found = buttons.find((b) => text.test(b.textContent ?? ""));
  if (!found) {
    throw new Error(`Button matching ${text} not found`);
  }
  return found;
}

describe("ProfilePortabilityCard", () => {
  it("exports hearth-profile.toml without secrets and displays Keychain items referenced", async () => {
    const exported: ExportedSettingsProfile = {
      filename: "hearth-profile.toml",
      toml: "profile_format_version = 1\n[privacy]\nlocal_only_mode = true\n",
      summary: {
        profile_format_version: 1,
        classifier_profiles: 4,
        drafting_profiles: 3,
        active_classifier: "local",
        active_drafting: "local",
        keychain_items_referenced: ["hearth.jev"],
      },
    };
    const onExportProfile = vi.fn().mockResolvedValue(exported);
    const onProfileImported = vi.fn();

    await act(async () => {
      root.render(
        <ProfilePortabilityCard
          config={DEFAULT_APP_CONFIG}
          onProfileImported={onProfileImported}
          onExportProfile={onExportProfile}
        />,
      );
    });

    await act(async () => {
      findButtonByText(/Export hearth-profile\.toml/i).click();
    });

    expect(onExportProfile).toHaveBeenCalledTimes(1);
    const status = container.querySelector('[data-testid="profile-portability-status"]');
    expect(status?.textContent).toContain("hearth-profile.toml");
    const reminder = container.querySelector(
      '[data-testid="profile-portability-keychain-reminder"]',
    );
    expect(reminder?.textContent).toContain("hearth.jev");
  });

  it("imports pasted TOML profile, updates config, and surfaces secret-rejection errors", async () => {
    const nextConfig = {
      ...DEFAULT_APP_CONFIG,
      privacy: {
        ...DEFAULT_APP_CONFIG.privacy,
        local_only_mode: true,
      },
    };
    const importResult: ImportSettingsProfileResult = {
      config: nextConfig,
      summary: {
        profile_format_version: 1,
        classifier_profiles: 4,
        drafting_profiles: 3,
        active_classifier: "local",
        active_drafting: "local",
        keychain_items_referenced: ["hearth.jev"],
      },
    };
    const onImportProfile = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("portable profile contains forbidden secret field 'api_key'"),
      )
      .mockResolvedValueOnce(importResult);
    const onProfileImported = vi.fn();

    await act(async () => {
      root.render(
        <ProfilePortabilityCard
          config={DEFAULT_APP_CONFIG}
          onProfileImported={onProfileImported}
          onImportProfile={onImportProfile}
        />,
      );
    });

    await act(async () => {
      findButtonByText(/Paste TOML/i).click();
    });

    const textarea = container.querySelector<HTMLTextAreaElement>(
      "#hearth-profile-toml-input",
    );
    expect(textarea).not.toBeNull();

    await act(async () => {
      setNativeValue(textarea!, 'api_key = "sk-fake"\n');
    });
    await act(async () => {
      findButtonByText(/Apply Imported Profile/i).click();
    });

    const errorEl = container.querySelector(
      '[data-testid="profile-portability-error"]',
    );
    expect(errorEl?.textContent).toContain("forbidden secret field");
    expect(onProfileImported).not.toHaveBeenCalled();

    await act(async () => {
      setNativeValue(
        textarea!,
        "profile_format_version = 1\n[privacy]\nlocal_only_mode = true\n",
      );
    });
    await act(async () => {
      findButtonByText(/Apply Imported Profile/i).click();
    });

    expect(onProfileImported).toHaveBeenCalledWith(nextConfig);
    const status = container.querySelector(
      '[data-testid="profile-portability-status"]',
    );
    expect(status?.textContent).toContain("Imported profile");
  });
});

describe("ClassifierTestLab", () => {
  it("selects built-in synthetic @example.com presets and runs a single-profile test", async () => {
    const sampleResult: TestClassifySampleResult = {
      primary: {
        profile_id: "local",
        kind: "jev_compatible",
        model: "clef-flash",
        category: "updates",
        sub_category: "receipts",
        raw_label: "updates",
        confidence: 0.96,
        latency_ms: 44,
        source: "model",
        privacy_badge: LOCAL_BADGE,
        leaves_device: false,
        below_min_confidence: false,
        scores: [
          { label: "updates", probability: 0.96 },
          { label: "promotions", probability: 0.04 },
        ],
        error: null,
      },
      secondary: null,
      agreed: null,
      latency_delta_ms: null,
      needs_reply: false,
      min_confidence: 0.65,
      network_entries_logged: 1,
    };

    const onRunSampleTest = vi.fn().mockResolvedValue(sampleResult);
    const onOpenNetworkLog = vi.fn();

    await act(async () => {
      root.render(
        <ClassifierTestLab
          config={DEFAULT_APP_CONFIG}
          onRunSampleTest={onRunSampleTest}
          onOpenNetworkLog={onOpenNetworkLog}
        />,
      );
    });

    for (const preset of CLASSIFIER_LAB_PRESETS) {
      expect(preset.from_address).toMatch(/@([a-z0-9-]+\.)?example\.com$/i);
    }

    await act(async () => {
      findButtonByText(/^Order receipt$/i).click();
    });
    await act(async () => {
      findButtonByText(/^Run Test$/i).click();
    });

    expect(onRunSampleTest).toHaveBeenCalledTimes(1);
    expect(onRunSampleTest.mock.calls[0][0]).toMatchObject({
      from_address: "billing@shop.example.com",
      profile_id: DEFAULT_APP_CONFIG.classifier.active,
      compare_profile_id: null,
    });

    const card = container.querySelector(
      '[data-testid="classifier-lab-result-result"]',
    );
    expect(card?.textContent).toContain("Updates");
    expect(card?.textContent).toContain("Receipts");
    expect(card?.textContent).toContain("96%");
    expect(card?.textContent).toContain("44 ms");

    await act(async () => {
      findButtonByText(/Inspect in What Left My/i).click();
    });
    expect(onOpenNetworkLog).toHaveBeenCalledTimes(1);
  });

  it("runs side-by-side Compare mode and shows agreement, confidence, and latency delta", async () => {
    const compareResult: TestClassifySampleResult = {
      primary: {
        profile_id: "local",
        kind: "jev_compatible",
        model: "clef-flash",
        category: "updates",
        sub_category: null,
        raw_label: "updates",
        confidence: 0.92,
        latency_ms: 38,
        source: "model",
        privacy_badge: LOCAL_BADGE,
        leaves_device: false,
        below_min_confidence: false,
        scores: [{ label: "updates", probability: 0.92 }],
        error: null,
      },
      secondary: {
        profile_id: "off",
        kind: "off",
        model: "local-rules",
        category: "updates",
        sub_category: "receipts",
        raw_label: "updates",
        confidence: 1.0,
        latency_ms: 1,
        source: "rules",
        privacy_badge: LOCAL_BADGE,
        leaves_device: false,
        below_min_confidence: false,
        scores: [{ label: "updates", probability: 1.0 }],
        error: null,
      },
      agreed: true,
      latency_delta_ms: -37,
      needs_reply: false,
      min_confidence: 0.65,
      network_entries_logged: 1,
    };

    const onRunSampleTest = vi.fn().mockResolvedValue(compareResult);

    await act(async () => {
      root.render(
        <ClassifierTestLab
          config={DEFAULT_APP_CONFIG}
          onRunSampleTest={onRunSampleTest}
        />,
      );
    });

    const checkbox = container.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkbox).not.toBeNull();

    await act(async () => {
      checkbox!.click();
    });
    await act(async () => {
      findButtonByText(/Run Side-by-Side Compare/i).click();
    });

    expect(onRunSampleTest).toHaveBeenCalledTimes(1);
    expect(onRunSampleTest.mock.calls[0][0].compare_profile_id).toBeTruthy();
    expect(
      container.querySelector('[data-testid="classifier-lab-agreement"]')
        ?.textContent,
    ).toBe("Agreed");
    expect(
      container.querySelector('[data-testid="classifier-lab-result-primary"]')
        ?.textContent,
    ).toContain("38 ms");
    expect(
      container.querySelector('[data-testid="classifier-lab-result-secondary"]')
        ?.textContent,
    ).toContain("1 ms");
  });
});
