// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import { CommandPalette } from "../CommandPalette";
import type { CommandPaletteItem } from "../commandPaletteModel";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";
import {
  G_CHORD_TIMEOUT_MS,
  useInboxShortcuts,
  type UseInboxShortcutsOptions,
} from "../useInboxShortcuts";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<button id="trigger">Open</button><div id="root"></div>';
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("keeps composition keys in the input, skips disabled commands, and restores focus", () => {
  const first = vi.fn();
  const second = vi.fn();
  const close = vi.fn();
  const items: CommandPaletteItem[] = [
    { id: "first", label: "First", group: "App", run: first },
    { id: "disabled", label: "Disabled", group: "App", disabled: true, run: vi.fn() },
    { id: "second", label: "Second", group: "App", run: second },
  ];
  const root = createRoot(document.getElementById("root")!);
  const trigger = document.getElementById("trigger") as HTMLButtonElement;
  trigger.focus();
  act(() => root.render(<CommandPalette open items={items} onClose={close} />));
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  expect(document.activeElement).toBe(input);
  const key = (key: string, options: KeyboardEventInit = {}) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...options }));
  });
  key("Enter", { isComposing: true });
  key("ArrowDown", { isComposing: true });
  expect(first).not.toHaveBeenCalled();
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("First");
  key("ArrowDown");
  expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain("Second");
  key("Enter");
  expect(second).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
  act(() => root.unmount());
});

const TEST_ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

const TEST_THREAD: Thread = {
  account_id: "acc-1",
  id: "thr-1",
  provider_thread_id: "prov-1",
  subject: "Quarterly Review",
  snippet: "Notes attached",
  participants: [{ name: "Sam Example", email: "sam@example.com" }],
  category_id: "primary",
  is_unread: true,
  is_starred: false,
  is_archived: false,
  is_trashed: false,
  snoozed_until: null,
  last_message_at: "2026-12-14T10:00:00Z",
  message_count: 1,
  label_ids: [],
  ai_confidence: 0.9,
  ai_provider_id: "local",
  created_at: "2026-12-14T09:30:00Z",
  updated_at: "2026-12-14T10:00:00Z",
};

function ShortcutHarness(props: UseInboxShortcutsOptions) {
  useInboxShortcuts(props);
  return (
    <div>
      <input id="search-input" type="text" />
      <div id="modal-dialog" role="dialog" aria-modal="true" tabIndex={-1} />
    </div>
  );
}

function makeHookOptions(
  overrides: Partial<UseInboxShortcutsOptions> = {},
): UseInboxShortcutsOptions {
  return {
    enabled: true,
    paletteOpen: false,
    categories: DEFAULT_SPLIT_CATEGORIES,
    accounts: TEST_ACCOUNTS,
    selectedThread: TEST_THREAD,
    onMoveSelection: vi.fn(),
    onOpenThread: vi.fn(),
    onArchive: vi.fn(),
    onTrash: vi.fn(),
    onUndo: vi.fn(),
    onReply: vi.fn(),
    onReplyAll: vi.fn(),
    onCompose: vi.fn(),
    onToggleStar: vi.fn(),
    onToggleUnread: vi.fn(),
    onSwitchCategory: vi.fn(),
    onPrevCategory: vi.fn(),
    onNextCategory: vi.fn(),
    onSwitchAccount: vi.fn(),
    onTogglePalette: vi.fn(),
    onClosePalette: vi.fn(),
    onOpenSettings: vi.fn(),
    onToggleTheme: vi.fn(),
    onGoInbox: vi.fn(),
    onGoArchived: vi.fn(),
    onGoStarred: vi.fn(),
    onEscape: vi.fn(),
    ...overrides,
  };
}

