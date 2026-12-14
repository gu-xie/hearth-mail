// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CommandPalette } from "../CommandPalette";
import type { CommandPaletteItem } from "../commandPaletteModel";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<button id="trigger">Open</button><div id="root"></div>';
});
afterEach(() => { document.body.replaceChildren(); vi.unstubAllGlobals(); });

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
