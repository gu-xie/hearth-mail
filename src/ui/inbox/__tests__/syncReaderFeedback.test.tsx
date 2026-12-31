// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SplitInboxView } from "../SplitInboxView";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_FETCHED, BROWSER_DEMO_THREADS } from "../../../demoFallback";

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => { act(() => root.unmount()); document.body.replaceChildren(); vi.unstubAllGlobals(); });

it("labels an unavailable body as a preview and retries in place", async () => {
  const thread = BROWSER_DEMO_THREADS[0];
  const getThread = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(BROWSER_DEMO_FETCHED[thread.id]);
  await act(async () => { root.render(<SplitInboxView threads={[thread]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} api={{ getThread, enqueueOp: vi.fn(), undoOp: vi.fn() }} />); });
  const row = document.querySelector<HTMLElement>(`[data-thread-id="${thread.id}"]`)!;
  await act(async () => { row.click(); });
  expect(document.body.textContent).toContain("Preview only");
  expect(getThread).toHaveBeenCalledTimes(1);
  const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "Retry")!;
  await act(async () => { retry.click(); });
  expect(getThread).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).not.toContain("Preview only");
});

it("does not show inbox sync-failure banners or claim Inbox Zero when startup data is incomplete", () => {
  act(() => root.render(<SplitInboxView threads={[]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} dataIncomplete syncFailures={{ [BROWSER_DEMO_ACCOUNTS[0].id]: true }} />));
  expect(document.body.textContent).not.toContain("Sync failed · showing cached mail");
  expect(document.body.textContent).toContain("Inbox data is incomplete");
  expect(document.body.textContent).not.toContain("Inbox Zero");
});

it("keeps transient sync failures completely silent when cached inbox is empty", () => {
  act(() => root.render(<SplitInboxView threads={[]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} syncFailures={{ [BROWSER_DEMO_ACCOUNTS[0].id]: { kind: "network", message: "offline" } }} />));
  expect(document.querySelector(".sync-feedback")).toBeNull();
  expect(document.body.textContent).not.toContain("Sync failed");
  expect(document.body.textContent).not.toContain("Inbox data is incomplete");
});

it("does not claim Inbox Zero during active sync, partial sync, or when older threads exist", () => {
  act(() => root.render(<SplitInboxView threads={[]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} isSyncing />));
  expect(document.querySelector('[data-testid="list-sync-footer"]')?.textContent).toBe("Syncing 1 account…");
  expect(document.querySelector(".sync-feedback")).toBeNull();
  expect(document.body.textContent).not.toContain("Inbox Zero");

  act(() => root.render(<SplitInboxView threads={[]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} syncIncomplete />));
  expect(document.body.textContent).toContain("Inbox data is incomplete");
  expect(document.body.textContent).not.toContain("Inbox Zero");

  act(() => root.render(<SplitInboxView threads={[]} categories={BROWSER_DEMO_CATEGORIES} accounts={BROWSER_DEMO_ACCOUNTS} hasOlderThreads />));
  expect(document.body.textContent).toContain("No loaded conversations");
  expect(document.body.textContent).not.toContain("Inbox Zero");
});

it("distinguishes loaded threads from total when older threads are available without banner or footer clutter", () => {
  act(() => root.render(
    <SplitInboxView
      threads={[BROWSER_DEMO_THREADS[0]]}
      categories={BROWSER_DEMO_CATEGORIES}
      accounts={BROWSER_DEMO_ACCOUNTS}
      initialCategoryId="all"
      hasOlderThreads
    />,
  ));
  const badge = document.querySelector(".list-title-group .badge");
  expect(badge?.textContent).toBe("1+");
  expect(badge?.getAttribute("aria-label")).toBe("1 loaded thread · more available");
  expect(badge?.getAttribute("title")).toBe("1 loaded thread · more available");
  expect(document.body.textContent).not.toContain("Counts show loaded mail");
  expect(document.querySelector(".sync-feedback")).toBeNull();
  expect(document.querySelector(".load-older-btn")).toBeNull();
});

it("handles early Undo before enqueue resolves and retries rejected undo from the persistent toast", async () => {
  vi.useFakeTimers();
  const thread = BROWSER_DEMO_THREADS[0];
  let resolveEnqueue!: (op: { id: string }) => void;
  const enqueueOp = vi.fn()
    .mockImplementationOnce(() => new Promise((resolve) => { resolveEnqueue = resolve; }))
    .mockResolvedValueOnce({ id: "op-2" });
  const undoOp = vi.fn()
    .mockResolvedValueOnce({ id: "undo-1" })
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ id: "undo-2" });

  await act(async () => {
    root.render(
      <SplitInboxView
        threads={[thread]}
        categories={BROWSER_DEMO_CATEGORIES}
        accounts={BROWSER_DEMO_ACCOUNTS}
        initialCategoryId="all"
        api={{ enqueueOp: enqueueOp as never, undoOp: undoOp as never }}
      />,
    );
  });

  // Early Undo before enqueue resolves
  await act(async () => { document.querySelector<HTMLButtonElement>(".mini-act[title='Archive (E)']")!.click(); });
  expect(document.querySelector(`[data-thread-id="${thread.id}"]`)).toBeNull();
  await act(async () => { document.querySelector<HTMLButtonElement>(".btn-undo")!.click(); });
  expect(undoOp).not.toHaveBeenCalled();
  expect(document.querySelector(`[data-thread-id="${thread.id}"]`)).not.toBeNull();

  await act(async () => { resolveEnqueue({ id: "op-1" }); });
  expect(undoOp).toHaveBeenCalledWith("op-1");

  // Rejected undo -> persistent Retry toast -> retry succeeds
  await act(async () => { document.querySelector<HTMLButtonElement>(".mini-act[title='Archive (E)']")!.click(); });
  await act(async () => { document.querySelector<HTMLButtonElement>(".btn-undo")!.click(); });
  expect(document.body.textContent).toContain("Undo failed. Try again.");
  expect(document.querySelector(".btn-undo")?.textContent).toContain("Retry");
  expect(document.querySelector(`[data-thread-id="${thread.id}"]`)).toBeNull();

  // Toast stays open past normal 5s auto-hide
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(document.querySelector(".toast.visible")).not.toBeNull();
  expect(document.querySelector(".btn-undo")?.textContent).toContain("Retry");

  await act(async () => { document.querySelector<HTMLButtonElement>(".btn-undo")!.click(); });
  expect(undoOp).toHaveBeenCalledWith("op-2");
  expect(document.querySelector(`[data-thread-id="${thread.id}"]`)).not.toBeNull();
  vi.useRealTimers();
});

it("hides idle sync-feedback chrome and puts last-synced status in the Sync button tooltip", () => {
  act(() => {
    root.render(
      <SplitInboxView
        threads={[BROWSER_DEMO_THREADS[0]]}
        categories={BROWSER_DEMO_CATEGORIES}
        accounts={BROWSER_DEMO_ACCOUNTS}
        lastSyncedAt="2026-12-14T10:42:00Z"
        initialCategoryId="all"
      />,
    );
  });
  expect(document.querySelector(".sync-feedback")).toBeNull();
  expect(document.body.textContent).not.toContain("Last synced");
  const syncBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Sync now"]')!;
  expect(syncBtn.getAttribute("title")).toContain("Last synced");
  expect(syncBtn.getAttribute("title")).toContain("Sync now (⌘R)");
});
