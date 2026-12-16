// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HEARTH_EVENTS,
  hearthApi,
  type AppConfig,
  type BackgroundSendHelperStatus,
  type NotificationOpenScheduledEvent,
  type OutboxItem,
  type QueueSendResult,
  type SendQueueChangedEvent,
  type UndoQueuedSendResult,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
  demoSeedScheduledSend,
  resetDemoBackgroundHelper,
  resetDemoScheduledSends,
} from "../demoFallback";
import { App } from "../App";
import { editField } from "../ui/compose/__tests__/editorTestUtils";

const eventListeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (
    eventName: string,
    handler: (event: { payload: unknown }) => void,
  ) => {
    let set = eventListeners.get(eventName);
    if (!set) {
      set = new Set();
      eventListeners.set(eventName, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  },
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

function emitTauriEvent(eventName: string, payload: unknown) {
  const listeners = eventListeners.get(eventName);
  if (!listeners) return;
  for (const handler of listeners) {
    handler({ payload });
  }
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  expect(check()).toBe(true);
}

function makeScheduledRow(overrides: Partial<OutboxItem> & { id: string }): OutboxItem {
  return {
    idempotency_key: `idem-${overrides.id}`,
    account_id: BROWSER_DEMO_ACCOUNTS[0].id,
    draft_id: `draft-${overrides.id}`,
    kind: "new",
    to: [{ name: "Priya Raman", email: "priya@example.com" }],
    cc: [],
    bcc: [],
    subject: "Scheduled follow-up",
    thread_id: null,
    status: "queued",
    status_detail: null,
    send_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    scheduled: true,
    missed_at: null,
    body_text: "Scheduled body content.",
    body_html: "<p>Scheduled body content.</p>",
    attachments: [],
    attempts: 0,
    last_error: null,
    error_code: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function setupTauriAppMocks(options?: {
  config?: AppConfig;
  scheduledRows?: OutboxItem[];
  outboxRows?: OutboxItem[];
  pendingNotification?: NotificationOpenScheduledEvent | null;
  helperStatus?: BackgroundSendHelperStatus;
}) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    value: {},
    configurable: true,
    writable: true,
  });

  let currentConfig: AppConfig = options?.config ?? {
    ...BROWSER_DEMO_CONFIG,
    onboarding: { completed: true },
    sending: {
      delay_seconds: 10,
      background_send_helper_enabled: true,
      scheduled_send_notice_seen: false,
    },
  };
  let scheduledList = [...(options?.scheduledRows ?? [])];
  let outboxList = [...(options?.outboxRows ?? [])];
  let pendingNotif = options?.pendingNotification ?? null;

  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => {
    return (
      BROWSER_DEMO_FETCHED[id] ?? {
        thread: BROWSER_DEMO_THREADS.find((t) => t.id === id) ?? BROWSER_DEMO_THREADS[0],
        labels: [],
        messages: [],
      }
    );
  });
  vi.spyOn(hearthApi, "getConfig").mockImplementation(async () => currentConfig);
  const saveConfigSpy = vi.spyOn(hearthApi, "saveConfig").mockImplementation(async (next) => {
    currentConfig = next;
    return next;
  });
  vi.spyOn(hearthApi, "listOutbox").mockImplementation(async () => outboxList);
  const listScheduledSpy = vi
    .spyOn(hearthApi, "listScheduledSends")
    .mockImplementation(async () => scheduledList);
  vi.spyOn(hearthApi, "getBackgroundSendHelperStatus").mockResolvedValue(
    options?.helperStatus ?? {
      platform: "macos",
      enabled: true,
      state: "registered",
      registered: true,
      os_disabled: false,
      detail: null,
    },
  );
  vi.spyOn(hearthApi, "takePendingScheduledNotification").mockImplementation(async () => {
    const next = pendingNotif;
    pendingNotif = null;
    return next;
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
  vi.spyOn(hearthApi, "listDraftAttachments").mockResolvedValue([]);
  vi.spyOn(hearthApi, "releaseDraftAttachments").mockResolvedValue(0);
  vi.spyOn(hearthApi, "sweepOrphanDraftAttachments").mockResolvedValue(0);
  vi.spyOn(hearthApi, "checkSendIntent").mockResolvedValue({
    idempotency_key: "test-idem",
    status: "unknown",
    found_in_sent: false,
  });

  return {
    saveConfigSpy,
    listScheduledSpy,
    getScheduledList: () => scheduledList,
    setScheduledList: (next: OutboxItem[]) => {
      scheduledList = next;
    },
    setOutboxList: (next: OutboxItem[]) => {
      outboxList = next;
    },
  };
}

describe("Send Later App integration: toasts, Z isolation, non-eviction, quit filter, deep-links (ACs 60, 64, 68, 71, 72, 104, 105)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    eventListeners.clear();
    resetDemoScheduledSends();
    resetDemoBackgroundHelper();
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      writable: true,
      configurable: true,
    });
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

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows 10s Schedule Undo toast + one-time notice with Settings link, isolates Z from canceling, and restores composer on Undo (AC 60, 72, 105)", async () => {
    const mocks = setupTauriAppMocks();
    let seq = 0;

    vi.spyOn(hearthApi, "queueSend").mockImplementation(async (req): Promise<QueueSendResult> => {
      const id = `sched-q-${++seq}`;
      const row = makeScheduledRow({
        id,
        account_id: req.account_id,
        draft_id: req.draft_id ?? null,
        subject: req.subject,
        to: req.to,
        body_text: req.body_text,
        send_at: req.send_at!,
      });
      mocks.setScheduledList([...mocks.getScheduledList(), row]);
      return {
        id,
        idempotency_key: req.idempotency_key ?? `idem-${id}`,
        status: "queued",
        delay_seconds: 0,
        send_at: req.send_at ?? null,
        send_result: null,
        scheduled: true,
      };
    });

    const cancelSpy = vi
      .spyOn(hearthApi, "cancelScheduledSend")
      .mockImplementation(async (id): Promise<UndoQueuedSendResult> => {
        const row = mocks.getScheduledList().find((item) => item.id === id)!;
        mocks.setScheduledList(mocks.getScheduledList().filter((item) => item.id !== id));
        return {
          id,
          account_id: row.account_id,
          draft_id: row.draft_id ?? null,
          kind: "new",
          request: {
            account_id: row.account_id,
            to: row.to,
            cc: [],
            bcc: [],
            subject: row.subject,
            body_text: row.body_text ?? "",
            body_html: row.body_html ?? null,
            user_confirmed_send: true,
          },
          attachments: [],
          scheduled: true,
          send_at: row.send_at,
        };
      });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    // Open ComposeModal and schedule a message
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector("#compose-subject")));

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await editField(toInput, "priya@example.com");
    await act(async () => {
      toInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await editField(
      container.querySelector<HTMLInputElement>("#compose-subject")!,
      "First schedule",
    );
    const bodyEditor = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(bodyEditor, "Hi Priya, sending this tomorrow morning.");

    await settleUntil(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]');
      return Boolean(btn && !btn.disabled);
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-later-menu"]')));

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-later-menu"] [role="menuitem"]')!
        .click();
    });

    // Schedule toast appears with one-time notice AND persists scheduled_send_notice_seen: true
    await settleUntil(() => Boolean(container.querySelector('[data-testid="schedule-toast"]')));
    expect(container.querySelector('[data-testid="schedule-first-time-note"]')).not.toBeNull();
    expect(mocks.saveConfigSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: expect.objectContaining({ scheduled_send_notice_seen: true }),
      }),
    );

    // AC 72: Pressing Z or Cmd+Z NEVER cancels the scheduled message!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }));
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="schedule-toast"]')).not.toBeNull();

    // AC 72: Undo-send toast stacks cleanly alongside schedule-toast without clobbering it
    const undoSendSpy = vi.spyOn(hearthApi, "undoQueuedSend").mockResolvedValue({
      id: "undo-row-1",
      account_id: BROWSER_DEMO_ACCOUNTS[0].id,
      draft_id: null,
      kind: "new",
      request: {
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        to: [{ email: "sam@example.com" }],
        cc: [],
        bcc: [],
        subject: "Quick send",
        body_text: "Hello",
        user_confirmed_send: true,
      },
    });
    await act(async () => {
      emitTauriEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        queue_id: "undo-row-1",
        reason: "queued",
        active_count: 1,
        delay_seconds: 10,
        send_at: new Date(Date.now() + 10_000).toISOString(),
        scheduled: false,
      } satisfies SendQueueChangedEvent);
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    const schedToastEl = container.querySelector('[data-testid="schedule-toast"]')!;
    expect(schedToastEl.classList.contains("is-stacked")).toBe(true);

    // Pressing Z undoes ONLY the undo-send row, never the scheduled send!
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }));
    });
    await settleUntil(() => undoSendSpy.mock.calls.length === 1);
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="schedule-toast"]')).not.toBeNull();

    // Clicking Undo on schedule-toast cancels the schedule and reopens composer with subject restored
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="schedule-toast-undo"]')!
        .click();
    });
    await settleUntil(() => cancelSpy.mock.calls.length === 1);
    await settleUntil(
      () =>
        container.querySelector<HTMLInputElement>("#compose-subject")?.value ===
        "First schedule",
    );

    // Second schedule does NOT show the one-time notice again (AC 105)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-later-menu"]')));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-later-menu"] [role="menuitem"]')!
        .click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="schedule-toast"]')));
    expect(container.querySelector('[data-testid="schedule-first-time-note"]')).toBeNull();
  });

  it("supports 8s Schedule canceled Undo passing null to preserve missed/past status, keeps failed scheduled rows in Scheduled, and opens deep-links (AC 64, 71, 104)", async () => {
    const pastIso = new Date(Date.now() - 14 * 60 * 60 * 1000).toISOString();
    const initialRow = makeScheduledRow({
      id: "sched-deep-1",
      subject: "Deep-link scheduled message",
      status: "missed",
      send_at: pastIso,
      missed_at: new Date().toISOString(),
    });
    const mocks = setupTauriAppMocks({
      scheduledRows: [initialRow],
      pendingNotification: {
        queue_id: "sched-deep-1",
        account_id: initialRow.account_id,
      },
    });

    const editQueuedSpy = vi.spyOn(hearthApi, "editQueuedSend");
    const cancelSpy = vi
      .spyOn(hearthApi, "cancelScheduledSend")
      .mockImplementation(async (id): Promise<UndoQueuedSendResult> => {
        mocks.setScheduledList([]);
        return {
          id,
          account_id: initialRow.account_id,
          draft_id: initialRow.draft_id ?? null,
          kind: "new",
          request: {
            account_id: initialRow.account_id,
            to: initialRow.to,
            cc: [],
            bcc: [],
            subject: initialRow.subject,
            body_text: initialRow.body_text ?? "",
            user_confirmed_send: true,
          },
          attachments: [],
          scheduled: true,
          send_at: initialRow.send_at,
        };
      });
    const restoreSpy = vi
      .spyOn(hearthApi, "restoreCanceledScheduledSend")
      .mockImplementation(async () => {
        mocks.setScheduledList([initialRow]);
        return initialRow;
      });

    await act(async () => {
      root.render(<App />);
    });

    // AC 104: Cold-start pending notification automatically opens Drafts → Scheduled focused on sched-deep-1
    await settleUntil(
      () =>
        container
          .querySelector('[data-testid="scheduled-preview-pane"]')
          ?.getAttribute("data-scheduled-preview-id") === "sched-deep-1",
    );

    // AC 71: SEND_QUEUE_CHANGED with scheduled:true & failed/size_limit NEVER auto-evicts back to drafts
    await act(async () => {
      emitTauriEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        queue_id: "sched-deep-1",
        reason: "failed",
        active_count: 1,
        scheduled: true,
        error_code: "size_limit",
        error: "Too large",
      } satisfies SendQueueChangedEvent);
    });
    expect(editQueuedSpy).not.toHaveBeenCalled();

    // AC 64: Click Cancel schedule -> shows "Schedule canceled · Undo" -> Undo calls restoreCanceledScheduledSend
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-cancel"]')!
        .click();
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="schedule-canceled-toast"]')),
    );
    expect(cancelSpy).toHaveBeenCalledWith("sched-deep-1");

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="schedule-canceled-toast-undo"]')!
        .click();
    });
    await settleUntil(() => restoreSpy.mock.calls.length === 1);
    expect(restoreSpy).toHaveBeenCalledWith("sched-deep-1", null);
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="scheduled-row-sched-deep-1"]')),
    );

    // AC 104: Live NOTIFICATION_OPEN_SCHEDULED deep-link from another view opens Drafts → Scheduled focused on target
    const secondRow = makeScheduledRow({
      id: "sched-live-2",
      subject: "Live notification target",
    });
    mocks.setScheduledList([initialRow, secondRow]);
    await act(async () => {
      emitTauriEvent(HEARTH_EVENTS.NOTIFICATION_OPEN_SCHEDULED, {
        queue_id: "sched-live-2",
        account_id: secondRow.account_id,
      } satisfies NotificationOpenScheduledEvent);
    });
    await settleUntil(
      () =>
        container
          .querySelector('[data-testid="scheduled-preview-pane"]')
          ?.getAttribute("data-scheduled-preview-id") === "sched-live-2",
    );
  });

  it("does not trigger quit/update-restart prompt when only scheduled messages are queued (AC 68)", async () => {
    const schedOnly = makeScheduledRow({
      id: "sched-quit-1",
      status: "queued",
      scheduled: true,
    });
    setupTauriAppMocks({
      scheduledRows: [schedOnly],
      outboxRows: [schedOnly],
    });
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "available",
      current_version: "0.11.17",
      available_version: "0.12.0",
      notes: "Phase 3",
      checked_at: "2026-12-15T12:00:00Z",
    });
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockResolvedValue(undefined);

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() =>
      Boolean(container.querySelector(".hearth-update-pill-action")),
    );

    // Clicking Install & Restart proceeds directly without showing QuitWithQueuedDialog
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".hearth-update-pill-action")!.click();
    });
    await settleUntil(() => installSpy.mock.calls.length === 1);
    expect(container.querySelector('[data-testid="quit-queued-dialog"]')).toBeNull();
  });

  it("opens Settings → Sending when clicking the one-time schedule notice link (AC 105)", async () => {
    const mocks = setupTauriAppMocks();
    vi.spyOn(hearthApi, "queueSend").mockImplementation(async (req): Promise<QueueSendResult> => {
      const row = makeScheduledRow({
        id: "sched-link-1",
        account_id: req.account_id,
        subject: req.subject,
        to: req.to,
        body_text: req.body_text,
        send_at: req.send_at!,
      });
      mocks.setScheduledList([row]);
      return {
        id: "sched-link-1",
        idempotency_key: req.idempotency_key ?? "idem-link-1",
        status: "queued",
        delay_seconds: 0,
        send_at: req.send_at ?? null,
        send_result: null,
        scheduled: true,
      };
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector("#compose-subject")));

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await editField(toInput, "priya@example.com");
    await act(async () => {
      toInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Settings link test");
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Testing settings link.");

    await settleUntil(() => {
      const btn = container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]');
      return Boolean(btn && !btn.disabled);
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-later-menu"]')));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-later-menu"] [role="menuitem"]')!
        .click();
    });

    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="schedule-first-time-settings-link"]')),
    );
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="schedule-first-time-settings-link"]')!
        .click();
    });

    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="sending-scheduled-card"]')),
    );
    expect(
      container.querySelector('[data-testid="sending-background-helper-toggle"]'),
    ).not.toBeNull();
  });

  it("shows Schedule Undo toast in main window when a pop-out schedules via SEND_QUEUE_CHANGED and deduplicates repeated events", async () => {
    const popoutSendAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const popoutRow = makeScheduledRow({
      id: "popout-sched-1",
      subject: "Scheduled from popout",
      send_at: popoutSendAt,
    });
    const mocks = setupTauriAppMocks({
      config: {
        ...BROWSER_DEMO_CONFIG,
        onboarding: { completed: true },
        sending: {
          delay_seconds: 10,
          background_send_helper_enabled: true,
          scheduled_send_notice_seen: false,
        },
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    // Popout schedules a message -> backend emits SEND_QUEUE_CHANGED { scheduled: true, reason: "queued" }
    mocks.setScheduledList([popoutRow]);
    await act(async () => {
      emitTauriEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        queue_id: "popout-sched-1",
        reason: "queued",
        active_count: 1,
        scheduled: true,
        send_at: popoutSendAt,
      } satisfies SendQueueChangedEvent);
    });

    await settleUntil(() => Boolean(container.querySelector('[data-testid="schedule-toast"]')));
    expect(container.querySelector('[data-testid="schedule-toast"]')?.textContent).toContain(
      "Scheduled for",
    );
    expect(container.querySelector('[data-testid="schedule-first-time-note"]')).not.toBeNull();
    expect(mocks.saveConfigSpy).toHaveBeenCalledTimes(1);

    // Emitting a duplicate queued event for the same queue_id is deduplicated cleanly
    await act(async () => {
      emitTauriEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        queue_id: "popout-sched-1",
        reason: "queued",
        active_count: 1,
        scheduled: true,
        send_at: popoutSendAt,
      } satisfies SendQueueChangedEvent);
    });
    expect(mocks.saveConfigSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll('[data-testid="schedule-toast"]')).toHaveLength(1);
  });

  it("restores a canceled missed scheduled send in demo mode without rejecting past send_at (AC 64, 67)", async () => {
    const pastIso = new Date(Date.now() - 15 * 60 * 60 * 1000).toISOString();
    demoSeedScheduledSend({
      id: "demo-missed-undo-1",
      account_id: BROWSER_DEMO_ACCOUNTS[0].id,
      to: [{ name: "Priya Raman", email: "priya@example.com" }],
      subject: "Missed demo scheduled message",
      body_text: "Kept until you decide.",
      send_at: pastIso,
      status: "missed",
      missed_at: new Date().toISOString(),
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="sidebar-drafts-nav"]')),
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-drafts-nav"]')!.click();
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="scheduled-row-demo-missed-undo-1"]')),
    );

    // Cancel missed scheduled message -> 8s Undo toast appears
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="scheduled-action-cancel"]')!
        .click();
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="schedule-canceled-toast"]')),
    );
    expect(container.querySelector('[data-testid="scheduled-row-demo-missed-undo-1"]')).toBeNull();

    // Click Undo -> restores original missed row cleanly without rejecting past send_at
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="schedule-canceled-toast-undo"]')!
        .click();
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="scheduled-row-demo-missed-undo-1"]')),
    );
    expect(
      container
        .querySelector('[data-testid="scheduled-row-demo-missed-undo-1"]')
        ?.getAttribute("data-scheduled-status"),
    ).toBe("missed");
  });
});
