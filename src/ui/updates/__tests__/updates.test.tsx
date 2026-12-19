import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AppConfig, InstallLocationStatus, UpdateCheckResult } from "../../../contracts";
import {
  DEFAULT_APP_CONFIG,
  SettingsPanel,
  UpdatesSettings,
  stripSecretsFromConfig,
} from "../../settings";
import {
  IGNORED_UPDATE_STORAGE_KEY,
  MoveToApplicationsPill,
  SidebarUpdateButton,
  UPDATE_ENDPOINT,
  UpdatePill,
  autoCheckEnabled,
  describeUpdateStatus,
  isUpdateAlertIgnored,
  moveToApplicationsLabel,
  readIgnoredUpdateVersion,
  shouldShowUpdateAlert,
  shouldShowUpdatePill,
  updateChecksAllowed,
  updatePillLabel,
  writeIgnoredUpdateVersion,
  type IgnoredUpdateStorage,
} from "../index";

const available: UpdateCheckResult = {
  status: "available",
  current_version: "0.2.1",
  available_version: "0.3.0",
  notes: "Fixes",
  pub_date: "2026-12-14T20:00:00Z",
  checked_at: "2026-12-14T20:01:00Z",
};

function withLocalOnly(config: AppConfig, on: boolean): AppConfig {
  return { ...config, privacy: { ...config.privacy, local_only_mode: on } };
}

