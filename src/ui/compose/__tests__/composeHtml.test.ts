// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  ALLOWED_OUTGOING_TAGS,
  extractQuotedForwardFromHtml,
  hasRichFormatting,
  htmlToPlainText,
  isSafeLinkUrl,
  plainTextToEditorHtml,
  prepareOutgoingBody,
  sanitizeForwardHtml,
  sanitizeOutgoingHtml,
  sanitizePastedHtml,
  validateLinkUrl,
} from "../composeHtml";
import {
  buildForwardedHtmlPayload,
  extractForwardedHtml,
  formatForwardedHeader,
} from "../helpers";
import type { Message } from "../../../contracts/types";

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    thread_id: "thread-1",
    account_id: "acct-1",
    provider_message_id: "prov-1",
    from_addr: { name: "Alex Example", email: "alex@example.com" },
    to_addrs: [{ name: "Sam Example", email: "sam@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Quarterly update",
    snippet: "See attached notes",
    body_text: "See attached notes",
    body_html: null,
    sent_at: "2026-01-15T10:00:00Z",
    is_unread: false,
    is_draft: false,
    has_attachments: false,
    label_ids: [],
    created_at: "2026-01-15T10:00:00Z",
    ...overrides,
  };
}

describe("validateLinkUrl / isSafeLinkUrl", () => {
  it("accepts http:, https:, and mailto: URLs", () => {
    expect(validateLinkUrl("https://example.com")).toEqual({
      valid: true,
      url: "https://example.com",
    });
    expect(validateLinkUrl("  HTTP://example.com/docs?q=1#top  ")).toEqual({
      valid: true,
      url: "http://example.com/docs?q=1#top",
    });
    expect(validateLinkUrl("mailto:alex@example.com")).toEqual({
      valid: true,
      url: "mailto:alex@example.com",
    });
    expect(validateLinkUrl("MAILTO:alex@example.com?subject=Hello")).toEqual({
      valid: true,
      url: "mailto:alex@example.com?subject=Hello",
    });
    expect(isSafeLinkUrl("https://example.com/page")).toBe(true);
  });

  it("rejects javascript:, data:, vbscript:, file:, ftp:, relative, and malformed URLs", () => {
    const unsafe = [
      "",
      "   ",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "ftp://example.com/file.txt",
      "//example.com/protocol-relative",
      "/relative/path",
      "example.com",
      "https://",
      "mailto:",
      "mailto:   ",
      "https://example.com/\nnewline",
    ];
    for (const candidate of unsafe) {
      expect(validateLinkUrl(candidate).valid, `expected unsafe: ${JSON.stringify(candidate)}`).toBe(false);
      expect(isSafeLinkUrl(candidate)).toBe(false);
    }
  });
});

