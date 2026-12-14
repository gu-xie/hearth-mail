import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { App } from "../App";

describe("App root integration", () => {
  it("renders Obsidian Precision workspace with Origami Flame emblem and browser demo fallback", () => {
    const html = renderToStaticMarkup(<App />);

    expect(html).toContain('data-theme="dark"');
    expect(html).toContain("Hearth Mail");
    expect(html).toContain("hearth-emblem");
    expect(html).toContain("All Accounts");
    expect(html).toContain("Alex Morgan (Personal)");
    expect(html).toContain("Alex Morgan (Work)");
    expect(html).toContain("Settings");
    expect(html).not.toContain("What Left My Mac");
  });
});
