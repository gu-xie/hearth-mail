// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hearthApi,
  type AppConfig,
  type OutboxItem,
  type ReleaseNotesResult,
  type UpdateCheckResult,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { getTopModalLayer, hasOpenModalLayer } from "../ui/shared/modalLayerStack";

const windowHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    startDragging: async () => undefined,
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
  }),
}));

import { App } from "../App";

const SYNTHETIC_RELEASE_NOTES: ReleaseNotesResult = {
  entries: [
    {
      version: "0.11.24",
      tag_name: "v0.11.24",
      name: "v0.11.24",
      published_at: "2026-12-15T12:00:00Z",
      body: "## Highlights\n- Synthetic release note entry for example.com testing.",
      html_url: "https://example.com/releases/tag/v0.11.24",
    },
  ],
  source: "github_api",
  release_url: "https://example.com/releases/tag/v0.11.24",
  skipped_earlier_versions: false,
  rate_limited: false,
  error: null,
};

function expectVisibleInDom(element: Element | null, label: string): asserts element is HTMLElement {
  expect(element, `${label} should be mounted`).not.toBeNull();
  let curr: Element | null = element;
  while (curr && curr !== document.documentElement) {
    expect(
      curr.hasAttribute("hidden"),
      `${label} must not sit inside a [hidden] ancestor`,
    ).toBe(false);
    expect(
      curr.getAttribute("aria-hidden"),
      `${label} must not sit inside an aria-hidden="true" ancestor`,
    ).not.toBe("true");
    if (curr instanceof HTMLElement) {
      expect(
        curr.style.display,
        `${label} must not sit inside an inline display:none ancestor`,
      ).not.toBe("none");
    }
    const computed = window.getComputedStyle(curr);
    expect(
      computed.display,
      `${label} must not have computed display:none on itself or an ancestor`,
    ).not.toBe("none");
    expect(
      computed.visibility,
      `${label} must not have computed visibility:hidden on itself or an ancestor`,
    ).not.toBe("hidden");
    curr = curr.parentElement;
  }
}

function activeSettingsTabLabel(): string | null {
  return (
    document
      .querySelector<HTMLButtonElement>(
        '.hearth-settings-tab[aria-current="page"] .hearth-settings-tab-label',
      )
      ?.textContent?.trim() ?? null
  );
}

function findSettingsTabButton(label: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll<HTMLButtonElement>(".hearth-settings-tab")].find(
    (el) => el.querySelector(".hearth-settings-tab-label")?.textContent?.trim() === label,
  );
  expect(btn, `Settings tab "${label}" should exist`).toBeTruthy();
  return btn!;
}

async function dispatchKey(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.activeElement ?? document.body,
) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  expect(check()).toBe(true);
}

function makeQueuedOutboxItem(): OutboxItem {
  const nowMs = Date.now();
  return {
    id: "outbox-layer-1",
    idempotency_key: "idem-layer-1",
    account_id: BROWSER_DEMO_ACCOUNTS[0].id,
    draft_id: null,
    kind: "new",
    to: [{ name: "Sam Rivera", email: "sam@example.com" }],
    cc: [],
    bcc: [],
    subject: "Synthetic queued message",
    thread_id: null,
    status: "queued",
    status_detail: null,
    send_at: new Date(nowMs + 30_000).toISOString(),
    attempts: 0,
    last_error: null,
    created_at: new Date(nowMs - 2_000).toISOString(),
    updated_at: new Date(nowMs - 2_000).toISOString(),
  };
}

