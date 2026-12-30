// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, FetchedThread, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES, type InboxApiAdapter } from "../inboxState";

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
    snippet: `Preview snippet ${i} with enough text to extend under the hover action overlay`,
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

function createMockApi(fetchedMap: Record<string, FetchedThread>) {
  let seq = 1;
  const enqueueOp = vi.fn(async (req: Parameters<InboxApiAdapter["enqueueOp"]>[0]) => ({
    id: `op-${seq++}`,
    account_id: req.account_id,
    thread_id: req.thread_id,
    kind: req.kind,
    payload_json: req.payload_json,
    status: "pending" as const,
    attempts: 0,
    max_attempts: 5,
    available_at: "2026-12-30T10:00:00Z",
    last_error: null,
    created_at: "2026-12-30T10:00:00Z",
    updated_at: "2026-12-30T10:00:00Z",
  }));
  const undoOp = vi.fn(async (opId: string) => ({
    id: `undo-${opId}`,
    account_id: "acc-1",
    thread_id: "t-1",
    kind: "unarchive" as const,
    payload_json: null,
    status: "pending" as const,
    attempts: 0,
    max_attempts: 5,
    available_at: "2026-12-30T10:00:01Z",
    last_error: null,
    created_at: "2026-12-30T10:00:01Z",
    updated_at: "2026-12-30T10:00:01Z",
  }));
  const api: InboxApiAdapter = {
    enqueueOp,
    undoOp,
    getThread: vi.fn(async (id: string) => fetchedMap[id]),
  };
  return { api, enqueueOp, undoOp };
}

