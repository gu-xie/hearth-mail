// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, QueueSendResult, QueuedSendRequest } from "../../../contracts";
import { BROWSER_DEMO_CONFIG } from "../../../demoFallback";
import { newComposeId } from "../../compose/localDraftStore";
import {
  editField,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "../../compose/__tests__/editorTestUtils";

let closeCalls = 0;

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "popout-test",
    close: async () => {
      closeCalls += 1;
    },
    setTitle: async () => undefined,
    startDragging: async () => undefined,
    listen: async () => () => {},
    onCloseRequested: async () => () => {},
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 720, height: 640 }),
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

import { hearthApi } from "../../../contracts";
import { PopoutHost } from "../PopoutHost";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

const THREAD: FetchedThread = {
  thread: {
    id: "thr-pop-1",
    account_id: "acc-1",
    provider_thread_id: "pt-pop-1",
    subject: "Popout Reply Subject",
    snippet: "Please reply",
    participants: [
      { name: "Jordan Reed", email: "jordan@example.com" },
      { name: "Alex", email: "alex@example.com" },
    ],
    category_id: "primary",
    is_unread: false,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    last_message_at: "2026-12-14T10:00:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    created_at: "2026-12-14T10:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
  },
  labels: [],
  messages: [
    {
      id: "msg-pop-1",
      thread_id: "thr-pop-1",
      account_id: "acc-1",
      provider_message_id: "pm-pop-1",
      from_addr: { name: "Jordan Reed", email: "jordan@example.com" },
      to_addrs: [{ name: "Alex", email: "alex@example.com" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Popout Reply Subject",
      snippet: "Please reply",
      body_text: "Please reply",
      body_html: null,
      sent_at: "2026-12-14T10:00:00Z",
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      headers_json: { "Message-ID": "<msg-pop-1@example.com>" },
      label_ids: ["INBOX"],
      created_at: "2026-12-14T10:00:00Z",
    },
  ],
};

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  expect(check()).toBe(true);
}

describe("PopoutHost send-delay queueing (Phase B)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    closeCalls = 0;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getThread").mockResolvedValue(THREAD);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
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

  it("queues compose pop-out sends via queueSend preserving body_html when delay > 0 and closes window", async () => {
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      sending: { delay_seconds: 10 },
    });
    const sendSpy = vi.spyOn(hearthApi, "sendMessage").mockResolvedValue({
      provider_message_id: "pm-imm",
      provider_thread_id: "pt-imm",
      sent_at: "2026-12-15T12:00:00Z",
    });
    const queuedReqs: QueuedSendRequest[] = [];
    const queueSpy = vi.spyOn(hearthApi, "queueSend").mockImplementation(
      async (req): Promise<QueueSendResult> => {
        queuedReqs.push(req);
        return {
          id: "queue-pop-compose",
          idempotency_key: req.idempotency_key ?? "k",
          status: "queued",
          delay_seconds: 10,
          send_at: "2026-12-15T12:00:10Z",
          send_result: null,
        };
      },
    );

    const draftId = newComposeId("acc-1");
    await act(async () => {
      root.render(
        <PopoutHost route={{ kind: "compose", id: draftId, accountId: "acc-1" }} />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    const subjInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
    await editField(toInput, "taylor@example.com");
    await editField(subjInput, "Popout rich subject");

    const editorEl = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editorEl, "Popout formatted body");
    await setEditorSelection(editorEl, "Popout ".length, "Popout formatted".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settleUntil(() => queueSpy.mock.calls.length === 1 && closeCalls > 0);

    expect(sendSpy).not.toHaveBeenCalled();
    expect(queuedReqs[0].kind).toBe("new");
    expect(queuedReqs[0].body_html).toContain("<strong>formatted</strong>");
    expect(closeCalls).toBeGreaterThan(0);
  });

  it("sends immediately via sendMessage in compose pop-out when delay === 0", async () => {
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      sending: { delay_seconds: 0 },
    });
    const sendSpy = vi.spyOn(hearthApi, "sendMessage").mockResolvedValue({
      provider_message_id: "pm-imm-pop",
      provider_thread_id: "pt-imm-pop",
      sent_at: "2026-12-15T12:00:00Z",
    });
    const queueSpy = vi.spyOn(hearthApi, "queueSend");

    const draftId = newComposeId("acc-1");
    await act(async () => {
      root.render(
        <PopoutHost route={{ kind: "compose", id: draftId, accountId: "acc-1" }} />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "taylor@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Immediate popout");
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Immediate text");

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settleUntil(() => sendSpy.mock.calls.length === 1 && closeCalls > 0);

    expect(queueSpy).not.toHaveBeenCalled();
    expect(closeCalls).toBeGreaterThan(0);
  });

  it("queues reply pop-out sends via queueSend preserving body_html when delay > 0", async () => {
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      sending: { delay_seconds: 10 },
    });
    const sendSpy = vi.spyOn(hearthApi, "sendMessage");
    const queuedReqs: QueuedSendRequest[] = [];
    const queueSpy = vi.spyOn(hearthApi, "queueSend").mockImplementation(
      async (req): Promise<QueueSendResult> => {
        queuedReqs.push(req);
        return {
          id: "queue-pop-reply",
          idempotency_key: req.idempotency_key ?? "k",
          status: "queued",
          delay_seconds: 10,
          send_at: "2026-12-15T12:00:10Z",
          send_result: null,
        };
      },
    );

    await act(async () => {
      root.render(
        <PopoutHost route={{ kind: "reply", id: "thr-pop-1", accountId: "acc-1" }} />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));

    const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(editorEl, "Reply formatted text");
    await setEditorSelection(editorEl, "Reply ".length, "Reply formatted".length);
    await act(async () => {
      getToolbarButton(container, "italic").click();
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settleUntil(() => queueSpy.mock.calls.length === 1 && closeCalls > 0);

    expect(sendSpy).not.toHaveBeenCalled();
    expect(queuedReqs[0].kind).toBe("reply");
    expect(queuedReqs[0].body_html).toContain("<em>formatted</em>");
    expect(closeCalls).toBeGreaterThan(0);
  });
});
