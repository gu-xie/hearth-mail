// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../CommandPalette";
import { MailSearch } from "../MailSearch";
import { UndoToast } from "../UndoToast";
import { animateUndo } from "../triageMotion";
import { ComposeModal } from "../../compose/ComposeModal";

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

const first = { ...BROWSER_DEMO_THREADS[0], id: "first", category_id: "primary", needs_reply: false, subject: "Keep reading" };
const second = { ...first, id: "second", subject: "Next message" };
const api = { enqueueOp: vi.fn(), undoOp: vi.fn() };
function snapshot(threads: typeof first[]) {
  act(() => root.render(<SplitInboxView threads={threads} categories={DEFAULT_SPLIT_CATEGORIES}
    initialCategoryId="primary" api={api} />));
}

it("keeps the reader open after classification and follows the destination", () => {
  snapshot([first, second]);
  snapshot([{ ...first, category_id: "updates", sub_category_id: "receipts" }, second]);
  expect(document.querySelector(".thread-subject-title")?.textContent).toContain(first.subject);
  expect(document.querySelector('[data-thread-id="first"]')).toBeNull();
  const destination = document.querySelector<HTMLButtonElement>(".classification-move button")!;
  expect(destination.textContent).toContain("Updates");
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

it("keeps UndoToast message mounted during exit and pauses auto-hide on hover", () => {
  vi.useFakeTimers();
  const toast = { localId: "1", message: "Archived", canUndo: true };
  const dismiss = vi.fn();
  const render = (next: typeof toast | null) => act(() => {
    root.render(<UndoToast toast={next} onUndo={vi.fn()} onDismiss={dismiss} autoHideMs={2000} />);
  });
  render(toast);
  const el = document.querySelector<HTMLElement>(".triage-toast")!;
  vi.advanceTimersByTime(1000);
  act(() => { el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
  vi.advanceTimersByTime(5000);
  expect(dismiss).not.toHaveBeenCalled();
  act(() => { el.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })); });
  vi.advanceTimersByTime(1000);
  expect(dismiss).toHaveBeenCalledOnce();

  render(null);
  expect(el.classList.contains("visible")).toBe(false);
  expect(el.hasAttribute("inert")).toBe(true);
  expect(el.querySelector(".toast-message")?.textContent).toBe("Archived");
  act(() => { el.dispatchEvent(new Event("transitionend", { bubbles: true })); });
  expect(el.querySelector(".toast-message")?.textContent).toBe("");
});

it("restores focus and makes exiting MailSearch and ComposeModal inert immediately", () => {
  const opener = document.getElementById("opener")!;
  opener.focus();
  const close = vi.fn();
  const renderSearch = (open: boolean) => act(() => {
    root.render(
      <MailSearch
        open={open}
        accounts={[]}
        threads={[first]}
        incomplete={false}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={close}
      />,
    );
  });
  renderSearch(false);
  expect(document.querySelector(".mail-search")).toBeNull();
  renderSearch(true);
  expect(document.querySelector(".mail-search-backdrop.is-open")).not.toBeNull();
  renderSearch(false);
  expect(document.activeElement).toBe(opener);
  const exitingSearch = document.querySelector<HTMLElement>(".mail-search-backdrop.is-exiting")!;
  expect(exitingSearch.hasAttribute("inert")).toBe(true);
  act(() => { exitingSearch.dispatchEvent(new Event("animationend", { bubbles: true })); });
  expect(document.querySelector(".mail-search")).toBeNull();

  opener.focus();
  const renderCompose = (open: boolean) => act(() => {
    root.render(<ComposeModal isOpen={open} accounts={[]} onClose={close} />);
  });
  renderCompose(false);
  expect(document.querySelector(".compose-modal")).toBeNull();
  renderCompose(true);
  expect(document.querySelector(".hearth-compose-root.is-open")).not.toBeNull();
  renderCompose(false);
  expect(document.activeElement).toBe(opener);
  const exitingCompose = document.querySelector<HTMLElement>(".hearth-compose-root.is-exiting")!;
  expect(exitingCompose.hasAttribute("inert")).toBe(true);
  act(() => { exitingCompose.dispatchEvent(new Event("animationend", { bubbles: true })); });
  expect(document.querySelector(".compose-modal")).toBeNull();
});