function pressKey(
  target: EventTarget,
  key: string,
  init: KeyboardEventInit = {},
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("useInboxShortcuts G-chord behavior (AC 10 & AC 11)", () => {
  it("dispatches G I, G A, G S, swallows G T, cancels on unmapped key, and preserves standalone A/S/I", () => {
    const opts = makeHookOptions();
    const root = createRoot(document.getElementById("root")!);
    act(() => root.render(<ShortcutHarness {...opts} />));

    // G I -> Go to Inbox
    expect(pressKey(document, "g").defaultPrevented).toBe(true);
    expect(pressKey(document, "i").defaultPrevented).toBe(true);
    expect(opts.onGoInbox).toHaveBeenCalledTimes(1);

    // G A -> Go to Archived (MUST NOT trigger Reply All)
    expect(pressKey(document, "g").defaultPrevented).toBe(true);
    expect(pressKey(document, "a").defaultPrevented).toBe(true);
    expect(opts.onGoArchived).toHaveBeenCalledTimes(1);
    expect(opts.onReplyAll).not.toHaveBeenCalled();

    // G S -> Go to Starred (MUST NOT trigger Star)
    expect(pressKey(document, "g").defaultPrevented).toBe(true);
    expect(pressKey(document, "s").defaultPrevented).toBe(true);
    expect(opts.onGoStarred).toHaveBeenCalledTimes(1);
    expect(opts.onToggleStar).not.toHaveBeenCalled();

    // G T -> Reserved for Trash: prevented and no-op
    expect(pressKey(document, "g").defaultPrevented).toBe(true);
    expect(pressKey(document, "t").defaultPrevented).toBe(true);
    expect(opts.onTrash).not.toHaveBeenCalled();
    expect(opts.onGoInbox).toHaveBeenCalledTimes(1);
    expect(opts.onGoArchived).toHaveBeenCalledTimes(1);
    expect(opts.onGoStarred).toHaveBeenCalledTimes(1);

    // Unmapped key after G cancels G and runs normally
    pressKey(document, "g");
    pressKey(document, "j");
    expect(opts.onMoveSelection).toHaveBeenCalledWith(1);
    // Pending G is gone, so subsequent `a` fires Reply All
    pressKey(document, "a");
    expect(opts.onReplyAll).toHaveBeenCalledTimes(1);
    expect(opts.onGoArchived).toHaveBeenCalledTimes(1);

    // Standalone S fires Star, standalone I does nothing
    pressKey(document, "s");
    expect(opts.onToggleStar).toHaveBeenCalledTimes(1);
    expect(opts.onGoStarred).toHaveBeenCalledTimes(1);
    pressKey(document, "i");
    expect(opts.onGoInbox).toHaveBeenCalledTimes(1);

    // Digits, Ctrl+digits, and Left/Right arrows still work (AC 11)
    pressKey(document, "1");
    expect(opts.onSwitchCategory).toHaveBeenCalledWith("primary");
    pressKey(document, "1", { ctrlKey: true });
    expect(opts.onSwitchAccount).toHaveBeenCalledWith("acc-1");
    pressKey(document, "ArrowLeft");
    expect(opts.onPrevCategory).toHaveBeenCalledTimes(1);
    pressKey(document, "ArrowRight");
    expect(opts.onNextCategory).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("fires G-chord jumps even when selectedThread is null (empty folder)", () => {
    const opts = makeHookOptions({ selectedThread: null });
    const root = createRoot(document.getElementById("root")!);
    act(() => root.render(<ShortcutHarness {...opts} />));

    pressKey(document, "g");
    pressKey(document, "i");
    pressKey(document, "g");
    pressKey(document, "a");
    pressKey(document, "g");
    pressKey(document, "s");

    expect(opts.onGoInbox).toHaveBeenCalledTimes(1);
    expect(opts.onGoArchived).toHaveBeenCalledTimes(1);
    expect(opts.onGoStarred).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it("clears pending G on timeout, Escape, window blur, disable, and palette open", () => {
    vi.useFakeTimers();
    const opts = makeHookOptions();
    const root = createRoot(document.getElementById("root")!);
    act(() => root.render(<ShortcutHarness {...opts} />));

    // Timeout clears pending G
    pressKey(document, "g");
    act(() => {
      vi.advanceTimersByTime(G_CHORD_TIMEOUT_MS + 50);
    });
    pressKey(document, "a");
    expect(opts.onGoArchived).not.toHaveBeenCalled();
    expect(opts.onReplyAll).toHaveBeenCalledTimes(1);

    // Escape clears pending G
    pressKey(document, "g");
    pressKey(document, "Escape");
    pressKey(document, "s");
    expect(opts.onGoStarred).not.toHaveBeenCalled();
    expect(opts.onToggleStar).toHaveBeenCalledTimes(1);

    // Window blur clears pending G
    pressKey(document, "g");
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    pressKey(document, "a");
    expect(opts.onGoArchived).not.toHaveBeenCalled();
    expect(opts.onReplyAll).toHaveBeenCalledTimes(2);

    // Disabling shortcuts clears pending G
    pressKey(document, "g");
    act(() => root.render(<ShortcutHarness {...opts} enabled={false} />));
    act(() => root.render(<ShortcutHarness {...opts} enabled={true} />));
    pressKey(document, "s");
    expect(opts.onGoStarred).not.toHaveBeenCalled();
    expect(opts.onToggleStar).toHaveBeenCalledTimes(2);

    // Opening palette clears pending G
    pressKey(document, "g");
    act(() => root.render(<ShortcutHarness {...opts} paletteOpen={true} />));
    pressKey(document, "i");
    expect(opts.onGoInbox).not.toHaveBeenCalled();
    act(() => root.render(<ShortcutHarness {...opts} paletteOpen={false} />));
    pressKey(document, "a");
    expect(opts.onGoArchived).not.toHaveBeenCalled();
    expect(opts.onReplyAll).toHaveBeenCalledTimes(3);

    act(() => root.unmount());
  });

  it("never triggers G-chords inside text fields or modal dialogs", () => {
    const opts = makeHookOptions();
    const root = createRoot(document.getElementById("root")!);
    act(() => root.render(<ShortcutHarness {...opts} />));

    const input = document.getElementById("search-input") as HTMLInputElement;
    input.focus();
    expect(pressKey(input, "g").defaultPrevented).toBe(false);
    expect(pressKey(input, "i").defaultPrevented).toBe(false);
    expect(opts.onGoInbox).not.toHaveBeenCalled();

    const dialog = document.getElementById("modal-dialog") as HTMLDivElement;
    dialog.focus();
    expect(pressKey(dialog, "g").defaultPrevented).toBe(false);
    expect(pressKey(dialog, "a").defaultPrevented).toBe(false);
    expect(opts.onGoArchived).not.toHaveBeenCalled();
    expect(opts.onReplyAll).not.toHaveBeenCalled();

    act(() => root.unmount());
  });
});
