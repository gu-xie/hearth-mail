// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, DarkEmailMode } from "../../../contracts";
import { LayoutSettings } from "../LayoutSettings";
import { SettingsPanel } from "../SettingsPanel";
import {
  DARK_EMAIL_MODES,
  DEFAULT_APP_CONFIG,
  DEFAULT_DARK_EMAIL_MODE,
  clearDarkEmailSenderPrefs,
  normalizeDarkEmailSenderKey,
  normalizeDarkEmailSenderPrefs,
  resolveDarkEmailDimImages,
  resolveDarkEmailMode,
  resolveDarkEmailSenderPrefs,
  setDarkEmailSenderPref,
  stripSecretsFromConfig,
  validateAppConfig,
} from "../configUtils";

function ControlledLayoutSettings({
  initialConfig,
  onChangeSpy,
}: {
  initialConfig: AppConfig;
  onChangeSpy: (next: AppConfig) => void;
}) {
  const [cfg, setCfg] = useState(initialConfig);
  return (
    <LayoutSettings
      config={cfg}
      onChange={(next) => {
        setCfg(next);
        onChangeSpy(next);
      }}
    />
  );
}

describe("Dark email config defaults and hydration", () => {
  it("defaults dark_email_mode to 'needed', dim_images to false, and sender_prefs to {}", () => {
    expect(DEFAULT_DARK_EMAIL_MODE).toBe("needed");
    expect(DARK_EMAIL_MODES).toEqual(["always", "needed", "off"]);
    expect(DEFAULT_APP_CONFIG.layout.dark_email_mode).toBe("needed");
    expect(DEFAULT_APP_CONFIG.layout.dark_email_dim_images).toBe(false);
    expect(DEFAULT_APP_CONFIG.layout.dark_email_sender_prefs).toEqual({});
    expect(resolveDarkEmailMode(DEFAULT_APP_CONFIG)).toBe("needed");
    expect(resolveDarkEmailDimImages(DEFAULT_APP_CONFIG)).toBe(false);
    expect(resolveDarkEmailSenderPrefs(DEFAULT_APP_CONFIG)).toEqual({});
  });

  it("hydrates legacy configs without dark-email fields and normalizes sender keys & invalid values", () => {
    const legacyLayout = { ...DEFAULT_APP_CONFIG.layout };
    delete legacyLayout.dark_email_mode;
    delete legacyLayout.dark_email_dim_images;
    delete legacyLayout.dark_email_sender_prefs;

    const legacyConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: legacyLayout,
    };

    expect(resolveDarkEmailMode(legacyConfig)).toBe("needed");
    expect(resolveDarkEmailDimImages(legacyConfig)).toBe(false);
    expect(resolveDarkEmailSenderPrefs(legacyConfig)).toEqual({});
    expect(validateAppConfig(legacyConfig)).toEqual([]);

    const strippedLegacy = stripSecretsFromConfig(legacyConfig);
    expect(strippedLegacy.layout.dark_email_mode).toBe("needed");
    expect(strippedLegacy.layout.dark_email_dim_images).toBe(false);
    expect(strippedLegacy.layout.dark_email_sender_prefs).toEqual({});

    expect(normalizeDarkEmailSenderKey("  News@Example.COM ")).toBe(
      "news@example.com",
    );
    expect(
      normalizeDarkEmailSenderPrefs({
        "News@Example.COM": "original",
        "  Alerts@Example.com  ": "dark",
        "bad-value@example.com": "invert",
        "   ": "original",
      }),
    ).toEqual({
      "news@example.com": "original",
      "alerts@example.com": "dark",
    });

    const malformedConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: {
        ...DEFAULT_APP_CONFIG.layout,
        dark_email_mode: "bogus" as unknown as DarkEmailMode,
        dark_email_dim_images: "yes" as unknown as boolean,
        dark_email_sender_prefs: {
          "Billing@Example.COM": "original",
          "invalid@example.com": "unknown",
        } as unknown as Record<string, "original" | "dark">,
      },
    };
    const hydrated = stripSecretsFromConfig(malformedConfig);
    expect(hydrated.layout.dark_email_mode).toBe("needed");
    expect(hydrated.layout.dark_email_dim_images).toBe(false);
    expect(hydrated.layout.dark_email_sender_prefs).toEqual({
      "billing@example.com": "original",
    });
  });

  it("supports setting, forgetting, and clearing per-sender preferences immutably", () => {
    const withOne = setDarkEmailSenderPref(
      DEFAULT_APP_CONFIG,
      "Newsletter@Example.COM",
      "original",
    );
    expect(withOne.layout.dark_email_sender_prefs).toEqual({
      "newsletter@example.com": "original",
    });
    expect(DEFAULT_APP_CONFIG.layout.dark_email_sender_prefs).toEqual({});

    const withTwo = setDarkEmailSenderPref(
      withOne,
      "alerts@example.com",
      "dark",
    );
    expect(withTwo.layout.dark_email_sender_prefs).toEqual({
      "newsletter@example.com": "original",
      "alerts@example.com": "dark",
    });

    const afterForget = setDarkEmailSenderPref(
      withTwo,
      "NEWSLETTER@example.com",
      null,
    );
    expect(afterForget.layout.dark_email_sender_prefs).toEqual({
      "alerts@example.com": "dark",
    });

    const cleared = clearDarkEmailSenderPrefs(withTwo);
    expect(cleared.layout.dark_email_sender_prefs).toEqual({});
  });
});

