// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES } from "../index";

const thread: Thread = {
  id: "one", account_id: "a", provider_thread_id: "p", subject: "A message", snippet: "Hello",
  participants: [{ name: "Sender", email: "sender@example.com" }], category_id: "important",
  is_unread: true, is_starred: false, is_archived: false, is_trashed: false, snoozed_until: null,
  last_message_at: "2026-01-01T00:00:00Z", message_count: 1, label_ids: [], ai_confidence: null,
  ai_provider_id: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
};
let root: ReturnType<typeof createRoot>;
const render = () => act(() => root.render(<SplitInboxView categories={DEFAULT_SPLIT_CATEGORIES} threads={[thread]} api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }} />));
const key = (target: Element | Document, value: string, options: KeyboardEventInit = {}) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true, ...options }));
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => { fn(0); return 1; });
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); document.body.replaceChildren(); });

it("resizes with keyboard, resets, and restores saved widths and collapsed panes", () => {
  render();
  const divider = document.querySelector('[aria-label="Resize sidebar"]')!;
  key(divider, "ArrowRight");
  expect(divider.getAttribute("aria-valuenow")).toBe("234");
  act(() => divider.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(divider.getAttribute("aria-valuenow")).toBe("224");
  key(divider, "ArrowRight", { shiftKey: true });
  act(() => (document.querySelector('[aria-label="Hide thread list"]') as HTMLButtonElement).click());
  expect(document.querySelector("#inbox-list")?.hasAttribute("inert")).toBe(true);
  act(() => root.unmount());
  root = createRoot(document.getElementById("app")!);
  render();
  expect(document.querySelector('[aria-label="Resize sidebar"]')?.getAttribute("aria-valuenow")).toBe("264");
  expect(document.querySelector("#inbox-list")?.hasAttribute("inert")).toBe(true);
  act(() => (document.querySelector(".reader-layout-controls button") as HTMLButtonElement).click());
  expect(document.querySelector("#inbox-list")?.hasAttribute("inert")).toBe(false);
});

it("switches between list and reader at narrow widths without losing selection", () => {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 640 });
  render();
  expect(document.querySelector(".app-shell")?.getAttribute("data-sidebar")).toBe("rail");
  expect(document.querySelector(".reader-wrapper")?.hasAttribute("hidden")).toBe(true);
  key(document, "Enter");
  expect(document.querySelector("#inbox-list")?.hasAttribute("hidden")).toBe(true);
  expect(document.querySelector(".reader-wrapper")?.hasAttribute("hidden")).toBe(false);
  key(document, "Escape");
  expect(document.querySelector("#inbox-list")?.hasAttribute("hidden")).toBe(false);
  expect(document.querySelector('[data-thread-id="one"]')?.getAttribute("aria-selected")).toBe("true");
});

it("drags a divider and clamps it to the allowed width", () => {
  render();
  const divider = document.querySelector<HTMLElement>('[aria-label="Resize sidebar"]')!;
  divider.setPointerCapture = vi.fn();
  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => divider.dispatchEvent(event));
  };
  pointer("pointerdown", 224);
  pointer("pointermove", 1000);
  expect(divider.getAttribute("aria-valuenow")).toBe("320");
  pointer("pointerup", 1000);
});
