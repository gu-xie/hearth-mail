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
  MoveToApplicationsPill,
  UPDATE_ENDPOINT,
  UpdatePill,
  autoCheckEnabled,
  describeUpdateStatus,
  moveToApplicationsLabel,
  shouldShowUpdatePill,
  updateChecksAllowed,
  updatePillLabel,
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
      createElement(UpdatePill, { result: available, onInstall: () => {} }),
    );
    expect(html).toContain("Update available: v0.3.0");
    expect(html).toContain("Download &amp; Restart");
    expect(html).toContain("tabular");

    const installingHtml = renderToStaticMarkup(
      createElement(UpdatePill, { result: available, installing: true, onInstall: () => {} }),
    );
    expect(installingHtml).toContain("is-installing");
    expect(installingHtml).toContain("hearth-update-pill-progress");
    expect(installingHtml).toContain("Installing…");

    const errorHtml = renderToStaticMarkup(
      createElement(UpdatePill, { result: available, error: "network", onInstall: () => {} }),
    );
    expect(errorHtml).toContain("is-error");
    expect(errorHtml).toContain("Update failed: network");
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
    expect(describeUpdateStatus(null, DEFAULT_APP_CONFIG)).toContain("once a day");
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
