// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutboxItem, SendAllQueuedResult } from "../contracts";
import { hearthApi } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: async () => undefined,
    listen: async () => () => {},
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

import { App } from "../App";

function makeOutboxItem(overrides: Partial<OutboxItem> = {}): OutboxItem {
  const nowMs = Date.now();
  return {
    id: "outbox-upd-1",
    idempotency_key: "idem-upd-1",
    account_id: BROWSER_DEMO_ACCOUNTS[0].id,
    draft_id: null,
    kind: "new",
    to: [{ name: "Alex", email: "alex@example.com" }],
    cc: [],
    bcc: [],
    subject: "Quarterly roadmap notes",
    thread_id: null,
    status: "queued",
    status_detail: null,
    send_at: new Date(nowMs + 30_000).toISOString(),
    attempts: 0,
    last_error: null,
    created_at: new Date(nowMs - 2_000).toISOString(),
    updated_at: new Date(nowMs - 2_000).toISOString(),
    ...overrides,
  };
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  expect(check()).toBe(true);
}

describe("Update install-and-restart queued-send guard", () => {
  let container: HTMLDivElement;
  let root: Root;

  function stubAppWithUpdate(outboxRef: { items: OutboxItem[] }) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      sending: { delay_seconds: 10 },
      onboarding: { completed: true },
    });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listOutbox").mockImplementation(async () => [...outboxRef.items]);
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
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "available",
      current_version: "0.11.20",
      available_version: "0.11.21",
      notes: "Synthetic release notes for test",
    });
    vi.spyOn(hearthApi, "getWhatsNewState").mockResolvedValue({
      current_version: "0.11.20",
      last_seen_version: "0.11.20",
    });
    vi.spyOn(hearthApi, "getReleaseNotes").mockResolvedValue({
      entries: [
        {
          version: "0.11.21",
          tag_name: "v0.11.21",
          name: "v0.11.21",
          published_at: "2026-12-15T12:00:00Z",
          body: "- Synthetic release note item",
          html_url: "https://example.com/releases/v0.11.21",
        },
      ],
      source: "github_api",
      release_url: "https://example.com/releases",
      skipped_earlier_versions: false,
      rate_limited: false,
      error: null,
    });
  }

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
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
    vi.restoreAllMocks();
  });

  it("UpdateSheet Install and restart prompts on queued sends and handles Cancel, Keep queued, and Send now", async () => {
    const outboxRef = { items: [makeOutboxItem()] };
    stubAppWithUpdate(outboxRef);

    const callOrder: string[] = [];
    const sendAllSpy = vi
      .spyOn(hearthApi, "sendAllQueuedNow")
      .mockImplementation(async (): Promise<SendAllQueuedResult> => {
        callOrder.push("sendAllQueuedNow");
        outboxRef.items = [];
        return { attempted: 1, sent: 1, failed: 0, unknown: 0, requeued: 0 };
      });
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockImplementation(async () => {
      callOrder.push("installUpdate");
    });
    const relaunchSpy = vi
      .spyOn(hearthApi, "relaunchApp")
      .mockImplementation(async (allowQueued?: boolean) => {
        callOrder.push(`relaunchApp(${String(allowQueued)})`);
      });

    await act(async () => {
      root.render(<App />);
    });

    await settleUntil(() =>
      [...document.querySelectorAll("button")].some((b) => b.textContent === "What's new"),
    );

    // Open UpdateSheet
    const whatsNewBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "What's new",
    );
    await act(async () => {
      whatsNewBtn!.click();
    });

    const sheet = document.querySelector('[role="dialog"]');
    expect(sheet?.textContent).toContain("Update to v0.11.21");

    const getInstallSheetBtn = (): HTMLButtonElement | undefined =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
        (b) => b.textContent === "Install and restart",
      );

    // 1. Click "Install and restart" -> opens queued prompt; click Cancel -> aborts cleanly
    await act(async () => {
      getInstallSheetBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );
    const dialog = document.querySelector('[data-testid="quit-with-queued-dialog"]')!;
    expect(dialog.textContent).toContain("1 message queued to send");
    expect(dialog.textContent).toContain("restarting to install the update");
    expect(dialog.querySelector('[data-testid="quit-dialog-send-now"]')?.textContent).toBe(
      "Send now",
    );
    expect(dialog.querySelector('[data-testid="quit-dialog-keep-queued"]')?.textContent).toBe(
      "Keep queued",
    );
    expect(dialog.querySelector('[data-testid="quit-dialog-cancel"]')?.textContent).toBe("Cancel");

    // Pressing Escape cancels the queued dialog without closing UpdateSheet
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(sendAllSpy).not.toHaveBeenCalled();
    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();

    // Open again and click Cancel button explicitly
    await act(async () => {
      getInstallSheetBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );
    await act(async () => {
      (document.querySelector('[data-testid="quit-dialog-cancel"]') as HTMLButtonElement).click();
    });
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();
    expect(sendAllSpy).not.toHaveBeenCalled();
    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();

    // 2. Click "Install and restart" -> choose "Keep queued" -> installs & relaunches(true) WITHOUT sending queued
    await act(async () => {
      getInstallSheetBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );
    await act(async () => {
      (
        document.querySelector('[data-testid="quit-dialog-keep-queued"]') as HTMLButtonElement
      ).click();
    });
    await settleUntil(() => relaunchSpy.mock.calls.length === 1);
    expect(sendAllSpy).not.toHaveBeenCalled();
    expect(installSpy).toHaveBeenCalledTimes(1);
    expect(relaunchSpy).toHaveBeenCalledWith(true);
    expect(callOrder).toEqual(["installUpdate", "relaunchApp(true)"]);

    // 3. Click "Install and restart" -> choose "Send now" -> sends all queued, THEN installs & relaunches(true)
    callOrder.length = 0;
    await act(async () => {
      getInstallSheetBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );
    await act(async () => {
      (document.querySelector('[data-testid="quit-dialog-send-now"]') as HTMLButtonElement).click();
    });
    await settleUntil(() => relaunchSpy.mock.calls.length === 2);
    expect(sendAllSpy).toHaveBeenCalledTimes(1);
    expect(installSpy).toHaveBeenCalledTimes(2);
    expect(relaunchSpy).toHaveBeenLastCalledWith(true);
    expect(callOrder).toEqual(["sendAllQueuedNow", "installUpdate", "relaunchApp(true)"]);
  });

  it("UpdatePill Download & Restart prompts when queued, proceeds directly when empty, and blocks when sending", async () => {
    const outboxRef = { items: [makeOutboxItem()] };
    stubAppWithUpdate(outboxRef);

    const callOrder: string[] = [];
    const sendAllSpy = vi
      .spyOn(hearthApi, "sendAllQueuedNow")
      .mockImplementation(async (): Promise<SendAllQueuedResult> => {
        callOrder.push("sendAllQueuedNow");
        outboxRef.items = [];
        return { attempted: 1, sent: 1, failed: 0, unknown: 0, requeued: 0 };
      });
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockImplementation(async () => {
      callOrder.push("installUpdate");
    });
    const relaunchSpy = vi
      .spyOn(hearthApi, "relaunchApp")
      .mockImplementation(async (allowQueued?: boolean) => {
        callOrder.push(`relaunchApp(${String(allowQueued)})`);
      });

    await act(async () => {
      root.render(<App />);
    });

    const getPillRestartBtn = () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Download & Restart");
    await settleUntil(() => Boolean(getPillRestartBtn()));

    // 1. With queued item -> opens queued prompt from UpdatePill
    await act(async () => {
      getPillRestartBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );
    await act(async () => {
      (document.querySelector('[data-testid="quit-dialog-send-now"]') as HTMLButtonElement).click();
    });
    await settleUntil(() => relaunchSpy.mock.calls.length === 1);
    expect(sendAllSpy).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(["sendAllQueuedNow", "installUpdate", "relaunchApp(true)"]);

    // 2. With 0 queued items -> proceeds directly without prompt
    callOrder.length = 0;
    outboxRef.items = [];
    await act(async () => {
      getPillRestartBtn()!.click();
    });
    await settleUntil(() => relaunchSpy.mock.calls.length === 2);
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();
    expect(callOrder).toEqual(["installUpdate", "relaunchApp(undefined)"]);

    // 3. With an in-flight sending item -> blocks restart with toast and does not install/relaunch
    callOrder.length = 0;
    outboxRef.items = [makeOutboxItem({ id: "outbox-inflight", status: "sending" })];
    await act(async () => {
      getPillRestartBtn()!.click();
    });
    await settleUntil(() =>
      (document.body.textContent ?? "").includes("currently sending"),
    );
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();
    expect(installSpy).toHaveBeenCalledTimes(2);
    expect(relaunchSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps queued dialog open and aborts update restart if sendAllQueuedNow fails", async () => {
    const outboxRef = { items: [makeOutboxItem()] };
    stubAppWithUpdate(outboxRef);

    vi.spyOn(hearthApi, "sendAllQueuedNow").mockRejectedValue(
      new Error("SMTP connection refused"),
    );
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockResolvedValue(undefined);
    const relaunchSpy = vi.spyOn(hearthApi, "relaunchApp").mockResolvedValue(undefined);

    await act(async () => {
      root.render(<App />);
    });

    const getPillRestartBtn = () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Download & Restart");
    await settleUntil(() => Boolean(getPillRestartBtn()));

    await act(async () => {
      getPillRestartBtn()!.click();
    });
    await settleUntil(() =>
      Boolean(document.querySelector('[data-testid="quit-with-queued-dialog"]')),
    );

    await act(async () => {
      (document.querySelector('[data-testid="quit-dialog-send-now"]') as HTMLButtonElement).click();
    });
    await settleUntil(() =>
      (
        document.querySelector('[data-testid="quit-with-queued-dialog"]')?.textContent ?? ""
      ).includes("SMTP connection refused"),
    );

    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();
  });
});
