import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) =>
  readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

describe("UX visual cleanup regression guards", () => {
  it("scopes red UpdatePill label color strictly to .is-error and keeps AboutDialog header horizontal", () => {
    const updatesCss = read("src/ui/updates/updates.css");
    expect(updatesCss).toMatch(/\.hearth-update-pill\.is-error\s+\.hearth-update-pill-label\s*\{\s*color:\s*var\(--red\);/);
    // Ensure there is no un-scoped `.hearth-update-pill-label { color: var(--red); }`
    expect(updatesCss).not.toMatch(/(?:^|\n)\.hearth-update-pill-label\s*\{\s*color:\s*var\(--red\);/);
    expect(updatesCss).toMatch(/\.hearth-about-heading\s*\{[^}]*flex-direction:\s*row;/s);
  });

  it("never references undefined --danger or --accent-contrast tokens in thread or snooze stylesheets", () => {
    for (const file of [
      "src/ui/thread/thread.css",
      "src/ui/thread/threadSummary.css",
      "src/ui/inbox/snoozePicker.css",
    ]) {
      const css = read(file);
      expect(css, `${file} must not use undefined --danger`).not.toContain("var(--danger)");
      expect(css, `${file} must not use undefined --accent-contrast`).not.toContain("--accent-contrast");
    }
  });

  it("enforces semantic privacy-scope colors on ThreadSummaryCard badges", () => {
    const css = read("src/ui/thread/threadSummary.css");
    expect(css).toContain('.thread-summary-badge[data-privacy-scope="on_this_mac"]');
    expect(css).toContain('.thread-summary-badge[data-privacy-scope="on_your_network"]');
    expect(css).toContain('.thread-summary-badge[data-privacy-scope="external_host"]');
  });

  it("uses canonical .kbd class for inline ghost hints and never .hearth-kbd", () => {
    const rte = read("src/ui/compose/RichTextEditor.tsx");
    expect(rte).not.toContain("hearth-kbd");
    expect(rte).toContain('tabKbd.className = "kbd"');
    expect(rte).toContain('escKbd.className = "kbd"');
  });

  it("prevents horizontal thread-list scrollbar and snippet bleed-through on row hover actions", () => {
    const inboxCss = read("src/ui/inbox/inbox.css");
    const interactionsCss = read("src/ui/shared/interactions.css");
    expect(inboxCss).toMatch(/\.thread-list\s*\{[^}]*overflow-x:\s*hidden;/s);
    expect(inboxCss).toContain(".thread-row.dense");
    expect(interactionsCss).toContain("mask-image:");
    expect(interactionsCss).toContain("background: transparent;");
    expect(interactionsCss).toContain(":where(button, a, summary");
  });

  it("keeps onboarding backdrop and hero emblem glow cool-neutral with zero legacy amber tint", () => {
    const onboardingCss = read("src/ui/onboarding/onboarding.css");
    const heroGlow = onboardingCss.match(/\.hearth-hero-glow\s*\{[^}]*\}/s)?.[0] ?? "";
    const firstRunBody = onboardingCss.match(/\.hearth-first-run-body\s*\{[^}]*\}/s)?.[0] ?? "";
    expect(heroGlow).not.toContain("var(--amber)");
    expect(firstRunBody).not.toContain("var(--amber)");
  });

  it("uses canonical Settings heading and alert classes in SpacesSettings", () => {
    const spacesTsx = read("src/ui/settings/SpacesSettings.tsx");
    expect(spacesTsx).toContain("hearth-page-h1");
    expect(spacesTsx).toContain("hearth-page-sub");
    expect(spacesTsx).toContain("hearth-alert-banner red");
    expect(spacesTsx).not.toContain("hearth-banner-error");
    expect(spacesTsx).not.toContain("hearth-field-label");
  });

  it("keeps AttachmentPreviewLightbox above menus and prevents Flexbox negative-scroll zoom clipping", () => {
    const attachmentsCss = read("src/ui/thread/attachments.css");
    expect(attachmentsCss).toMatch(/\.attachment-lightbox-backdrop\s*\{[^}]*z-index:\s*200;/s);
    const stage = attachmentsCss.match(/\.attachment-lightbox-image-stage\s*\{[^}]*\}/s)?.[0] ?? "";
    expect(stage).not.toContain("align-items: center");
    expect(stage).not.toContain("justify-content: center");
    expect(attachmentsCss).toMatch(/\.attachment-lightbox-image\s*\{[^}]*margin:\s*auto;/s);
  });

  it("keeps onboarding accent ring shadows inset and isolates the wizard card against ghost border bleed", () => {
    const onboardingCss = read("src/ui/onboarding/onboarding.css");
    expect(onboardingCss).not.toContain(", 0 0 0 1px var(--accent-outline)");
    expect(onboardingCss).toMatch(/\.hearth-wizard-card\s*\{[^}]*isolation:\s*isolate;/s);
    expect(onboardingCss).toMatch(/\.hearth-wizard-card\s*\{[^}]*overflow:\s*hidden;/s);
  });
});
