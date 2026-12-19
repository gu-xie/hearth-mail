// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { App } from "../../../App";
import type { Account, FetchedThread, Thread } from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../../../demoFallback";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../inboxState";

const ACCOUNTS: Account[] = [
  {
    id: "acc-personal",
    provider: "gmail",
    email: "maya@hearthdemo.dev",
    display_name: "Personal Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(count = 5): Thread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${i + 1}`,
    account_id: "acc-personal",
    provider_thread_id: `pt-${i + 1}`,
    subject: `Subject ${i + 1}`,
    snippet: `Snippet ${i + 1}`,
    participants: [{ name: `Sender ${i + 1}`, email: `sender${i + 1}@example.com` }],
    category_id: "needs-reply",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: `2026-12-14T1${Math.min(9, count - i)}:00:00Z`,
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.92,
    ai_provider_id: "strix",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
  }));
}

function makeFetchedSingleMessageMap(threads: Thread[]): Record<string, FetchedThread> {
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
            body_text: `Message body for ${thread.subject}`,
            body_html: null,
            sent_at: thread.last_message_at,
            is_unread: thread.is_unread,
            is_draft: false,
            has_attachments: false,
            headers_json: null,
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
      account_id: "acc-personal",
      thread_id: "t-1",
      kind: "unarchive" as const,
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

let container: HTMLDivElement;
let root: Root;

function installMatchMedia(reducedMotion: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reducedMotion : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

async function press(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.activeElement ?? document,
): Promise<KeyboardEvent> {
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

function selectedRowId(scope: ParentNode = container): string | null {
  return (
    scope.querySelector<HTMLElement>('.thread-row[aria-selected="true"]')?.getAttribute(
      "data-thread-id",
    ) ?? null
  );
}

function activeTitle(scope: ParentNode = container): string | null {
  return scope.querySelector(".list-title")?.textContent ?? null;
}

async function settleUntil(done: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!done() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
  }
  expect(done()).toBe(true);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
  });
  Object.defineProperty(window, "innerWidth", {
    value: 1440,
    writable: true,
    configurable: true,
  });
  installMatchMedia(false);
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  Element.prototype.scrollIntoView = vi.fn();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  window.history.replaceState({}, "", "/");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  window.history.replaceState({}, "", "/");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Fix 4: Immediate post-launch & empty-to-loaded navigation", () => {
  it("moves aria-selected with ArrowDown/ArrowUp/j/k and initializes .thread-selection-marker height (76px) immediately and on empty-to-loaded transition in SplitInboxView", async () => {
    const threads = makeThreads(4);
    const api = createMockApi();

    // Start empty (threads={[]}) then transition to loaded threads
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });
    expect(container.querySelector('[data-testid="thread-list-empty"]')).not.toBeNull();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    const marker = container.querySelector<HTMLElement>(".thread-selection-marker");
    expect(marker).not.toBeNull();
    expect(marker!.style.height).toBe("76px");
    expect(selectedRowId()).toBe("t-1");

    await press("ArrowDown");
    expect(selectedRowId()).toBe("t-2");
    await press("ArrowUp");
    expect(selectedRowId()).toBe("t-1");
    await press("j");
    expect(selectedRowId()).toBe("t-2");
    await press("k");
    expect(selectedRowId()).toBe("t-1");
  });

  it("supports immediate ArrowDown/ArrowUp/j/k and 76px .thread-selection-marker in full <App />", async () => {
    await act(async () => {
      root.render(<App />);
    });

    // Switch from initial Needs Reply split to Inbox (All split categories)
    await press("ArrowLeft");
    expect(activeTitle()).toBe("Inbox");
    const marker = container.querySelector<HTMLElement>(".thread-selection-marker");
    expect(marker).not.toBeNull();
    expect(marker!.style.height).toBe("76px");

    const demoInboxIds = BROWSER_DEMO_THREADS.filter((t) => t.category_id !== "cat-spam").map(
      (t) => t.id,
    );
    expect(selectedRowId()).toBe(demoInboxIds[0]);

    await press("ArrowDown");
    expect(selectedRowId()).toBe(demoInboxIds[1]);
    await press("j");
    expect(selectedRowId()).toBe(demoInboxIds[2]);
    await press("k");
    expect(selectedRowId()).toBe(demoInboxIds[1]);
    await press("ArrowUp");
    expect(selectedRowId()).toBe(demoInboxIds[0]);
  });

  it("supports arrow navigation and 76px .thread-selection-marker in <App /> after deferred Tauri IPC threads load", async () => {
    let resolveInboxThreads!: (rows: Thread[]) => void;
    const inboxThreadsPromise = new Promise<Thread[]>((resolve) => {
      resolveInboxThreads = resolve;
    });

    mockWindows("main");
    mockIPC(
      (cmd, args) => {
        if (cmd === "list_accounts") return BROWSER_DEMO_ACCOUNTS;
        if (cmd === "list_categories") return BROWSER_DEMO_CATEGORIES;
        if (cmd === "get_config") return BROWSER_DEMO_CONFIG;
        if (cmd === "list_threads") {
          const query = (args as { query?: { folder?: string } } | undefined)?.query;
          if (query?.folder === "spam") return [];
          return inboxThreadsPromise;
        }
        if (cmd === "get_thread") {
          const id = (args as { threadId?: string } | undefined)?.threadId ?? "";
          const thread = BROWSER_DEMO_THREADS.find((t) => t.id === id) ?? BROWSER_DEMO_THREADS[0];
          return { thread, labels: [], messages: [] };
        }
        if (cmd === "list_network_log") return [];
        if (cmd === "list_sender_rules") return [];
        if (cmd === "list_sender_bundle_prefs") return [];
        if (cmd === "plugin:window|scale_factor") return 1;
        return null;
      },
      { shouldMockEvents: true },
    );

    try {
      await act(async () => {
        root.render(<App />);
      });
      expect(container.querySelector('[data-testid="thread-list-skeleton"]')).not.toBeNull();

      await act(async () => {
        resolveInboxThreads(BROWSER_DEMO_THREADS);
      });
      await settleUntil(() => Boolean(container.querySelector('.thread-row[data-thread-id]')));

      await press("`");
      expect(activeTitle()).toBe("Inbox");
      const marker = container.querySelector<HTMLElement>(".thread-selection-marker");
      expect(marker).not.toBeNull();
      expect(marker!.style.height).toBe("76px");
      expect(selectedRowId()).toBe("thr-demo-1");

      await press("ArrowDown");
      expect(selectedRowId()).toBe("thr-demo-2");
      await press("ArrowUp");
      expect(selectedRowId()).toBe("thr-demo-1");
    } finally {
      await act(async () => root.unmount());
      clearMocks();
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      root = createRoot(container);
    }
  });
});