describe("sanitizeOutgoingHtml", () => {
  it("preserves only allowlisted tags and adds rel=noopener noreferrer to safe links", () => {
    const input =
      '<p><strong>Bold</strong> <b>B</b> <em>Italic</em> <i>I</i> <u>Under</u> <s>Strike</s> <code>inline_code()</code><br>' +
      '<a href="https://example.com/docs" target="_blank" title="Docs">Docs</a> ' +
      '<a href="http://example.com">HTTP</a> ' +
      '<a href="mailto:alex@example.com">Mail</a></p>' +
      '<pre class="lang-ts"><code>const x = 1;\nreturn x;</code></pre>' +
      "<ul><li>Item</li></ul><ol><li>One</li></ol><blockquote><p>Quote</p></blockquote><div>Wrap</div>";

    const clean = sanitizeOutgoingHtml(input);
    const doc = new DOMParser().parseFromString(clean, "text/html");
    const allowed = new Set<string>(ALLOWED_OUTGOING_TAGS);

    for (const el of Array.from(doc.body.querySelectorAll("*"))) {
      const tag = el.tagName.toLowerCase();
      expect(allowed.has(tag), `unexpected tag <${tag}>`).toBe(true);
      if (tag === "a") {
        expect(Array.from(el.attributes).map((a) => a.name).sort()).toEqual(["href", "rel"]);
        expect(el.getAttribute("rel")).toBe("noopener noreferrer");
      } else {
        expect(el.attributes.length, `unexpected attrs on <${tag}>`).toBe(0);
      }
    }

    const links = Array.from(doc.body.querySelectorAll("a"));
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      "https://example.com/docs",
      "http://example.com",
      "mailto:alex@example.com",
    ]);
  });

  it("strips script, style, img, event handlers, javascript: hrefs, class, and inline styles", () => {
    const malicious =
      '<style>body { color: red; }</style>' +
      '<script>window.__xss = true;</script>' +
      '<p class="lead" style="color: red; font-size: 30px" onclick="alert(1)" data-test="1">' +
      'Hello <img src="https://tracker.example.com/pixel.gif" onerror="alert(2)">' +
      '<a href="javascript:alert(3)" onclick="evil()">bad link</a> ' +
      '<a href="data:text/html,<script>alert(4)</script>">data link</a> ' +
      '<a href="https://example.com" class="btn" style="font-weight:bold">good link</a>' +
      "</p>" +
      '<iframe src="https://evil.example.com"></iframe>';

    const clean = sanitizeOutgoingHtml(malicious);

    expect(clean).not.toMatch(/<script/i);
    expect(clean).not.toContain("__xss");
    expect(clean).not.toMatch(/<style/i);
    expect(clean).not.toContain("color: red");
    expect(clean).not.toMatch(/<img/i);
    expect(clean).not.toMatch(/<iframe/i);
    expect(clean).not.toMatch(/onclick/i);
    expect(clean).not.toMatch(/onerror/i);
    expect(clean).not.toMatch(/javascript:/i);
    expect(clean).not.toMatch(/data:/i);
    expect(clean).not.toMatch(/\bstyle=/i);
    expect(clean).not.toMatch(/\bclass=/i);
    expect(clean).not.toMatch(/\bdata-test=/i);

    // Unsafe links are unwrapped keeping their text; safe link kept with rel.
    expect(clean).toContain("bad link");
    expect(clean).toContain("data link");
    expect(clean).toContain('<a href="https://example.com" rel="noopener noreferrer">good link</a>');
  });

  it("strips href and rel attributes from non-anchor tags", () => {
    const clean = sanitizeOutgoingHtml('<p href="https://example.com" rel="me">Text</p>');
    expect(clean).toBe("<p>Text</p>");
  });

  it("drops image-only tracking links and svg payloads cleanly", () => {
    const html =
      '<p>Hi <a href="https://tracker.example.com/click"><img src="https://tracker.example.com/p.gif"></a>' +
      '<svg onload="alert(1)"><script>alert(2)</script></svg>there</p>';
    const clean = sanitizeOutgoingHtml(html);
    expect(clean).toBe("<p>Hi there</p>");
    expect(hasRichFormatting(html)).toBe(false);
  });
});

