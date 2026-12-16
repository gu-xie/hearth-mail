// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  OutboxItem,
  QueueSendResult,
  QueuedSendRequest,
  UndoQueuedSendResult,
} from "../contracts";
import { HEARTH_EVENTS, hearthApi } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { getComposeModalEditorHandle, getReplyDraftEditorHandle } from "../ui/compose";
import { defaultInboxApi } from "../ui/inbox";
import {
  localDraftId,
  readLocalDraft,
  savedComposeDrafts,
  type ComposeLocalDraft,
  type ReplyLocalDraft,
} from "../ui/compose/localDraftStore";
import { loadOrCreateIdempotencyKey } from "../ui/compose/sendSafety";
import {
  editField,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "../ui/compose/__tests__/editorTestUtils";

const eventListeners = new Map<string, Array<(ev: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (ev: { payload: unknown }) => void) => {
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

import { App } from "../App";

function emitEvent(event: string, payload: unknown) {
  const list = eventListeners.get(event) ?? [];
  for (const cb of [...list]) {
    cb({ payload });
  }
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

describe("App outbox wiring, send-delay toast, Edit/Undo restore & quit-with-queued dialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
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
    vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => {
      return (
        BROWSER_DEMO_FETCHED[id] ?? {
          thread: BROWSER_DEMO_THREADS.find((t) => t.id === id) ?? BROWSER_DEMO_THREADS[0],
          labels: [],
          messages: [],
        }
      );
    });
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      sending: { delay_seconds: 10 },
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
    localStorage.clear();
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
          body_html: "<p><strong>Hello</strong></p>",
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
    await settleUntil(
      () =>
        container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent === "1",
    );
    expect(listOutboxSpy).toHaveBeenCalled();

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
    });
    await settleUntil(
      () => container.querySelector(".sent-notice")?.textContent === "Already sending",
    );
    expect(undoSpy).toHaveBeenCalledWith("queue-1");

    // Second Undo succeeds -> "Moved back to drafts" toast + saved local draft with body_html
    listOutboxSpy.mockResolvedValue([]);
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-undo-queue-1"]')!
        .click();
    });
    await settleUntil(
      () => container.querySelector(".sent-notice")?.textContent === "Moved back to drafts",
    );
    const saved = await savedComposeDrafts([BROWSER_DEMO_ACCOUNTS[0].id]);
    expect(saved.length).toBe(1);
    const restoredDraft = await readLocalDraft<ComposeLocalDraft>(saved[0].id);
    expect(restoredDraft?.bodyHtml).toBe("<p><strong>Hello</strong></p>");
    expect(loadOrCreateIdempotencyKey(saved[0].id)).not.toBe("idem-1");

    // send-queue-changed event (e.g. from pop-out) refreshes outbox & displays delay Undo toast
    const callsBeforeEvent = listOutboxSpy.mock.calls.length;
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        queue_id: "queue-popout-2",
        reason: "queued",
        active_count: 1,
        delay_seconds: 30,
        send_at: new Date(Date.now() + 30_000).toISOString(),
      });
    });
    expect(listOutboxSpy.mock.calls.length).toBeGreaterThan(callsBeforeEvent);
    expect(container.querySelector('[data-testid="send-delay-toast"]')?.textContent).toContain(
      "Sending in 30s · Undo ⌘Z",
    );

    // Leaving queued state dismisses send-delay toast early
    await act(async () => {
      emitEvent(HEARTH_EVENTS.SEND_QUEUE_CHANGED, {
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        queue_id: "queue-popout-2",
        reason: "sending",
        active_count: 1,
      });
    });
    expect(container.querySelector('[data-testid="send-delay-toast"]')).toBeNull();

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
    });
    await settleUntil(
      () => container.querySelector('[data-testid="quit-with-queued-dialog"]') === null,
    );
    expect(confirmQuitSpy).toHaveBeenCalledWith("keep_queued");
  });

  it("queues rich compose with delay > 0, shows Sending in 10 s · Undo toast, and Undo restores body_html + NEW idempotency_key", async () => {
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
    const queuedReqs: QueuedSendRequest[] = [];
    vi.spyOn(hearthApi, "queueSend").mockImplementation(
      async (req): Promise<QueueSendResult> => {
        queuedReqs.push(req);
        return {
          id: "q-live-1",
          idempotency_key: req.idempotency_key ?? "k-old",
          status: "queued",
          delay_seconds: 10,
          send_at: new Date(Date.now() + 10_000).toISOString(),
          send_result: null,
        };
      },
    );
    const undoSpy = vi.spyOn(hearthApi, "undoQueuedSend").mockImplementation(
      async (id): Promise<UndoQueuedSendResult> => {
        const last = queuedReqs[0];
        return {
          id,
          account_id: last.account_id,
          draft_id: last.draft_id ?? null,
          kind: "new",
          request: {
            account_id: last.account_id,
            to: last.to,
            cc: last.cc,
            bcc: last.bcc,
            subject: last.subject,
            body_text: last.body_text,
            body_html: last.body_html ?? null,
            user_confirmed_send: true,
          },
        };
      },
    );

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "taylor@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Delayed HTML");
    const editorEl = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editorEl, "Check this out");
    await setEditorSelection(editorEl, "Check ".length, "Check this".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));

    expect(queuedReqs).toHaveLength(1);
    const queuedKey = queuedReqs[0].idempotency_key!;
    expect(queuedReqs[0].body_html).toContain("<strong>this</strong>");
    expect(container.querySelector('[data-testid="send-delay-toast"]')?.textContent).toBe(
      "Sending in 10s · Undo ⌘Z",
    );

    // Click Undo in toast -> restores draft with body_html and a NEW idempotency_key
    // R1: composer reopens, so show bottom-centre confirmation instead of top "Moved back to drafts"
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="send-delay-toast-undo"]')!
        .click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-undone-toast"]')?.textContent ===
        "Send undone · back in Drafts",
    );
    expect(undoSpy).toHaveBeenCalledWith("q-live-1");
    expect(container.querySelector('[data-testid="send-delay-toast"]')).toBeNull();
    expect(container.querySelector(".sent-notice")).toBeNull();

    const drafts = await savedComposeDrafts([BROWSER_DEMO_ACCOUNTS[0].id]);
    expect(drafts).toHaveLength(1);
    const stored = await readLocalDraft<ComposeLocalDraft>(drafts[0].id);
    expect(stored?.bodyHtml).toContain("<strong>this</strong>");
    expect(loadOrCreateIdempotencyKey(drafts[0].id)).not.toBe(queuedKey);
  });

  it("Outbox Edit opens ComposeModal (new) and ReplyDraftCard (reply) with restored body_html and NEW idempotency_key", async () => {
    const replyThread = BROWSER_DEMO_THREADS[0];
    const replyDraftKey = localDraftId(false, replyThread.account_id, replyThread.id);
    const outboxRows: OutboxItem[] = [
      {
        id: "q-edit-new",
        idempotency_key: "idem-edit-new",
        account_id: BROWSER_DEMO_ACCOUNTS[0].id,
        draft_id: null,
        kind: "new",
        to: [{ name: "Taylor", email: "taylor@example.com" }],
        cc: [],
        bcc: [],
        subject: "Editable compose",
        thread_id: null,
        status: "queued",
        status_detail: null,
        send_at: new Date(Date.now() + 20_000).toISOString(),
        attempts: 0,
        last_error: null,
        created_at: "2026-12-15T12:00:00Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
      {
        id: "q-edit-reply",
        idempotency_key: "idem-edit-reply",
        account_id: replyThread.account_id,
        draft_id: replyDraftKey,
        kind: "reply",
        to: [{ name: "Maya Lin", email: "maya.lin@northstar-demo.example" }],
        cc: [],
        bcc: [],
        subject: `Re: ${replyThread.subject}`,
        thread_id: replyThread.id,
        status: "queued",
        status_detail: null,
        send_at: new Date(Date.now() + 25_000).toISOString(),
        attempts: 0,
        last_error: null,
        created_at: "2026-12-15T12:00:00Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
    ];

    const listOutboxSpy = vi
      .spyOn(hearthApi, "listOutbox")
      .mockResolvedValue(outboxRows);
    vi.spyOn(hearthApi, "editQueuedSend").mockImplementation(async (id) => {
      if (id === "q-edit-new") {
        listOutboxSpy.mockResolvedValue([outboxRows[1]]);
        return {
          id,
          account_id: BROWSER_DEMO_ACCOUNTS[0].id,
          draft_id: null,
          kind: "new",
          request: {
            account_id: BROWSER_DEMO_ACCOUNTS[0].id,
            to: [{ name: "Taylor", email: "taylor@example.com" }],
            cc: [],
            bcc: [],
            subject: "Editable compose",
            body_text: "Edited compose bold",
            body_html: "<p>Edited compose <strong>bold</strong></p>",
            user_confirmed_send: true,
          },
        };
      }
      listOutboxSpy.mockResolvedValue([]);
      return {
        id,
        account_id: replyThread.account_id,
        draft_id: replyDraftKey,
        kind: "reply",
        request: {
          account_id: replyThread.account_id,
          to: [{ name: "Maya Lin", email: "maya.lin@northstar-demo.example" }],
          cc: [],
          bcc: [],
          subject: `Re: ${replyThread.subject}`,
          body_text: "Edited reply italic",
          body_html: "<p>Edited reply <em>italic</em></p>",
          thread_id: replyThread.id,
          user_confirmed_send: true,
        },
      };
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="sidebar-sent-outbox-badge"]')?.textContent === "2",
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="outbox-edit-q-edit-new"]')));

    // 1. Edit queued compose -> opens ComposeModal with rich HTML
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-edit-q-edit-new"]')!
        .click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));
    const composeHandle = getComposeModalEditorHandle(
      container.querySelector<HTMLElement>("#compose-body")!,
    )!;
    expect(composeHandle.getHtml()).toContain("<strong>bold</strong>");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click();
    });

    // 2. Edit queued reply -> opens ReplyDraftCard on the thread with rich HTML & NEW idempotency key
    await settleUntil(() => Boolean(container.querySelector('[data-testid="outbox-edit-q-edit-reply"]')));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-edit-q-edit-reply"]')!
        .click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));
    const replyHandle = getReplyDraftEditorHandle(
      container.querySelector<HTMLElement>(".ai-draft-editor")!,
    )!;
    expect(replyHandle.getHtml()).toContain("<em>italic</em>");
    const storedReply = await readLocalDraft<ReplyLocalDraft>(replyDraftKey);
    expect(storedReply?.bodyHtml).toContain("<em>italic</em>");
    expect(loadOrCreateIdempotencyKey(replyDraftKey)).not.toBe("idem-edit-reply");
  });

  it("preserves collapsed quotedForward HTML across Outbox Edit and Undo -> Resume reply without flattening", async () => {
    const fwdThread = BROWSER_DEMO_THREADS[0];
    const baseFetched = BROWSER_DEMO_FETCHED[fwdThread.id];
    const htmlFetched = {
      ...baseFetched,
      messages: [
        {
          ...baseFetched.messages[baseFetched.messages.length - 1],
          id: "msg-html-outbox-fwd",
          from_addr: { name: "Sam Lee", email: "sam@example.com" },
          subject: "Weekly Engineering Digest",
          body_text: "Highlights from this week.",
          body_html:
            '<div><p><strong>Highlights</strong> from <a href="https://example.com/digest">this week</a>.</p></div>',
        },
      ],
    };
    vi.spyOn(
      defaultInboxApi as Required<Pick<typeof defaultInboxApi, "getThread">>,
      "getThread",
    ).mockImplementation(async (id: string) => {
      if (id === fwdThread.id) return htmlFetched;
      return (
        BROWSER_DEMO_FETCHED[id] ?? {
          thread: BROWSER_DEMO_THREADS[0],
          labels: [],
          messages: [],
        }
      );
    });

    const queuedReqs: QueuedSendRequest[] = [];
    let currentOutbox: OutboxItem[] = [];
    vi.spyOn(hearthApi, "listOutbox").mockImplementation(async () => currentOutbox);
    vi.spyOn(hearthApi, "queueSend").mockImplementation(async (req): Promise<QueueSendResult> => {
      queuedReqs.push(req);
      const qId = `q-fwd-${queuedReqs.length}`;
      const key = req.idempotency_key ?? `idem-fwd-${queuedReqs.length}`;
      currentOutbox = [
        {
          id: qId,
          idempotency_key: key,
          account_id: req.account_id,
          draft_id: req.draft_id ?? null,
          kind: req.kind ?? "forward",
          to: req.to,
          cc: req.cc,
          bcc: req.bcc,
          subject: req.subject,
          thread_id: req.thread_id ?? null,
          status: "queued",
          status_detail: null,
          send_at: new Date(Date.now() + 10_000).toISOString(),
          attempts: 0,
          last_error: null,
          created_at: "2026-12-15T12:00:00Z",
          updated_at: "2026-12-15T12:00:00Z",
        },
      ];
      return {
        id: qId,
        idempotency_key: key,
        status: "queued",
        delay_seconds: 10,
        send_at: new Date(Date.now() + 10_000).toISOString(),
        send_result: null,
      };
    });

    const buildUndoResult = (id: string): UndoQueuedSendResult => {
      const last = queuedReqs[queuedReqs.length - 1];
      currentOutbox = [];
      return {
        id,
        account_id: last.account_id,
        draft_id: last.draft_id ?? null,
        kind: "forward",
        request: {
          account_id: last.account_id,
          to: last.to,
          cc: last.cc,
          bcc: last.bcc,
          subject: last.subject,
          body_text: last.body_text,
          body_html: last.body_html ?? null,
          in_reply_to_message_id: last.in_reply_to_message_id ?? null,
          thread_id: last.thread_id ?? null,
          user_confirmed_send: true,
        },
      };
    };
    vi.spyOn(hearthApi, "editQueuedSend").mockImplementation(async (id) => buildUndoResult(id));
    vi.spyOn(hearthApi, "undoQueuedSend").mockImplementation(async (id) => buildUndoResult(id));

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() =>
      Array.from(container.querySelectorAll<HTMLElement>(".thread-row")).some((row) =>
        row.textContent?.includes(fwdThread.subject),
      ),
    );

    // Open thread and wait for the HTML message to load before starting Forward
    await act(async () => {
      Array.from(container.querySelectorAll<HTMLElement>(".thread-row"))
        .find((row) => row.textContent?.includes(fwdThread.subject))!
        .click();
    });
    await settleUntil(
      () =>
        Boolean(container.querySelector('button[aria-label="Forward"]')) &&
        Boolean(container.textContent?.includes("Sam Lee")),
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Forward"]')!.click();
    });
    await settleUntil(
      () =>
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")) &&
        Boolean(container.querySelector('[data-quoted-forward="true"]')),
    );

    // Enter recipient, add a formatted note, and queue send
    await editField(container.querySelector<HTMLInputElement>("#reply-To")!, "dana@example.com");
    const fwdEditor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(fwdEditor, "FYI please review");
    await setEditorSelection(fwdEditor, "FYI ".length, "FYI please".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ai-draft-card .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(queuedReqs).toHaveLength(1);
    const firstKey = queuedReqs[0].idempotency_key!;
    expect(queuedReqs[0].kind).toBe("forward");
    expect(queuedReqs[0].body_html).toContain("<strong>please</strong>");
    expect(queuedReqs[0].body_html).toContain("<strong>Highlights</strong>");

    // 1. Go to Sent -> Outbox -> Edit -> verify collapsed quotedForward + HTML content + user note intact
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="outbox-edit-q-fwd-1"]')));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="outbox-edit-q-fwd-1"]')!.click();
    });
    await settleUntil(
      () =>
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")) &&
        Boolean(container.querySelector('[data-quoted-forward="true"]')),
    );

    const editToggle = container.querySelector<HTMLButtonElement>("button.forwarded-original-toggle")!;
    const editContent = container.querySelector<HTMLElement>(".quoted-forward-content")!;
    const editHandle = getReplyDraftEditorHandle(container.querySelector<HTMLElement>(".ai-draft-editor")!)!;
    expect(editToggle.getAttribute("aria-expanded")).toBe("false");
    expect(editToggle.textContent).toContain("Forwarded message · Sam Lee · Weekly Engineering Digest");
    expect(editContent.hidden).toBe(true);
    expect(editContent.innerHTML).toContain("<strong>Highlights</strong>");
    expect(editContent.innerHTML).toContain('href="https://example.com/digest"');
    expect(editHandle.getPlainText()).toBe("FYI please review");
    expect(editHandle.getHtml()).toContain("<strong>please</strong>");
    expect(editHandle.getHtml()).not.toContain("---------- Forwarded message ----------");

    const draftKey = localDraftId(false, fwdThread.account_id, fwdThread.id);
    expect(loadOrCreateIdempotencyKey(draftKey)).not.toBe(firstKey);

    // 2. Re-queue send -> click Undo in send-delay toast -> immediately reopens ReplyDraftCard with collapsed forward intact (AC 20)
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ai-draft-card .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast-undo"]')));
    expect(queuedReqs).toHaveLength(2);
    expect(queuedReqs[1].body_text).toBe(queuedReqs[0].body_text);
    expect(queuedReqs[1].body_html).toBe(queuedReqs[0].body_html);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-delay-toast-undo"]')!.click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-undone-toast"]')?.textContent ===
          "Send undone · back in Drafts" &&
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")) &&
        Boolean(container.querySelector('[data-quoted-forward="true"]')),
    );
    expect(container.querySelector(".sent-notice")).toBeNull();

    const storedAfterUndo = await readLocalDraft<ReplyLocalDraft>(draftKey);
    expect(storedAfterUndo?.mode).toBe("forward");
    expect(storedAfterUndo?.body).toBe("FYI please review");
    expect(storedAfterUndo?.bodyHtml).toContain("<strong>please</strong>");
    expect(storedAfterUndo?.quotedForwardHeader).toContain("---------- Forwarded message ----------");
    expect(storedAfterUndo?.quotedForwardHtml).toContain("<strong>Highlights</strong>");

    const undoToggle = container.querySelector<HTMLButtonElement>("button.forwarded-original-toggle")!;
    const undoContent = container.querySelector<HTMLElement>(".quoted-forward-content")!;
    const undoHandle = getReplyDraftEditorHandle(container.querySelector<HTMLElement>(".ai-draft-editor")!)!;
    expect(undoToggle.getAttribute("aria-expanded")).toBe("false");
    expect(undoContent.hidden).toBe(true);
    expect(undoContent.innerHTML).toContain("<strong>Highlights</strong>");
    expect(undoHandle.getPlainText()).toBe("FYI please review");
    expect(undoHandle.getHtml()).not.toContain("---------- Forwarded message ----------");

    // 3. Collapse the reopened reply card via Escape -> click Resume reply -> verify still collapsed & intact
    await act(async () => {
      container
        .querySelector<HTMLElement>(".ai-draft-card")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settleUntil(() =>
      Array.from(container.querySelectorAll("button")).some((b) =>
        b.textContent?.includes("Resume reply"),
      ),
    );
    await act(async () => {
      Array.from(container.querySelectorAll("button"))
        .find((b) => b.textContent?.includes("Resume reply"))!
        .click();
    });
    await settleUntil(
      () =>
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")) &&
        Boolean(container.querySelector('[data-quoted-forward="true"]')),
    );

    const resumeToggle = container.querySelector<HTMLButtonElement>("button.forwarded-original-toggle")!;
    const resumeContent = container.querySelector<HTMLElement>(".quoted-forward-content")!;
    const resumeHandle = getReplyDraftEditorHandle(container.querySelector<HTMLElement>(".ai-draft-editor")!)!;
    expect(resumeToggle.getAttribute("aria-expanded")).toBe("false");
    expect(resumeContent.hidden).toBe(true);
    expect(resumeContent.innerHTML).toContain("<strong>Highlights</strong>");
    expect(resumeHandle.getPlainText()).toBe("FYI please review");
    expect(resumeHandle.getHtml()).not.toContain("---------- Forwarded message ----------");
  });

  it("pressing Z while send-delay toast is active triggers Undo send and reopens ComposeModal with restored draft (AC 19, 20)", async () => {
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
    const queuedReqs: QueuedSendRequest[] = [];
    vi.spyOn(hearthApi, "queueSend").mockImplementation(
      async (req): Promise<QueueSendResult> => {
        queuedReqs.push(req);
        return {
          id: "q-z-undo-1",
          idempotency_key: req.idempotency_key ?? "k-z-old",
          status: "queued",
          delay_seconds: 10,
          send_at: new Date(Date.now() + 10_000).toISOString(),
          send_result: null,
        };
      },
    );
    const undoSpy = vi.spyOn(hearthApi, "undoQueuedSend").mockImplementation(
      async (id): Promise<UndoQueuedSendResult> => {
        const last = queuedReqs[0];
        return {
          id,
          account_id: last.account_id,
          draft_id: last.draft_id ?? null,
          kind: "new",
          request: {
            account_id: last.account_id,
            to: last.to,
            cc: last.cc,
            bcc: last.bcc,
            subject: last.subject,
            body_text: last.body_text,
            body_html: last.body_html ?? null,
            user_confirmed_send: true,
          },
        };
      },
    );

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "alex.recipient@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Undo via Z key");
    const editorEl = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editorEl, "Keep this bold");
    await setEditorSelection(editorEl, "Keep ".length, "Keep this".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(container.querySelector(".hearth-compose-root.is-open")).toBeNull();
    expect(
      container.querySelector('[data-testid="send-delay-toast-undo"]')?.getAttribute("title"),
    ).toBe("Undo send (⌘Z)");

    // Press Z while send-delay toast is active
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", bubbles: true, cancelable: true }),
      );
    });

    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-delay-toast"]') === null &&
        Boolean(container.querySelector(".hearth-compose-root.is-open")) &&
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")),
    );

    expect(undoSpy).toHaveBeenCalledWith("q-z-undo-1");
    expect(container.querySelector<HTMLInputElement>("#compose-subject")?.value).toBe(
      "Undo via Z key",
    );
    const reopenedHandle = getComposeModalEditorHandle(
      container.querySelector<HTMLElement>("#compose-body")!,
    )!;
    expect(reopenedHandle.getHtml()).toContain("<strong>this</strong>");
  });
});
