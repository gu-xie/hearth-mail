// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  hearthApi,
  type AppConfig,
  type ReleaseNotesResult,
  type UpdateCheckResult,
} from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../../../demoFallback";
import { App } from "../../../App";
import { DEFAULT_APP_CONFIG, UpdatesSettings } from "../../settings";
import {
  RELEASES_API_ENDPOINT,
  SafeReleaseNotesMarkdown,
  UpdatePill,
  UpdateSheet,
  WhatsNewSheet,
  compareSemver,
  evaluateWhatsNewOnLaunch,
  isHearthReleasesUrl,
  openReleaseNotesLink,
  trimReleaseNotesFooter,
  type WhatsNewStorage,
} from "../index";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const windowHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
const globalHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    globalHandlers.set(name, handler);
    return () => {
      if (globalHandlers.get(name) === handler) globalHandlers.delete(name);
    };
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
      windowHandlers.set(name, handler);
      return () => {
        if (windowHandlers.get(name) === handler) windowHandlers.delete(name);
      };
    },
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    setTitle: async () => {},
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
    onCloseRequested: async () => () => {},
    close: async () => {},
  }),
}));

const SKIPPED_VERSIONS_RESULT: ReleaseNotesResult = {
  source: "github_api",
  release_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
  skipped_earlier_versions: false,
  rate_limited: false,
  error: null,
  entries: [
    {
      version: "0.11.18",
      tag_name: "v0.11.18",
      name: "Hearth Mail v0.11.18",
      published_at: "2026-12-15T10:00:00Z",
      body: "## What's new\n- Stream new mail at the top\n\n## Behind the scenes\n- Faster list diffing\n\n---\n\n## Install\nDownload the DMG.\n\n## Update\nClick Download & Restart.\n\n**Full changelog**: https://github.com/gu-xie/hearth-mail/compare/v0.11.17...v0.11.18",
      html_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
    },
    {
      version: "0.11.17",
      tag_name: "v0.11.17",
      name: "Hearth Mail v0.11.17",
      published_at: "2026-12-14T18:00:00Z",
      body: "## What's new\n- Gmail quota pacing\n\n## Install\nDownload the DMG.\n\n## Update\nUse built-in updater.\n\n**Full changelog**: https://github.com/gu-xie/hearth-mail/compare/v0.11.16...v0.11.17",
      html_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.17",
    },
    {
      version: "0.11.16",
      tag_name: "v0.11.16",
      name: "Hearth Mail v0.11.16",
      published_at: "2026-12-14T15:00:00Z",
      body: "- Removed relay allowlist",
      html_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.16",
    },
    {
      version: "0.11.15",
      tag_name: "v0.11.15",
      name: "Hearth Mail v0.11.15",
      published_at: "2026-12-14T12:00:00Z",
      body: "- Thread context menu",
      html_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.15",
    },
  ],
};