describe("LayoutSettings dark-email UI controls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    delete document.documentElement.dataset.theme;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete document.documentElement.dataset.theme;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function getRadios(): HTMLButtonElement[] {
    return Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="dark-email-mode-radiogroup"] [role="radio"]',
      ),
    );
  }

  it("renders segmented radio group with roving tabIndex, helper copy, and click selection", async () => {
    const onChangeSpy = vi.fn();
    const darkConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: { ...DEFAULT_APP_CONFIG.layout, theme: "dark" },
    };

    await act(async () => {
      root.render(
        <ControlledLayoutSettings
          initialConfig={darkConfig}
          onChangeSpy={onChangeSpy}
        />,
      );
    });

    const group = container.querySelector<HTMLElement>(
      '[role="radiogroup"][aria-label="Darken email backgrounds"]',
    );
    expect(group).not.toBeNull();
    expect(
      container.querySelector('[data-testid="dark-email-light-hint"]'),
    ).toBeNull();

    const radios = getRadios();
    expect(radios.map((r) => r.textContent)).toEqual([
      "Always",
      "Only when needed",
      "Off",
    ]);
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1]);

    const help = container.querySelector<HTMLElement>(
      '[data-testid="dark-email-mode-help"]',
    );
    expect(help?.textContent).toContain("sender’s own dark mode");

    // Click Always
    await act(async () => {
      radios[0].click();
    });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ dark_email_mode: "always" }),
      }),
    );
    expect(getRadios().map((r) => r.getAttribute("aria-checked"))).toEqual([
      "true",
      "false",
      "false",
    ]);
    expect(getRadios().map((r) => r.tabIndex)).toEqual([0, -1, -1]);

    // Click Off
    await act(async () => {
      radios[2].click();
    });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ dark_email_mode: "off" }),
      }),
    );
    expect(help?.textContent).toContain("Show every email as designed.");
  });

  it("supports ArrowRight, ArrowLeft, ArrowDown, ArrowUp, Home, and End keyboard navigation (AC #37)", async () => {
    const onChangeSpy = vi.fn();
    const darkConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: { ...DEFAULT_APP_CONFIG.layout, theme: "dark" },
    };

    await act(async () => {
      root.render(
        <ControlledLayoutSettings
          initialConfig={darkConfig}
          onChangeSpy={onChangeSpy}
        />,
      );
    });

    const press = async (el: HTMLElement, key: string) => {
      el.focus();
      await act(async () => {
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    };

    // Start on "needed" (index 1) -> ArrowRight -> "off" (index 2)
    await press(getRadios()[1], "ArrowRight");
    expect(document.activeElement).toBe(getRadios()[2]);
    expect(getRadios()[2].getAttribute("aria-checked")).toBe("true");

    // Wrap around: ArrowRight from "off" -> "always" (index 0)
    await press(getRadios()[2], "ArrowRight");
    expect(document.activeElement).toBe(getRadios()[0]);
    expect(getRadios()[0].getAttribute("aria-checked")).toBe("true");

    // Wrap backwards: ArrowLeft from "always" -> "off" (index 2)
    await press(getRadios()[0], "ArrowLeft");
    expect(document.activeElement).toBe(getRadios()[2]);
    expect(getRadios()[2].getAttribute("aria-checked")).toBe("true");

    // ArrowUp from "off" -> "needed" (index 1)
    await press(getRadios()[2], "ArrowUp");
    expect(document.activeElement).toBe(getRadios()[1]);
    expect(getRadios()[1].getAttribute("aria-checked")).toBe("true");

    // ArrowDown from "needed" -> "off" (index 2)
    await press(getRadios()[1], "ArrowDown");
    expect(document.activeElement).toBe(getRadios()[2]);
    expect(getRadios()[2].getAttribute("aria-checked")).toBe("true");

    // Home -> "always" (index 0)
    await press(getRadios()[2], "Home");
    expect(document.activeElement).toBe(getRadios()[0]);
    expect(getRadios()[0].getAttribute("aria-checked")).toBe("true");

    // End -> "off" (index 2)
    await press(getRadios()[0], "End");
    expect(document.activeElement).toBe(getRadios()[2]);
    expect(getRadios()[2].getAttribute("aria-checked")).toBe("true");
  });

  it("keeps SettingsPanel on Appearance & Shortcuts when ArrowDown/ArrowUp is used on the radio group", async () => {
    const onConfigChange = vi.fn();
    const darkConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: { ...DEFAULT_APP_CONFIG.layout, theme: "dark" },
    };

    await act(async () => {
      root.render(
        <SettingsPanel
          config={darkConfig}
          initialTab="layout"
          autoSave={false}
          onConfigChange={onConfigChange}
        />,
      );
    });

    const activeTabLabel = () =>
      container.querySelector(
        '.hearth-settings-tab[aria-current="page"] .hearth-settings-tab-label',
      )?.textContent;
    expect(activeTabLabel()).toBe("Appearance & Shortcuts");

    const neededBtn = getRadios()[1];
    neededBtn.focus();
    await act(async () => {
      neededBtn.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(activeTabLabel()).toBe("Appearance & Shortcuts");
    expect(onConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ dark_email_mode: "off" }),
      }),
    );
  });

  it("toggles dim-images checkbox and manages remembered senders count + Clear action", async () => {
    const onChangeSpy = vi.fn();
    const configWithSenders: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: {
        ...DEFAULT_APP_CONFIG.layout,
        theme: "dark",
        dark_email_dim_images: false,
        dark_email_sender_prefs: {
          "newsletter@example.com": "original",
          "billing@example.com": "dark",
        },
      },
    };

    await act(async () => {
      root.render(
        <ControlledLayoutSettings
          initialConfig={configWithSenders}
          onChangeSpy={onChangeSpy}
        />,
      );
    });

    const checkbox = container.querySelector<HTMLInputElement>(
      '[data-testid="dark-email-dim-images-checkbox"]',
    )!;
    expect(checkbox.checked).toBe(false);
    expect(checkbox.disabled).toBe(false);

    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ dark_email_dim_images: true }),
      }),
    );

    const sendersRow = container.querySelector<HTMLElement>(
      '[data-testid="dark-email-remembered-senders"]',
    )!;
    const clearBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="dark-email-clear-senders-btn"]',
    )!;
    expect(sendersRow.textContent).toContain("Remembered senders: 2");
    expect(clearBtn.disabled).toBe(false);

    await act(async () => {
      clearBtn.click();
    });
    expect(onChangeSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({ dark_email_sender_prefs: {} }),
      }),
    );
    expect(sendersRow.textContent).toContain("Remembered senders: 0");
    expect(clearBtn.disabled).toBe(true);
  });

  it("disables controls and displays 'Only applies in dark mode' when theme is Light or System-resolved Light", async () => {
    const onChangeSpy = vi.fn();
    const lightConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: {
        ...DEFAULT_APP_CONFIG.layout,
        theme: "light",
        dark_email_sender_prefs: { "receipts@example.com": "original" },
      },
    };

    await act(async () => {
      root.render(
        <LayoutSettings config={lightConfig} onChange={onChangeSpy} />,
      );
    });

    expect(
      container.querySelector('[data-testid="dark-email-light-hint"]')
        ?.textContent,
    ).toBe("Only applies in dark mode");
    for (const radio of getRadios()) {
      expect(radio.disabled).toBe(true);
    }
    expect(
      container.querySelector<HTMLInputElement>(
        '[data-testid="dark-email-dim-images-checkbox"]',
      )?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLButtonElement>(
        '[data-testid="dark-email-clear-senders-btn"]',
      )?.disabled,
    ).toBe(true);

    // System theme with document.documentElement.dataset.theme === "light"
    document.documentElement.dataset.theme = "light";
    const systemConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      layout: {
        ...DEFAULT_APP_CONFIG.layout,
        theme: "system",
        dark_email_sender_prefs: { "receipts@example.com": "original" },
      },
    };
    await act(async () => {
      root.render(
        <LayoutSettings config={systemConfig} onChange={onChangeSpy} />,
      );
    });
    expect(
      container.querySelector('[data-testid="dark-email-light-hint"]')
        ?.textContent,
    ).toBe("Only applies in dark mode");
    for (const radio of getRadios()) {
      expect(radio.disabled).toBe(true);
    }

    // Flip document theme back to dark -> controls re-enable reactively
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="dark-email-light-hint"]'),
    ).toBeNull();
    for (const radio of getRadios()) {
      expect(radio.disabled).toBe(false);
    }
  });
});

describe("Dark email CSS design tokens and reduced motion", () => {
  it("keeps --email-canvas white and defines solid dark-email tokens in tokens.css", async () => {
    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const tokensCss = readFileSync(resolve("src/ui/shared/tokens.css"), "utf8");
    expect(tokensCss).toContain("--email-canvas: #ffffff;");
    for (const decl of [
      "--email-dark-canvas: #17191d;",
      "--email-dark-surface: #1f2228;",
      "--email-dark-raised: #282c34;",
      "--email-dark-text: #e6e9ee;",
      "--email-dark-text-muted: #aeb6c2;",
      "--email-dark-border: #343941;",
      "--email-dark-link: #8ab4ff;",
      "--email-logo-chip: #eceef1;",
      "--email-image-dim: 0.92;",
    ]) {
      expect(tokensCss).toContain(decl);
    }

    const settingsCss = readFileSync(
      resolve("src/ui/settings/settings.css"),
      "utf8",
    );
    const reducedMotionBlock = settingsCss.slice(
      settingsCss.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reducedMotionBlock).toContain(".hearth-segmented-btn");
    expect(reducedMotionBlock).toContain(".hearth-dark-email-clear");
  });
});
