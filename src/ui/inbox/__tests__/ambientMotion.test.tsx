// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BROWSER_DEMO_THREADS } from "../../../demoFallback";
import { SplitCount, SplitTabIndicator } from "../SplitTabIndicator";
import { VirtualizedThreadList } from "../VirtualizedThreadList";

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it("animates count changes without replaying on initial render or unrelated updates", () => {
  const render = (count: number, activeId = "all") => act(() => root.render(
    <SplitTabIndicator activeId={activeId}><button role="tab" aria-selected="true"><SplitCount count={count} /></button></SplitTabIndicator>,
  ));
  render(1);
  expect(document.querySelector(".ambient-count-change")).toBeNull();
  render(2);
  const count = document.querySelector(".tab-cnt")!;
  expect(count.classList.contains("ambient-count-change")).toBe(true);
  act(() => count.dispatchEvent(new Event("animationend", { bubbles: true })));
  render(2, "other");
  expect(count.classList.contains("ambient-count-change")).toBe(false);
});

it("celebrates only a transition to genuine inbox zero", () => {
  const render = (hasThread: boolean, inboxEmpty: boolean, category = "All") => act(() => root.render(
    <VirtualizedThreadList threads={hasThread ? [BROWSER_DEMO_THREADS[0]] : []} inboxEmpty={inboxEmpty}
      categories={[]} accounts={[]} selectedThreadId={null} activeCategoryName={category}
      onSelectThread={vi.fn()} onArchiveThread={vi.fn()} onToggleStarThread={vi.fn()} />,
  ));
  render(false, true);
  expect(document.querySelector(".ambient-zero")).toBeNull();
  render(true, false);
  render(false, false);
  expect(document.querySelector(".empty-check")).toBeNull();
  render(true, false);
  render(false, true);
  expect(document.querySelector(".ambient-zero")).not.toBeNull();
});

it("removes zero counts from accessibility immediately and cancels a stale exit", () => {
  const render = (count: number) => act(() => root.render(<SplitCount count={count} />));
  render(2);
  render(0);
  expect(document.querySelector(".ambient-count-exit")?.getAttribute("aria-hidden")).toBe("true");
  render(2);
  expect(document.querySelector(".ambient-count-exit")).toBeNull();
  render(0);
  act(() => { document.querySelector(".ambient-count-exit")!.dispatchEvent(new Event("animationend", { bubbles: true })); });
  expect(document.querySelector(".tab-cnt")).toBeNull();
});
