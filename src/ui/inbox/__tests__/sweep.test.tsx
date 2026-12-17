// @vitest-environment jsdom
import { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CommitSweepResult,
  SweepPlan,
  SweepRun,
  UndoSweepResult,
} from "../../../contracts";
import { buildCommandPaletteItems } from "../commandPaletteModel";
import { SweepModal } from "../SweepModal";
import { resolveInboxShortcut } from "../useInboxShortcuts";

const SAMPLE_PLAN: SweepPlan = {
  recipe: "weekly",
  generated_at: "2026-12-17T12:00:00.000Z",
  scanned_count: 5,
  total_candidate_count: 2,
  default_selected_count: 2,
  truncated: false,
  buckets: [
    {
      id: "stale_promotions",
      label: "Stale promotions",
      description: "Promotions older than 3 days.",
      default_selected: true,
      total_count: 2,
      threads: [
        {
          thread_id: "t-1",
          account_id: "acc-1",
          subject: "Weekend sale",
          snippet: "Save 20%",
          sender_label: "Shop Example",
          last_message_at: "2026-12-10T10:00:00.000Z",
          is_unread: true,
          category_id: "cat-promotions",
          bucket_id: "stale_promotions",
          reason: "Promotion · 7d old",
        },
        {
          thread_id: "t-2",
          account_id: "acc-1",
          subject: "New arrivals",
          snippet: "Look inside",
          sender_label: "Catalog Example",
          last_message_at: "2026-12-11T10:00:00.000Z",
          is_unread: false,
          category_id: "cat-promotions",
          bucket_id: "stale_promotions",
          reason: "Promotion · 6d old",
        },
      ],
    },
  ],
  protected_total: 2,
  protected_by_reason: [
    { reason: "starred", label: "Starred", count: 1 },
    { reason: "needs_reply", label: "Needs Reply", count: 1 },
  ],
};

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  document.body.replaceChildren();
});

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("Sweep shortcuts and command palette", () => {
  it("maps Shift+E to open_sweep while keeping E as archive", () => {
    const ctx = {
      enabled: true,
      paletteOpen: false,
      categories: [],
      accounts: [],
      hasSpaces: false,
    };
    const eEvt = new KeyboardEvent("keydown", { key: "e" });
    const shiftEEvt = new KeyboardEvent("keydown", { key: "E", shiftKey: true });

    expect(resolveInboxShortcut(eEvt, ctx)).toEqual({ type: "archive" });
    expect(resolveInboxShortcut(shiftEEvt, ctx)).toEqual({ type: "open_sweep" });
  });

  it("exposes Sweep Inbox and Sweep History in command palette when handlers are passed", () => {
    const onOpenSweep = vi.fn();
    const onOpenSweepHistory = vi.fn();
    const items = buildCommandPaletteItems({
      selectedThread: null,
      categories: [],
      accounts: [],
      canUndo: false,
      onArchive: vi.fn(),
      onOpenSweep,
      onOpenSweepHistory,
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });

    const sweepItem = items.find((i) => i.id === "sweep-inbox");
    const historyItem = items.find((i) => i.id === "sweep-history");
    expect(sweepItem?.label).toBe("Sweep Inbox…");
    expect(historyItem?.label).toBe("Sweep History…");
    sweepItem?.run();
    historyItem?.run();
    expect(onOpenSweep).toHaveBeenCalledTimes(1);
    expect(onOpenSweepHistory).toHaveBeenCalledTimes(1);
  });
});

