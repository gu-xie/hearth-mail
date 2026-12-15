// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SplitInboxView } from "../SplitInboxView";
import { MailSearch } from "../MailSearch";
import type { Thread } from "../../../contracts";

const thread = (i: number): Thread => ({ id: String(i), account_id: "a", provider_thread_id: String(i), subject: `Synthetic ${i}`, snippet: "", participants: [], is_unread: false, is_starred: false, is_archived: false, is_trashed: false, last_message_at: "2026-01-01T00:00:00Z", message_count: 1, label_ids: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
let root: ReturnType<typeof createRoot>;
afterEach(() => { act(() => root?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.replaceChildren(); });
it("pages local results and opens the 101st without losing the result list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  const selected = vi.fn();
  const search = vi.fn(async (query) => !query.before ? Array.from({ length: 100 }, (_, i) => thread(i)) : [thread(100)]);
  act(() => root.render(<MailSearch accounts={[]} threads={[]} search={search} incomplete selectedId={null} onSelect={selected} onClose={vi.fn()} />));
  await act(async () => { await vi.advanceTimersByTimeAsync(150); });
  expect(document.body.textContent).toContain("Sync is incomplete");
  const load = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Load more results")!;
  await act(async () => { load.click(); });
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ before: [thread(99).last_message_at, "99"], limit: 100 }));
  const result = Array.from(document.querySelectorAll("button")).find((button) => button.textContent?.includes("Synthetic 100"))!;
  act(() => result.click());
  expect(selected).toHaveBeenCalledWith(expect.objectContaining({ id: "100" }));
  expect(document.body.textContent).toContain("101 loaded results");
});

it("returns to the same search row and offset after a refresh in narrow reader mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 640);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 1; });
  vi.useFakeTimers();
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const search = vi.fn(async () => Array.from({ length: 60 }, (_, i) => thread(i)));
  const api = { enqueueOp: vi.fn(), undoOp: vi.fn() };
  const render = (rows: Thread[]) => act(() => root.render(
    <SplitInboxView threads={rows} categories={[]} searchThreads={search} api={api} />,
  ));
  render([thread(0)]);
  const open = document.querySelector<HTMLButtonElement>('button[aria-label="Search mail"]')!;
  act(() => open.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(160); });
  const results = document.querySelector<HTMLElement>(".mail-search-results")!;
  results.scrollTop = 731;
  const row = results.querySelectorAll("button")[32];
  act(() => row.click());
  expect(document.querySelector(".classification-move")).toBeNull();
  render([thread(99), thread(0)]);
  await act(async () => { await vi.advanceTimersByTimeAsync(160); });
  expect(search).toHaveBeenCalledTimes(1);
  act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.activeElement).toBe(row);
  expect(document.querySelector(".mail-search-results")?.scrollTop).toBe(731);
});

it("supports ArrowDown, ArrowUp, Enter, and Escape keyboard navigation in MailSearch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const search = vi.fn(async () => [thread(0), thread(1), thread(2)]);

  act(() => {
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={search}
        incomplete={false}
        selectedId={null}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  const input = document.querySelector<HTMLInputElement>(".mail-search-main-input")!;
  expect(document.querySelectorAll(".mail-search-row")[0]?.getAttribute("data-active")).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(document.querySelectorAll(".mail-search-row")[1]?.getAttribute("data-active")).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(document.querySelectorAll(".mail-search-row")[2]?.getAttribute("data-active")).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  expect(document.querySelectorAll(".mail-search-row")[1]?.getAttribute("data-active")).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledOnce();
});
