import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CommandPalette } from "../CommandPalette";
import { ShortcutsHud } from "../ShortcutsHud";
import {
  buildCommandPaletteItems,
  type CommandPaletteItem,
} from "../commandPaletteModel";
import { DEFAULT_SPLIT_CATEGORIES } from "../inboxState";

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

  it("renders mailbox navigation commands and jump hints in CommandPalette (AC 12)", () => {
    const paletteItems = buildCommandPaletteItems({
      selectedThread: null,
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: [
        {
          id: "acct-1",
          provider: "gmail",
          email: "alex@example.com",
          display_name: "Alex Example",
          created_at: "2026-12-14T09:00:00Z",
          updated_at: "2026-12-14T09:00:00Z",
        },
      ],
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onOpenInbox: vi.fn(),
      onOpenArchived: vi.fn(),
      onOpenStarred: vi.fn(),
      onOpenAllMail: vi.fn(),
      onOpenSpamFolder: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });
    const html = renderToStaticMarkup(
      <CommandPalette open items={paletteItems} onClose={vi.fn()} />,
    );
    expect(html).toContain("Go to Inbox");
    expect(html).toContain("G I");
    expect(html).toContain("Go to Archived");
    expect(html).toContain("G A");
    expect(html).toContain("Go to Starred");
    expect(html).toContain("G S");
    expect(html).toContain("Go to All Mail");
    expect(html).toContain("Switch Folder: Spam");
  });
});

describe("ShortcutsHud navigation and mailbox jump listings (AC 12)", () => {
  it("lists G I, G A, G S jumps, existing navigation keys, and Ctrl-hold hint discovery", () => {
    const html = renderToStaticMarkup(<ShortcutsHud open onClose={vi.fn()} />);
    expect(html).toContain("Go to Inbox");
    expect(html).toContain("G I");
    expect(html).toContain("Go to Archived");
    expect(html).toContain("G A");
    expect(html).toContain("Go to Starred");
    expect(html).toContain("G S");
    expect(html).toContain("⌃`, ⌃1–⌃9");
    expect(html).toContain("1–4");
    expect(html).toContain("Needs Reply / Forums / Spam");
    expect(html).toContain(">5<");
    expect(html).toContain(">6<");
    expect(html).toContain(">9<");
    expect(html).toContain("←");
    expect(html).toContain("→");
    expect(html).toContain("Hold ⌃");
    expect(html).toContain("Reveal sidebar shortcut hints");
    expect(html).toContain("Select all in view");
    expect(html).toContain("⌘A");
    expect(html).not.toContain("G P");
  });
});
