// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxItem } from "../contracts";
import { HEARTH_EVENTS, hearthApi } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";

const eventListeners = new Map<string, Array<(ev: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: (ev: { payload: unknown }) => void) => {
    const list = eventListeners.get(event) ?? [];
    list.push(cb);
    eventListeners.set(event, list);
    return () => {
      const arr = eventListeners.get(event);
      if (arr) {
        const idx = arr.indexOf(cb);
        if (idx >= 0) arr.splice(idx, 1);
      }
    };
  }),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: vi.fn().mockResolvedValue(undefined),
    listen: vi.fn().mockResolvedValue(() => {}),
    scaleFactor: vi.fn().mockResolvedValue(1),
    innerSize: vi.fn().mockResolvedValue({ width: 1280, height: 800 }),
    onResized: vi.fn().mockResolvedValue(() => {}),
    onScaleChanged: vi.fn().mockResolvedValue(() => {}),
  }),
}));

import { App } from "../App";

function emitEvent(event: string, payload: unknown) {
  const list = eventListeners.get(event) ?? [];
  for (const cb of [...list]) {
    cb({ payload });
  }
}

describe("App outbox wiring & quit-with-queued dialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    eventListeners.clear();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }

    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    });
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
      configured: true,
      source: "keychain",
      has_client_secret: true,
      hearth_oauth_available: true,
    });
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: {
        configured: true,
        source: "keychain",
        has_client_secret: true,
        hearth_oauth_available: true,
      },
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.11.17",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "not_determined",
        synced_count: 0,
      },
      google_people: [],
      google_contacts_reconnect_prompt: {
        should_show: false,
        dismissed: false,
        accounts: [],
      },
    });

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads outbox, refreshes on send-queue-changed, handles Undo race toast, and wires Quit dialog", async () => {
    const queuedItem: OutboxItem = {
      id: "queue-1",
      idempotency_key: "idem-1",
      account_id: BROWSER_DEMO_ACCOUNTS[0].id,
      draft_id: null,
      kind: "new",
      to: [{ name: "Jordan Reed", email: "jordan@example.com" }],
      cc: [],
      bcc: [],
      subject: "Follow-up notes",
      thread_id: null,
      status: "queued",
      status_detail: null,
      send_at: new Date(Date.now() + 9_000).toISOString(),
      attempts: 0,
      last_error: null,
      created_at: "2026-12-15T12:00:00Z",
      updated_at: "2026-12-15T12:00:00Z",
    };

    const listOutboxSpy = vi
      .spyOn(hearthApi, "listOutbox")
      .mockResolvedValue([queuedItem]);
    const undoSpy = vi
      .spyOn(hearthApi, "undoQueuedSend")
      .mockRejectedValueOnce(new Error("Already sending"))
      .mockResolvedValueOnce({
        id: "queue-1",
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        draft_id: null,
        kind: "new",
        request: {
          account_id: BROWSER_DEMO_ACCOUNTS[0].id,
          to: [{ name: "Jordan Reed", email: "jordan@example.com" }],
          cc: [],
          bcc: [],
          subject: "Follow-up notes",
          body_text: "Hello",
          user_confirmed_send: true,
        },
      });
    const confirmQuitSpy = vi
      .spyOn(hearthApi, "confirmQuitWithQueued")
      .mockResolvedValue({
        choice: "keep_queued",
        exiting: true,
        send_summary: null,
      });

    await act(async () => {
      root.render(<App />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(listOutboxSpy).toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent,
    ).toBe("1");

    // Open Sent view
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!
        .click();
    });
    expect(container.querySelector('[data-testid="outbox-section"]')).not.toBeNull();

    // Undo race -> "Already sending" toast
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-undo-queue-1"]')!
        .click();
      await Promise.resolve();
    });
    expect(undoSpy).toHaveBeenCalledWith("queue-1");
    expect(container.querySelector(".sent-notice")?.textContent).toBe("Already sending");

    // Second Undo succeeds -> "Moved back to drafts" toast
    listOutboxSpy.mockResolvedValue([]);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-undo-queue-1"]')!
        .click();
      await Promise.resolve();
    });
    expect(container.querySelector(".sent-notice")?.textContent).toBe(
      "Moved back to drafts",
    );

    // send-queue-changed event refreshes outbox list
    const callsBeforeEvent = listOutboxSpy.mock.calls.length;
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        queue_id: "queue-2",
        reason: "queued",
        active_count: 1,
      });
      await Promise.resolve();
    });
    expect(listOutboxSpy.mock.calls.length).toBeGreaterThan(callsBeforeEvent);

    // quit-requested-with-queued opens Quit dialog & clicking Keep queued calls confirmQuitWithQueued
    await act(async () => {
      emitEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_QUEUED, { queued_count: 1 });
    });
    expect(
      container.querySelector('[data-testid="quit-with-queued-dialog"]'),
    ).not.toBeNull();

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="quit-dialog-keep-queued"]')!
        .click();
      await Promise.resolve();
    });
    expect(confirmQuitSpy).toHaveBeenCalledWith("keep_queued");
    expect(
      container.querySelector('[data-testid="quit-with-queued-dialog"]'),
    ).toBeNull();
  });
});
