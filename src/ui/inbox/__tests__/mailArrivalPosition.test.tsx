// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Thread } from "../../../contracts";
import { VirtualizedThreadList } from "../VirtualizedThreadList";

function thread(id: string, minute = 0): Thread {
  return {
    id, account_id: "account", provider_thread_id: id, subject: id, snippet: "",
    participants: [], category_id: null, is_unread: true, is_starred: false,
    is_archived: false, is_trashed: false, snoozed_until: null,
    last_message_at: `2026-12-14T10:${String(minute).padStart(2, "0")}:00Z`,
    message_count: 1, label_ids: [], ai_confidence: null, ai_provider_id: null,
    created_at: "2026-12-14T10:00:00Z", updated_at: "2026-12-14T10:00:00Z",
  };
}

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it.each(["pointer", "keyboard"])("anchors arrivals during %s interaction and returns after reveal with reduced motion", (interaction) => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  const original = Array.from({ length: 30 }, (_, i) => thread(`old-${i}`));
  const render = (threads: Thread[], arrivals = new Set<string>()) => act(() => root.render(
    <VirtualizedThreadList threads={threads} arrivals={arrivals} categories={[]} accounts={[]}
      selectedThreadId="old-5" activeCategoryName="Inbox" onSelectThread={vi.fn()}
      onArchiveThread={vi.fn()} onToggleStarThread={vi.fn()} />,
  ));
  render(original);
  const list = document.querySelector<HTMLElement>('[role="listbox"]')!;
  act(() => { list.scrollTop = 380; list.dispatchEvent(new Event("scroll", { bubbles: true })); });
  act(() => {
    if (interaction === "pointer") document.querySelector('[data-thread-id="old-5"]')!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    else window.dispatchEvent(new KeyboardEvent("keydown", { key: "j" }));
  });
  render([thread("new-1", 1), thread("new-2", 2), ...original], new Set(["new-1", "new-2"]));
  expect(list.scrollTop).toBe(532);
  expect(document.querySelector('[role="status"]')?.textContent).toBe("2 new mails above");
  const show = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Show 2 new above")!;
  act(() => show.click());
  expect(list.scrollTop).toBe(0);
  const back = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Back to where I was")!;
  act(() => back.click());
  expect(list.scrollTop).toBe(532);
  expect(document.querySelector('[aria-selected="true"]')?.getAttribute("data-thread-id")).toBe("old-5");
});
