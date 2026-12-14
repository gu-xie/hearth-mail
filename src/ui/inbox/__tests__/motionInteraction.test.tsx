// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../CommandPalette";
import { UndoToast } from "../UndoToast";
import { animateUndo } from "../triageMotion";

import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import { BROWSER_DEMO_THREADS } from "../../../demoFallback";

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<button id="opener">Commands</button><div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("restores focus and makes the exiting command palette inert immediately", () => {
  const opener = document.getElementById("opener")!;
  opener.focus();
  const close = vi.fn();
  const items = [{ id: "settings", label: "Settings", group: "App" as const, run: vi.fn() }];
  const render = (open: boolean) => act(() => {
    root.render(<CommandPalette open={open} items={items} onClose={close} />);
  });
  render(false);
  render(true);
  const input = document.querySelector("input")!;
  expect(document.activeElement).toBe(input);
  act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(close).toHaveBeenCalledOnce();
  render(false);
  expect(document.activeElement).toBe(opener);
  expect(document.querySelector(".is-exiting")?.hasAttribute("inert")).toBe(true);
  render(true);
  expect(document.activeElement).toBe(document.querySelector("input"));
});

it("keeps the original toast deadline through unrelated rerenders", () => {
  vi.useFakeTimers();
  const toast = { localId: "1", message: "Archived", canUndo: true };
  const dismiss = vi.fn();
  const render = () => act(() => {
    root.render(<UndoToast toast={toast} onUndo={vi.fn()} onDismiss={() => dismiss()} />);
  });
  render();
  vi.advanceTimersByTime(4000);
  render();
  vi.advanceTimersByTime(1000);
  expect(dismiss).toHaveBeenCalledOnce();
});

it("reverses only the matching archive from its current position", () => {
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => fn(0));
  document.body.insertAdjacentHTML("beforeend", `
    <div class="triage-ghost-clip" data-archive-id="a"><div></div></div>
    <div class="triage-ghost-clip" data-archive-id="b"><div style="transform:translateX(-8px);opacity:0.6"></div></div>
    <div class="thread-list"><div data-thread-id="b"></div></div>`);
  animateUndo("b");
  expect(document.querySelector("[data-archive-id=a]")).not.toBeNull();
  expect(document.querySelector("[data-archive-id=b]")).toBeNull();
  const row = document.querySelector<HTMLElement>(".triage-return")!;
  expect(row.style.getPropertyValue("--return-transform")).toBe("translateX(-8px)");
  expect(row.style.getPropertyValue("--return-opacity")).toBe("0.6");
});

const first = { ...BROWSER_DEMO_THREADS[0], id: "first", category_id: "important", subject: "Keep reading" };
const second = { ...first, id: "second", subject: "Next message" };
const api = { enqueueOp: vi.fn(), undoOp: vi.fn() };
function snapshot(threads: typeof first[]) {
  act(() => root.render(<SplitInboxView threads={threads} categories={DEFAULT_SPLIT_CATEGORIES}
    initialCategoryId="important" api={api} />));
}

it("keeps the reader open after classification and follows the destination", () => {
  snapshot([first, second]);
  snapshot([{ ...first, category_id: "receipts" }, second]);
  expect(document.querySelector(".thread-subject-title")?.textContent).toContain(first.subject);
  expect(document.querySelector('[data-thread-id="first"]')).toBeNull();
  const destination = document.querySelector<HTMLButtonElement>(".classification-move button")!;
  expect(destination.textContent).toContain("Receipts");
  act(() => destination.click());
  expect(document.querySelector(".classification-move")).toBeNull();
  expect(document.querySelector('[data-thread-id="first"]')?.getAttribute("aria-selected")).toBe("true");
});

it("applies only the latest arrival snapshot after keyboard movement settles", () => {
  vi.useFakeTimers();
  snapshot([first, second]);
  act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true })); });
  snapshot([{ ...first, id: "stale" }, first, second]);
  snapshot([{ ...first, id: "latest" }, first, second]);
  expect(document.querySelector('[data-thread-id="latest"]')).toBeNull();
  act(() => { vi.advanceTimersByTime(150); });
  expect(document.querySelector('[data-thread-id="latest"]')).not.toBeNull();
  expect(document.querySelector('[data-thread-id="stale"]')).toBeNull();
  expect(document.querySelector('[data-thread-id="second"]')?.getAttribute("aria-selected")).toBe("true");
});
