import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandPalette } from "../CommandPalette";
import type { CommandPaletteItem } from "../commandPaletteModel";

const items: CommandPaletteItem[] = [
  { id: "disabled", label: "Unavailable", group: "App", disabled: true, run: vi.fn() },
  { id: "settings", label: "Settings", group: "App", run: vi.fn() },
];

describe("CommandPalette accessibility", () => {
  it("exposes the enabled active option through the search combobox", () => {
    const html = renderToStaticMarkup(<CommandPalette open items={items} onClose={vi.fn()} />);
    expect(html).toContain('role="combobox"');
    expect(html).toMatch(/aria-activedescendant="([^"]+-1)"/);
    expect(html).toMatch(/role="option" tabindex="-1" aria-selected="false" aria-disabled="true"/);
    expect(html).toMatch(/role="option" tabindex="-1" aria-selected="true"/);
  });

  it("does not mount a closed palette", () => {
    expect(renderToStaticMarkup(<CommandPalette open={false} items={items} onClose={vi.fn()} />)).toBe("");
  });
});
