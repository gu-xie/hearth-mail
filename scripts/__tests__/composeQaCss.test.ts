import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const inboxCss = readFileSync(new URL("../../src/ui/inbox/inbox.css", import.meta.url), "utf8");
const composeCss = readFileSync(new URL("../../src/ui/compose/compose.css", import.meta.url), "utf8");
const editorCss = readFileSync(new URL("../../src/ui/compose/editor.css", import.meta.url), "utf8");
const tokensCss = readFileSync(new URL("../../src/ui/shared/tokens.css", import.meta.url), "utf8");

describe("Compose v1 QA follow-up CSS checks (Deltas 1, 2, 3 / AC 35)", () => {
  it("Delta 1: positions send-delay toast bottom-center with 36px height, elevated shadow, tabular numerals, and 180ms/120ms motion while keeping sent-notice top-center", () => {
    expect(tokensCss).toContain("--shadow-lg:");
    expect(inboxCss).toMatch(
      /\.toast\.sent-notice\s*\{[^}]*top:\s*calc\(var\(--space-12\) \+ var\(--space-2\)\);[^}]*bottom:\s*auto;/s,
    );
    expect(inboxCss).toMatch(
      /\.toast\.send-delay-toast\s*\{[^}]*top:\s*auto;[^}]*bottom:\s*var\(--space-6\);[^}]*height:\s*36px;[^}]*padding:\s*0 var\(--space-3\) 0 var\(--space-4\);[^}]*border-radius:\s*var\(--radius-md\);[^}]*background:\s*var\(--bg-elevated\);[^}]*var\(--shadow-lg\)/s,
    );
    expect(inboxCss).toContain("font-variant-numeric: tabular-nums;");
    expect(inboxCss).toMatch(
      /\.toast\.send-delay-toast\.visible\s*\{[^}]*animation:\s*sendDelayToastIn var\(--dur-enter\)/s,
    );
    expect(inboxCss).toMatch(/@keyframes sendDelayToastIn\s*\{[^}]*translateY\(8px\)/s);
    expect(inboxCss).toMatch(/\.toast\.send-delay-toast\.is-exiting\s*\{[^}]*var\(--dur-exit\)/s);
  });

  it("Delta 2: gives Send button full radius on all corners when Send-later chevron is absent", () => {
    expect(composeCss).toMatch(
      /\.send-split-group \.btn-send-explicit\s*\{[^}]*border-radius:\s*var\(--radius-sm\);/s,
    );
  });

  it("Delta 3 (AC 35): disables looping animations for ghost-loading pulse, streaming spark, caret blink, and send-delay toast under prefers-reduced-motion", () => {
    const composeReduced = composeCss.slice(
      composeCss.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(composeReduced).toContain(".ghost-editor-loading");
    expect(composeReduced).toContain(".diff-bar-spark.is-streaming");
    expect(composeReduced).toContain(".diff-streaming-caret");
    expect(composeReduced).toContain("animation: none");
    expect(composeReduced).toMatch(/\.diff-bar-spark\.is-streaming\s*\{\s*opacity:\s*0\.8;\s*\}/);
    expect(composeReduced).toMatch(/\.diff-streaming-caret\s*\{\s*opacity:\s*1;\s*\}/);

    const editorReduced = editorCss.slice(
      editorCss.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(editorReduced).toContain(".ghost-editor-loading");
    expect(editorReduced).toContain(".diff-bar-spark.is-streaming");
    expect(editorReduced).toContain(".diff-streaming-caret");
    expect(editorReduced).toContain("animation: none !important");
    expect(editorReduced).toMatch(/\.diff-bar-spark\.is-streaming\s*\{\s*opacity:\s*0\.8;\s*\}/);
    expect(editorReduced).toMatch(/\.diff-streaming-caret\s*\{\s*opacity:\s*1;\s*\}/);

    const inboxReduced = inboxCss.slice(
      inboxCss.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(inboxReduced).toContain(".toast.send-delay-toast");
    expect(inboxReduced).toContain("animation: none");
  });
});