describe("Fix 4: Overlay open -> close cycles preserve arrow navigation", () => {
  async function assertArrowsAndCategoryCycleWork() {
    expect(selectedRowId()).toBe("thr-demo-1");
    await press("ArrowDown");
    expect(selectedRowId()).toBe("thr-demo-2");
    await press("ArrowUp");
    expect(selectedRowId()).toBe("thr-demo-1");

    expect(activeTitle()).toBe("Inbox");
    await press("ArrowRight");
    expect(activeTitle()).toBe("Primary");
    await press("ArrowLeft");
    expect(activeTitle()).toBe("Inbox");
    expect(selectedRowId()).toBe("thr-demo-1");
  }

  async function verifyOverlayCloseTransition(
    overlaySelector: string,
    reducedMotion: boolean,
  ) {
    if (reducedMotion) {
      expect(container.querySelector(overlaySelector)).toBeNull();
      await assertArrowsAndCategoryCycleWork();
      return;
    }

    const exiting = container.querySelector<HTMLElement>(overlaySelector);
    expect(exiting, `expected exiting overlay for ${overlaySelector}`).not.toBeNull();
    expect(exiting!.classList.contains("is-exiting")).toBe(true);
    expect(exiting!.hasAttribute("inert")).toBe(true);

    // Must work immediately while .is-exiting (inert) is still mounted
    await assertArrowsAndCategoryCycleWork();

    // Must also work after animationend unmounts the exiting overlay
    await act(async () => {
      exiting!.dispatchEvent(new Event("animationend", { bubbles: true }));
    });
    expect(container.querySelector(overlaySelector)).toBeNull();
    await assertArrowsAndCategoryCycleWork();
  }

  it.each([false, true])(
    "restores arrow row and category navigation after closing every overlay in <App /> (reducedMotion=%s)",
    async (reducedMotion) => {
      installMatchMedia(reducedMotion);
      await act(async () => {
        root.render(<App />);
      });
      await press("`");
      expect(activeTitle()).toBe("Inbox");
      expect(selectedRowId()).toBe("thr-demo-1");

      // 1a. ComposeModal: c -> Escape
      await press("c");
      for (let i = 0; i < 10 && !container.querySelector(".hearth-compose-root.is-open"); i += 1) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10));
        });
      }
      expect(container.querySelector(".hearth-compose-root.is-open")).not.toBeNull();
      await press("Escape");
      expect(container.querySelector(".hearth-compose-root.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".hearth-compose-root", reducedMotion);

      // 1b. ComposeModal: Compose button -> Close button
      await act(async () => {
        container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
      });
      expect(container.querySelector(".hearth-compose-root.is-open")).not.toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Close compose modal"]')!
          .click();
      });
      expect(container.querySelector(".hearth-compose-root.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".hearth-compose-root", reducedMotion);

      // 2a. CommandPalette: Meta+k -> Escape
      await press("k", { metaKey: true });
      expect(container.querySelector(".command-palette-overlay.is-open")).not.toBeNull();
      await press("Escape");
      expect(container.querySelector(".command-palette-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".command-palette-overlay", reducedMotion);

      // 2b. CommandPalette: Meta+k -> Enter executing a non-modal item (Star/Unstar Selected Thread)
      await press("k", { metaKey: true });
      expect(container.querySelector(".command-palette-overlay.is-open")).not.toBeNull();
      for (let step = 0; step < 15; step += 1) {
        const activeOption = container.querySelector('.palette-item[aria-selected="true"]');
        if (/(Star|Unstar) Selected Thread/.test(activeOption?.textContent ?? "")) break;
        await press("ArrowDown");
      }
      expect(
        container.querySelector('.palette-item[aria-selected="true"]')?.textContent,
      ).toMatch(/(Star|Unstar) Selected Thread/);
      await press("Enter");
      expect(container.querySelector(".command-palette-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".command-palette-overlay", reducedMotion);

      // 3a. MailSearch: / -> Escape
      await press("/");
      expect(container.querySelector(".mail-search-backdrop.is-open")).not.toBeNull();
      await press("Escape");
      expect(container.querySelector(".mail-search-backdrop.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".mail-search-backdrop", reducedMotion);

      // 3b. MailSearch: / -> backdrop click
      await press("/");
      const backdrop = container.querySelector<HTMLElement>(".mail-search-backdrop.is-open")!;
      expect(backdrop).not.toBeNull();
      await act(async () => {
        backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
        backdrop.click();
      });
      expect(container.querySelector(".mail-search-backdrop.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".mail-search-backdrop", reducedMotion);

      // 3c. MailSearch: / -> Escape when focus is on document.body
      await press("/");
      expect(container.querySelector(".mail-search-backdrop.is-open")).not.toBeNull();
      await act(async () => {
        (document.activeElement as HTMLElement | null)?.blur?.();
        document.body.focus();
      });
      await press("Escape", {}, document.body);
      expect(container.querySelector(".mail-search-backdrop.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".mail-search-backdrop", reducedMotion);

      // 4a. ShortcutsHud: ? -> Escape
      await press("?", { shiftKey: true });
      expect(container.querySelector(".shortcuts-hud-overlay.is-open")).not.toBeNull();
      await press("Escape");
      expect(container.querySelector(".shortcuts-hud-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".shortcuts-hud-overlay", reducedMotion);

      // 4b. ShortcutsHud: ? -> ?
      await press("?", { shiftKey: true });
      expect(container.querySelector(".shortcuts-hud-overlay.is-open")).not.toBeNull();
      await press("?", { shiftKey: true });
      expect(container.querySelector(".shortcuts-hud-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".shortcuts-hud-overlay", reducedMotion);

      // 5a. MoveCategoryPicker: v -> Escape
      await press("v");
      expect(container.querySelector(".move-picker-overlay.is-open")).not.toBeNull();
      await press("Escape");
      expect(container.querySelector(".move-picker-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".move-picker-overlay", reducedMotion);

      // 5b. MoveCategoryPicker: v -> 1
      await press("v");
      expect(container.querySelector(".move-picker-overlay.is-open")).not.toBeNull();
      await press("1");
      expect(container.querySelector(".move-picker-overlay.is-open")).toBeNull();
      await verifyOverlayCloseTransition(".move-picker-overlay", reducedMotion);

      // 6. ThreadContextMenu: right-click -> Escape
      const row1 = container.querySelector<HTMLElement>('[data-thread-id="thr-demo-1"]')!;
      await act(async () => {
        row1.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 40,
            clientY: 80,
          }),
        );
      });
      expect(
        document.querySelector('[role="menu"][aria-label="Thread actions"]'),
      ).not.toBeNull();
      await press("Escape");
      expect(
        document.querySelector('[role="menu"][aria-label="Thread actions"]'),
      ).toBeNull();
      await assertArrowsAndCategoryCycleWork();
    },
    15_000,
  );
});

describe("Fix 4: Non-swallowing targets and stale replyTarget guard", () => {
  it("moves to next thread when ArrowDown is pressed on single-message .msg-head or focused pane control buttons", async () => {
    const threads = makeThreads(3);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedSingleMessageMap(threads)}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    expect(selectedRowId()).toBe("t-1");

    // Single-message thread .msg-head focus -> ArrowDown moves to t-2 (not trapped in ThreadView)
    const msgHead = container.querySelector<HTMLButtonElement>(".msg-head")!;
    expect(msgHead).not.toBeNull();
    await act(async () => {
      msgHead.focus();
    });
    expect(document.activeElement).toBe(msgHead);
    await press("ArrowDown", {}, msgHead);
    expect(selectedRowId()).toBe("t-2");

    // Pane control button ("Collapse sidebar") focused -> ArrowDown moves to t-3
    const collapseBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Collapse sidebar"]',
    )!;
    expect(collapseBtn).not.toBeNull();
    await act(async () => {
      collapseBtn.focus();
    });
    expect(document.activeElement).toBe(collapseBtn);
    await press("ArrowDown", {}, collapseBtn);
    expect(selectedRowId()).toBe("t-3");

    // Pane control button ("Hide thread list") focused -> ArrowUp moves back to t-2
    const hideListBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Hide thread list"]',
    )!;
    expect(hideListBtn).not.toBeNull();
    await act(async () => {
      hideListBtn.focus();
    });
    expect(document.activeElement).toBe(hideListBtn);
    await press("ArrowUp", {}, hideListBtn);
    expect(selectedRowId()).toBe("t-2");
  });

  it("clears inline ReplyDraftCard when clicking another thread so ArrowDown is not locked by stale replyTarget", async () => {
    await act(async () => {
      root.render(<App />);
    });

    await press("`");
    expect(activeTitle()).toBe("Inbox");
    expect(selectedRowId()).toBe("thr-demo-1");

    // Open inline ReplyDraftCard on thread 1
    await press("r");
    await settleUntil(() => Boolean(container.querySelector(".ai-draft-card")));

    // While replyTarget is active on thr-demo-1, click thr-demo-2
    const row2 = container.querySelector<HTMLElement>('[data-thread-id="thr-demo-2"]')!;
    await act(async () => {
      row2.click();
    });

    await settleUntil(() => !container.querySelector(".ai-draft-card"));
    expect(selectedRowId()).toBe("thr-demo-2");

    // ArrowDown must immediately move from thr-demo-2 to thr-demo-esig
    await press("ArrowDown");
    expect(selectedRowId()).toBe("thr-demo-esig");
  });

  it("clears inline ReplyDraftCard when archiving the active thread or switching categories/folders so ArrowDown/ArrowUp stay enabled", async () => {
    await act(async () => {
      root.render(<App />);
    });

    await press("`");
    expect(activeTitle()).toBe("Inbox");
    expect(selectedRowId()).toBe("thr-demo-1");

    // Open inline ReplyDraftCard on thr-demo-1, then leave via Archive toolbar button
    await press("r");
    await settleUntil(() => Boolean(container.querySelector(".ai-draft-card")));

    const archiveBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Archive"]')!;
    expect(archiveBtn).not.toBeNull();
    await act(async () => {
      archiveBtn.click();
    });

    await settleUntil(() => !container.querySelector(".ai-draft-card"));
    expect(selectedRowId()).toBe("thr-demo-2");

    // Keyboard list navigation must work immediately without clicking a thread row
    await press("ArrowDown");
    expect(selectedRowId()).toBe("thr-demo-esig");
    await press("ArrowUp");
    expect(selectedRowId()).toBe("thr-demo-2");

    // Re-open ReplyDraftCard on thr-demo-2, then switch sidebar to an empty folder (Archived)
    await press("r");
    await settleUntil(() => Boolean(container.querySelector(".ai-draft-card")));

    const personalAccountBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-account-acc-demo-personal"]',
    )!;
    await act(async () => {
      personalAccountBtn.click();
    });
    const archivedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sidebar-archived-nav"]',
    )!;
    await act(async () => {
      archivedBtn.click();
    });

    expect(activeTitle()).toBe("Archived");
    expect(selectedRowId()).toBeNull();
    await settleUntil(() => !container.querySelector(".ai-draft-card"));

    // Returning via keyboard (ArrowRight cycles back to Inbox / All categories) and switching accounts enables arrow nav immediately
    await press("ArrowRight");
    expect(activeTitle()).toBe("Alex Morgan (Personal)");
    expect(selectedRowId()).toBe("thr-demo-2");
    await press("`", { ctrlKey: true, code: "Backquote" });
    expect(activeTitle()).toBe("Inbox");
    expect(selectedRowId()).toBe("thr-demo-2");
    await press("ArrowDown");
    expect(selectedRowId()).toBe("thr-demo-esig");
    await press("ArrowUp");
    expect(selectedRowId()).toBe("thr-demo-2");
  });
});

describe("Fix 2: Space key scrolling, focus outline suppression, and container selection", () => {
  it("suppresses focus outline/box-shadow on pane containers and keeps user-select: none on list/reader chrome while .msg-body uses user-select: text", () => {
    const interactionsCss = readFileSync("src/ui/shared/interactions.css", "utf8");
    const inboxCss = readFileSync("src/ui/inbox/inbox.css", "utf8");
    const responsiveCss = readFileSync("src/ui/inbox/responsiveLayout.css", "utf8");
    const threadCss = readFileSync("src/ui/thread/thread.css", "utf8");
    expect(interactionsCss).toMatch(
      /:root\s*:is\([^)]*\.sidebar[^)]*\.list-pane[^)]*\.thread-list[^)]*\.reader-wrapper[^)]*\.reader-pane[^)]*\):is\(:focus,\s*:focus-visible\)\s*\{[^}]*outline:\s*none;\s*box-shadow:\s*none;/s,
    );
    expect(inboxCss).toMatch(
      /\.list-pane\s*\{[^}]*user-select:\s*none;/s,
    );
    expect(inboxCss).toMatch(
      /\.list-pane:focus,\s*\.list-pane:focus-visible,\s*\.sidebar:focus,\s*\.sidebar:focus-visible,[^}]*\.thread-list:focus,\s*\.thread-list:focus-visible\s*\{[^}]*outline:\s*1px solid transparent;\s*box-shadow:\s*none;/s,
    );
    expect(responsiveCss).toMatch(
      /\.reader-wrapper:focus,\s*\.reader-wrapper:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;\s*\}/,
    );
    expect(threadCss).toMatch(
      /\.reader-pane:focus,\s*\.reader-pane:focus-visible,[^}]*\.reader-scroll:focus,\s*\.reader-scroll:focus-visible\s*\{[^}]*outline:\s*none;\s*box-shadow:\s*none;/s,
    );
    expect(threadCss).toMatch(
      /\.reader-empty,\s*\.msg-head,\s*\.msg-actions,\s*\.reader-preview-notice,\s*\.msg-images-banner\s*\{[^}]*user-select:\s*none;/s,
    );
    expect(threadCss).toMatch(
      /\.msg-body\s*\{[^}]*user-select:\s*text;/s,
    );
  });

  it("scrolls .reader-scroll on Space and Shift+Space without losing .thread-row.selected, skips buttons, and continues row navigation with ArrowDown/ArrowUp", async () => {
    const threads = makeThreads(3);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedSingleMessageMap(threads)}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    const scroller = container.querySelector<HTMLElement>(".reader-scroll")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 500 });
    const scrollBySpy = vi.fn();
    scroller.scrollBy = scrollBySpy;

    const inboxList = container.querySelector<HTMLElement>("#inbox-list")!;
    const readerWrapper = container.querySelector<HTMLElement>(".reader-wrapper")!;

    // Space / Shift+Space when #inbox-list is focused
    await act(async () => {
      inboxList.focus();
    });
    expect(document.activeElement).toBe(inboxList);
    const spaceOnList = await press(" ", {}, inboxList);
    expect(spaceOnList.defaultPrevented).toBe(true);
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 400, behavior: "smooth" });
    expect(
      container.querySelector('.thread-row.selected')?.getAttribute("data-thread-id"),
    ).toBe("t-1");

    const shiftSpaceOnList = await press(" ", { shiftKey: true }, inboxList);
    expect(shiftSpaceOnList.defaultPrevented).toBe(true);
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: -400, behavior: "smooth" });
    expect(
      container.querySelector('.thread-row.selected')?.getAttribute("data-thread-id"),
    ).toBe("t-1");

    // Space when .reader-wrapper is focused
    scrollBySpy.mockClear();
    await act(async () => {
      readerWrapper.focus();
    });
    expect(document.activeElement).toBe(readerWrapper);
    const spaceOnReader = await press(" ", {}, readerWrapper);
    expect(spaceOnReader.defaultPrevented).toBe(true);
    expect(scrollBySpy).toHaveBeenLastCalledWith({ top: 400, behavior: "smooth" });

    // Space on a <button> must NOT trigger scroll_reader
    scrollBySpy.mockClear();
    const composeBtn = container.querySelector<HTMLButtonElement>(".btn-compose")!;
    await act(async () => {
      composeBtn.focus();
    });
    const spaceOnBtn = await press(" ", {}, composeBtn);
    expect(spaceOnBtn.defaultPrevented).toBe(false);
    expect(scrollBySpy).not.toHaveBeenCalled();
    expect(
      container.querySelector('.thread-row.selected')?.getAttribute("data-thread-id"),
    ).toBe("t-1");

    // Immediately continue navigating rows with ArrowDown / ArrowUp
    await press("ArrowDown", {}, composeBtn);
    expect(selectedRowId()).toBe("t-2");
    await press("ArrowUp", {}, composeBtn);
    expect(selectedRowId()).toBe("t-1");
  });
});
