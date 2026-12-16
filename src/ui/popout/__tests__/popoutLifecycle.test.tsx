// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PopoutHost } from "../PopoutHost";
import { SplitInboxView } from "../../inbox/SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../../inbox/inboxState";
import { acquireDraft, newComposeId } from "../../compose/localDraftStore";
import { editField } from "../../compose/__tests__/editorTestUtils";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CONFIG, BROWSER_DEMO_FETCHED, BROWSER_DEMO_THREADS } from "../../../demoFallback";
import { HEARTH_EVENTS, hearthApi, listenHearthEvent, type Category, type FetchedThread } from "../../../contracts";

type CloseHandler = (event: { preventDefault: () => void }) => Promise<void> | void;

const closeHandlers: CloseHandler[] = [];
const windowMock = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  setTitle: vi.fn().mockResolvedValue(undefined),
  onCloseRequested: vi.fn((cb: CloseHandler) => {
    closeHandlers.push(cb);
    return Promise.resolve(() => {});
  }),
  close: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => windowMock }));
vi.mock("../../../windowMetrics", () => ({ useWindowMetrics: vi.fn() }));
vi.mock("../../../contracts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../contracts")>();
  return {
    ...actual,
    hearthApi: {
      ...actual.hearthApi,
      getThread: vi.fn(),
      listAccounts: vi.fn(),
      listCategories: vi.fn(),
      getConfig: vi.fn(),
      setZoom: vi.fn().mockResolvedValue(undefined),
      sendMessage: vi.fn(),
      triggerSync: vi.fn(),
    },
    listenHearthEvent: vi.fn().mockResolvedValue(() => {}),
  };
});

class MockChannel {
  static all = new Set<MockChannel>();
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) { MockChannel.all.add(this); }
  postMessage(data: unknown) {
    for (const peer of MockChannel.all) {
      if (peer !== this && peer.name === this.name) {
        peer.onmessage?.({ data } as MessageEvent);
      }
    }
  }
  close() { MockChannel.all.delete(this); }
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
}

beforeEach(() => {
  closeHandlers.length = 0;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("BroadcastChannel", MockChannel);
  vi.mocked(hearthApi.listAccounts).mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.mocked(hearthApi.listCategories).mockResolvedValue([]);
  vi.mocked(hearthApi.getConfig).mockRejectedValue(new Error("no config"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  MockChannel.all.clear();
  document.body.replaceChildren();
});

it("auto-saves unsaved compose draft locally on close without blocking on window.confirm, releases lease, and never auto-sends", async () => {
  const draftId = newComposeId(BROWSER_DEMO_ACCOUNTS[0].id);
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "compose", id: draftId, accountId: BROWSER_DEMO_ACCOUNTS[0].id }} />);
    });
    await settle();

    const body = host.querySelector<HTMLElement>("#compose-body")!;
    await editField(body, "Unsaved popout draft");

    const onClose = closeHandlers[0];
    expect(onClose).toBeDefined();

    // Closing flushes the draft locally and releases the lease without calling window.confirm()
    // (which silently returns false in macOS WKWebView and previously deadlocked the close button).
    const closeEvent = { preventDefault: vi.fn() };
    await act(async () => { await onClose(closeEvent); });
    expect(confirm).not.toHaveBeenCalled();
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();
    expect(hearthApi.sendMessage).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Loading local draft");

    const resumed = await acquireDraft<{ bodyText: string }>(draftId, "other-window");
    expect(resumed.acquired).toBe(true);
    expect(resumed.value?.bodyText).toBe("Unsaved popout draft");
  } finally {
    await act(async () => root.unmount());
    confirm.mockRestore();
  }
});

it("allows closing a compose popout cleanly when local draft storage fails to load (#182)", async () => {
  vi.stubGlobal("indexedDB", undefined);
  const draftId = newComposeId(BROWSER_DEMO_ACCOUNTS[0].id);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "compose", id: draftId, accountId: BROWSER_DEMO_ACCOUNTS[0].id }} />);
    });
    await settle();

    expect(host.textContent).toContain("Couldn't open draft");
    expect(host.querySelector('[data-testid="draft-load-retry"]')).not.toBeNull();

    const onClose = closeHandlers[0];
    const closeEvent = { preventDefault: vi.fn() };
    await act(async () => { await onClose(closeEvent); });
    expect(closeEvent.preventDefault).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("allows closing a reply popout cleanly if loading the thread failed before an editor mounted", async () => {
  vi.mocked(hearthApi.getThread).mockRejectedValueOnce(new Error("offline"));
  const confirm = vi.spyOn(window, "confirm");
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);

  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "reply", id: "missing-thread" }} />);
    });
    await settle();

    expect(host.textContent).toContain("Could not load this conversation.");
    const onClose = closeHandlers[0];
    const event = { preventDefault: vi.fn() };
    await act(async () => { await onClose(event); });
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(hearthApi.sendMessage).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    confirm.mockRestore();
  }
});