describe("Release notes trimming, semver, and link routing", () => {
  it("trims ## Install, ## Update and Full changelog footers with and without --- while keeping Behind the scenes", () => {
    const v18 = [
      "## What's new",
      "- Rich text formatting",
      "",
      "## Behind the scenes",
      "- Updated build pipeline",
      "",
      "---",
      "",
      "## Install",
      "Download the DMG from GitHub.",
      "",
      "## Update",
      "Click Download & Restart.",
      "",
      "**Full changelog**: https://github.com/gu-xie/hearth-mail/compare/v0.11.17...v0.11.18",
    ].join("\n");

    const trimmed18 = trimReleaseNotesFooter(v18);
    expect(trimmed18).toContain("Rich text formatting");
    expect(trimmed18).toContain("## Behind the scenes");
    expect(trimmed18).toContain("Updated build pipeline");
    expect(trimmed18).not.toContain("## Install");
    expect(trimmed18).not.toContain("## Update");
    expect(trimmed18).not.toContain("Full changelog");
    expect(trimmed18).not.toContain("---");

    const v17 = [
      "## What's new",
      "- Gmail quota pacing",
      "",
      "## Install",
      "Download the DMG.",
      "",
      "## Update",
      "Built-in updater.",
      "",
      "**Full changelog**: https://github.com/gu-xie/hearth-mail/compare/v0.11.16...v0.11.17",
    ].join("\n");

    const trimmed17 = trimReleaseNotesFooter(v17);
    expect(trimmed17).toContain("Gmail quota pacing");
    expect(trimmed17).not.toContain("## Install");
    expect(trimmed17).not.toContain("## Update");
    expect(trimmed17).not.toContain("Full changelog");

    const autoNotes = [
      "## What's Changed",
      "* Fix bug by @gu-xie in https://github.com/gu-xie/hearth-mail/pull/42",
      "",
      "**Full Changelog**: https://github.com/gu-xie/hearth-mail/compare/v0.10.0...v0.10.1",
    ].join("\n");
    const trimmedAuto = trimReleaseNotesFooter(autoNotes);
    expect(trimmedAuto).toContain("Fix bug");
    expect(trimmedAuto).not.toContain("Full Changelog");

    // A horizontal rule with no ## Install after it stays intact.
    const withRule = "Section one\n\n---\n\nSection two";
    expect(trimReleaseNotesFooter(withRule)).toBe(withRule);

    // ## Install inside a fenced code block is not treated as the footer.
    const withFence = "Intro\n\n```md\n## Install\nExample\n```\n\nStill visible";
    expect(trimReleaseNotesFooter(withFence)).toContain("Still visible");
  });

  it("compares semver correctly", () => {
    expect(compareSemver("0.11.14", "0.11.18")).toBe(-1);
    expect(compareSemver("v0.11.18", "0.11.18")).toBe(0);
    expect(compareSemver("0.12.0", "0.11.18")).toBe(1);
    expect(compareSemver("0.11.18-rc.1", "0.11.18")).toBe(-1);
    expect(compareSemver("not-semver", "0.11.18")).toBeNull();
  });

  it("routes release links through openExternalUrl, other http(s) links through openEmailLink, and blocks unsafe schemes", async () => {
    const openExternalUrl = vi.fn(async () => {});
    const openEmailLink = vi.fn(async () => {});

    expect(
      isHearthReleasesUrl("https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18"),
    ).toBe(true);
    expect(isHearthReleasesUrl("https://github.com/gu-xie/hearth-mail/releases")).toBe(
      true,
    );
    expect(isHearthReleasesUrl("https://github.com/gu-xie/hearth-mail/pull/150")).toBe(
      false,
    );
    expect(
      isHearthReleasesUrl("https://github.com/other/hearth-mail/releases/tag/v0.11.18"),
    ).toBe(false);
    expect(
      isHearthReleasesUrl("http://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18"),
    ).toBe(false);
    expect(
      isHearthReleasesUrl(
        "https://github.com.evil.test/gu-xie/hearth-mail/releases/tag/v0.11.18",
      ),
    ).toBe(false);

    await expect(
      openReleaseNotesLink(
        "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
        { openExternalUrl, openEmailLink },
      ),
    ).resolves.toBe(true);
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
    );
    expect(openEmailLink).not.toHaveBeenCalled();

    await expect(
      openReleaseNotesLink("https://github.com/gu-xie/hearth-mail/pull/147", {
        openExternalUrl,
        openEmailLink,
      }),
    ).resolves.toBe(true);
    expect(openEmailLink).toHaveBeenCalledWith(
      "https://github.com/gu-xie/hearth-mail/pull/147",
    );

    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "mailto:user@example.com",
      "https://user:pass@example.com/secret",
    ]) {
      await expect(
        openReleaseNotesLink(bad, { openExternalUrl, openEmailLink }),
      ).resolves.toBe(false);
    }
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    expect(openEmailLink).toHaveBeenCalledTimes(1);
  });
});