describe("sanitizePastedHtml", () => {
  it("keeps supported formatting and drops fonts, sizes, colors, classes, styles, images, scripts", () => {
    const pasted =
      '<div class="wrapper" style="font-family: Comic Sans MS; font-size: 24px; color: purple">' +
      '<b style="font-weight: normal" id="docs-internal-guid-1">' +
      '<p style="margin: 12px"><font face="Arial" size="5" color="#ff0000">Plain</font> ' +
      '<span style="font-weight: 700; color: green">Bold</span> ' +
      '<span style="font-style: italic; font-size: 18px">Italic</span> ' +
      '<span style="text-decoration: underline">Under</span> ' +
      '<span style="text-decoration: line-through">Strike</span> ' +
      '<del>Deleted</del> ' +
      '<a href="https://example.com" style="color: blue">Link</a> ' +
      '<img src="https://example.com/pic.png" alt="pic">' +
      "<script>alert(1)</script></p>" +
      '<ul class="list"><li>One</li><li>Two</li></ul>' +
      "<blockquote><p>Quoted</p></blockquote>" +
      "</b></div>";

    const clean = sanitizePastedHtml(pasted);

    expect(clean).not.toMatch(/font-family|font-size|color:|Comic Sans|<font|<img|<script|class=|style=/i);
    expect(clean).toContain("Plain");
    expect(clean).toContain("<strong>Bold</strong>");
    expect(clean).toContain("<em>Italic</em>");
    expect(clean).toContain("<u>Under</u>");
    expect(clean).toContain("<s>Strike</s>");
    expect(clean).toContain("<s>Deleted</s>");
    expect(clean).toContain('<a href="https://example.com" rel="noopener noreferrer">Link</a>');
    expect(clean).toContain("<ul><li>One</li><li>Two</li></ul>");
    expect(clean).toContain("<blockquote><p>Quoted</p></blockquote>");
    // Google Docs normal-weight <b> wrapper must not turn Plain into bold.
    expect(clean).not.toMatch(/<(strong|b)>Plain/);
  });

  it("flattens multi-cell data tables into readable paragraphs while preserving formatting", () => {
    const tableHtml =
      "<table>" +
      "<thead><tr><th>Name</th><th>Role</th></tr></thead>" +
      "<tbody>" +
      '<tr><td>Alice</td><td><b>Engineer</b></td></tr>' +
      '<tr><td>Bob</td><td><a href="https://example.com/bob">Profile</a></td></tr>' +
      "</tbody></table>";

    const clean = sanitizePastedHtml(tableHtml);
    expect(clean).not.toMatch(/<table|<tr|<td|<th/i);
    expect(clean).toContain("<strong>Name</strong> | <strong>Role</strong>");
    expect(clean).toContain("Alice | <strong>Engineer</strong>");
    expect(clean).toContain('Bob | <a href="https://example.com/bob" rel="noopener noreferrer">Profile</a>');
    expect(htmlToPlainText(clean)).toBe(
      "Name | Role\n\nAlice | Engineer\n\nBob | Profile <https://example.com/bob>",
    );
  });

  it("flattens single-cell layout tables without injecting pipe separators", () => {
    const layoutHtml =
      '<table><tr><td><p>Paragraph one</p><p>Paragraph two</p></td></tr></table>';
    const clean = sanitizePastedHtml(layoutHtml);
    expect(clean).not.toMatch(/<table|\|/);
    expect(clean).toBe("<p>Paragraph one</p><p>Paragraph two</p>");
  });
});

describe("sanitizeForwardHtml & forward helpers", () => {
  it("sanitizes forwarded HTML email while keeping safe structure", () => {
    const rawEmail =
      '<html><head><style>.x{color:red}</style></head><body>' +
      '<div class="mail" style="font-size:14px">' +
      '<p>Hello <b>team</b>,</p>' +
      '<img src="https://tracker.example.com/open.gif">' +
      '<script>alert("xss")</script>' +
      '<p>See <a href="https://example.com/report" onclick="steal()">the report</a> ' +
      'or <a href="javascript:void(0)">ignore</a>.</p>' +
      "</div></body></html>";

    const clean = sanitizeForwardHtml(rawEmail);
    expect(clean).not.toMatch(/<script|<style|<img|onclick|javascript:|class=|style=/i);
    expect(clean).toContain("<strong>team</strong>");
    expect(clean).toContain('<a href="https://example.com/report" rel="noopener noreferrer">the report</a>');
    expect(clean).toContain("ignore");
  });

  it("returns null for plain-text originals and sanitized payload for HTML originals", () => {
    const plainMsg = makeMessage({ body_html: null, body_text: "Plain original" });
    expect(extractForwardedHtml(plainMsg)).toBeNull();
    expect(buildForwardedHtmlPayload(plainMsg)).toBeNull();

    const htmlMsg = makeMessage({
      body_html: '<p>See <b>update</b> at <a href="https://example.com">portal</a><script>bad()</script></p>',
    });
    const payload = buildForwardedHtmlPayload(htmlMsg);
    expect(payload).not.toBeNull();
    expect(payload?.headerText).toBe(formatForwardedHeader(htmlMsg));
    expect(payload?.headerText).toContain("---------- Forwarded message ----------");
    expect(payload?.bodyHtml).toContain("<strong>update</strong>");
    expect(payload?.bodyHtml).not.toMatch(/<script/i);
  });
});

