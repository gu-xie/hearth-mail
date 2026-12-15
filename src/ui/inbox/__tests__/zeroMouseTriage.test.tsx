// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../inboxState";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "maya@hearthdemo.dev",
    display_name: "Personal Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(): Thread[] {
  return [1, 2, 3, 4].map((n) => ({
    id: `t-${n}`,
    account_id: "acc-1",
    provider_thread_id: `pt-${n}`,
    subject: `Thread ${n}`,
    snippet: `Snippet ${n}`,
    participants: [{ name: `Sender ${n}`, email: `sender${n}@example.com` }],
    category_id: "needs-reply",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: `2026-12-14T1${n}:00:00Z`,
    message_count: 1,
    label_ids: [],
    ai_confidence: 0.94,
    ai_provider_id: "strix",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: `2026-12-14T1${n}:00:00Z`,
  }));
}

function makeFetched(threads: Thread[]): Record<string, FetchedThread> {
  return Object.fromEntries(
    threads.map((thread) => [
      thread.id,
      {
        thread,
        labels: [],
        messages: [
          {
            id: `m-${thread.id}`,
            thread_id: thread.id,
            account_id: thread.account_id,
            provider_message_id: `pm-${thread.id}`,
            from_addr: thread.participants[0],
            to_addrs: [{ name: "Maya", email: "maya@hearthdemo.dev" }],
            cc_addrs: [],
            bcc_addrs: [],
            subject: thread.subject,
            snippet: thread.snippet,
            body_text: `Body for ${thread.subject}`,
            body_html: null,
            sent_at: thread.last_message_at,
            is_unread: thread.is_unread,
            is_draft: false,
            has_attachments: false,
            label_ids: [],
            created_at: thread.created_at,
          },
        ],
      },
    ]),
  );
}

function createMockApi(): InboxApiAdapter {
  let seq = 0;
  return {
    enqueueOp: vi.fn(async (req) => ({
      id: `op-${++seq}`,
      account_id: req.account_id,
      thread_id: req.thread_id,
      kind: req.kind,
      payload_json: req.payload_json ?? null,
      status: "pending" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-14T11:00:00Z",
      created_at: "2026-12-14T11:00:00Z",
      updated_at: "2026-12-14T11:00:00Z",
    })),
    undoOp: vi.fn(async (id) => ({
      id: `undo-${id}`,
      account_id: "acc-1",
      thread_id: "t-1",
      kind: "untrash" as const,
      payload_json: null,
      status: "undone" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-14T11:00:00Z",
      created_at: "2026-12-14T11:00:00Z",
      updated_at: "2026-12-14T11:00:00Z",
    })),
  };
}

let root: ReturnType<typeof createRoot>;