describe("Built-in updater", () => {
  it("checks only the single approved GitHub Releases endpoint", () => {
    expect(UPDATE_ENDPOINT).toBe(
      "https://github.com/gu-xie/hearth-mail/releases/latest/download/latest.json",
    );
    expect(UPDATE_ENDPOINT).not.toContain("{{");
  });

  it("defaults automatic checks on and keeps [updates] when sanitizing config", () => {
    expect(DEFAULT_APP_CONFIG.updates.auto_check).toBe(true);
    expect(autoCheckEnabled(DEFAULT_APP_CONFIG)).toBe(true);

    const off = { ...DEFAULT_APP_CONFIG, updates: { auto_check: false } };
    expect(stripSecretsFromConfig(off).updates.auto_check).toBe(false);
    expect(autoCheckEnabled(off)).toBe(false);
    expect(updateChecksAllowed(off)).toBe(true);

    // Configs from older builds have no updates table.
    const legacy = { ...DEFAULT_APP_CONFIG } as Partial<AppConfig>;
    delete legacy.updates;
    expect(stripSecretsFromConfig(legacy as AppConfig).updates.auto_check).toBe(true);
  });

  it("disables all checks and hides the pill in local-only mode", () => {
    const localOnly = withLocalOnly(DEFAULT_APP_CONFIG, true);
    expect(updateChecksAllowed(localOnly)).toBe(false);
    expect(autoCheckEnabled(localOnly)).toBe(false);
    expect(shouldShowUpdatePill(available, localOnly)).toBe(false);
    expect(describeUpdateStatus(available, localOnly)).toMatch(/local-only/);

    const html = renderToStaticMarkup(
      createElement(UpdatesSettings, {
        config: localOnly,
        onChange: () => {},
        status: null,
        onCheckNow: () => {},
      }),
    );
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Check for updates now<\/button>/);
    expect(html).toContain("Checks are off while local-only mode is on.");
  });

  it("shows the pill only for an available update", () => {
    expect(shouldShowUpdatePill(available, DEFAULT_APP_CONFIG)).toBe(true);
    expect(shouldShowUpdatePill(null, DEFAULT_APP_CONFIG)).toBe(false);
    expect(
      shouldShowUpdatePill(
        { status: "up_to_date", current_version: "0.2.1" },
        DEFAULT_APP_CONFIG,
      ),
    ).toBe(false);
    expect(updatePillLabel(available)).toBe("Update available: v0.3.0");

    const html = renderToStaticMarkup(
      createElement(UpdatePill, {
        result: available,
        onIgnore: () => {},
        onInstall: () => {},
      }),
    );
    expect(html).toContain("Update available: v0.3.0");
    expect(html).toContain("Ignore");
    expect(html).toContain("Download &amp; Restart");
    expect(html).toContain("tabular");

    const installingHtml = renderToStaticMarkup(
      createElement(UpdatePill, {
        result: available,
        installing: true,
        onIgnore: () => {},
        onInstall: () => {},
      }),
    );
    expect(installingHtml).toContain("is-installing");
    expect(installingHtml).toContain("hearth-update-pill-progress");
    expect(installingHtml).toContain("Installing…");
    expect(installingHtml).not.toContain('data-testid="update-pill-ignore"');

    const errorHtml = renderToStaticMarkup(
      createElement(UpdatePill, { result: available, error: "network", onInstall: () => {} }),
    );
    expect(errorHtml).toContain("is-error");
    expect(errorHtml).toContain("Update failed: network");
    expect(errorHtml).toContain("Retry");
  });

  it("remembers ignored alert versions while re-alerting for newer versions or errors", () => {
    const store = new Map<string, string>();
    const storage: IgnoredUpdateStorage = {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value);
      },
      removeItem: (key) => {
        store.delete(key);
      },
    };

    expect(readIgnoredUpdateVersion(storage)).toBeNull();
    writeIgnoredUpdateVersion("v0.3.0", storage);
    expect(store.get(IGNORED_UPDATE_STORAGE_KEY)).toBe("0.3.0");
    expect(readIgnoredUpdateVersion(storage)).toBe("0.3.0");

    expect(isUpdateAlertIgnored(available, "0.3.0")).toBe(true);
    expect(shouldShowUpdatePill(available, DEFAULT_APP_CONFIG)).toBe(true);
    expect(shouldShowUpdateAlert(available, DEFAULT_APP_CONFIG, "0.3.0")).toBe(false);
    // An install error surfaces the alert again even if previously ignored.
    expect(shouldShowUpdateAlert(available, DEFAULT_APP_CONFIG, "0.3.0", "signature")).toBe(true);
    // A newer release re-alerts automatically.
    const newer: UpdateCheckResult = { ...available, available_version: "0.3.1" };
    expect(isUpdateAlertIgnored(newer, "0.3.0")).toBe(false);
    expect(shouldShowUpdateAlert(newer, DEFAULT_APP_CONFIG, "0.3.0")).toBe(true);

    writeIgnoredUpdateVersion(null, storage);
    expect(readIgnoredUpdateVersion(storage)).toBeNull();
  });

  it("renders the bottom-left SidebarUpdateButton across ready, installing, and error states", () => {
    const readyHtml = renderToStaticMarkup(
      createElement(SidebarUpdateButton, { result: available, onClick: () => {} }),
    );
    expect(readyHtml).toContain('data-testid="sidebar-update-button"');
    expect(readyHtml).toContain("Update ready");
    expect(readyHtml).toContain("v0.3.0");

    const installingHtml = renderToStaticMarkup(
      createElement(SidebarUpdateButton, {
        result: available,
        installing: true,
        onClick: () => {},
      }),
    );
    expect(installingHtml).toContain("is-installing");
    expect(installingHtml).toContain("Installing update…");
    expect(installingHtml).toContain("sidebar-update-progress");

    const errorHtml = renderToStaticMarkup(
      createElement(SidebarUpdateButton, {
        result: available,
        error: "timeout",
        onClick: () => {},
      }),
    );
    expect(errorHtml).toContain("is-error");
    expect(errorHtml).toContain("Update failed");
    expect(errorHtml).toContain("Retry");
  });

  it("describes up-to-date, error and idle states", () => {
    expect(
      describeUpdateStatus(
        { status: "up_to_date", current_version: "0.2.1" },
        DEFAULT_APP_CONFIG,
      ),
    ).toContain("v0.2.1 is up to date");
    expect(
      describeUpdateStatus(
        { status: "error", current_version: "0.2.1", error: "offline" },
        DEFAULT_APP_CONFIG,
      ),
    ).toContain("Could not check for updates: offline");
    expect(describeUpdateStatus(null, DEFAULT_APP_CONFIG)).toContain("every hour");
    expect(
      describeUpdateStatus(null, { ...DEFAULT_APP_CONFIG, updates: { auto_check: false } }),
    ).toContain("Automatic checks are off");
    expect(
      describeUpdateStatus(null, DEFAULT_APP_CONFIG, { checking: true }),
    ).toBe("Checking for updates…");
  });

  it("renders Settings → Updates with toggle, manual check and install action", () => {
    const html = renderToStaticMarkup(
      createElement(UpdatesSettings, {
        config: DEFAULT_APP_CONFIG,
        onChange: () => {},
        status: available,
        onCheckNow: () => {},
        onInstall: () => {},
      }),
    );
    expect(html).toContain("Check for updates automatically");
    expect(html).toMatch(/role="switch" aria-checked="true"/);
    expect(html).toContain("Check for updates now");
    expect(html).toContain("Download &amp; Restart (v0.3.0)");
    expect(html).toContain(UPDATE_ENDPOINT);
  });

  it("adds an Updates tab to the Settings panel", () => {
    const html = renderToStaticMarkup(
      createElement(SettingsPanel, {
        config: DEFAULT_APP_CONFIG,
        initialTab: "updates",
        updateStatus: available,
      }),
    );
    expect(html).toContain("Updates");
    expect(html).toContain("Software Update");
  });

  it("renders MoveToApplicationsPill for DMG, App Translocation, and non-Applications paths", () => {
    const dmgStatus: InstallLocationStatus = {
      kind: "disk_image_volume",
      current_path: "/Volumes/Hearth Mail/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: true,
      read_only_location: true,
    };
    expect(moveToApplicationsLabel(dmgStatus)).toContain("updates and your Dock pin");

    const html = renderToStaticMarkup(
      createElement(MoveToApplicationsPill, {
        status: dmgStatus,
        stackedAboveUpdate: true,
        onMove: () => {},
        onDismiss: () => {},
      }),
    );
    expect(html).toContain("hearth-install-pill");
    expect(html).toContain("is-stacked");
    expect(html).toContain("Move to Applications");
    expect(html).toContain("Not now");

    const movingHtml = renderToStaticMarkup(
      createElement(MoveToApplicationsPill, {
        status: { ...dmgStatus, kind: "outside_applications", read_only_location: false },
        moving: true,
        onMove: () => {},
        onDismiss: () => {},
      }),
    );
    expect(movingHtml).toContain("Moving…");
    expect(movingHtml).toContain("hearth-update-pill-progress");

    const errorHtml = renderToStaticMarkup(
      createElement(MoveToApplicationsPill, {
        status: dmgStatus,
        error: "Permission denied",
        onMove: () => {},
        onDismiss: () => {},
      }),
    );
    expect(errorHtml).toContain("Could not move app: Permission denied");
    expect(errorHtml).toContain("Retry");
  });
});