describe("What's new state machine (SQLite app_metadata backed)", () => {
  function memoryStorage(initialCurrent: string, initialLastSeen: string | null) {
    let current = initialCurrent;
    let lastSeen = initialLastSeen;
    const writes: string[] = [];
    const storage: WhatsNewStorage = {
      getState: async () => ({
        current_version: current,
        last_seen_version: lastSeen,
      }),
      setLastSeenVersion: async (version: string) => {
        lastSeen = version;
        writes.push(version);
        return version;
      },
    };
    return {
      storage,
      writes,
      setCurrent: (v: string) => {
        current = v;
      },
      getLastSeen: () => lastSeen,
    };
  }

  it("does not show on fresh install with no stored version, and stores current version", async () => {
    const store = memoryStorage("0.11.18", null);
    const first = await evaluateWhatsNewOnLaunch(store.storage);
    expect(first).toEqual({ show: false, currentVersion: "0.11.18" });
    expect(store.getLastSeen()).toBe("0.11.18");
    expect(store.writes).toEqual(["0.11.18"]);

    // Next launch on same version does not show or rewrite.
    const second = await evaluateWhatsNewOnLaunch(store.storage);
    expect(second).toEqual({ show: false, currentVersion: "0.11.18" });
    expect(store.writes).toEqual(["0.11.18"]);
  });

  it("shows once after an update and never again on relaunch or quit/reopen", async () => {
    const store = memoryStorage("0.11.18", "0.11.14");
    const first = await evaluateWhatsNewOnLaunch(store.storage);
    expect(first).toEqual({
      show: true,
      fromVersion: "0.11.14",
      toVersion: "0.11.18",
    });
    // Marked seen immediately when shown.
    expect(store.getLastSeen()).toBe("0.11.18");

    const relaunch = await evaluateWhatsNewOnLaunch(store.storage);
    expect(relaunch).toEqual({ show: false, currentVersion: "0.11.18" });

    const reopen = await evaluateWhatsNewOnLaunch(store.storage);
    expect(reopen).toEqual({ show: false, currentVersion: "0.11.18" });
  });

  it("does not show on downgrade and updates stored version to running version", async () => {
    const store = memoryStorage("0.11.15", "0.11.18");
    const decision = await evaluateWhatsNewOnLaunch(store.storage);
    expect(decision).toEqual({ show: false, currentVersion: "0.11.15" });
    expect(store.getLastSeen()).toBe("0.11.15");
  });
});