describe("htmlToPlainText", () => {
  it("converts bulleted, numbered, and nested lists with 2-space indentation", () => {
    const html =
      "<p>Action items:</p>" +
      "<ul>" +
      "<li><p>Top bullet</p>" +
      "<ul>" +
      "<li><p>Nested bullet A</p></li>" +
      "<li><p>Nested bullet B</p>" +
      "<ol>" +
      "<li><p>Deep step one</p></li>" +
      "<li><p>Deep step two</p></li>" +
      "</ol>" +
      "</li>" +
      "</ul>" +
      "</li>" +
      "<li><p>Second bullet</p></li>" +
      "</ul>" +
      "<ol>" +
      "<li><p>First numbered</p></li>" +
      "<li><p>Second numbered</p></li>" +
      "</ol>";

    expect(htmlToPlainText(html)).toBe(
      [
        "Action items:",
        "",
        "- Top bullet",
        "  - Nested bullet A",
        "  - Nested bullet B",
        "    1. Deep step one",
        "    2. Deep step two",
        "- Second bullet",
        "",
        "1. First numbered",
        "2. Second numbered",
      ].join("\n"),
    );
  });

  it("formats links as text <url> when text differs and plain url when text matches url", () => {
    const html =
      '<p>Read <a href="https://example.com/guide">the guide</a>, ' +
      'visit <a href="https://example.com">https://example.com</a>, ' +
      'or <a href="https://example.com/docs/">https://example.com/docs</a>, ' +
      'or email <a href="mailto:alex@example.com">Alex</a> ' +
      '(<a href="mailto:alex@example.com">mailto:alex@example.com</a>).</p>';

    expect(htmlToPlainText(html)).toBe(
      "Read the guide <https://example.com/guide>, visit https://example.com, " +
        "or https://example.com/docs, or email Alex <mailto:alex@example.com> (mailto:alex@example.com).",
    );
  });

  it("renders blockquotes with > prefix per line including multi-line and nested quotes", () => {
    const html =
      "<p>Reply:</p>" +
      "<blockquote>" +
      "<p>First line<br>Second line</p>" +
      "<p>Second paragraph</p>" +
      "<blockquote><p>Nested quote</p></blockquote>" +
      "</blockquote>" +
      "<p>Thanks</p>";

    expect(htmlToPlainText(html)).toBe(
      [
        "Reply:",
        "",
        "> First line",
        "> Second line",
        ">",
        "> Second paragraph",
        ">",
        "> > Nested quote",
        "",
        "Thanks",
      ].join("\n"),
    );
  });

  it("renders inline marks as plain text and trims trailing empty paragraphs", () => {
    const html =
      "<p><strong>Bold</strong>, <em>italic</em>, <u>under</u>, <s>strike</s></p><p></p>";
    expect(htmlToPlainText(html)).toBe("Bold, italic, under, strike");
  });

  it("round-trips plain text paragraphs and line breaks cleanly", () => {
    const original = "Hello Alex,\nLine two\n\nSecond paragraph with <tags> & symbols";
    const editorHtml = plainTextToEditorHtml(original);
    expect(htmlToPlainText(editorHtml)).toBe(original);
  });

  it("preserves leading empty paragraph before plain-text forward separator", () => {
    const fwd =
      "\n\n---------- Forwarded message ----------\nFrom: alex@example.com\nSubject: Hi\n\nOriginal body";
    expect(htmlToPlainText(plainTextToEditorHtml(fwd))).toBe(fwd);
  });
});