function press(key: string, init: KeyboardEventInit = {}, target: EventTarget = document) {
  return act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("Zero-mouse keyboard triage workflow", () => {
  it("supports X, Shift+J/K range selection, V Move picker, # Trash + Z Undo, A/F reply modes, Space reader scroll, / Mail Search, and ? Shortcuts HUD", async () => {
    const threads = makeThreads();
    const api = createMockApi();
    const onReply = vi.fn();

    act(() => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetched(threads)}
          initialCategoryId="needs-reply"
          api={api}
          onReply={onReply}
        />,
      );
    });

    // 1. A -> Reply All, F -> Forward
    await press("a");
    expect(onReply).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t-1" }), "replyAll");
    await press("f");
    expect(onReply).toHaveBeenLastCalledWith(expect.objectContaining({ id: "t-1" }), "forward");

    // 2. Space / Shift+Space scrolls .reader-scroll without losing focus
    const scroller = document.querySelector<HTMLElement>(".reader-scroll")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    const scrollBySpy = vi.fn();
    scroller.scrollBy = scrollBySpy;

    await press(" ");
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 400, behavior: "smooth" });
    await press(" ", { shiftKey: true });
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: -400, behavior: "smooth" });

    // Space does NOT scroll reader when focus is on a button
    const composeBtn = document.querySelector<HTMLButtonElement>(".btn-compose")!;
    composeBtn.focus();
    scrollBySpy.mockClear();
    await press(" ", {}, composeBtn);
    expect(scrollBySpy).not.toHaveBeenCalled();
    composeBtn.blur();

    // 3. X toggles selection on t-1, Shift+J extends to t-2 and t-3, Shift+K shrinks back to t-2
    await press("x");
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("1 selected");
    await press("J", { shiftKey: true });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("2 selected");
    await press("J", { shiftKey: true });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("3 selected");
    await press("K", { shiftKey: true });
    expect(document.querySelector(".bulk-triage-bar")?.textContent).toContain("2 selected");

    // 4. V opens Move Category Picker for selected threads; pressing 2 moves them to Receipts & Purchases
    await press("v");
    const picker = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Move to Category"]');
    expect(picker).not.toBeNull();
    expect(picker?.textContent).toContain("Move 2 conversations");
    await press("2", {}, picker!);
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-1",
        kind: "move_category",
        payload_json: expect.objectContaining({
          category_id: "receipts",
          create_sender_rule: true,
          sender_key: "sender1@example.com",
        }),
      }),
    );
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-2",
        kind: "move_category",
        payload_json: expect.objectContaining({
          category_id: "receipts",
          create_sender_rule: true,
          sender_key: "sender2@example.com",
        }),
      }),
    );
    expect(document.querySelector(".move-picker-overlay.is-open")).toBeNull();
    const exitingPicker = document.querySelector<HTMLElement>(".move-picker-overlay");
    if (exitingPicker) {
      expect(exitingPicker.hasAttribute("inert")).toBe(true);
      await act(async () => {
        exitingPicker.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(document.querySelector('[role="dialog"][aria-label="Move to Category"]')).toBeNull();

    // 5. Delete, Backspace, D, and # (Gmail alias) all trash focused thread optimistically, Z restores it
    for (const trashPress of [
      () => press("Delete"),
      () => press("Backspace"),
      () => press("d"),
      () => press("#", { shiftKey: true }),
    ]) {
      await trashPress();
      expect(api.enqueueOp).toHaveBeenCalledWith(expect.objectContaining({ thread_id: "t-3", kind: "trash" }));
      expect(document.querySelector('[data-thread-id="t-3"]')).toBeNull();
      expect(document.querySelector(".toast.visible")?.textContent).toContain("Trashed");

      await press("z");
      expect(api.undoOp).toHaveBeenCalled();
      expect(document.querySelector('[data-thread-id="t-3"]')).not.toBeNull();
    }

    // 5b. Delete, Backspace, D, and # do NOT fire when focus is in an input/textarea/contenteditable
    const callsBeforeEditable = vi.mocked(api.enqueueOp).mock.calls.length;
    const tempInput = document.createElement("input");
    const tempEditable = document.createElement("div");
    tempEditable.setAttribute("contenteditable", "true");
    document.body.appendChild(tempInput);
    document.body.appendChild(tempEditable);
    try {
      for (const field of [tempInput, tempEditable]) {
        field.focus();
        await press("Backspace", {}, field);
        await press("Delete", {}, field);
        await press("d", {}, field);
        await press("#", { shiftKey: true }, field);
      }
      expect(vi.mocked(api.enqueueOp).mock.calls.length).toBe(callsBeforeEditable);
      expect(document.querySelector('[data-thread-id="t-3"]')).not.toBeNull();
    } finally {
      tempInput.remove();
      tempEditable.remove();
    }

    // 6. ? opens Smoked Glass Shortcuts HUD showing Delete / D for Trash and pauses triage shortcuts until closed
    await press("?", { shiftKey: true });
    const hud = document.querySelector('[role="dialog"][aria-label="Keyboard Shortcuts"]');
    expect(hud).not.toBeNull();
    expect(hud?.textContent).toContain("Navigation");
    expect(hud?.textContent).toContain("Triage");
    expect(hud?.textContent).toContain("Compose");
    expect(hud?.textContent).toContain("Workspace");
    expect(hud?.textContent).toContain("Delete");
    expect(hud?.textContent).toContain("D");

    const enqueueCallsBefore = vi.mocked(api.enqueueOp).mock.calls.length;
    await press("e");
    expect(vi.mocked(api.enqueueOp).mock.calls.length).toBe(enqueueCallsBefore);

    await press("?", { shiftKey: true });
    expect(document.querySelector(".shortcuts-hud-overlay.is-open")).toBeNull();
    const exitingHud = document.querySelector<HTMLElement>(".shortcuts-hud-overlay");
    if (exitingHud) {
      expect(exitingHud.hasAttribute("inert")).toBe(true);
      await act(async () => {
        exitingHud.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(document.querySelector('[role="dialog"][aria-label="Keyboard Shortcuts"]')).toBeNull();

    // 7. / opens Mail Search (not Command Palette), Esc closes Mail Search, Cmd+K opens Command Palette
    await press("/");
    expect(document.querySelector(".mail-search-backdrop.is-open")).not.toBeNull();
    expect(document.querySelector('[role="dialog"][aria-label="Command Palette"]')).toBeNull();
    const searchInput = document.querySelector<HTMLInputElement>(".mail-search-main-input")!;
    await press("Escape", {}, searchInput);
    expect(document.querySelector(".mail-search-backdrop.is-open")).toBeNull();
    const exitingSearch = document.querySelector<HTMLElement>(".mail-search-backdrop");
    if (exitingSearch) {
      expect(exitingSearch.hasAttribute("inert")).toBe(true);
      await act(async () => {
        exitingSearch.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(document.querySelector(".mail-search")).toBeNull();

    await press("k", { metaKey: true });
    expect(document.querySelector('[role="dialog"][aria-label="Command Palette"]')).not.toBeNull();
  });
});