describe("Safe Markdown rendering and UI sheets", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("renders headings, lists, bold, inline code, links, and neutralizes unsafe Markdown/HTML", async () => {
    const openExternalUrl = vi.fn(async () => {});
    const openEmailLink = vi.fn(async () => {});
    const unsafeFlag = vi.fn();
    (window as unknown as { __hearthXss?: () => void }).__hearthXss = unsafeFlag;

    const markdown = [
      "## Highlights",
      "A paragraph with **bold**, *italic*, and `inline_code`.",
      "",
      "- Bullet with [release](https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18)",
      "- PR link https://github.com/gu-xie/hearth-mail/pull/147",
      "",
      "1. First numbered step",
      "2. Second numbered step",
      "",
      "> Quoted note",
      "",
      "![Tracking pixel alt](https://tracker.example/pixel.gif)",
      "",
      "<script>window.__hearthXss && window.__hearthXss()</script>",
      '<img src="x" onerror="window.__hearthXss && window.__hearthXss()">',
      "<!-- hidden html comment -->",
      "[Click js](javascript:alert(1)) and [Local file](file:///etc/passwd)",
    ].join("\n");

    await act(async () => {
      root.render(
        <SafeReleaseNotesMarkdown
          markdown={markdown}
          linkHandlers={{ openExternalUrl, openEmailLink }}
        />,
      );
    });

    // Safe Markdown elements render properly.
    expect(container.querySelector("h2")?.textContent).toBe("Highlights");
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("code")?.textContent).toBe("inline_code");
    expect(container.querySelectorAll("ul li")).toHaveLength(2);
    expect(container.querySelectorAll("ol li")).toHaveLength(2);
    expect(container.querySelector("blockquote")?.textContent).toContain("Quoted note");

    // Images are not loaded; alt text is shown.
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("Tracking pixel alt");

    // Unsafe HTML/script/comments are never executed or present in DOM.
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("onerror");
    expect(container.textContent).not.toContain("hidden html comment");
    expect(unsafeFlag).not.toHaveBeenCalled();

    // javascript: and file: links render as plain text, not <a> elements.
    const links = [...container.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
      "https://github.com/gu-xie/hearth-mail/pull/147",
    ]);
    expect(container.textContent).toContain("Click js");
    expect(container.textContent).toContain("Local file");

    // Clicking valid links routes release link via openExternalUrl and PR link via openEmailLink.
    await act(async () => {
      links[0].click();
      links[1].click();
    });
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
    );
    expect(openEmailLink).toHaveBeenCalledWith(
      "https://github.com/gu-xie/hearth-mail/pull/147",
    );

    delete (window as unknown as { __hearthXss?: () => void }).__hearthXss;
  });

  it("opens UpdateSheet from UpdatePill, shows skipped versions newest first, handles Later/Esc and Install and restart", async () => {
    const updateAvailable: UpdateCheckResult = {
      status: "available",
      current_version: "0.11.14",
      available_version: "0.11.18",
      notes: "Fallback manifest notes",
      pub_date: "2026-12-15T10:00:00Z",
    };
    const onInstall = vi.fn();
    const fetchReleaseNotes = vi.fn(async () => SKIPPED_VERSIONS_RESULT);

    let open = false;
    const renderAll = async () => {
      await act(async () => {
        root.render(
          <>
            <UpdatePill
              result={updateAvailable}
              onOpenNotes={() => {
                open = true;
              }}
              onInstall={onInstall}
            />
            <UpdateSheet
              open={open}
              result={updateAvailable}
              onInstall={onInstall}
              onClose={() => {
                open = false;
              }}
              fetchReleaseNotes={fetchReleaseNotes}
            />
          </>,
        );
      });
    };

    await renderAll();
    const whatsNewBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "What's new",
    );
    expect(whatsNewBtn).toBeTruthy();

    // Clicking "What's new" opens the sheet.
    await act(async () => {
      whatsNewBtn!.click();
    });
    await renderAll();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("Update to v0.11.18");

    // Versions appear newest first, footer trimmed, Behind the scenes kept.
    const versionBadges = [
      ...container.querySelectorAll(".hearth-release-notes-version"),
    ].map((el) => el.textContent);
    expect(versionBadges).toEqual(["v0.11.18", "v0.11.17", "v0.11.16", "v0.11.15"]);
    expect(dialog?.textContent).toContain("Behind the scenes");
    expect(dialog?.textContent).not.toContain("Download the DMG");
    expect(dialog?.textContent).not.toContain("Full changelog");

    // Clicking "Install and restart" runs the same onInstall handler.
    const installBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Install and restart",
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });
    expect(onInstall).toHaveBeenCalledTimes(1);

    // Pressing Esc closes the sheet like Later and keeps the pill.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await renderAll();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(container.querySelector(".hearth-update-pill")).not.toBeNull();

    // Clicking the pill body also opens the sheet.
    const pillBody = container.querySelector<HTMLButtonElement>(
      ".hearth-update-pill-body",
    );
    expect(pillBody).not.toBeNull();
    await act(async () => {
      pillBody!.click();
    });
    await renderAll();
    expect(container.querySelector('[role="dialog"]')).not.toBeNull();

    // Clicking Later closes the sheet.
    const laterBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Later",
    );
    await act(async () => {
      laterBtn!.click();
    });
    await renderAll();
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("falls back to latest.json notes then release link when API fails, and install still works", async () => {
    const onInstall = vi.fn();
    const openExternalUrl = vi.fn(async () => {});
    const updateWithNotes: UpdateCheckResult = {
      status: "available",
      current_version: "0.11.14",
      available_version: "0.11.18",
      notes: "## Highlights\n- Works offline from latest.json",
      pub_date: "2026-12-15T10:00:00Z",
    };

    // Case 1: API rejects (403/timeout/offline) -> shows latest.json notes + earlier versions link.
    await act(async () => {
      root.render(
        <UpdateSheet
          open={true}
          result={updateWithNotes}
          onInstall={onInstall}
          onClose={() => {}}
          fetchReleaseNotes={async () => {
            throw new Error("HTTP 403 rate limit");
          }}
          linkHandlers={{ openExternalUrl }}
        />,
      );
    });

    expect(container.textContent).toContain("Works offline from latest.json");
    expect(container.textContent).toContain("Notes for earlier versions:");
    const earlierLink = container.querySelector<HTMLAnchorElement>(
      ".hearth-release-notes-earlier a",
    );
    expect(earlierLink?.textContent).toBe("see the release page");
    await act(async () => {
      earlierLink!.click();
    });
    expect(openExternalUrl).toHaveBeenCalledWith(
      "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
    );

    // Install still works despite API failure.
    const installBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Install and restart",
    );
    await act(async () => {
      installBtn!.click();
    });
    expect(onInstall).toHaveBeenCalledTimes(1);

    // Case 2: API fails AND latest.json notes are empty -> shows version and GitHub link.
    const updateNoNotes: UpdateCheckResult = {
      status: "available",
      current_version: "0.11.17",
      available_version: "0.11.18",
      notes: "",
    };
    await act(async () => {
      root.render(
        <UpdateSheet
          open={true}
          result={updateNoNotes}
          onInstall={onInstall}
          onClose={() => {}}
          fetchReleaseNotes={async () => ({
            entries: [],
            source: "fallback_link",
            release_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            skipped_earlier_versions: false,
            rate_limited: true,
            error: "HTTP 403",
          })}
          linkHandlers={{ openExternalUrl }}
        />,
      );
    });

    expect(container.textContent).toContain("v0.11.18");
    const ghLink = [...container.querySelectorAll("a")].find(
      (a) => a.textContent === "Release notes on GitHub",
    );
    expect(ghLink).toBeTruthy();
    await act(async () => {
      ghLink!.click();
    });
    expect(openExternalUrl).toHaveBeenCalledTimes(2);

    // Case 3: GitHub Releases API succeeds with 0 matching entries (e.g. post-publish lag),
    // while latest.json already has release notes -> falls back to latest.json instead of empty copy.
    await act(async () => {
      root.render(
        <UpdateSheet
          open={true}
          result={updateWithNotes}
          onInstall={onInstall}
          onClose={() => {}}
          fetchReleaseNotes={async () => ({
            entries: [],
            source: "github_api",
            release_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.11.18",
            skipped_earlier_versions: false,
            rate_limited: false,
            error: null,
          })}
          linkHandlers={{ openExternalUrl }}
        />,
      );
    });
    expect(container.textContent).toContain("Works offline from latest.json");
    expect(container.textContent).not.toContain("No release notes for this version.");
  });

  it("renders inline notes, Release notes action, and api.github.com privacy copy in Settings -> Updates", async () => {
    const onOpenReleaseNotes = vi.fn();
    const fetchReleaseNotes = vi.fn(async () => SKIPPED_VERSIONS_RESULT);
    const updateAvailable: UpdateCheckResult = {
      status: "available",
      current_version: "0.11.14",
      available_version: "0.11.18",
      notes: "Fallback",
    };

    await act(async () => {
      root.render(
        <UpdatesSettings
          config={DEFAULT_APP_CONFIG}
          onChange={() => {}}
          status={updateAvailable}
          onCheckNow={() => {}}
          onInstall={() => {}}
          onOpenReleaseNotes={onOpenReleaseNotes}
          fetchReleaseNotes={fetchReleaseNotes}
        />,
      );
    });

    expect(container.textContent).toContain(RELEASES_API_ENDPOINT);
    const versions = [
      ...container.querySelectorAll(".hearth-release-notes-version"),
    ].map((el) => el.textContent);
    expect(versions).toEqual(["v0.11.18", "v0.11.17", "v0.11.16", "v0.11.15"]);

    const releaseNotesBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Release notes",
    );
    expect(releaseNotesBtn).toBeTruthy();
    await act(async () => {
      releaseNotesBtn!.click();
    });
    expect(onOpenReleaseNotes).toHaveBeenCalledTimes(1);
  });

  it("WhatsNewSheet renders title and closes on Esc, Close button, or backdrop click", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <WhatsNewSheet
          open={true}
          fromVersion="0.11.14"
          toVersion="0.11.18"
          onClose={onClose}
          fetchReleaseNotes={async () => SKIPPED_VERSIONS_RESULT}
        />,
      );
    });

    expect(container.querySelector('[role="dialog"]')?.textContent).toContain(
      "What's new in v0.11.18",
    );

    const closeBtn = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Close",
    );
    await act(async () => {
      closeBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);

    const overlay = container.querySelector<HTMLElement>(".hearth-update-sheet-overlay");
    await act(async () => {
      overlay!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

describe("App integration: one-time What's new after update, never in pop-out or onboarding", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  function stubTauriApp(opts: {
    config: AppConfig;
    accounts?: typeof BROWSER_DEMO_ACCOUNTS;
    currentVersion: string;
    initialLastSeen: string | null;
  }) {
    let lastSeen = opts.initialLastSeen;
    (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__ = {};
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(opts.config);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(
      opts.accounts ?? BROWSER_DEMO_ACCOUNTS,
    );
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: { hearth_oauth_available: true },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({ hearth_oauth_available: true });
    vi.spyOn(hearthApi, "listImapAccountConfigs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "not_determined",
        synced_count: 0,
        last_synced_at: null,
        last_error: null,
      },
      google_people: [],
      google_contacts_reconnect_prompt: {
        should_show: false,
        dismissed: true,
        accounts: [],
      },
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "up_to_date",
      current_version: opts.currentVersion,
    });
    const getWhatsNewSpy = vi
      .spyOn(hearthApi, "getWhatsNewState")
      .mockImplementation(async () => ({
        current_version: opts.currentVersion,
        last_seen_version: lastSeen,
      }));
    const setWhatsNewSpy = vi
      .spyOn(hearthApi, "setWhatsNewLastSeenVersion")
      .mockImplementation(async (version: string) => {
        lastSeen = version;
        return version;
      });
    const getReleaseNotesSpy = vi
      .spyOn(hearthApi, "getReleaseNotes")
      .mockResolvedValue(SKIPPED_VERSIONS_RESULT);

    return {
      getLastSeen: () => lastSeen,
      getWhatsNewSpy,
      setWhatsNewSpy,
      getReleaseNotesSpy,
    };
  }

  beforeEach(() => {
    windowHandlers.clear();
    globalHandlers.clear();
    window.history.replaceState({}, "", "/");
    Object.defineProperty(globalThis, "indexedDB", {
      value: new IDBFactory(),
      configurable: true,
      writable: true,
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: object }).__TAURI_INTERNALS__;
    window.history.replaceState({}, "", "/");
    vi.restoreAllMocks();
  });

  it("shows What's new once after an update, marks it seen in app_metadata, and does not show again on relaunch", async () => {
    const readyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    };
    const stub = stubTauriApp({
      config: readyConfig,
      currentVersion: "0.11.18",
      initialLastSeen: "0.11.14",
    });

    await act(async () => {
      root.render(<App />);
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("What's new in v0.11.18");
    expect(stub.setWhatsNewSpy).toHaveBeenCalledWith("0.11.18");
    expect(stub.getLastSeen()).toBe("0.11.18");
    expect(stub.getReleaseNotesSpy).toHaveBeenCalledWith("0.11.14", "0.11.18");

    // Esc closes the What's new sheet.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Unmount and remount App (simulates relaunch / quit & reopen) -> does NOT show again.
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("does not show What's new on first launch with no stored version, during onboarding, or in pop-outs", async () => {
    // 1. Fresh install (no stored version)
    const readyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    };
    const freshStub = stubTauriApp({
      config: readyConfig,
      currentVersion: "0.11.18",
      initialLastSeen: null,
    });
    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(freshStub.getLastSeen()).toBe("0.11.18");

    // 2. Onboarding active (even if stored < current)
    await act(async () => {
      root.unmount();
    });
    vi.restoreAllMocks();
    root = createRoot(container);
    const onboardingConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: false },
    };
    const onbStub = stubTauriApp({
      config: onboardingConfig,
      accounts: [],
      currentVersion: "0.11.18",
      initialLastSeen: "0.11.14",
    });
    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onbStub.getWhatsNewSpy).not.toHaveBeenCalled();

    // 3. Pop-out window (never shows What's new)
    await act(async () => {
      root.unmount();
    });
    vi.restoreAllMocks();
    root = createRoot(container);
    window.history.replaceState({}, "", "/?popout=compose&id=draft-1");
    const popoutStub = stubTauriApp({
      config: readyConfig,
      currentVersion: "0.11.18",
      initialLastSeen: "0.11.14",
    });
    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector(".hearth-update-sheet")).toBeNull();
    expect(document.body.textContent).not.toContain("What's new in");
    expect(popoutStub.getWhatsNewSpy).not.toHaveBeenCalled();
  });

  it("reopens What's new from Settings -> Updates -> Release notes and keeps Settings open on Esc", async () => {
    const readyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    };
    const stub = stubTauriApp({
      config: readyConfig,
      currentVersion: "0.11.18",
      initialLastSeen: "0.11.18",
    });

    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Open Settings via menu event, switch to Updates tab, click Release notes.
    await act(async () => {
      windowHandlers.get("hearth://menu")?.({ payload: "settings" });
    });
    const updatesTab = [...document.querySelectorAll<HTMLButtonElement>(".hearth-settings-tab")].find(
      (btn) => btn.textContent?.includes("Updates"),
    );
    expect(updatesTab).toBeTruthy();
    await act(async () => {
      updatesTab!.click();
    });

    const releaseNotesBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "Release notes",
    );
    expect(releaseNotesBtn).toBeTruthy();
    releaseNotesBtn!.focus();
    await act(async () => {
      releaseNotesBtn!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("What's new in v0.11.18");
    expect(dialog?.closest("[hidden]")).toBeNull();
    expect(document.activeElement).toBe(dialog);
    expect(stub.getReleaseNotesSpy).toHaveBeenCalledWith(null, "0.11.18");

    // Pressing Escape closes only the What's new sheet, restores focus, and leaves Settings open.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    expect(document.activeElement).toBe(releaseNotesBtn);

    // Second Escape closes Settings.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
  });

  it("UpdateSheet Install and restart in App uses the exact same installUpdate + relaunchApp path as UpdatePill", async () => {
    const readyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    };
    stubTauriApp({
      config: readyConfig,
      currentVersion: "0.11.14",
      initialLastSeen: "0.11.14",
    });
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "available",
      current_version: "0.11.14",
      available_version: "0.11.18",
      notes: "Fallback notes",
    });
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockResolvedValue(undefined);
    const relaunchSpy = vi.spyOn(hearthApi, "relaunchApp").mockResolvedValue(undefined);

    await act(async () => {
      root.render(<App />);
    });

    const whatsNewBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "What's new",
    );
    expect(whatsNewBtn).toBeTruthy();
    await act(async () => {
      whatsNewBtn!.click();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("Update to v0.11.18");

    const installBtn = [...dialog!.querySelectorAll("button")].find(
      (b) => b.textContent === "Install and restart",
    );
    expect(installBtn).toBeTruthy();
    await act(async () => {
      installBtn!.click();
    });

    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(relaunchSpy).toHaveBeenCalledTimes(1);
  });
});