describe("Row hover action buttons (#376)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
      true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("stacks .row-actions-hover above mask-image-faded row lines and isolates .thread-row stacking", () => {
    const interactionsCss = readFileSync("src/ui/shared/interactions.css", "utf8");
    const inboxCss = readFileSync("src/ui/inbox/inbox.css", "utf8");

    // .row-actions-hover sits in .row-line-1 (earlier in DOM than .row-line-2/.row-line-3).
    // When hover applies mask-image to .row-line-2/.row-line-3, those lines create a stacking
    // context at z-index 0; .row-actions-hover must have a positive z-index so clicks hit it.
    const hoverRuleMatch = interactionsCss.match(
      /\.thread-row\.thread-row\s+\.row-actions-hover\s*\{([^}]*)\}/s,
    );
    expect(hoverRuleMatch).not.toBeNull();
    const zIndexMatch = hoverRuleMatch![1].match(/z-index:\s*(\d+)\s*;/);
    expect(zIndexMatch).not.toBeNull();
    expect(Number(zIndexMatch![1])).toBeGreaterThanOrEqual(2);

    // .thread-row isolates its stacking context so row-internal z-index never escapes to
    // compete with list-level overlays like .thread-selection-marker.
    expect(inboxCss).toMatch(/\.thread-row\s*\{[^}]*position:\s*relative;[^}]*isolation:\s*isolate;/s);
  });

  it.each(["comfortable", "compact"] as const)(
    "executes Star, Trash, and Archive hover clicks with observable results in 3-panel %s mode without changing selection",
    async (density) => {
      const threads = makeThreads(4);
      const fetchedMap = makeFetchedMap(threads);
      const { api, enqueueOp } = createMockApi(fetchedMap);

      await act(async () => {
        root.render(
          <SplitInboxView
            categories={DEFAULT_SPLIT_CATEGORIES}
            threads={threads}
            accounts={ACCOUNTS}
            fetchedThreadsById={fetchedMap}
            initialCategoryId="primary"
            density={density}
            paneLayout="three_pane"
            api={api}
          />,
        );
      });

      // Row 0 is initially selected; interact with unselected row 1 via its hover action bar.
      expect(container.querySelector(".thread-row.selected")?.getAttribute("data-thread-id")).toBe("t-0");

      // 1. Star / Unstar hover button
      const starBtn = () =>
        container.querySelector<HTMLButtonElement>(
          '[data-thread-id="t-1"] .row-actions-hover button[title="Star (S)"], [data-thread-id="t-1"] .row-actions-hover button[title="Unstar (S)"]',
        );
      expect(starBtn()).not.toBeNull();
      expect(starBtn()!.getAttribute("aria-pressed")).toBe("false");

      await act(async () => {
        starBtn()!.click();
      });

      expect(starBtn()!.getAttribute("aria-pressed")).toBe("true");
      expect(starBtn()!.classList.contains("active-star")).toBe(true);
      expect(container.querySelector('[data-thread-id="t-1"] .row-star-indicator')).not.toBeNull();
      expect(container.querySelector(".thread-row.selected")?.getAttribute("data-thread-id")).toBe("t-0");
      expect(enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: "t-1", kind: "star" }),
      );

      await act(async () => {
        starBtn()!.click();
      });
      expect(starBtn()!.getAttribute("aria-pressed")).toBe("false");
      expect(enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: "t-1", kind: "unstar" }),
      );

      // 2. Trash (Delete) hover button -> removes row, shows undo toast, Undo restores row
      const trashBtn = container.querySelector<HTMLButtonElement>(
        '[data-thread-id="t-1"] .row-actions-hover button[title="Trash (Delete / D)"]',
      );
      expect(trashBtn).not.toBeNull();

      await act(async () => {
        trashBtn!.click();
      });

      expect(container.querySelector('[data-thread-id="t-1"]')).toBeNull();
      expect(container.querySelector(".toast")?.textContent).toContain("Trashed");
      expect(enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: "t-1", kind: "trash" }),
      );

      const undoAfterTrash = container.querySelector<HTMLButtonElement>(".toast .btn-undo");
      expect(undoAfterTrash).not.toBeNull();
      await act(async () => {
        undoAfterTrash!.click();
      });
      expect(container.querySelector('[data-thread-id="t-1"]')).not.toBeNull();

      // 3. Archive hover button -> removes row, shows undo toast, enqueues archive op
      const archiveBtn = container.querySelector<HTMLButtonElement>(
        '[data-thread-id="t-1"] .row-actions-hover button[title="Archive (E)"]',
      );
      expect(archiveBtn).not.toBeNull();

      await act(async () => {
        archiveBtn!.click();
      });

      expect(container.querySelector('[data-thread-id="t-1"]')).toBeNull();
      expect(container.querySelector(".toast")?.textContent).toContain("Archived");
      expect(enqueueOp).toHaveBeenCalledWith(
        expect.objectContaining({ thread_id: "t-1", kind: "archive" }),
      );
    },
  );

  it("executes Archive, Snooze, Star, and Trash hover clicks in 2-panel mode", async () => {
    const threads = makeThreads(3);
    const fetchedMap = makeFetchedMap(threads);
    const { api, enqueueOp } = createMockApi(fetchedMap);

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          fetchedThreadsById={fetchedMap}
          initialCategoryId="primary"
          paneLayout="two_pane"
          api={api}
        />,
      );
    });

    // Snooze hover button opens snooze picker without opening reader
    const snoozeBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-1"] .row-actions-hover button[title="Snooze (B)"]',
    );
    expect(snoozeBtn).not.toBeNull();
    await act(async () => {
      snoozeBtn!.click();
    });
    expect(container.querySelector(".snooze-picker")).not.toBeNull();
    const closeSnooze = container.querySelector<HTMLButtonElement>(".snooze-picker-close");
    await act(async () => {
      closeSnooze!.click();
    });
    expect(container.querySelector(".snooze-picker")).toBeNull();

    // Star hover button
    const starBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-1"] .row-actions-hover button[title="Star (S)"]',
    );
    expect(starBtn).not.toBeNull();
    await act(async () => {
      starBtn!.click();
    });
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-1", kind: "star" }),
    );

    // Trash hover button
    const trashBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-1"] .row-actions-hover button[title="Trash (Delete / D)"]',
    );
    expect(trashBtn).not.toBeNull();
    await act(async () => {
      trashBtn!.click();
    });
    expect(container.querySelector('[data-thread-id="t-1"]')).toBeNull();
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-1", kind: "trash" }),
    );

    // Archive hover button on another row
    const archiveBtn = container.querySelector<HTMLButtonElement>(
      '[data-thread-id="t-2"] .row-actions-hover button[title="Archive (E)"]',
    );
    expect(archiveBtn).not.toBeNull();
    await act(async () => {
      archiveBtn!.click();
    });
    expect(container.querySelector('[data-thread-id="t-2"]')).toBeNull();
    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: "t-2", kind: "archive" }),
    );
  });
});
