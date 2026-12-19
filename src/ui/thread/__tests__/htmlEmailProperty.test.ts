// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { prepareEmailHtml } from "../htmlEmail";

/** Deterministic xorshift32 PRNG so failures reproduce with exact seed/case index. */
function makeRng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

const ADVERSARIAL_FRAGMENTS = [
  '<script>alert("xss")</script>',
  '<ScRiPt src="https://evil.example.com/x.js"></ScRiPt>',
  '<img src=x onerror="alert(1)">',
  '<img src="https://tracker.example.com/pixel.gif" style="display:block !important">',
  '<img srcset="https://tracker.example.com/a.png 1x, https://tracker.example.com/b.png 2x">',
  '<a href="javascript:alert(1)" target="_blank" ping="https://evil.example.com">click</a>',
  '<a href="j&#x09;a&#x0a;v&#x0d;ascript:alert(1)">obf</a>',
  '<a href="https://safe.example.com/path" onclick="steal()">link</a>',
  '<svg><image xlink:href="https://tracker.example.com/svg.png" onload="alert(1)"/></svg>',
  '<svg><a xlink:href="javascript:alert(1)"><text>svglink</text></a></svg>',
  '<table background="https://tracker.example.com/bg.png"><tr><td>cell</td></tr></table>',
  '<style>body{color:red}</style><style>p{content:"</style><script>alert(1)</script>"}</style>',
  '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  '<form action="https://phish.example.com"><input type="password"><button>Go</button></form>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example.com">',
  '<base href="https://evil.example.com/">',
  '<object data="https://evil.example.com/x.swf"></object>',
  '<img src="cid:logo@example.com">',
  '<img src="  \t cid:Inline%40Example.com ">',
  '<div onmouseover="alert(1)" data-evil="1">hover</div>',
  '<math><mi href="javascript:alert(1)">x</mi></math>',
] as const;

describe("prepareEmailHtml adversarial property suite (200 generated documents)", () => {
  it("guarantees zero script execution vectors, zero raw href navigation, and zero remote image leaks when blocked", () => {
    const rng = makeRng(0x20261218);

    for (let i = 0; i < 200; i += 1) {
      const fragmentCount = 3 + Math.floor(rng() * 7);
      const parts: string[] = [];
      for (let j = 0; j < fragmentCount; j += 1) {
        parts.push(pick(rng, ADVERSARIAL_FRAGMENTS));
      }
      const rawHtml = `<!doctype html><html><head><title>Case ${i}</title></head><body>${parts.join("\n")}</body></html>`;

      const blocked = prepareEmailHtml(rawHtml, { allowRemoteImages: false });

      // Parse the sanitized output document to verify DOM-level security invariants.
      const parsed = new DOMParser().parseFromString(blocked.document, "text/html");

      // 1. Strict CSP header must always be present with script-src 'none'.
      const csp = parsed
        .querySelector('meta[http-equiv="Content-Security-Policy"]')
        ?.getAttribute("content");
      expect(csp, `case ${i} missing CSP`).toContain("default-src 'none'");
      expect(csp, `case ${i} missing script-src 'none'`).toContain("script-src 'none'");
      expect(csp, `case ${i} leaked remote img-src when blocked`).toContain("img-src data:");
      expect(csp, `case ${i} leaked https img-src when blocked`).not.toContain("https:");

      // 2. Forbidden active elements must never survive.
      for (const forbidden of ["script", "iframe", "form", "object", "embed", "base", "input"]) {
        expect(
          parsed.querySelectorAll(forbidden).length,
          `case ${i} allowed <${forbidden}>`,
        ).toBe(0);
      }

      // 3. No element may carry an inline event handler (`on*`), raw `href`, or `xlink:href` navigation.
      for (const el of parsed.querySelectorAll("*")) {
        for (const attr of Array.from(el.attributes)) {
          const name = attr.name.toLowerCase();
          expect(
            name.startsWith("on"),
            `case ${i} leaked event handler ${name} on <${el.tagName}>`,
          ).toBe(false);
          if (name === "href" || name === "xlink:href") {
            const isLocalUse = el.tagName.toLowerCase() === "use" && attr.value.trim().startsWith("#");
            expect(isLocalUse, `case ${i} leaked raw ${name} on <${el.tagName}>`).toBe(true);
          }
          if (name === "src" || name === "srcset" || name === "background") {
            expect(
              /https?:/i.test(attr.value),
              `case ${i} leaked remote URL in ${name}=${attr.value}`,
            ).toBe(false);
          }
        }
      }
    }
  });
});
