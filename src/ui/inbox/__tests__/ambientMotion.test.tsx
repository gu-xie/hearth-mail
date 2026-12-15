// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BROWSER_DEMO_THREADS } from "../../../demoFallback";
import { VirtualizedThreadList } from "../VirtualizedThreadList";

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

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
