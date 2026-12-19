// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { UndoToast } from "../UndoToast";
import {
  DEFAULT_SPLIT_CATEGORIES,
  createInitialInboxState,
  inboxReducer,
  type InboxApiAdapter,
} from "../inboxState";
import {
  EXIT_DURATION_BURST_MS,
  EXIT_DURATION_NORMAL_MS,
  EXIT_DURATION_REDUCED_MS,
  clearTriageMotion,
  getActiveRowGlideOffset,
  noteThreadListPointerPosition,
  resetTriageBurst,
} from "../triageMotion";
import { DEFAULT_ROW_HEIGHT } from "../virtualization";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThreads(count: number): Thread[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t-${i}`,
    account_id: "acc-1",
    provider_thread_id: `pt-${i}`,
    subject: `Conversation ${i}`,
    snippet: `Preview snippet ${i}`,
    participants: [{ name: `Sender ${i}`, email: `sender${i}@example.com` }],
    category_id: "primary",
    is_unread: i % 2 === 0,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: `2026-12-14T10:${String(59 - i).padStart(2, "0")}:00Z`,
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.92,
    ai_provider_id: "local",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: `2026-12-14T10:${String(59 - i).padStart(2, "0")}:00Z`,
  }));
}

function makeFetchedMap(threads: Thread[]): Record<string, FetchedThread> {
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
            to_addrs: [{ name: "Alex", email: "alex@example.com" }],
            cc_addrs: [],
            bcc_addrs: [],
            subject: thread.subject,
            snippet: thread.snippet,
            body_text: `Body content for ${thread.subject}`,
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

function createMockApi(fetchedMap?: Record<string, FetchedThread>): InboxApiAdapter {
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
      thread_id: "t-0",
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
    ...(fetchedMap
      ? {
          getThread: vi.fn(async (threadId: string) => {
            const found = fetchedMap[threadId];
            if (!found) throw new Error(`Missing thread ${threadId}`);
            return found;
          }),
        }
      : {}),
  };
}

function installMatchMedia(opts: { reducedMotion?: boolean } = {}) {
  const reduced = Boolean(opts.reducedMotion);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(prefers-reduced-motion: reduce)" ? reduced : false,
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
}

interface ControlledRaf {
  step: (dtMs?: number) => boolean;
  stepAll: (maxFrames?: number, dtMs?: number) => number;
  pendingCount: () => number;
  nowMs: () => number;
  advanceClock: (ms: number) => void;
}

function installControlledRaf(): ControlledRaf {
  let now = 1000;
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();

  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    queue.delete(id);
  });

  const step = (dtMs = 16.6667): boolean => {
    const entries = Array.from(queue.entries());
    if (entries.length === 0) return false;
    queue.clear();
    now += dtMs;
    for (const [, cb] of entries) {
      cb(now);
    }
    return true;
  };

  const stepAll = (maxFrames = 60, dtMs = 16.6667): number => {
    let frames = 0;
    while (frames < maxFrames && step(dtMs)) {
      frames += 1;
    }
    return frames;
  };

  return {
    step,
    stepAll,
    pendingCount: () => queue.size,
    nowMs: () => now,
    advanceClock: (ms: number) => {
      now += ms;
    },
  };
}

/**
 * Installs deterministic layout geometry on `.thread-list` and `.thread-row`
 * elements in jsdom so FLIP measurements reflect actual row index + active inline transform.
 */
function installVirtualRowGeometry(container: HTMLElement): () => void {
  const original = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement): DOMRect {
    if (!container.contains(this)) {
      return original.call(this);
    }
    if (this.classList.contains("thread-list")) {
      return new DOMRect(0, 0, 380, 600);
    }
    if (this.dataset.threadId) {
      const parent = this.parentElement;
      const siblings = parent ? Array.from(parent.children) : [];
      const index = siblings.indexOf(this);
      const transformMatch = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform || "");
      const offsetY = transformMatch ? Number(transformMatch[1]) : 0;
      const top = Math.max(0, index) * DEFAULT_ROW_HEIGHT + offsetY;
      return new DOMRect(0, top, 380, DEFAULT_ROW_HEIGHT);
    }
    if (this.classList.contains("thread-list-end")) {
      const list = this.closest(".thread-list");
      const rowCount = list ? list.querySelectorAll("[data-thread-id]").length : 0;
      const transformMatch = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(this.style.transform || "");
      const offsetY = transformMatch ? Number(transformMatch[1]) : 0;
      return new DOMRect(0, rowCount * DEFAULT_ROW_HEIGHT + offsetY, 380, 40);
    }
    return original.call(this);
  };
  return () => {
    HTMLElement.prototype.getBoundingClientRect = original;
  };
}

let container: HTMLDivElement;
let root: Root;
let restoreGeometry: (() => void) | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  installMatchMedia();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  clearTriageMotion();
  resetTriageBurst();
});

afterEach(() => {
  clearTriageMotion();
  resetTriageBurst();
  restoreGeometry?.();
  restoreGeometry = null;
  act(() => root.unmount());
  container.remove();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function pressKey(key: string) {
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("Rapid-archive motion, coalescing, and state sync", () => {
  it("handles 6 rapid consecutive archives without stale/duplicate ops, keeps a single toast pill incrementing in place, and resets dismiss timer", async () => {
    vi.useFakeTimers();
    const raf = installControlledRaf();
    const threads = makeThreads(8);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    const toastEl = container.querySelector<HTMLElement>(".triage-toast")!;
    expect(toastEl).not.toBeNull();

    // Rapidly press E 6 times spaced 80ms apart (< 150ms rapid-burst threshold).
    for (let i = 0; i < 6; i++) {
      await pressKey("e");
      raf.advanceClock(80);
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
    }

    // Every archive targeted the exact next thread with zero duplicates or stale IDs.
    const archivedIds = vi
      .mocked(api.enqueueOp)
      .mock.calls.filter(([req]) => req.kind === "archive")
      .map(([req]) => req.thread_id);
    expect(archivedIds).toEqual(["t-0", "t-1", "t-2", "t-3", "t-4", "t-5"]);

    // Canonical selection immediately advanced to t-6.
    expect(
      container.querySelector('[data-thread-id="t-6"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // Same single mounted toast pill element stayed in DOM and incremented cleanly in place.
    expect(container.querySelector<HTMLElement>(".triage-toast")).toBe(toastEl);
    expect(toastEl.classList.contains("visible")).toBe(true);
    expect(toastEl.querySelector(".toast-message")?.textContent).toBe("Archived 6 conversations");
    const countEl = toastEl.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(countEl.textContent).toBe("6");
    expect(countEl.classList.contains("is-increment")).toBe(true);
    expect(toastEl.querySelector(".btn-undo")?.textContent).toContain("Undo last");

    // Auto-dismiss timer was reset by the latest archive: advancing 4500ms keeps it visible,
    // advancing past 5000ms dismisses cleanly.
    await act(async () => {
      vi.advanceTimersByTime(4500);
    });
    expect(toastEl.classList.contains("visible")).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(toastEl.classList.contains("visible")).toBe(false);
  });

  it("ignores duplicate same-tick archive ops and advances cleanly when multiple E keypresses fire in one tick", async () => {
    const threads = makeThreads(5);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Dispatch 3 E keypresses synchronously inside a single act() batch.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true, cancelable: true }));
    });

    const archivedIds = vi
      .mocked(api.enqueueOp)
      .mock.calls.filter(([req]) => req.kind === "archive")
      .map(([req]) => req.thread_id);
    expect(archivedIds).toEqual(["t-0", "t-1", "t-2"]);
    expect(
      container.querySelector('[data-thread-id="t-3"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(container.querySelector(".toast-message")?.textContent).toBe("Archived 3 conversations");

    // Reducer-level idempotency: dispatching archive twice for the same thread is a no-op.
    let state = createInitialInboxState({ threads: makeThreads(2), categories: DEFAULT_SPLIT_CATEGORIES });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "a1", threadId: "t-0", kind: "archive" });
    const afterFirst = state;
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "a2", threadId: "t-0", kind: "archive" });
    expect(state).toBe(afterFirst);
    expect(state.undoStack).toHaveLength(1);
    expect(state.toast?.archiveCount).toBe(1);
  });

  it("continuously retargets sibling row FLIP glides mid-flight without snapping to zero and scales duration in rapid bursts", async () => {
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(6);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Archive #1 (normal cadence)
    await pressKey("e");
    const firstClip = document.body.querySelector<HTMLElement>('.triage-ghost-clip[data-archive-id="t-0"]')!;
    const firstGhost = firstClip.querySelector<HTMLElement>(".triage-ghost")!;
    expect(firstGhost).not.toBeNull();
    expect(firstGhost.style.getPropertyValue("--triage-exit-duration")).toBe(`${EXIT_DURATION_NORMAL_MS}ms`);

    // FLIP inversion flushes synchronously in useLayoutEffect (zero 1-frame snap before rAF),
    // and the ghost clip starts at the exact row height matching the sibling glide offset.
    expect(getActiveRowGlideOffset("t-2")).toBeCloseTo(DEFAULT_ROW_HEIGHT, 1);
    expect(Number.parseFloat(firstClip.style.height)).toBeCloseTo(DEFAULT_ROW_HEIGHT, 1);

    // First rAF seeds the clock; subsequent frames collapse the ghost clip and glide siblings in lockstep.
    raf.step(16.6667); // seed rAF clock
    expect(getActiveRowGlideOffset("t-2")).toBeCloseTo(DEFAULT_ROW_HEIGHT, 1);
    raf.step(16.6667); // advance 16.7ms
    raf.step(16.6667); // advance another 16.7ms (~33ms total elapsed)

    const midFlightOffset = getActiveRowGlideOffset("t-2");
    expect(midFlightOffset).toBeGreaterThan(20);
    expect(midFlightOffset).toBeLessThan(DEFAULT_ROW_HEIGHT);
    expect(Number.parseFloat(firstClip.style.height)).toBeCloseTo(midFlightOffset, 0);

    // Archive #2 arrives mid-flight (< 150ms since Archive #1 -> rapid burst!)
    await pressKey("e");
    const secondGhost = document.body.querySelector<HTMLElement>('.triage-ghost-clip[data-archive-id="t-1"] .triage-ghost')!;
    expect(secondGhost).not.toBeNull();
    expect(secondGhost.style.getPropertyValue("--triage-exit-duration")).toBe(`${EXIT_DURATION_BURST_MS}ms`);

    // Layout shift flushes immediately: t-2's offset seamlessly adds +76px on top of its
    // current mid-flight visual offset (never snapping to 0 or 76).
    const retargetedOffset = getActiveRowGlideOffset("t-2");
    expect(retargetedOffset).toBeCloseTo(midFlightOffset + DEFAULT_ROW_HEIGHT, 1);

    // Step frames to completion: offset decreases monotonically to 0 with zero overshoot.
    let prev = retargetedOffset;
    for (let f = 0; f < 40; f++) {
      if (!raf.step(16.6667)) break;
      const curr = getActiveRowGlideOffset("t-2");
      expect(curr).toBeGreaterThanOrEqual(0);
      expect(curr).toBeLessThanOrEqual(prev + 0.01);
      prev = curr;
    }
    expect(getActiveRowGlideOffset("t-2")).toBe(0);
    expect(container.querySelector('[data-thread-id="t-2"]')?.classList.contains("triage-shift")).toBe(false);
  });

  it("suppresses stray hover states on rows sliding under a stationary pointer until real movement occurs", async () => {
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(5);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    const listEl = container.querySelector<HTMLElement>(".thread-list")!;
    noteThreadListPointerPosition(120, 120);

    // Keyboard archive engages keyboard hover lock so sliding rows never flash hover UI.
    await pressKey("e");
    expect(listEl.dataset.triageHoverLock).toBe("keyboard");

    // Synthetic 0px or 1px pointermove under stationary cursor does NOT unlock hover.
    document.dispatchEvent(new MouseEvent("pointermove", { clientX: 120, clientY: 120, bubbles: true }));
    expect(listEl.dataset.triageHoverLock).toBe("keyboard");
    document.dispatchEvent(new MouseEvent("pointermove", { clientX: 121, clientY: 120, bubbles: true }));
    expect(listEl.dataset.triageHoverLock).toBe("keyboard");

    // Genuine pointer movement (> 2px) cleanly unlocks hover.
    document.dispatchEvent(new MouseEvent("pointermove", { clientX: 140, clientY: 120, bubbles: true }));
    expect(listEl.dataset.triageHoverLock).toBeUndefined();

    // Clicking a row's inline Archive button locks hover only while rows are shifting,
    // then releases cleanly once the glide settles so quick clicks remain effortless.
    const rowArchiveBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-1"] .mini-act[title="Archive (E)"]',
    )!;
    await act(async () => {
      rowArchiveBtn.click();
    });
    expect(listEl.dataset.triageHoverLock).toBe("shifting");

    raf.stepAll(60, 16.6667);
    expect(listEl.dataset.triageHoverLock).toBeUndefined();
  });

  it("coalesces reading pane transitions and skips intermediate thread fetches during rapid bursts, then lands on the target thread and handles empty state cleanly", async () => {
    vi.useFakeTimers();
    const raf = installControlledRaf();
    const threads = makeThreads(7);
    const fetchedMap = makeFetchedMap(threads);
    const api = createMockApi(fetchedMap);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Initial thread t-0 is fetched and displayed.
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.getThread).toHaveBeenCalledWith("t-0");
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 0");

    // First archive (normal speed -> reader immediately transitions to t-1).
    await pressKey("e");
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.getThread).toHaveBeenCalledWith("t-1");
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 1");

    // Rapid burst: 4 more archives within 70ms each (< 150ms burst threshold).
    // Intermediate threads t-2, t-3, t-4 must NOT be fetched or flashed in the reader!
    for (let i = 0; i < 4; i++) {
      raf.advanceClock(70);
      await act(async () => {
        vi.advanceTimersByTime(70);
      });
      await pressKey("e");
    }

    // List selection is immediately on t-5, while reader stays calm in burst-settling state.
    expect(
      container.querySelector('[data-thread-id="t-5"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      container.querySelector(".reader-scroll")?.getAttribute("data-burst-settling"),
    ).toBe("true");

    const fetchedIdsDuringBurst = vi.mocked(api.getThread!).mock.calls.map(([id]) => id);
    expect(fetchedIdsDuringBurst).not.toContain("t-2");
    expect(fetchedIdsDuringBurst).not.toContain("t-3");
    expect(fetchedIdsDuringBurst).not.toContain("t-4");

    // After the 140ms settle window, reader lands cleanly ONCE on t-5.
    raf.advanceClock(160);
    await act(async () => {
      vi.advanceTimersByTime(160);
      await Promise.resolve();
    });
    expect(
      container.querySelector(".reader-scroll")?.getAttribute("data-burst-settling"),
    ).toBeNull();
    expect(api.getThread).toHaveBeenCalledWith("t-5");
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 5");
    expect(
      container.querySelector(".reader-thread-enter")?.getAttribute("data-fast-enter"),
    ).toBe("true");

    // Advance selection to the very last item (t-6), archive it -> deterministic fallback to previous (t-5).
    await pressKey("j");
    expect(
      container.querySelector('[data-thread-id="t-6"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    await pressKey("e");
    expect(
      container.querySelector('[data-thread-id="t-5"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // Archive the final remaining thread (t-5) -> clears selection and shows empty state immediately.
    raf.advanceClock(60);
    await pressKey("e");
    expect(container.querySelector('[data-testid="thread-empty-state"]')).not.toBeNull();
    expect(container.querySelector(".reader-empty h3")?.textContent).toBe("No thread selected");
  });

  it("restores threads and cleanly decrements the Undo Last pill in place across repeated Undo clicks", async () => {
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(5);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Archive 3 threads rapidly.
    await pressKey("e");
    raf.advanceClock(60);
    await pressKey("e");
    raf.advanceClock(60);
    await pressKey("e");
    raf.stepAll(60, 16.6667);

    const toastEl = container.querySelector<HTMLElement>(".triage-toast")!;
    expect(toastEl.querySelector(".toast-message")?.textContent).toBe("Archived 3 conversations");
    expect(toastEl.querySelector(".btn-undo")?.textContent).toContain("Undo last");

    // Click Undo last #1: restores t-2, decrements pill cleanly 3 -> 2 in place.
    await act(async () => {
      toastEl.querySelector<HTMLButtonElement>(".btn-undo")!.click();
    });
    raf.step(16.6667);

    expect(container.querySelector('[data-thread-id="t-2"]')).not.toBeNull();
    expect(
      container.querySelector('[data-thread-id="t-2"]')?.classList.contains("triage-return"),
    ).toBe(true);
    // Sibling row below t-2 (t-3) glides downward into its restored slot (negative offset -> 0).
    expect(getActiveRowGlideOffset("t-3")).toBeLessThan(0);

    expect(container.querySelector<HTMLElement>(".triage-toast")).toBe(toastEl);
    expect(toastEl.querySelector(".toast-message")?.textContent).toBe("Archived 2 conversations");
    const decrementedCount = toastEl.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(decrementedCount.textContent).toBe("2");
    expect(decrementedCount.classList.contains("is-decrement")).toBe(true);
    expect(toastEl.querySelector(".btn-undo")?.textContent).toContain("Undo last");

    // Click Undo last #2: restores t-1, decrements pill cleanly 2 -> 1 (single-item undoable toast).
    await act(async () => {
      toastEl.querySelector<HTMLButtonElement>(".btn-undo")!.click();
    });
    expect(container.querySelector('[data-thread-id="t-1"]')).not.toBeNull();
    expect(toastEl.querySelector(".toast-message")?.textContent).toContain('Archived "Conversation 0"');
    expect(toastEl.querySelector(".btn-undo")?.textContent).toContain("Undo");

    // Click Undo #3: restores t-0, shows non-undoable confirmation.
    await act(async () => {
      toastEl.querySelector<HTMLButtonElement>(".btn-undo")!.click();
    });
    expect(container.querySelector('[data-thread-id="t-0"]')).not.toBeNull();
    expect(toastEl.querySelector(".toast-message")?.textContent).toContain("Undid:");
    expect(toastEl.querySelector(".btn-undo")).toBeNull();
  });

  it("respects prefers-reduced-motion: reduce with opacity-only exit/return and zero sibling translation", async () => {
    installMatchMedia({ reducedMotion: true });
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(4);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    await pressKey("e");
    raf.step(16.6667);

    // Departing ghost uses reduced opacity-only class with 90ms duration and static clip height.
    const reducedClip = document.body.querySelector<HTMLElement>(
      '.triage-ghost-clip[data-archive-id="t-0"]',
    );
    const reducedGhost = reducedClip?.querySelector<HTMLElement>(".triage-ghost-reduced") ?? null;
    expect(reducedGhost).not.toBeNull();
    expect(reducedGhost?.style.getPropertyValue("--triage-exit-duration")).toBe(
      `${EXIT_DURATION_REDUCED_MS}ms`,
    );
    expect(Number.parseFloat(reducedClip!.style.height)).toBeCloseTo(DEFAULT_ROW_HEIGHT, 1);

    // Zero sibling vertical translation under reduced motion.
    expect(getActiveRowGlideOffset("t-1")).toBe(0);
    expect(container.querySelector(".triage-shift")).toBeNull();

    // Undo uses opacity-only reduced return class.
    await pressKey("z");
    raf.step(16.6667);
    expect(
      container.querySelector('[data-thread-id="t-0"]')?.classList.contains("triage-return-reduced"),
    ).toBe(true);
    expect(
      container.querySelector('[data-thread-id="t-0"]')?.classList.contains("triage-return"),
    ).toBe(false);

    // CSS reduced-motion rules ensure zero translation on shift, count roll, toast, and reader arrive.
    const triageCss = readFileSync("src/ui/inbox/triageMotion.css", "utf8");
    const readerCss = readFileSync("src/ui/thread/readerFeedback.css", "utf8");
    expect(triageCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
    expect(triageCss).toContain("triage-exit-reduced");
    expect(triageCss).toContain("triage-return-reduced");
    expect(readerCss).toContain("reader-arrive-reduced");
  });

  it("provides bottom clearance in both thread list and reading pane so the floating undo pill does not crowd content", () => {
    const tokensCss = readFileSync("src/ui/shared/tokens.css", "utf8");
    const inboxCss = readFileSync("src/ui/inbox/inbox.css", "utf8");
    const threadCss = readFileSync("src/ui/thread/thread.css", "utf8");

    expect(tokensCss).toContain("--toast-clearance: 72px");
    expect(inboxCss).toContain("padding-bottom: var(--toast-clearance)");
    expect(inboxCss).toContain("bottom: var(--space-6)");
    expect(threadCss).toContain("var(--toast-clearance)");
  });

  it("clears detached active glides on view switch so pointer shift hover lock never gets permanently stuck", async () => {
    vi.useFakeTimers();
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const primaryThreads = makeThreads(4);
    const socialThread: Thread = {
      ...makeThreads(1)[0],
      id: "social-only",
      category_id: "social",
      subject: "Only Social Thread",
    };
    const allThreads = [...primaryThreads, socialThread];
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={allThreads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(allThreads)}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Archive in Primary so sibling rows enter activeGlides, then switch to Social mid-glide.
    await pressKey("e");
    raf.step(16.6667);
    expect(getActiveRowGlideOffset("t-2")).toBeCloseTo(DEFAULT_ROW_HEIGHT, 1);

    const socialNav = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-cat-social"]')!;
    await act(async () => {
      socialNav.click();
    });

    // Pointer-archive the single row in Social (no remaining siblings glide) -> hover lock must
    // release via fallback timer instead of getting permanently stuck on stale detached glides.
    const listEl = container.querySelector<HTMLElement>(".thread-list")!;
    const archiveBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="social-only"] .mini-act[title="Archive (E)"]',
    )!;
    await act(async () => {
      archiveBtn.click();
    });
    await act(async () => {
      vi.advanceTimersByTime(300);
    });
    expect(listEl.dataset.triageHoverLock).toBeUndefined();
  });

  it("derives UndoToast counter animation direction synchronously on render without wrong-direction flashes", () => {
    const onUndo = vi.fn();
    const onDismiss = vi.fn();

    const renderToast = (archiveCount: number, localId: string, message: string) =>
      act(() => {
        root.render(
          <UndoToast
            toast={{ localId, archiveCount, message, canUndo: true }}
            onUndo={onUndo}
            onDismiss={onDismiss}
          />,
        );
      });

    renderToast(1, "op-1", 'Archived "Conversation 0"');
    renderToast(2, "op-2", "Archived 2 conversations");
    let countEl = container.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(countEl.textContent).toBe("2");
    expect(countEl.classList.contains("is-increment")).toBe(true);

    renderToast(3, "op-3", "Archived 3 conversations");
    countEl = container.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(countEl.textContent).toBe("3");
    expect(countEl.classList.contains("is-increment")).toBe(true);

    // Decrement 3 -> 2 must synchronously mount with is-decrement (never is-increment).
    renderToast(2, "op-2", "Archived 2 conversations");
    countEl = container.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(countEl.textContent).toBe("2");
    expect(countEl.classList.contains("is-decrement")).toBe(true);
    expect(countEl.classList.contains("is-increment")).toBe(false);

    // Walking 2 -> 1 -> 2 must reset direction on 1 so the next 1 -> 2 animates upward.
    renderToast(1, "op-1", 'Archived "Conversation 0"');
    renderToast(2, "op-4", "Archived 2 conversations");
    countEl = container.querySelector<HTMLElement>('[data-testid="toast-archive-count"]')!;
    expect(countEl.classList.contains("is-increment")).toBe(true);
    expect(countEl.classList.contains("is-decrement")).toBe(false);
  });

  it("ignores duplicate same-tick unarchive clicks in the Archived folder", async () => {
    const archivedThreads = makeThreads(2).map((t) => ({ ...t, is_archived: true }));
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={archivedThreads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(archivedThreads)}
          initialFolder="archived"
          api={api}
        />,
      );
    });

    const rowBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-0"] .mini-act[title="Move to Inbox (E)"]',
    )!;
    await act(async () => {
      rowBtn.click();
      rowBtn.click();
    });

    const unarchiveCalls = vi
      .mocked(api.enqueueOp)
      .mock.calls.filter(([req]) => req.kind === "unarchive" && req.thread_id === "t-0");
    expect(unarchiveCalls).toHaveLength(1);
  });

  it("glides the end-of-list footer in sync with sibling rows instead of snapping on archive", async () => {
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(3);
    const api = createMockApi();

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={makeFetchedMap(threads)}
          initialCategoryId="primary"
          hasOlderThreads={false}
          api={api}
        />,
      );
    });

    const footer = container.querySelector<HTMLElement>('[data-testid="thread-list-end"]')!;
    expect(footer).not.toBeNull();
    expect(footer.textContent).toContain("No older mail");

    await pressKey("e");

    // Immediately after commit (before rAF), footer carries the same +rowHeight FLIP offset as t-2.
    expect(footer.classList.contains("triage-shift")).toBe(true);
    expect(footer.style.transform).toBe(`translateY(${DEFAULT_ROW_HEIGHT}px)`);

    // After stepping to completion, footer settles cleanly with transform cleared.
    raf.stepAll(60, 16.6667);
    expect(footer.classList.contains("triage-shift")).toBe(false);
    expect(footer.style.transform).toBe("");
  });

  it("suppresses the Loading thread flash for fast local loads and shows it only after the grace window", async () => {
    vi.useFakeTimers();
    const threads = makeThreads(3);
    const fetchedMap = makeFetchedMap(threads);
    const resolvers = new Map<string, (value: FetchedThread) => void>();
    const api: InboxApiAdapter = {
      ...createMockApi(),
      getThread: vi.fn(
        (threadId: string) =>
          new Promise<FetchedThread>((resolve) => {
            resolvers.set(threadId, resolve);
          }),
      ),
    };

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="primary"
          api={api}
        />,
      );
    });

    // Resolve initial thread t-0.
    await act(async () => {
      resolvers.get("t-0")?.(fetchedMap["t-0"]);
      await Promise.resolve();
    });
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 0");

    // Archive t-0 -> advances to t-1; while t-1 is fetching within the 140ms grace window,
    // keep Conversation 0 anchored instead of flashing "Loading thread…".
    await pressKey("e");
    expect(container.querySelector('[data-thread-id="t-1"]')?.getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[data-testid="thread-loading-skeleton"]')).toBeNull();
    expect(container.textContent).not.toContain("Loading thread");
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 0");

    // Resolve t-1 quickly (40ms): transitions directly to Conversation 1 with no skeleton flash.
    await act(async () => {
      vi.advanceTimersByTime(40);
      resolvers.get("t-1")?.(fetchedMap["t-1"]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="thread-loading-skeleton"]')).toBeNull();
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 1");

    // Wait past the rapid-burst window so the next archive is a normal-cadence transition.
    await act(async () => {
      vi.advanceTimersByTime(200);
    });

    // Archive t-1 -> advances to t-2; if t-2 takes longer than 140ms, show the loading skeleton.
    await pressKey("e");
    expect(container.querySelector('[data-testid="thread-loading-skeleton"]')).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(container.querySelector('[data-testid="thread-loading-skeleton"]')).not.toBeNull();

    // Resolving t-2 clears the skeleton and shows Conversation 2.
    await act(async () => {
      resolvers.get("t-2")?.(fetchedMap["t-2"]);
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="thread-loading-skeleton"]')).toBeNull();
    expect(container.querySelector(".thread-subject-title")?.textContent).toBe("Conversation 2");
  });

  it("defers passive thread snapshot updates until an active archive collapse settles", async () => {
    vi.useFakeTimers();
    const raf = installControlledRaf();
    restoreGeometry = installVirtualRowGeometry(container);
    const threads = makeThreads(4);
    const fetchedMap = makeFetchedMap(threads);
    const api = createMockApi();

    const renderWith = (nextThreads: Thread[]) =>
      act(async () => {
        root.render(
          <SplitInboxView
            categories={DEFAULT_SPLIT_CATEGORIES}
            threads={nextThreads}
            accounts={ACCOUNTS}
            fetchedThreadsById={fetchedMap}
            initialCategoryId="primary"
            api={api}
          />,
        );
      });

    await renderWith(threads);
    await pressKey("e");

    // A passive refresh arriving mid-collapse appends an older thread at the bottom.
    const extra: Thread = {
      ...threads[3],
      id: "t-older",
      subject: "Older conversation",
      last_message_at: "2026-12-14T10:00:00Z",
      updated_at: "2026-12-14T10:00:00Z",
    };
    await renderWith([...threads.slice(1), extra]);
    expect(container.querySelector('[data-thread-id="t-older"]')).toBeNull();

    // Once the collapse settle window finishes, the queued snapshot applies in one pass.
    raf.stepAll(60, 16.6667);
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(container.querySelector('[data-thread-id="t-older"]')).not.toBeNull();
  });
});
