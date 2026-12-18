// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import { DEFAULT_SPLIT_CATEGORIES } from "../index";

const thread: Thread = {
  id: "one", account_id: "a", provider_thread_id: "p", subject: "A message", snippet: "Hello",
  participants: [{ name: "Sender", email: "sender@example.com" }], category_id: "needs-reply",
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
  expect(document.querySelector(".reader-layout-controls")).toBeNull();
  act(() => (document.querySelector(".reader-toolbar .toolbar-leading button") as HTMLButtonElement).click());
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

it("drags a divider smoothly via CSS vars without spamming localStorage and commits on pointerup", () => {
  render();
  const shell = document.querySelector<HTMLElement>(".app-shell")!;
  const divider = document.querySelector<HTMLElement>('[aria-label="Resize sidebar"]')!;
  divider.setPointerCapture = vi.fn();
  const setItemSpy = vi.spyOn(window.localStorage, "setItem");
  setItemSpy.mockClear();

  const pointer = (type: string, x: number) => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x });
    Object.defineProperty(event, "pointerId", { value: 1 });
    act(() => divider.dispatchEvent(event));
  };
  pointer("pointerdown", 224);
  expect(shell.dataset.resizing).toBe("true");
  pointer("pointermove", 260);
  pointer("pointermove", 300);
  pointer("pointermove", 1000);
  expect(divider.getAttribute("aria-valuenow")).toBe("320");
  expect(shell.style.getPropertyValue("--sidebar-width")).toBe("320px");
  // Zero React/localStorage persistence writes during drag frames
  expect(setItemSpy).not.toHaveBeenCalled();

  pointer("pointerup", 1000);
  expect(shell.dataset.resizing).toBeUndefined();
  expect(setItemSpy).toHaveBeenCalledTimes(1);
});

it("toggles sidebar cleanly between expanded and rail via button and Cmd+Alt+S", () => {
  render();
  const shell = document.querySelector(".app-shell")!;
  const toggle = () => document.querySelector<HTMLButtonElement>('button[aria-controls="inbox-sidebar"]')!;

  expect(shell.getAttribute("data-sidebar")).toBe("expanded");
  expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");

  act(() => toggle().click());
  expect(shell.getAttribute("data-sidebar")).toBe("rail");
  expect(toggle().getAttribute("aria-label")).toBe("Expand sidebar");
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
  expect(document.querySelector('.list-title-group select[aria-label="Account"]')).toBeNull();

  act(() => toggle().click());
  expect(shell.getAttribute("data-sidebar")).toBe("expanded");
  expect(toggle().getAttribute("aria-label")).toBe("Collapse sidebar");
  expect(toggle().getAttribute("aria-expanded")).toBe("true");

  key(document, "s", { metaKey: true, altKey: true });
  expect(shell.getAttribute("data-sidebar")).toBe("rail");

  key(document, "s", { metaKey: true, altKey: true });
  expect(shell.getAttribute("data-sidebar")).toBe("expanded");
});

it("normalizes legacy hidden sidebar layout to rail and expands on toggle", () => {
  window.localStorage.setItem("hearth-pane-layout:main", JSON.stringify({ sidebar: "hidden" }));
  render();
  const shell = document.querySelector(".app-shell")!;
  const toggle = document.querySelector<HTMLButtonElement>('button[aria-controls="inbox-sidebar"]')!;

  expect(shell.getAttribute("data-sidebar")).toBe("rail");
  expect(document.querySelector('.list-title-group select[aria-label="Account"]')).toBeNull();
  act(() => toggle.click());
  expect(shell.getAttribute("data-sidebar")).toBe("expanded");
});

it("renders sidebar inbox categories always expanded without a disclosure chevron and switches active list title", () => {
  render();
  expect(document.querySelector('button[aria-label="Toggle inbox categories"]')).toBeNull();
  expect(document.querySelector("#inbox-category-list")).not.toBeNull();
  expect(document.querySelector(".list-title")?.textContent).toBe("Needs Reply");

  // Clicking Inbox selects All Inbox
  const inboxBtn = document.querySelector<HTMLButtonElement>(".nav-inbox-btn")!;
  act(() => inboxBtn.click());
  expect(document.querySelector(".list-title")?.textContent).toBe("Inbox");
  expect(inboxBtn.getAttribute("aria-current")).toBe("page");

  // Pick Updates via click, then return via keyboard 0
  const updatesBtn = [...document.querySelectorAll<HTMLButtonElement>(".nav-category-item")]
    .find((btn) => btn.textContent?.includes("Updates"))!;
  act(() => updatesBtn.click());
  expect(document.querySelector(".list-title")?.textContent).toBe("Updates");
  expect(updatesBtn.getAttribute("aria-current")).toBe("page");

  key(document, "0");
  expect(document.querySelector(".list-title")?.textContent).toBe("Inbox");
});

it("keeps collapsed rail width wide enough for macOS traffic lights and hides the emblem behind them", () => {
  const responsiveLayoutCss = readFileSync("src/ui/inbox/responsiveLayout.css", "utf8");
  expect(responsiveLayoutCss).toContain("--rail-width: max(52px, calc(var(--titlebar-inset) - 4px))");
  expect(responsiveLayoutCss).toContain(
    ':root:not([data-platform="windows"]):not([data-fullscreen="true"]) .app-shell[data-sidebar="rail"] .titlebar .brand-tag',
  );
});