it("coordinates multiple open popouts without duplicate syncs, op-queue races, or cross-window error leaks", async () => {
  const [t1, t2] = BROWSER_DEMO_THREADS;
  const fetched1 = BROWSER_DEMO_FETCHED[t1.id] ?? { thread: t1, labels: [], messages: [] };
  const fetched2 = BROWSER_DEMO_FETCHED[t2.id] ?? { thread: t2, labels: [], messages: [] };

  const threadUpdateListeners: Array<(event: { thread_id: string }) => void> = [];
  vi.mocked(listenHearthEvent).mockImplementation(((name: unknown, cb: (event: { thread_id: string }) => void) => {
    if (name === HEARTH_EVENTS.THREAD_UPDATED) threadUpdateListeners.push(cb);
    return Promise.resolve(() => {});
  }) as typeof listenHearthEvent);

  vi.mocked(hearthApi.getThread).mockImplementation(async (id: string) => {
    if (id === t1.id) return fetched1;
    if (id === t2.id) return fetched2;
    throw new Error("unknown");
  });

  let rejectFirstOp!: (err: Error) => void;
  let resolveSecondOp!: (op: { id: string }) => void;
  const enqueueOp = vi.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstOp = reject; }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondOp = resolve; }));
  const undoOp = vi.fn().mockResolvedValue({ id: "undo-op" });
  const inboxApi: InboxApiAdapter = {
    enqueueOp: enqueueOp as never,
    undoOp: undoOp as never,
    getThread: vi.fn(async (id: string) => (id === t1.id ? fetched1 : fetched2)),
  };

  const mainEl = document.body.appendChild(document.createElement("div"));
  const pop1El = document.body.appendChild(document.createElement("div"));
  const pop2El = document.body.appendChild(document.createElement("div"));
  const compEl = document.body.appendChild(document.createElement("div"));
  const mainRoot = createRoot(mainEl);
  const pop1Root = createRoot(pop1El);
  const pop2Root = createRoot(pop2El);
  const compRoot = createRoot(compEl);

  try {
    await act(async () => {
      mainRoot.render(
        <SplitInboxView
          enableWindowTriage
          shortcutsEnabled={false}
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[t1, t2]}
          accounts={BROWSER_DEMO_ACCOUNTS}
          api={inboxApi}
        />,
      );
      pop1Root.render(<PopoutHost route={{ kind: "thread", id: t1.id }} />);
      pop2Root.render(<PopoutHost route={{ kind: "thread", id: t2.id }} />);
      compRoot.render(<PopoutHost route={{ kind: "compose", id: newComposeId(BROWSER_DEMO_ACCOUNTS[0].id), accountId: BROWSER_DEMO_ACCOUNTS[0].id }} />);
    });
    await settle();

    // Popouts must never trigger duplicate syncs
    expect(hearthApi.triggerSync).not.toHaveBeenCalled();

    const getThreadCallsBeforeUpdate = vi.mocked(hearthApi.getThread).mock.calls.length;
    await act(async () => {
      for (const listener of threadUpdateListeners) listener({ thread_id: t1.id });
    });
    // Only pop1 should refresh for t1; pop2 stays untouched
    const callsAfterUpdate = vi.mocked(hearthApi.getThread).mock.calls.slice(getThreadCallsBeforeUpdate);
    expect(callsAfterUpdate).toEqual([[t1.id]]);

    // Fire triage simultaneously from popout 1 (archive t1) and popout 2 (star t2)
    const archivePop1 = pop1El.querySelector<HTMLButtonElement>('button[title="Archive (E)"]')!;
    const starPop2 = pop2El.querySelector<HTMLButtonElement>('button[title*="Star"]')!;
    await act(async () => {
      archivePop1.click();
      starPop2.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(enqueueOp).toHaveBeenCalledTimes(2);

    // Popout 1's enqueue fails while Popout 2's succeeds -> error only in Popout 1
    await act(async () => {
      rejectFirstOp(new Error("network"));
      resolveSecondOp({ id: "op-2" });
    });
    await settle();

    expect(pop1El.textContent).toContain("Could not update this conversation.");
    expect(pop2El.textContent).not.toContain("Could not update this conversation.");
    expect(hearthApi.triggerSync).not.toHaveBeenCalled();

    // Verify pop-out thread window has zero duplicative account labels, subject headers, or popout buttons
    const pop1Account = BROWSER_DEMO_ACCOUNTS.find((a) => a.id === t1.account_id)!;
    const pop1Titlebar = pop1El.querySelector(".popout-titlebar")!;
    const pop1Toolbar = pop1El.querySelector(".reader-toolbar")!;
    const pop1Header = pop1El.querySelector(".thread-header")!;

    expect(pop1Titlebar.querySelectorAll(".popout-titlebar-account")).toHaveLength(1);
    expect(pop1Titlebar.querySelector(".popout-titlebar-account")?.textContent).toBe(pop1Account.email);
    expect(pop1Titlebar.textContent).not.toContain(t1.subject);

    expect(pop1Toolbar.querySelector(".reader-account-chip")).toBeNull();
    expect(pop1Toolbar.textContent).not.toContain(pop1Account.email);
    expect(pop1Toolbar.querySelector('button[aria-label="Open thread in new window"]')).toBeNull();

    expect(pop1Header.querySelector(".thread-meta-account")).toBeNull();
    expect(pop1Header.querySelector("h1.thread-subject-title")?.textContent).toBe(t1.subject);
    expect(pop1El.querySelectorAll(".reader-bottom-actions")).toHaveLength(0);
  } finally {
    await act(async () => {
      mainRoot.unmount();
      pop1Root.unmount();
      pop2Root.unmount();
      compRoot.unmount();
    });
  }
});