describe("SweepModal", () => {
  it("renders buckets, lets user uncheck a thread, expands protected footer, and commits", async () => {
    const planSweep = vi.fn().mockResolvedValue(SAMPLE_PLAN);
    const commitResult: CommitSweepResult = {
      run: {
        id: "run-1",
        recipe: "weekly",
        scope_label: "All Inbox",
        mark_read: true,
        thread_count: 1,
        created_at: "2026-12-17T12:00:01.000Z",
        reverted_at: null,
      },
      archived_count: 1,
      marked_read_count: 1,
      skipped_count: 0,
      archived_thread_ids: ["t-1"],
    };
    const commitSweepRun = vi.fn().mockResolvedValue(commitResult);
    const onCommitted = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root?.render(
        <SweepModal
          open
          scope={{
            label: "All Inbox",
            accountId: null,
            spaceId: null,
            categoryId: null,
            subCategoryId: null,
            isNarrow: false,
          }}
          planSweep={planSweep}
          commitSweepRun={commitSweepRun}
          listSweepRuns={vi.fn().mockResolvedValue([])}
          undoSweepRun={vi.fn()}
          onCommitted={onCommitted}
          onUndoneFromHistory={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    expect(host.textContent).toContain("Stale promotions");
    expect(host.textContent).toContain("Archive 2 threads");
    expect(host.textContent).toContain("Protected: 2 threads skipped");

    // Expand bucket and uncheck the second thread.
    const bucketToggle = host.querySelector<HTMLButtonElement>(".sweep-bucket-toggle")!;
    act(() => bucketToggle.click());
    const threadCheckboxes = host.querySelectorAll<HTMLInputElement>(".sweep-thread-row input[type='checkbox']");
    expect(threadCheckboxes.length).toBe(2);
    act(() => threadCheckboxes[1].click());
    expect(host.textContent).toContain("Archive 1 thread");

    // Expand protected footer.
    const protectedBtn = host.querySelector<HTMLButtonElement>(".sweep-protected-toggle")!;
    act(() => protectedBtn.click());
    expect(host.textContent).toContain("1 starred");
    expect(host.textContent).toContain("1 needs reply");

    // Enable "Mark read too" and commit.
    const markRead = host.querySelector<HTMLInputElement>(".sweep-mark-read input[type='checkbox']")!;
    act(() => markRead.click());
    const commitBtn = host.querySelector<HTMLButtonElement>("[data-testid='sweep-commit-btn']")!;
    await act(async () => {
      commitBtn.click();
      await Promise.resolve();
    });

    expect(commitSweepRun).toHaveBeenCalledWith({
      recipe: "weekly",
      scope_label: "All Inbox",
      account_id: null,
      space_id: null,
      category_id: null,
      mark_read: true,
      items: [
        {
          thread_id: "t-1",
          account_id: "acc-1",
          bucket_id: "stale_promotions",
        },
      ],
    });
    expect(onCommitted).toHaveBeenCalledWith(commitResult);
  });

  it("loads and undoes a past run from the History tab", async () => {
    const run: SweepRun = {
      id: "run-9",
      recipe: "daily",
      scope_label: "Promotions",
      mark_read: false,
      thread_count: 14,
      created_at: new Date().toISOString(),
      reverted_at: null,
    };
    const undoResult: UndoSweepResult = {
      run: { ...run, reverted_at: new Date().toISOString() },
      restored_count: 14,
      skipped_count: 0,
      restored_thread_ids: ["t-1"],
    };
    const listSweepRuns = vi.fn().mockResolvedValue([run]);
    const undoSweepRun = vi.fn().mockResolvedValue(undoResult);
    const onUndoneFromHistory = vi.fn();

    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);

    act(() => {
      root?.render(
        <SweepModal
          open
          initialTab="history"
          scope={{
            label: "All Inbox",
            accountId: null,
            spaceId: null,
            categoryId: null,
            subCategoryId: null,
            isNarrow: false,
          }}
          planSweep={vi.fn()}
          commitSweepRun={vi.fn()}
          listSweepRuns={listSweepRuns}
          undoSweepRun={undoSweepRun}
          onCommitted={vi.fn()}
          onUndoneFromHistory={onUndoneFromHistory}
          onClose={vi.fn()}
        />,
      );
    });
    await flush();

    expect(host.textContent).toContain("Daily · Promotions");
    expect(host.textContent).toContain("14 threads");

    const undoBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find(
      (b) => b.textContent?.trim() === "Undo",
    )!;
    await act(async () => {
      undoBtn.click();
      await Promise.resolve();
    });

    expect(undoSweepRun).toHaveBeenCalledWith("run-9");
    expect(onUndoneFromHistory).toHaveBeenCalledWith(undoResult);
    expect(host.textContent).toContain("Undone");
  });
});