describe("hasRichFormatting & prepareOutgoingBody", () => {
  it("sends plain text only (bodyHtml undefined) for unformatted messages", () => {
    const cases = [
      "<p>Hello world</p>",
      "<p>Para 1</p><p>Para 2</p>",
      "<p>Line 1<br>Line 2</p>",
      "<p><strong></strong>Plain text</p>",
      '<p><span style="color: red">Only stripped style</span></p>',
      "<p></p>",
    ];

    for (const html of cases) {
      expect(hasRichFormatting(html), `expected unformatted: ${html}`).toBe(false);
      const outgoing = prepareOutgoingBody({ editorHtml: html });
      expect(outgoing.bodyHtml).toBeUndefined();
    }

    expect(prepareOutgoingBody({ editorHtml: "<p>Hello</p><p>World</p>" })).toEqual({
      bodyText: "Hello\n\nWorld",
    });
  });

  it("sends multipart/alternative (sanitized bodyHtml + derived bodyText) for any supported format", () => {
    const formattedCases = [
      "<p><strong>Bold</strong></p>",
      "<p><em>Italic</em></p>",
      "<p><u>Underline</u></p>",
      "<p><s>Strike</s></p>",
      '<p><a href="https://example.com">Example</a></p>',
      "<ul><li><p>Bullet</p></li></ul>",
      "<ol><li><p>Numbered</p></li></ol>",
      "<blockquote><p>Quoted</p></blockquote>",
      "<p><code>wal_autocheckpoint</code></p>",
      "<pre><code>line 1\n  line 2</code></pre>",
    ];

    for (const html of formattedCases) {
      expect(hasRichFormatting(html), `expected formatted: ${html}`).toBe(true);
      const outgoing = prepareOutgoingBody({ editorHtml: html });
      expect(outgoing.bodyHtml).toBeDefined();
      expect(outgoing.bodyText.length).toBeGreaterThan(0);
    }

    const rich = prepareOutgoingBody({
      editorHtml:
        '<p class="x">See <a href="https://example.com" style="color:blue">docs</a></p>' +
        "<ul><li><p>One</p></li></ul>",
    });
    expect(rich.bodyText).toBe("See docs <https://example.com>\n\n- One");
    expect(rich.bodyHtml).toBe(
      '<p>See <a href="https://example.com" rel="noopener noreferrer">docs</a></p><ul><li><p>One</p></li></ul>',
    );
  });

  it("includes sanitized quoted forward HTML and unchanged header marker in multipart send", () => {
    const outgoing = prepareOutgoingBody({
      editorHtml: "<p>FYI below</p>",
      quotedForward: {
        headerText:
          "---------- Forwarded message ----------\nFrom: Alex Example <alex@example.com>\nSubject: Q1 Plan",
        bodyHtml:
          '<p style="color:blue">Read <strong>details</strong> at <a href="https://example.com/q1">plan</a><script>evil()</script></p>',
      },
    });

    expect(outgoing.bodyText).toBe(
      [
        "FYI below",
        "",
        "---------- Forwarded message ----------",
        "From: Alex Example <alex@example.com>",
        "Subject: Q1 Plan",
        "",
        "Read details at plan <https://example.com/q1>",
      ].join("\n"),
    );
    expect(outgoing.bodyHtml).toBeDefined();
    expect(outgoing.bodyHtml).toContain("---------- Forwarded message ----------");
    expect(outgoing.bodyHtml).toContain("<strong>details</strong>");
    expect(outgoing.bodyHtml).toContain(
      '<a href="https://example.com/q1" rel="noopener noreferrer">plan</a>',
    );
    expect(outgoing.bodyHtml).not.toMatch(/<script|style=|class=/i);
  });

  it("handles forwarding an HTML original with an empty note above the forward block", () => {
    const outgoing = prepareOutgoingBody({
      editorHtml: "<p></p>",
      quotedForward: {
        headerText:
          "---------- Forwarded message ----------\nFrom: alex@example.com\nSubject: Status",
        bodyHtml: "<p>All green</p>",
      },
    });
    expect(outgoing.bodyText).toBe(
      "\n\n---------- Forwarded message ----------\nFrom: alex@example.com\nSubject: Status\n\nAll green",
    );
    expect(outgoing.bodyHtml).toBeDefined();
    expect(outgoing.bodyHtml).toContain("All green");
  });
});

