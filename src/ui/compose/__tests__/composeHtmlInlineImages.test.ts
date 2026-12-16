// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  MAX_ATTACHMENT_COUNT,
  MAX_ENCODED_MESSAGE_BYTES,
  SIZE_DISPLAY_THRESHOLD_BYTES,
  SIZE_WARNING_THRESHOLD_BYTES,
  estimateEncodedMessageBytes,
  estimateEncodedPartBytes,
  extractPastedHtmlImages,
  extractQuotedForwardFromHtml,
  hasRichFormatting,
  htmlToPlainText,
  isValidContentId,
  prepareOutgoingBody,
  rewriteCidImagesToDraftHtml,
  sanitizeContentId,
  sanitizeDraftHtml,
  sanitizeForwardHtml,
  sanitizeOutgoingHtml,
} from "../composeHtml";

// 1x1 transparent PNG in base64
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_SVG_B64 = btoa('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

describe("composeHtml inline images & sanitizers (AC 42, 43, 47, 87–93)", () => {
  it("validates Content-IDs strictly", () => {
    expect(sanitizeContentId("cid:img-123@hearth.local")).toBe("img-123@hearth.local");
    expect(sanitizeContentId("<img-123@hearth.local>")).toBe("img-123@hearth.local");
    expect(isValidContentId("img_abc.1@example.com")).toBe(true);

    const invalid = [
      "",
      "   ",
      "bad cid@example.com",
      "bad/cid@example.com",
      "bad:cid@example.com",
      'bad"cid@example.com',
      "bad'cid@example.com",
      "bad<script>@example.com",
      "cid:foo?bar=1",
      "cid:foo#hash",
      "a".repeat(256),
    ];
    for (const candidate of invalid) {
      expect(isValidContentId(candidate), `expected invalid: ${candidate}`).toBe(false);
    }
  });

  it("AC 47: sanitizeDraftHtml keeps controlled hearth metadata and strips src / data: / remote URLs", () => {
    const dirtyDraft =
      '<p>See chart: ' +
      `<img src="data:image/png;base64,${TINY_PNG_B64}" ` +
      'data-hearth-attachment-id="att-1" ' +
      'data-hearth-cid="img-1@hearth.local" ' +
      'data-hearth-filename="p95-latency.png" ' +
      'alt="p95 latency" width="400" height="225" ' +
      'data-hearth-natural-width="1200" data-hearth-natural-height="675" ' +
      'data-hearth-size-preset="medium" ' +
      'class="evil" style="width:999px" onclick="alert(1)" data-evil="nope">' +
      '<img src="https://tracker.example.com/pixel.gif" alt="tracker">' +
      `<img src="data:image/png;base64,${TINY_PNG_B64}" alt="raw-data">` +
      "</p>";

    const clean = sanitizeDraftHtml(dirtyDraft);
    expect(clean).not.toMatch(/\bsrc=/i);
    expect(clean).not.toContain("data:image/");
    expect(clean).not.toContain("tracker.example.com");
    expect(clean).not.toContain("raw-data");
    expect(clean).not.toMatch(/onclick|style=|class=|data-evil/i);

    const doc = new DOMParser().parseFromString(clean, "text/html");
    const imgs = doc.body.querySelectorAll("img");
    expect(imgs).toHaveLength(1);
    const img = imgs[0];
    expect(img.getAttribute("src")).toBeNull();
    expect(img.getAttribute("data-hearth-attachment-id")).toBe("att-1");
    expect(img.getAttribute("data-hearth-cid")).toBe("img-1@hearth.local");
    expect(img.getAttribute("data-hearth-filename")).toBe("p95-latency.png");
    expect(img.getAttribute("alt")).toBe("p95 latency");
    expect(img.getAttribute("width")).toBe("400");
    expect(img.getAttribute("height")).toBe("225");
    expect(img.getAttribute("data-hearth-natural-width")).toBe("1200");
    expect(img.getAttribute("data-hearth-natural-height")).toBe("675");
    expect(img.getAttribute("data-hearth-size-preset")).toBe("medium");
  });

  it("AC 89–92: sanitizeOutgoingHtml emits clean cid: img with alt/width/height and strips non-cid images and data-* attrs", () => {
    const editorHtml =
      "<p>Hello " +
      '<img data-hearth-attachment-id="att-1" data-hearth-cid="img-1@hearth.local" ' +
      'data-hearth-filename="chart.png" alt="Quarterly chart" width="400" height="225" ' +
      'data-hearth-natural-width="800" data-hearth-natural-height="450" data-hearth-size-preset="medium">' +
      '<img src="https://remote.example.com/pic.png" alt="remote">' +
      `<img src="data:image/png;base64,${TINY_PNG_B64}" alt="data">` +
      '<img src="blob:https://app.example.com/123" alt="blob">' +
      '<img src="file:///etc/passwd" alt="file">' +
      '<img data-hearth-cid="bad cid/evil" alt="badcid">' +
      '<img data-hearth-attachment-id="att-no-cid" alt="nocid">' +
      "</p>";

    const clean = sanitizeOutgoingHtml(editorHtml);
    expect(clean).toBe(
      '<p>Hello <img src="cid:img-1@hearth.local" alt="Quarterly chart" width="400" height="225"></p>',
    );
    expect(clean).not.toMatch(/data-hearth|remote\.example|data:image|blob:|file:/i);
  });

  it("AC 87–89: extractPastedHtmlImages extracts data: images, routes SVG to unsupported, blocks remote URLs with 0 network requests", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const pastedHtml =
      '<div style="font-family: Arial"><p>Intro <strong>bold</strong></p>' +
      `<p><img src="data:image/png;base64,${TINY_PNG_B64}" alt="Chart 1" width="300" height="150"></p>` +
      `<p><img src="data:image/svg+xml;base64,${TINY_SVG_B64}" alt="Vector logo"></p>` +
      '<p><picture><source srcset="https://cdn.example.com/a.webp"><img src="https://cdn.example.com/photo.jpg" alt="Web photo"></picture></p>' +
      '<p><img src="//cdn.example.com/proto-rel.png" alt="Rel"></p>' +
      "</div>";

    const result = extractPastedHtmlImages(pastedHtml);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.hadRemoteImages).toBe(true);
    expect(result.embeddedImages).toHaveLength(1);
    expect(result.embeddedImages[0]).toMatchObject({
      token: "hearth-paste-img-0",
      mimeType: "image/png",
      alt: "Chart 1",
      width: 300,
      height: 150,
    });
    expect(result.embeddedImages[0].bytes.byteLength).toBeGreaterThan(0);

    expect(result.unsupportedImages).toHaveLength(1);
    expect(result.unsupportedImages[0]).toMatchObject({
      filename: "Vector-logo.svg",
      mimeType: "image/svg+xml",
    });
    expect(result.unsupportedImages[0].bytes.byteLength).toBeGreaterThan(0);

    // Zero data: bytes and zero remote URLs remain in sanitizedHtmlWithTokens
    expect(result.sanitizedHtmlWithTokens).not.toContain("data:image/");
    expect(result.sanitizedHtmlWithTokens).not.toContain("cdn.example.com");
    expect(result.sanitizedHtmlWithTokens).toContain("<strong>bold</strong>");
    expect(result.sanitizedHtmlWithTokens).toContain(
      'data-hearth-attachment-id="hearth-paste-img-0"',
    );
    expect(result.sanitizedHtmlWithTokens).not.toMatch(/\bsrc=/i);
  });

  it("AC 92: hasRichFormatting, htmlToPlainText, and prepareOutgoingBody handle inline-image-only and mixed messages", () => {
    const imgOnlyDraft =
      '<p><img data-hearth-attachment-id="att-1" data-hearth-cid="img-1@hearth.local" alt="p95 latency" width="400" height="200"></p>';
    expect(hasRichFormatting(imgOnlyDraft)).toBe(true);
    expect(htmlToPlainText(imgOnlyDraft)).toBe("[image: p95 latency]");

    const outgoing = prepareOutgoingBody({ editorHtml: imgOnlyDraft });
    expect(outgoing.bodyText).toBe("[image: p95 latency]");
    expect(outgoing.bodyHtml).toBe(
      '<p><img src="cid:img-1@hearth.local" alt="p95 latency" width="400" height="200"></p>',
    );

    // Empty alt falls back to [image]
    const emptyAltHtml = '<p>See: <img src="cid:img-2@hearth.local" alt=""></p>';
    expect(hasRichFormatting(emptyAltHtml)).toBe(true);
    expect(htmlToPlainText(emptyAltHtml)).toBe("See: [image]");

    // Draft image without cid yet still converts to [image: alt] in htmlToPlainText and counts as rich
    const loadingDraft = '<p><img data-hearth-attachment-id="att-loading" alt="Screenshot"></p>';
    expect(hasRichFormatting(loadingDraft)).toBe(true);
    expect(htmlToPlainText(loadingDraft)).toBe("[image: Screenshot]");
  });

  it("AC 93: sanitizeForwardHtml maps cid: images in draft and outgoing modes and strips remote/unresolved images", () => {
    const rawForward =
      '<div><p>Original chart:</p>' +
      '<table><tr><td><img src="cid:orig-1@sender.example" alt="Sales" width="320" height="180"></td></tr></table>' +
      '<p><img src="cid:orig-failed@sender.example" alt="Missing"></p>' +
      '<p><img src="https://tracker.example.com/open.gif" alt="Pixel"></p>' +
      "</div>";

    const cidMap = {
      "orig-1@sender.example": {
        attachmentId: "att-fwd-1",
        contentId: "img-new-1@hearth.local",
        filename: "sales.png",
      },
    };

    const draftFwd = sanitizeForwardHtml(rawForward, { mode: "draft", cidMap });
    expect(draftFwd).not.toMatch(/\bsrc=/i);
    expect(draftFwd).not.toContain("tracker.example.com");
    expect(draftFwd).toContain('data-hearth-attachment-id="att-fwd-1"');
    expect(draftFwd).toContain('data-hearth-cid="img-new-1@hearth.local"');
    expect(draftFwd).toContain('data-hearth-orig-cid="orig-1@sender.example"');
    // Unresolved cid keeps data-hearth-orig-cid so preview renders loading/Retry placeholder
    expect(draftFwd).toContain('data-hearth-orig-cid="orig-failed@sender.example"');

    // Outgoing mode rewrites resolved images to new cid: and strips unresolved/failed ones
    const outgoingFwd = sanitizeForwardHtml(draftFwd, { mode: "outgoing" });
    expect(outgoingFwd).toContain(
      '<img src="cid:img-new-1@hearth.local" alt="Sales" width="320" height="180">',
    );
    expect(outgoingFwd).not.toContain("orig-failed");
    expect(outgoingFwd).not.toContain("data-hearth-");
  });

  it("AC 48 & 54: rewriteCidImagesToDraftHtml & extractQuotedForwardFromHtml round-trip undo send cleanly", () => {
    const outgoing = prepareOutgoingBody({
      editorHtml:
        '<p>FYI <img data-hearth-attachment-id="att-note" data-hearth-cid="note-1@hearth.local" alt="Note chart" width="400" height="225"></p>',
      quotedForward: {
        headerText:
          "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Metrics",
        bodyHtml:
          '<p>Forwarded <img data-hearth-attachment-id="att-fwd" data-hearth-cid="fwd-1@hearth.local" data-hearth-orig-cid="orig@example.com" alt="Fwd chart" width="300" height="150"></p>',
      },
    });

    expect(outgoing.bodyHtml).toContain('src="cid:note-1@hearth.local"');
    expect(outgoing.bodyHtml).toContain('src="cid:fwd-1@hearth.local"');
    expect(outgoing.bodyText).toContain("[image: Note chart]");
    expect(outgoing.bodyText).toContain("[image: Fwd chart]");

    const extracted = extractQuotedForwardFromHtml(outgoing.bodyHtml);
    expect(extracted).not.toBeNull();
    expect(extracted?.noteHtml).toContain('src="cid:note-1@hearth.local"');
    expect(extracted?.quotedForward.bodyHtml).toContain('src="cid:fwd-1@hearth.local"');

    const restoredNoteDraft = rewriteCidImagesToDraftHtml(extracted!.noteHtml!, [
      {
        id: "att-note",
        contentId: "note-1@hearth.local",
        filename: "note-chart.png",
        naturalWidth: 1200,
        naturalHeight: 675,
        sizePreset: "medium",
      },
    ]);

    expect(restoredNoteDraft).not.toMatch(/\bsrc=/i);
    expect(restoredNoteDraft).toContain('data-hearth-attachment-id="att-note"');
    expect(restoredNoteDraft).toContain('data-hearth-cid="note-1@hearth.local"');
    expect(restoredNoteDraft).toContain('data-hearth-filename="note-chart.png"');
    expect(restoredNoteDraft).toContain('width="400"');
    expect(restoredNoteDraft).toContain('height="225"');
    expect(restoredNoteDraft).toContain('data-hearth-natural-width="1200"');
    expect(restoredNoteDraft).toContain('data-hearth-size-preset="medium"');
  });

  it("AC 42–44: estimateEncodedPartBytes & estimateEncodedMessageBytes match Rust mime_builder formula exactly", () => {
    expect(MAX_ENCODED_MESSAGE_BYTES).toBe(25 * 1024 * 1024);
    expect(SIZE_DISPLAY_THRESHOLD_BYTES).toBe(15 * 1024 * 1024);
    expect(SIZE_WARNING_THRESHOLD_BYTES).toBe(20 * 1024 * 1024);
    expect(MAX_ATTACHMENT_COUNT).toBe(50);

    // 0-byte file: 0 + 0 + 320
    expect(estimateEncodedPartBytes(0)).toBe(320);

    // 300-byte file: b64 = 400, crlf = ceil(400/76)*2 = 6*2 = 12, + 320 = 732
    expect(estimateEncodedPartBytes(300)).toBe(732);

    // 1000-byte file: ceil(1000/3)*4 = 334*4 = 1336; ceil(1336/76)*2 = 18*2 = 36; + 320 = 1692
    expect(estimateEncodedPartBytes(1000)).toBe(1692);

    // Total message with UTF-8 emoji (4 bytes)
    const total = estimateEncodedMessageBytes({
      bodyText: "Hi 🚀", // 3 + 4 = 7 UTF-8 bytes
      bodyHtml: "<p>Hi 🚀</p>", // 10 + 4 = 14 UTF-8 bytes
      partRawBytes: [300, 1000],
    });
    expect(total).toBe(1024 + 7 + 14 + 732 + 1692);

    // Pre-computed partEncodedBytes
    const withPrecomputed = estimateEncodedMessageBytes({
      bodyText: "abc",
      partEncodedBytes: [20_000_000, 7_000_000],
    });
    expect(withPrecomputed).toBe(1024 + 3 + 27_000_000);
    expect(withPrecomputed).toBeGreaterThan(MAX_ENCODED_MESSAGE_BYTES);
  });
});