describe("Top-level overlay layering over Settings (#164)", () => {
  let container: HTMLDivElement;
  let root: Root;

  function stubTauriApp(opts?: {
    config?: AppConfig;
    currentVersion?: string;
    initialLastSeen?: string | null;
    updateStatus?: UpdateCheckResult;
    outboxItems?: OutboxItem[];
  }) {
    const currentVersion = opts?.currentVersion ?? "0.11.24";
    let lastSeen = opts?.initialLastSeen === undefined ? currentVersion : opts.initialLastSeen;
    const config: AppConfig = opts?.config ?? {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    };

    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(config);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue(opts?.outboxItems ?? []);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: {
        configured: true,
        source: "keychain",
        client_id_hint: "synthetic",
        has_client_secret: false,
        project_id: null,
        hearth_oauth_available: true,
      },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
      configured: true,
      source: "keychain",
      client_id_hint: "synthetic",
      has_client_secret: false,
      project_id: null,
      hearth_oauth_available: true,
    });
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
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue(
      opts?.updateStatus ?? {
        status: "up_to_date",
        current_version: currentVersion,
      },
    );
    vi.spyOn(hearthApi, "getWhatsNewState").mockImplementation(async () => ({
      current_version: currentVersion,
      last_seen_version: lastSeen,
    }));
    vi.spyOn(hearthApi, "setWhatsNewLastSeenVersion").mockImplementation(async (version: string) => {
      lastSeen = version;
      return version;
    });
    vi.spyOn(hearthApi, "getReleaseNotes").mockResolvedValue(SYNTHETIC_RELEASE_NOTES);
  }

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
      clear: () => data.clear(),
    });
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    windowHandlers.clear();
    window.history.replaceState({}, "", "/");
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
    vi.unstubAllGlobals();
    expect(hasOpenModalLayer()).toBe(false);
  });

  it("opens What's new visibly above Settings with focus, closes it via Esc/Close/backdrop while keeping the Settings tab and restoring focus, then closes Settings on second Esc", async () => {
    stubTauriApp({ currentVersion: "0.11.24", initialLastSeen: "0.11.24" });

    await act(async () => {
      root.render(<App />);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Open Settings via Cmd+, (#151 path) and switch to Updates tab.
    await dispatchKey(",", { metaKey: true });
    const settingsRoot = document.querySelector(".hearth-settings-root");
    expect(settingsRoot).not.toBeNull();
    expect(activeSettingsTabLabel()).toBe("Accounts & Connections");

    await act(async () => {
      findSettingsTabButton("Updates").click();
    });
    expect(activeSettingsTabLabel()).toBe("Updates");

    const releaseNotesBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent?.trim() === "Release notes",
    );
    expect(releaseNotesBtn).toBeTruthy();

    // Focus the button in Settings and click it to open What's new.
    releaseNotesBtn!.focus();
    expect(document.activeElement).toBe(releaseNotesBtn);

    await act(async () => {
      releaseNotesBtn!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expectVisibleInDom(dialog, "What's new dialog");
    expect(dialog.textContent).toContain("What's new in v0.11.24");

    // Must live inside the top-level overlay root, outside the hidden inbox wrapper, and after Settings in DOM order.
    const overlayRoot = document.querySelector<HTMLElement>("[data-overlay-root]");
    expect(overlayRoot).not.toBeNull();
    expect(overlayRoot!.contains(dialog)).toBe(true);
    expect(
      settingsRoot!.compareDocumentPosition(overlayRoot!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Must be the topmost modal layer and hold keyboard focus.
    expect(getTopModalLayer()?.name).toBe("whats-new-sheet");
    expect(document.activeElement).toBe(dialog);

    // Arrow keys while What's new is open must NOT switch Settings tabs underneath.
    await dispatchKey("ArrowDown");
    expect(activeSettingsTabLabel()).toBe("Updates");

    // 1st Escape closes What's new, leaves Settings open on Updates, and restores focus to the Release notes button.
    await dispatchKey("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(hasOpenModalLayer()).toBe(false);
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    expect(activeSettingsTabLabel()).toBe("Updates");
    expect(document.activeElement).toBe(releaseNotesBtn);

    // Closing via footer Close button leaves Settings open on Updates and restores focus.
    await act(async () => {
      releaseNotesBtn!.click();
    });
    expect(document.activeElement).toBe(document.querySelector('[role="dialog"]'));
    const footerCloseBtn = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
      (b) => b.textContent?.trim() === "Close",
    );
    expect(footerCloseBtn).toBeTruthy();
    await act(async () => {
      footerCloseBtn!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(activeSettingsTabLabel()).toBe("Updates");
    expect(document.activeElement).toBe(releaseNotesBtn);

    // Closing via clicking outside (backdrop) leaves Settings open on Updates and restores focus.
    await act(async () => {
      releaseNotesBtn!.click();
    });
    const backdrop = document.querySelector<HTMLElement>('[data-modal-layer="whats-new-sheet"]');
    expectVisibleInDom(backdrop, "What's new backdrop");
    await act(async () => {
      backdrop.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(activeSettingsTabLabel()).toBe("Updates");
    expect(document.activeElement).toBe(releaseNotesBtn);

    // 2nd Escape closes Settings and returns to Inbox.
    await dispatchKey("Escape");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
    expect(document.querySelector(".app-frame")).not.toBeNull();
    expectVisibleInDom(document.querySelector(".app-frame"), "Inbox frame");

    // #151 regression guard: Cmd+, opens Settings; single Esc closes Settings.
    await dispatchKey(",", { metaKey: true });
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    await dispatchKey("Escape");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
  });

  it("keeps pre-update UpdateSheet visible above Settings outside the hidden inbox wrapper and routes Escape topmost-first", async () => {
    stubTauriApp({
      currentVersion: "0.11.23",
      initialLastSeen: "0.11.23",
      updateStatus: {
        status: "available",
        current_version: "0.11.23",
        available_version: "0.11.24",
        notes: "Synthetic update notes",
      },
    });

    await act(async () => {
      root.render(<App />);
    });

    await settleUntil(() =>
      [...document.querySelectorAll("button")].some((b) => b.textContent === "What's new"),
    );

    const pillNotesBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (b) => b.textContent === "What's new",
    );
    await act(async () => {
      pillNotesBtn!.click();
    });

    const updateDialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expectVisibleInDom(updateDialog, "UpdateSheet dialog");
    expect(updateDialog.textContent).toContain("Update to v0.11.24");
    expect(getTopModalLayer()?.name).toBe("update-sheet");
    expect(document.activeElement).toBe(updateDialog);

    // Opening Settings while UpdateSheet is open must NOT hide UpdateSheet inside the hidden inbox wrapper.
    await dispatchKey(",", { metaKey: true });
    const settingsRoot = document.querySelector(".hearth-settings-root");
    expect(settingsRoot).not.toBeNull();
    expectVisibleInDom(updateDialog, "UpdateSheet dialog over Settings");
    expect(document.querySelector("[data-overlay-root]")!.contains(updateDialog)).toBe(true);
    expect(getTopModalLayer()?.name).toBe("update-sheet");

    // 1st Escape closes UpdateSheet only; Settings stays open.
    await dispatchKey("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();

    // 2nd Escape closes Settings.
    await dispatchKey("Escape");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
  });

  it("shows QuitWithQueuedDialog visibly above Settings when Download & Restart is clicked with queued sends", async () => {
    stubTauriApp({
      currentVersion: "0.11.23",
      initialLastSeen: "0.11.23",
      updateStatus: {
        status: "available",
        current_version: "0.11.23",
        available_version: "0.11.24",
        notes: "Synthetic update notes",
      },
      outboxItems: [makeQueuedOutboxItem()],
    });

    await act(async () => {
      root.render(<App />);
    });

    await dispatchKey(",", { metaKey: true });
    await act(async () => {
      findSettingsTabButton("Updates").click();
    });
    expect(activeSettingsTabLabel()).toBe("Updates");

    const downloadBtn = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      b.textContent?.includes("Download & Restart"),
    );
    expect(downloadBtn).toBeTruthy();

    await act(async () => {
      downloadBtn!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );

    const quitDialog = document.querySelector<HTMLElement>(
      '[data-testid="quit-with-queued-dialog"]',
    );
    expectVisibleInDom(quitDialog, "QuitWithQueuedDialog over Settings");
    expect(document.querySelector("[data-overlay-root]")!.contains(quitDialog)).toBe(true);
    expect(getTopModalLayer()?.name).toBe("quit-with-queued");

    // 1st Escape cancels only the queued dialog, keeping Settings on Updates.
    await dispatchKey("Escape");
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    expect(activeSettingsTabLabel()).toBe("Updates");

    // 2nd Escape closes Settings.
    await dispatchKey("Escape");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
  });

  it("keeps inbox shortcuts disabled while automatic post-update What's new is open", async () => {
    stubTauriApp({
      currentVersion: "0.11.24",
      initialLastSeen: "0.11.23",
    });

    await act(async () => {
      root.render(<App />);
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expectVisibleInDom(dialog, "Automatic What's new dialog");
    expect(dialog.textContent).toContain("What's new in v0.11.24");
    expect(document.activeElement).toBe(dialog);
    expect(getTopModalLayer()?.name).toBe("whats-new-sheet");

    // Inbox shortcuts (c for compose, / for search) must stay disabled while What's new is open.
    await dispatchKey("c");
    expect(document.querySelector(".compose-modal")).toBeNull();
    await dispatchKey("/");
    expect(document.querySelector(".mail-search-backdrop.is-open")).toBeNull();

    // Closing What's new via Escape re-enables inbox shortcuts.
    await dispatchKey("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await dispatchKey("c");
    expect(document.querySelector(".compose-modal")).not.toBeNull();
  });
});