describe("extractQuotedForwardFromHtml", () => {
  const headerText =
    "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Quarterly Plan";
  const originalHtml =
    '<div><p>Read <strong>details</strong> at <a href="https://example.com/plan" rel="noopener noreferrer">plan</a></p></div>';

  it("round-trips empty note, plain note, and rich note forwards without flattening", () => {
    // 1. Empty note
    const emptyOut = prepareOutgoingBody({
      editorHtml: "",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });
    expect(extractQuotedForwardFromHtml(emptyOut.bodyHtml)).toEqual({
      noteText: "",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });

    // 2. Plain note (omits noteHtml when unformatted)
    const plainOut = prepareOutgoingBody({
      editorHtml: "<p>FYI Dana — please check.</p>",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });
    expect(extractQuotedForwardFromHtml(plainOut.bodyHtml)).toEqual({
      noteText: "FYI Dana — please check.",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });

    // 3. Rich formatted note (preserves noteHtml alongside quotedForward)
    const richOut = prepareOutgoingBody({
      editorHtml: "<p>FYI <strong>Dana</strong> — see below.</p>",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });
    expect(extractQuotedForwardFromHtml(richOut.bodyHtml)).toEqual({
      noteText: "FYI Dana — see below.",
      noteHtml: "<p>FYI <strong>Dana</strong> — see below.</p>",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });
  });

  it("extracts only the outermost forward wrapper when forwarding a nested forward", () => {
    const innerOut = prepareOutgoingBody({
      editorHtml: "<p>Inner note</p>",
      quotedForward: { headerText, bodyHtml: originalHtml },
    });
    const outerHeader =
      "---------- Forwarded message ----------\nFrom: Dana Park <dana@example.com>\nSubject: Fwd: Quarterly Plan";
    const outerOut = prepareOutgoingBody({
      editorHtml: "<p>Outer note</p>",
      quotedForward: {
        headerText: outerHeader,
        bodyHtml: innerOut.bodyHtml!,
      },
    });
    const extracted = extractQuotedForwardFromHtml(outerOut.bodyHtml);
    expect(extracted).not.toBeNull();
    expect(extracted?.noteText).toBe("Outer note");
    expect(extracted?.quotedForward.headerText).toBe(outerHeader);
    expect(extracted?.quotedForward.bodyHtml).toContain("Inner note");
    expect(extracted?.quotedForward.bodyHtml).toContain("<strong>details</strong>");
  });

  it("preserves inline code and code blocks across sanitize, paste, plain text, and send", () => {
    const pasted =
      '<p>Check <code class="hl" style="color:red">wal_autocheckpoint</code>:</p>' +
      '<pre class="code" style="background:black"><code>const ms = 42;\n  return ms;</code></pre>';
    const cleanPaste = sanitizePastedHtml(pasted);
    expect(cleanPaste).toBe(
      "<p>Check <code>wal_autocheckpoint</code>:</p><pre><code>const ms = 42;\n  return ms;</code></pre>",
    );
    expect(hasRichFormatting(cleanPaste)).toBe(true);
    expect(htmlToPlainText(cleanPaste)).toBe(
      "Check wal_autocheckpoint:\n\nconst ms = 42;\n  return ms;",
    );

    const outgoing = prepareOutgoingBody({ editorHtml: cleanPaste });
    expect(outgoing.bodyHtml).toBe(cleanPaste);
    expect(outgoing.bodyText).toBe(
      "Check wal_autocheckpoint:\n\nconst ms = 42;\n  return ms;",
    );
  });

  it("returns null for ordinary rich messages and plain-text forwards", () => {
    expect(extractQuotedForwardFromHtml(null)).toBeNull();
    expect(extractQuotedForwardFromHtml("<p><strong>Hello</strong> world</p>")).toBeNull();
    expect(
      extractQuotedForwardFromHtml(
        "<p><strong>Note</strong></p><p>---------- Forwarded message ----------<br>From: sam@example.com<br>Subject: Hi</p><p>Plain body</p>",
      ),
    ).toBeNull();
  });
});