it("resolves real SQLite cat-* category pills without Uncategorized flash and syncs live via THREAD_UPDATED, CONFIG_UPDATED, and triageChannel", async () => {
  const baseFetched = BROWSER_DEMO_FETCHED[BROWSER_DEMO_THREADS[3].id];
  const baseCategories: Category[] = [
    {
      id: "cat-social",
      slug: "social",
      name: "Social",
      description: "Social networks and messages",
      sort_order: 2,
      is_system: true,
      color: "#a855f7",
      icon: null,
    },
    {
      id: "cat-needs-reply",
      slug: "needs-reply",
      name: "Needs Reply",
      description: "Needs a reply",
      sort_order: 6,
      is_system: true,
      color: "#6366f1",
      icon: null,
    },
    {
      id: "cat-promotions",
      slug: "promotions",
      name: "Promotions",
      description: "Deals and newsletters",
      sort_order: 3,
      is_system: true,
      color: "#ec4899",
      icon: null,
    },
    {
      id: "cat-spam",
      slug: "spam",
      name: "Spam",
      description: "Junk",
      sort_order: 99,
      is_system: true,
      color: null,
      icon: null,
    },
  ];
  const readingCategory: Category = {
    id: "cat-custom-reading",
    slug: "custom-reading",
    name: "Reading List",
    description: "Long-form saved reading",
    sort_order: 6,
    is_system: false,
    color: "#8b5cf6",
    icon: null,
  };

  let activeCategories: Category[] = baseCategories;
  let resolveInitialCategories!: (cats: Category[]) => void;
  const initialCategoriesPromise = new Promise<Category[]>((resolve) => {
    resolveInitialCategories = resolve;
  });
  vi.mocked(hearthApi.listCategories)
    .mockImplementationOnce(() => initialCategoriesPromise)
    .mockImplementation(async () => activeCategories);

  let currentFetched: FetchedThread = {
    ...baseFetched,
    thread: { ...baseFetched.thread, category_id: "cat-promotions", sub_category_id: null },
  };
  vi.mocked(hearthApi.getThread).mockImplementation(async () => currentFetched);

  const threadUpdatedListeners: Array<(event: {
    account_id: string;
    thread_id: string;
    category_id?: string | null;
    reason: string;
  }) => void> = [];
  const configUpdatedListeners: Array<(event: { config: typeof BROWSER_DEMO_CONFIG }) => void> = [];
  vi.mocked(listenHearthEvent).mockImplementation(((name: unknown, cb: (event: never) => void) => {
    if (name === HEARTH_EVENTS.THREAD_UPDATED) {
      threadUpdatedListeners.push(cb as (typeof threadUpdatedListeners)[number]);
    } else if (name === HEARTH_EVENTS.CONFIG_UPDATED) {
      configUpdatedListeners.push(cb as (typeof configUpdatedListeners)[number]);
    }
    return Promise.resolve(() => {});
  }) as typeof listenHearthEvent);

  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const peerChannel = new MockChannel("hearth-triage-v1");

  try {
    await act(async () => {
      root.render(<PopoutHost route={{ kind: "thread", id: currentFetched.thread.id }} />);
    });
    // Even before listCategories() resolves, cat-promotions resolves immediately without an Uncategorized flash.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const earlyPill = host.querySelector(".thread-ai-pill");
    expect(earlyPill?.textContent).toBe("Promotions");
    expect(host.textContent).not.toContain("Uncategorized");

    // Hydrate real SQLite categories.
    await act(async () => {
      resolveInitialCategories(baseCategories);
    });
    await settle();
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Promotions");
    expect(host.textContent).not.toContain("Uncategorized");

    // (a) THREAD_UPDATED moves thread to "cat-social" -> immediately renders "Social".
    currentFetched = {
      ...currentFetched,
      thread: { ...currentFetched.thread, category_id: "cat-social", sub_category_id: null },
    };
    await act(async () => {
      for (const listener of threadUpdatedListeners) {
        listener({
          account_id: currentFetched.thread.account_id,
          thread_id: currentFetched.thread.id,
          category_id: "cat-social",
          reason: "moved",
        });
      }
    });
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Social");
    await settle();
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Social");

    // (b) THREAD_UPDATED assigns a newly added custom category -> refreshes categories and shows "Reading List".
    activeCategories = [...baseCategories, readingCategory];
    currentFetched = {
      ...currentFetched,
      thread: { ...currentFetched.thread, category_id: "cat-custom-reading" },
    };
    const categoryCallsBeforeCustom = vi.mocked(hearthApi.listCategories).mock.calls.length;
    await act(async () => {
      for (const listener of threadUpdatedListeners) {
        listener({
          account_id: currentFetched.thread.account_id,
          thread_id: currentFetched.thread.id,
          category_id: "cat-custom-reading",
          reason: "classified",
        });
      }
    });
    await settle();
    expect(vi.mocked(hearthApi.listCategories).mock.calls.length).toBeGreaterThan(
      categoryCallsBeforeCustom,
    );
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Reading List");
    expect(host.textContent).not.toContain("Uncategorized");

    // CONFIG_UPDATED refreshes renamed/updated category metadata in place.
    activeCategories = [
      ...baseCategories,
      { ...readingCategory, name: "Weekend Reading" },
    ];
    await act(async () => {
      for (const listener of configUpdatedListeners) {
        listener({ config: BROWSER_DEMO_CONFIG });
      }
    });
    await settle();
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Weekend Reading");

    // (c) triageChannel "settled" refresh moves thread back to "cat-promotions" -> shows "Promotions".
    currentFetched = {
      ...currentFetched,
      thread: { ...currentFetched.thread, category_id: "cat-promotions", sub_category_id: null },
    };
    await act(async () => {
      peerChannel.postMessage({
        type: "settled",
        id: "op-move-back",
        threadId: currentFetched.thread.id,
      });
    });
    await settle();
    expect(host.querySelector(".thread-ai-pill")?.textContent).toBe("Promotions");

    // Unknown missing category triggers a single bounded listCategories() refresh without looping.
    currentFetched = {
      ...currentFetched,
      thread: { ...currentFetched.thread, category_id: "cat-missing-forever" },
    };
    const callsBeforeUnknown = vi.mocked(hearthApi.listCategories).mock.calls.length;
    await act(async () => {
      peerChannel.postMessage({
        type: "settled",
        id: "op-move-missing",
        threadId: currentFetched.thread.id,
      });
    });
    await settle();
    expect(vi.mocked(hearthApi.listCategories).mock.calls.length).toBe(callsBeforeUnknown + 1);
  } finally {
    peerChannel.close();
    await act(async () => root.unmount());
  }
});
