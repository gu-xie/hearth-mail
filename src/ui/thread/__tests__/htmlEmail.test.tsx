// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HtmlEmailBody, linkTargetForClick, measureEmailDocumentHeight } from "../HtmlEmailBody";
import {
  extractCidReferences,
  hasRenderableHtml,
  neutralizeViewportHeightCss,
  normalizeCid,
  prepareEmailHtml,
} from "../htmlEmail";

const NEWSLETTER = `<!doctype html><html><head>
<meta http-equiv="refresh" content="0;url=https://evil.example/">
<base href="https://evil.example/">
<link rel="stylesheet" href="https://evil.example/x.css">
<style>.hero { color: #333 } </style>
</head><body onload="alert(1)">
<h1 class="hero">Learn it in this order</h1>
<img src="https://cdn.example.com/hero.png" alt="hero" onerror="alert(2)">
<img src="data:image/png;base64,iVBORw0KGgo=" alt="inline">
<img src="https://track.example.com/open.gif" width="1" height="1">
<table background="https://cdn.example.com/bg.png"><tr><td>Cell</td></tr></table>
<a href="https://example.com/post" target="_blank" ping="https://track.example.com/p">Read</a>
<a href="javascript:alert(3)">Bad</a>
<script>alert(4)</script>
<iframe src="https://evil.example/"></iframe>
<form action="https://evil.example/"><input name="pw"></form>
</body></html>`;

describe("prepareEmailHtml", () => {
  it("strips active content and holds remote images back by default", () => {
    const { document: doc, blockedRemoteImages } = prepareEmailHtml(NEWSLETTER, {
      allowRemoteImages: false,
    });
    expect(blockedRemoteImages).toBe(2);
    for (const bad of [
      "<script",
      "alert(",
      "onerror",
      "onload",
      "javascript:",
      "<iframe",
      "<form",
      "<input",
      "evil.example",
      "ping=",
      'target="_blank"',
      'background="https://',
    ]) {
      expect(doc, bad).not.toContain(bad);
    }
    expect(doc).not.toMatch(/\ssrc="https:/);
    expect(doc).toContain('data-hearth-src="https://cdn.example.com/hero.png"');
    expect(doc).toContain('src="data:image/png;base64,iVBORw0KGgo="');
    expect(doc).toContain('data-hearth-href="https://example.com/post"');
    expect(doc).not.toMatch(/\shref=/);
    expect(doc).toContain(".hero { color: #333 }");
    expect(doc).toContain(
      "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:\"",
    );
  });

  it("loads remote images only once allowed, and the policy follows", () => {
    const { document: doc, blockedRemoteImages } = prepareEmailHtml(NEWSLETTER, {
      allowRemoteImages: true,
    });
    expect(blockedRemoteImages).toBe(0);
    expect(doc).toContain('src="https://cdn.example.com/hero.png"');
    expect(doc).toContain("img-src data: https: http:");
    expect(doc).not.toContain("<script");
  });

  it("cannot break out of the style wrapper", () => {
    const { document: doc } = prepareEmailHtml(
      "<style>p{color:red}</style ><p>x</p>",
      { allowRemoteImages: false },
    );
    expect(doc.match(/<\/style>/g)?.length).toBe(2); // our base style + the sender's
    const { document: tricky } = prepareEmailHtml(
      "<style>a{}</style><style>b{} &lt;/style&gt;</style><p>y</p>",
      { allowRemoteImages: false },
    );
    expect(tricky).not.toMatch(/<\/style><script/i);
  });

  it("holds back obfuscated, relative and SVG image sources, tracks unresolved cid:, and disables DNS prefetch", () => {
    const tricky = [
      '<img src="ht&#9;tps://track.example.com/a.gif">',
      '<img src="&#1;https://track.example.com/b.gif">',
      '<img src="//track.example.com/c.gif">',
      '<img id="missing-cid" src="cid:logo@example.com">',
      '<svg><image href="https://track.example.com/d.png"></image></svg>',
      '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    ].join("");
    const blocked = prepareEmailHtml(tricky, { allowRemoteImages: false });
    expect(blocked.blockedRemoteImages).toBe(4);
    expect(blocked.unresolvedCids).toEqual(["logo@example.com"]);
    expect(blocked.document).not.toMatch(/\s(src|href)="[^"]*track\.example\.com/);
    expect(blocked.document).not.toContain('src="cid:');
    expect(blocked.document).toContain('data-hearth-cid="logo@example.com"');
    expect(blocked.document).toContain('src="data:image/gif;base64,R0lGODlhAQABAAAAACw="');
    expect(blocked.document).toContain('x-dns-prefetch-control" content="off"');
  });

  it("keeps srcset once remote images are allowed, and drops it before", () => {
    const html = '<img src="https://cdn.example.com/a.png" srcset="https://cdn.example.com/a@2x.png 2x">';
    expect(prepareEmailHtml(html, { allowRemoteImages: false }).document).not.toContain("srcset");
    expect(prepareEmailHtml(html, { allowRemoteImages: true }).document).toContain(
      'srcset="https://cdn.example.com/a@2x.png 2x"',
    );
  });

  it("marks image-map areas like links", () => {
    const { document: doc } = prepareEmailHtml(
      '<map name="m"><area href="https://example.com/x" target="_blank" ping="https://t.example.com"></map>',
      { allowRemoteImages: false },
    );
    expect(doc).toContain('data-hearth-href="https://example.com/x"');
    expect(doc).not.toMatch(/\shref=/);
    expect(doc).not.toContain("ping=");
    expect(doc).not.toContain('target="_blank"');
  });

  it("detects HTML bodies", () => {
    expect(hasRenderableHtml("<p>hi</p>")).toBe(true);
    expect(hasRenderableHtml("plain text only")).toBe(false);
    expect(hasRenderableHtml(null)).toBe(false);
  });

  it("wraps with data-hearth-frame, overrides height/overflow-y in BASE_STYLE with exact style count, and sets decoding=async only on allowed images", () => {
    const blocked = prepareEmailHtml(
      '<style>.a{height:100vh}</style><img id="remote" src="https://cdn.example.com/a.png"><img id="inline" src="data:image/png;base64,iVBORw0KGgo=">',
      { allowRemoteImages: false },
    );
    expect(blocked.document).toContain('<html data-hearth-frame="1">');
    expect(blocked.document).toContain('<style data-hearth-base="1">');
    expect(blocked.document).toContain("height: auto !important;");
    expect(blocked.document).toContain("overflow-y: hidden !important;");
    expect(blocked.document.match(/<style\b[^>]*>/g)?.length).toBe(2);
    expect(blocked.document.match(/<\/style>/g)?.length).toBe(2);

    const blockedParsed = new DOMParser().parseFromString(blocked.document, "text/html");
    const blockedRemoteImg = blockedParsed.getElementById("remote")!;
    const blockedInlineImg = blockedParsed.getElementById("inline")!;
    expect(blockedRemoteImg.hasAttribute("src")).toBe(false);
    expect(blockedRemoteImg.getAttribute("data-hearth-src")).toBe("https://cdn.example.com/a.png");
    expect(blockedRemoteImg.hasAttribute("decoding")).toBe(false);
    expect(blockedInlineImg.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(blockedInlineImg.getAttribute("decoding")).toBe("async");

    const allowed = prepareEmailHtml(
      '<img id="remote" src="https://cdn.example.com/a.png"><img id="inline" src="data:image/png;base64,iVBORw0KGgo=">',
      { allowRemoteImages: true },
    );
    expect(allowed.document).toContain('<style data-hearth-base="1">');
    expect(allowed.document.match(/<style\b[^>]*>/g)?.length).toBe(1);
    expect(allowed.document.match(/<\/style>/g)?.length).toBe(1);
    const allowedParsed = new DOMParser().parseFromString(allowed.document, "text/html");
    expect(allowedParsed.getElementById("remote")?.getAttribute("decoding")).toBe("async");
    expect(allowedParsed.getElementById("inline")?.getAttribute("decoding")).toBe("async");
  });

  it("handles synthetic fixture with http://, https://, cid:, 1x1 pixel, inline display styles, scripts, forms, and CSS url() when allowed vs blocked (#129)", () => {
    const CID_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const FIXTURE_EMAIL = `<!doctype html><html><head>
      <style>
        img { display: block !important; }
        .bg { background-image: url(http://bg.example.com/tile.png); }
      </style>
    </head><body>
      <img id="http-img" src="http://images.example.com/header.png" alt="Header" style="display:block;border:1px solid #ccc">
      <img id="https-img" src="https://cdn.example.com/photo.jpg" alt="Photo" style="display:inline !important">
      <img id="cid-img" src="cid:Logo%40example.com" alt="Inline Logo" style="display:block">
      <img id="pixel-img" src="http://track.example.com/open.gif" width="1" height="1" style="display:inline-block">
      <table class="bg" background="http://bg.example.com/legacy.png"><tr><td>Body</td></tr></table>
      <script>window.__xss = true;</script>
      <form action="https://evil.example/submit"><input name="secret"></form>
    </body></html>`;

    expect(extractCidReferences(FIXTURE_EMAIL)).toEqual(["Logo@example.com"]);
    expect(normalizeCid("cid:<Logo%40example.com>")).toBe("Logo@example.com");

    const inlineImages = {
      "<logo@example.com>": CID_PNG_DATA_URL,
      "svg-attempt@example.com": "data:image/svg+xml;base64,PHN2Zy8+",
    };

    // 1. Remote images ALLOWED
    const allowed = prepareEmailHtml(FIXTURE_EMAIL, {
      allowRemoteImages: true,
      inlineImages,
    });
    expect(allowed.blockedRemoteImages).toBe(0);
    expect(allowed.unresolvedCids).toEqual([]);
    expect(allowed.document).toContain('<meta name="referrer" content="no-referrer">');
    expect(allowed.document).toContain(
      "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data: https: http:\"",
    );
    expect(allowed.document).not.toContain("<script");
    expect(allowed.document).not.toContain("<form");
    expect(allowed.document).not.toContain("<input");

    const allowedDom = new DOMParser().parseFromString(allowed.document, "text/html");
    const allowedHttp = allowedDom.getElementById("http-img")!;
    const allowedHttps = allowedDom.getElementById("https-img")!;
    const allowedCid = allowedDom.getElementById("cid-img")!;
    const allowedPixel = allowedDom.getElementById("pixel-img")!;

    expect(allowedHttp.getAttribute("src")).toBe("http://images.example.com/header.png");
    expect(allowedHttp.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(allowedHttp.getAttribute("style")).toContain("display:block");
    expect(allowedHttps.getAttribute("src")).toBe("https://cdn.example.com/photo.jpg");
    expect(allowedHttps.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(allowedCid.getAttribute("src")).toBe(CID_PNG_DATA_URL);
    expect(allowedCid.hasAttribute("data-hearth-src")).toBe(false);
    expect(allowedPixel.getAttribute("src")).toBe("http://track.example.com/open.gif");
    expect(allowedPixel.getAttribute("referrerpolicy")).toBe("no-referrer");

    // 2. Remote images BLOCKED
    const blocked = prepareEmailHtml(FIXTURE_EMAIL, {
      allowRemoteImages: false,
      inlineImages,
    });
    expect(blocked.blockedRemoteImages).toBe(3); // http + https + 1x1 pixel (NOT cid)
    expect(blocked.unresolvedCids).toEqual([]);
    expect(blocked.document).toContain(
      "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:\"",
    );
    expect(blocked.document).toContain("img[data-hearth-src], img[data-hearth-cid] { display: none !important; }");
    expect(blocked.document).not.toContain("<script");
    expect(blocked.document).not.toContain("<form");
    expect(blocked.document).not.toContain('background="http://');

    const blockedDom = new DOMParser().parseFromString(blocked.document, "text/html");
    for (const [id, expectedSrc] of [
      ["http-img", "http://images.example.com/header.png"],
      ["https-img", "https://cdn.example.com/photo.jpg"],
      ["pixel-img", "http://track.example.com/open.gif"],
    ] as const) {
      const img = blockedDom.getElementById(id) as HTMLImageElement;
      expect(img.hasAttribute("src"), id).toBe(false);
      expect(img.getAttribute("data-hearth-src"), id).toBe(expectedSrc);
      expect(img.hasAttribute("hidden"), id).toBe(true);
      expect(img.style.display, id).toBe("none");
      expect(img.style.getPropertyPriority("display"), id).toBe("important");
    }

    // cid: inline image STILL renders as a data: URL even when remote images are blocked!
    const blockedCid = blockedDom.getElementById("cid-img") as HTMLImageElement;
    expect(blockedCid.getAttribute("src")).toBe(CID_PNG_DATA_URL);
    expect(blockedCid.hasAttribute("hidden")).toBe(false);
    expect(blockedCid.hasAttribute("data-hearth-src")).toBe(false);
    expect(blockedCid.style.display).toBe("block");

    // Unsafe SVG/HTML data URLs in inlineImages are ignored.
    const svgCheck = prepareEmailHtml('<img id="svg" src="cid:svg-attempt@example.com">', {
      allowRemoteImages: true,
      inlineImages,
    });
    expect(svgCheck.document).not.toContain("image/svg+xml");
    expect(svgCheck.unresolvedCids).toEqual(["svg-attempt@example.com"]);
  });

  it("keeps app CSP tight (only img-src adds data:/http:, frame-src/object-src add blob: for inline PDF) and uses narrow macOS ATS exception", () => {
    const tauriConf = JSON.parse(readFileSync("src-tauri/tauri.conf.json", "utf8"));
    expect(tauriConf.app.security.csp).toBe(
      "default-src 'self'; img-src 'self' data: blob: https: http:; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; object-src 'self' blob:",
    );
    expect(tauriConf.app.security.csp).not.toContain("cid:");

    const plist = readFileSync("src-tauri/Info.plist", "utf8");
    expect(plist).toContain("<key>NSAppTransportSecurity</key>");
    expect(plist).toContain("<key>NSAllowsArbitraryLoadsInWebContent</key>");
    expect(plist).not.toContain("<key>NSAllowsArbitraryLoads</key>");
  });
});

function createControlledRaf() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = nextId++;
    callbacks.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    callbacks.delete(id);
  });
  const flushFrame = async () => {
    const batch = [...callbacks.entries()];
    callbacks.clear();
    await act(async () => {
      for (const [, cb] of batch) {
        cb(performance.now());
      }
    });
  };
  return { flushFrame };
}

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  observed = new Set<Element>();
  private readonly cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    MockResizeObserver.instances.push(this);
  }
  observe(el: Element) {
    this.observed.add(el);
  }
  unobserve(el: Element) {
    this.observed.delete(el);
  }
  disconnect() {
    this.observed.clear();
  }
  trigger() {
    this.cb([], this as unknown as ResizeObserver);
  }
}

function createIframeDoc(opts: {
  initialBodyHeight: number;
  initialRootHeight?: number;
  readyState?: DocumentReadyState;
  bodyHtml?: string;
}) {
  const doc = document.implementation.createHTMLDocument("");
  doc.documentElement.setAttribute("data-hearth-frame", "1");
  doc.body.innerHTML = opts.bodyHtml ?? "<p>Email body</p>";
  let bodyHeight = opts.initialBodyHeight;
  let rootHeight = opts.initialRootHeight ?? opts.initialBodyHeight;
  let readyState: DocumentReadyState = opts.readyState ?? "interactive";
  let resolveFonts!: () => void;
  const fontsReady = new Promise<void>((resolve) => {
    resolveFonts = resolve;
  });

  Object.defineProperty(doc, "readyState", {
    get: () => readyState,
    configurable: true,
  });
  Object.defineProperty(doc.body, "scrollHeight", {
    get: () => bodyHeight,
    configurable: true,
  });
  Object.defineProperty(doc.body, "offsetHeight", {
    get: () => bodyHeight,
    configurable: true,
  });
  Object.defineProperty(doc.documentElement, "scrollHeight", {
    get: () => rootHeight,
    configurable: true,
  });
  Object.defineProperty(doc, "fonts", {
    value: { ready: fontsReady },
    configurable: true,
  });

  return {
    doc,
    setHeights(nextBody: number, nextRoot = nextBody) {
      bodyHeight = nextBody;
      rootHeight = nextRoot;
    },
    setReadyState(next: DocumentReadyState) {
      readyState = next;
    },
    resolveFonts,
  };
}

describe("HtmlEmailBody", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
    MockResizeObserver.instances = [];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads remote images automatically by default while keeping HTML sanitization intact", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html={NEWSLETTER} openLink={() => {}} />);
    });

    const canvas = document.querySelector(".msg-html-canvas");
    expect(canvas).toBeTruthy();
    const frame = canvas!.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    // allow-scripts is only for the app's own listeners; the frame CSP forbids every script.
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin allow-scripts");
    const srcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(srcdoc).toContain("script-src 'none'");
    expect(srcdoc).toContain("img-src data: https: http:");
    expect(srcdoc).toContain('src="https://cdn.example.com/hero.png"');
    expect(srcdoc).not.toContain('data-hearth-src="');
    expect(srcdoc).not.toContain("<script");
    expect(srcdoc).not.toContain("onerror");
    expect(srcdoc).not.toContain("javascript:");
    expect(srcdoc).toContain('data-hearth-href="https://example.com/post"');
    expect(document.body.textContent).not.toContain("Remote images are hidden");
    expect(document.querySelector(".msg-images-banner")).toBeNull();
  });

  it("defers dark-email adaptation while hidden by an ancestor and remounts the iframe on return", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="shell"><div id="app"></div></div>';
    const shell = document.getElementById("shell") as HTMLDivElement;
    const app = document.getElementById("app") as HTMLDivElement;
    root = createRoot(app);

    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html='<div style="background:#ffffff;color:#111111">Hello</div>'
          theme="light"
          darkEmailMode="needed"
          openLink={() => {}}
        />,
      );
    });

    const firstFrame = document.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    const firstDoc = createIframeDoc({
      initialBodyHeight: 200,
      readyState: "complete",
      bodyHtml: '<div style="background:#ffffff;color:#111111">Hello</div>',
    });
    Object.defineProperty(firstFrame, "contentDocument", {
      get: () => firstDoc.doc,
      configurable: true,
    });
    await act(async () => {
      firstFrame.dispatchEvent(new Event("load"));
    });
    expect(firstDoc.doc.documentElement.getAttribute("data-hearth-dark")).toBeNull();

    // Hide ancestor (simulating opening Settings) and switch theme to dark
    await act(async () => {
      shell.hidden = true;
      await Promise.resolve();
    });
    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html='<div style="background:#ffffff;color:#111111">Hello</div>'
          theme="dark"
          darkEmailMode="needed"
          openLink={() => {}}
        />,
      );
    });

    // Dark-email adaptation must NOT mutate the hidden 0x0 document
    expect(firstDoc.doc.documentElement.getAttribute("data-hearth-dark")).toBeNull();
    expect(document.querySelector("iframe.msg-html-frame")).toBe(firstFrame);

    // Unhide ancestor (simulating closing Settings) -> iframe remounts cleanly with fresh backing store
    await act(async () => {
      shell.hidden = false;
      await Promise.resolve();
    });
    const secondFrame = document.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    expect(secondFrame).not.toBe(firstFrame);
  });

  it("blocks remote images when loadRemoteImagesByDefault is false and loads them on request", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html={NEWSLETTER}
          loadRemoteImagesByDefault={false}
          openLink={() => {}}
        />,
      );
    });

    const frame = document.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin allow-scripts");
    expect(frame.getAttribute("srcdoc")).toContain("script-src 'none'");
    expect(frame.getAttribute("srcdoc")).toContain('data-hearth-src="https://cdn.example.com/hero.png"');
    expect(document.body.textContent).toContain("Remote images are hidden");

    const loadBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Load images",
    )!;
    await act(async () => loadBtn.click());
    expect(document.body.textContent).not.toContain("Remote images are hidden");
    expect(frame.getAttribute("srcdoc")).toContain('src="https://cdn.example.com/hero.png"');
  });

  it("syncs image blocking immediately when loadRemoteImagesByDefault changes", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html={NEWSLETTER}
          loadRemoteImagesByDefault={true}
          openLink={() => {}}
        />,
      );
    });

    const frame = document.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    expect(frame.getAttribute("srcdoc")).toContain('src="https://cdn.example.com/hero.png"');
    expect(document.querySelector(".msg-images-banner")).toBeNull();

    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html={NEWSLETTER}
          loadRemoteImagesByDefault={false}
          openLink={() => {}}
        />,
      );
    });
    expect(frame.getAttribute("srcdoc")).toContain('data-hearth-src="https://cdn.example.com/hero.png"');
    expect(document.querySelector(".msg-images-banner")).not.toBeNull();

    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html={NEWSLETTER}
          loadRemoteImagesByDefault={true}
          openLink={() => {}}
        />,
      );
    });
    expect(frame.getAttribute("srcdoc")).toContain('src="https://cdn.example.com/hero.png"');
    expect(document.querySelector(".msg-images-banner")).toBeNull();
  });

  it("renders skeleton, loading canvas, min-height/height 180, and scrolling=no before iframe loads", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    createControlledRaf();
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(null);
    const threadCss = readFileSync("src/ui/thread/thread.css", "utf8");
    expect(threadCss).toMatch(/\.msg-html-canvas\.is-loading\s*\{[^}]*min-height:\s*180px;/);

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html="<p>Hello</p>" openLink={() => {}} />);
    });

    const canvas = document.querySelector<HTMLElement>(".msg-html-canvas.is-loading");
    expect(canvas).not.toBeNull();
    expect(document.querySelector('[data-testid="html-email-skeleton"]')).not.toBeNull();
    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    expect(frame.getAttribute("scrolling")).toBe("no");
    expect(frame.style.height).toBe("180px");
    expect(frame.classList.contains("is-measuring")).toBe(true);
  });

  it("measures early when contentDocument reaches readyState interactive via rAF polling and re-measures on img load/error, ResizeObserver, MutationObserver, and fonts.ready", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { flushFrame } = createControlledRaf();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    let currentDoc: Document | null = null;
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(
      () => currentDoc,
    );

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html='<p>Newsletter</p><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">' openLink={() => {}} />);
    });

    const canvas = document.querySelector<HTMLElement>(".msg-html-canvas")!;
    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    let clientHeight = 180;
    Object.defineProperty(frame, "clientHeight", {
      get: () => clientHeight,
      configurable: true,
    });

    // Polling frame before contentDocument exists keeps skeleton visible
    await flushFrame();
    expect(document.querySelector('[data-testid="html-email-skeleton"]')).not.toBeNull();

    // Mock contentDocument in readyState "interactive" BEFORE iframe.load fires
    const mockDoc = createIframeDoc({
      initialBodyHeight: 420,
      readyState: "interactive",
      bodyHtml: '<p>Newsletter</p><img id="hero" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    });
    currentDoc = mockDoc.doc;

    await flushFrame();
    expect(document.querySelector('[data-testid="html-email-skeleton"]')).toBeNull();
    expect(canvas.classList.contains("is-loading")).toBe(false);
    expect(frame.classList.contains("is-measuring")).toBe(false);
    expect(frame.style.height).toBe("420px");
    clientHeight = 420;

    // Image load reflow -> full height updates
    const img = mockDoc.doc.getElementById("hero") as HTMLImageElement;
    mockDoc.setHeights(560);
    await act(async () => {
      img.dispatchEvent(new Event("load"));
    });
    await flushFrame();
    expect(frame.style.height).toBe("560px");
    clientHeight = 560;

    // Image error reflow -> full height updates
    mockDoc.setHeights(510);
    await act(async () => {
      img.dispatchEvent(new Event("error"));
    });
    await flushFrame();
    expect(frame.style.height).toBe("510px");
    clientHeight = 510;

    // ResizeObserver callbacks: both iframe body/root observer and parent .msg-html-canvas observer
    const docResizeObs = MockResizeObserver.instances.find(
      (obs) => obs.observed.has(mockDoc.doc.body) && obs.observed.has(mockDoc.doc.documentElement),
    );
    const canvasResizeObs = MockResizeObserver.instances.find((obs) =>
      obs.observed.has(canvas),
    );
    expect(docResizeObs).toBeDefined();
    expect(canvasResizeObs).toBeDefined();

    mockDoc.setHeights(610);
    await act(async () => {
      docResizeObs!.trigger();
    });
    await flushFrame();
    expect(frame.style.height).toBe("610px");
    clientHeight = 610;

    mockDoc.setHeights(640);
    await act(async () => {
      canvasResizeObs!.trigger();
    });
    await flushFrame();
    expect(frame.style.height).toBe("640px");
    clientHeight = 640;

    // MutationObserver DOM additions inside the frame
    mockDoc.setHeights(725);
    await act(async () => {
      const added = mockDoc.doc.createElement("div");
      added.textContent = "Expanded thread section";
      mockDoc.doc.body.appendChild(added);
      await Promise.resolve();
    });
    await flushFrame();
    expect(frame.style.height).toBe("725px");
    clientHeight = 725;

    // doc.fonts.ready resolution
    mockDoc.setHeights(780);
    await act(async () => {
      mockDoc.resolveFonts();
      await Promise.resolve();
    });
    await flushFrame();
    expect(frame.style.height).toBe("780px");
  });

  it("shrinks cleanly below 180px when documentElement.scrollHeight reflects taller frame.clientHeight and clamps at >= 48px", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { flushFrame } = createControlledRaf();
    let currentDoc: Document | null = null;
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(
      () => currentDoc,
    );

    const shortDoc = createIframeDoc({
      initialBodyHeight: 72,
      initialRootHeight: 180,
      readyState: "complete",
      bodyHtml: "<p>One line</p>",
    });
    expect(measureEmailDocumentHeight(shortDoc.doc, 180)).toBe(72);

    const tinyDoc = createIframeDoc({
      initialBodyHeight: 18,
      initialRootHeight: 180,
      readyState: "complete",
      bodyHtml: "<p>Hi</p>",
    });
    expect(measureEmailDocumentHeight(tinyDoc.doc, 180)).toBe(48);

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html="<p>One line</p>" openLink={() => {}} />);
    });
    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    Object.defineProperty(frame, "clientHeight", {
      value: 180,
      configurable: true,
    });
    currentDoc = shortDoc.doc;

    await flushFrame();
    expect(frame.style.height).toBe("72px");

    shortDoc.setHeights(12, 180);
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    expect(frame.style.height).toBe("48px");
  });

  it("forwards Arrow keys and Space from iframe contentDocument to host document while keeping Cmd+C, Cmd+A, and Enter on links inside the iframe", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { flushFrame } = createControlledRaf();
    const openLink = vi.fn();
    let currentDoc: Document | null = null;
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(
      () => currentDoc,
    );

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html='<p>Hello <a id="ext" href="https://example.com/article">Read</a></p>'
          openLink={openLink}
        />,
      );
    });

    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const mockDoc = createIframeDoc({
      initialBodyHeight: 300,
      readyState: "interactive",
      bodyHtml: '<p>Hello <a id="ext" data-hearth-href="https://example.com/article" role="link" tabindex="0">Read</a></p>',
    });
    Object.defineProperty(frame, "clientHeight", {
      value: 300,
      configurable: true,
    });
    currentDoc = mockDoc.doc;

    await flushFrame();

    const forwarded: Array<{ key: string; metaKey: boolean; ctrlKey: boolean }> = [];
    const onHostKeyDown = (event: KeyboardEvent) => {
      forwarded.push({ key: event.key, metaKey: event.metaKey, ctrlKey: event.ctrlKey });
      event.preventDefault();
    };
    document.addEventListener("keydown", onHostKeyDown);

    try {
      for (const key of ["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight", " "]) {
        const evt = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        await act(async () => {
          mockDoc.doc.body.dispatchEvent(evt);
        });
        expect(evt.defaultPrevented, key).toBe(true);
      }
      expect(forwarded.map((item) => item.key)).toEqual([
        "ArrowDown",
        "ArrowUp",
        "ArrowLeft",
        "ArrowRight",
        " ",
      ]);

      forwarded.length = 0;

      // Shift+ArrowUp and Shift+ArrowDown (even with collapsed selection) stay inside the iframe for text selection
      for (const key of ["ArrowDown", "ArrowUp"]) {
        const shiftArrow = new KeyboardEvent("keydown", {
          key,
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          mockDoc.doc.body.dispatchEvent(shiftArrow);
        });
        expect(shiftArrow.defaultPrevented, `Shift+${key}`).toBe(false);
      }
      expect(forwarded).toEqual([]);

      // Cmd+C and Cmd+A remain inside the iframe
      const cmdC = new KeyboardEvent("keydown", {
        key: "c",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      const cmdA = new KeyboardEvent("keydown", {
        key: "a",
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        mockDoc.doc.body.dispatchEvent(cmdC);
        mockDoc.doc.body.dispatchEvent(cmdA);
      });
      expect(forwarded).toEqual([]);
      expect(cmdC.defaultPrevented).toBe(false);
      expect(cmdA.defaultPrevented).toBe(false);

      // Enter on a link activates openLink inside the iframe without forwarding
      const link = mockDoc.doc.getElementById("ext")!;
      const enterOnLink = new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        link.dispatchEvent(enterOnLink);
      });
      expect(openLink).toHaveBeenCalledTimes(1);
      expect(openLink).toHaveBeenCalledWith("https://example.com/article");
      expect(forwarded).toEqual([]);
      expect(enterOnLink.defaultPrevented).toBe(true);
    } finally {
      document.removeEventListener("keydown", onHostKeyDown);
    }
  });

  it("stays measured with live observers when load fires during commit or on rapid html swap", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { flushFrame } = createControlledRaf();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const docA = createIframeDoc({
      initialBodyHeight: 410,
      readyState: "complete",
      bodyHtml: "<p>Email A</p>",
    });
    const docB = createIframeDoc({
      initialBodyHeight: 620,
      readyState: "complete",
      bodyHtml: "<p>Email B</p>",
    });

    let currentDoc: Document | null = docA.doc;
    let swapStage = 0;
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(
      () => currentDoc,
    );

    let commitLoadFired = false;
    const onSwapCommitLoad = (frameEl: HTMLIFrameElement) => {
      if (swapStage <= 0 || commitLoadFired) return;
      commitLoadFired = true;
      currentDoc = docB.doc;
      // Dispatch synchronous commit-time load before useLayoutEffect cleanup/setup runs
      frameEl.dispatchEvent(new Event("load"));
    };

    const origSetAttribute = HTMLIFrameElement.prototype.setAttribute;
    vi.spyOn(HTMLIFrameElement.prototype, "setAttribute").mockImplementation(function (
      this: HTMLIFrameElement,
      name: string,
      value: string,
    ) {
      origSetAttribute.call(this, name, value);
      if (name.toLowerCase() === "srcdoc") {
        onSwapCommitLoad(this);
      }
    });
    const srcdocDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc");
    if (srcdocDesc?.set) {
      const origSrcdocSet = srcdocDesc.set;
      vi.spyOn(HTMLIFrameElement.prototype, "srcdoc", "set").mockImplementation(function (
        this: HTMLIFrameElement,
        value: string,
      ) {
        origSrcdocSet.call(this, value);
        onSwapCommitLoad(this);
      });
    }

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    // Initial render when contentDocument is already ready on commit
    await act(async () => {
      root!.render(<HtmlEmailBody html="<p>Email A</p>" openLink={() => {}} />);
    });

    const canvas = document.querySelector<HTMLElement>(".msg-html-canvas")!;
    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    expect(document.querySelector('[data-testid="html-email-skeleton"]')).toBeNull();
    expect(canvas.classList.contains("is-loading")).toBe(false);
    expect(frame.classList.contains("is-measuring")).toBe(false);
    expect(frame.style.height).toBe("410px");

    // Simulate synchronous load on Email A before flushing frames, and ensure observer stays active
    await act(async () => {
      frame.dispatchEvent(new Event("load"));
    });
    docA.setHeights(490);
    const obsA = MockResizeObserver.instances.find((obs) => obs.observed.has(docA.doc.body));
    expect(obsA).toBeDefined();
    await act(async () => {
      obsA!.trigger();
    });
    await flushFrame();
    expect(frame.style.height).toBe("490px");

    // Fast swap A -> B where B's srcdoc triggers handleLoad during commit before effects run
    swapStage = 1;
    await act(async () => {
      root!.render(<HtmlEmailBody html="<p>Email B</p>" openLink={() => {}} />);
    });

    expect(commitLoadFired).toBe(true);
    expect(document.querySelector('[data-testid="html-email-skeleton"]')).toBeNull();
    expect(canvas.classList.contains("is-loading")).toBe(false);
    expect(frame.classList.contains("is-measuring")).toBe(false);
    expect(frame.style.height).toBe("620px");

    // Observers for Email B must remain alive (not torn down by A's cleanup)
    const obsB = MockResizeObserver.instances.find((obs) => obs.observed.has(docB.doc.body));
    expect(obsB).toBeDefined();
    docB.setHeights(710);
    await act(async () => {
      obsB!.trigger();
    });
    await flushFrame();
    expect(frame.style.height).toBe("710px");
  });

  it("resolves cid: inline images into data: URLs whether remote images are blocked or allowed, and keeps Load images bar for http/https/pixel", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const CID_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const fixtureHtml = [
      '<img id="http-img" src="http://images.example.com/banner.png" style="display:block">',
      '<img id="https-img" src="https://cdn.example.com/hero.png" style="display:inline">',
      '<img id="cid-img" src="cid:logo@example.com">',
      '<img id="pixel-img" src="http://track.example.com/1x1.gif" width="1" height="1">',
    ].join("");
    const resolver = vi.fn().mockResolvedValue({ "logo@example.com": CID_PNG_DATA_URL });

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <HtmlEmailBody
          html={fixtureHtml}
          threadId="thr-129"
          messageId="msg-129"
          loadRemoteImagesByDefault={false}
          resolveInlineImages={resolver}
          openLink={() => {}}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(resolver).toHaveBeenCalledWith(["logo@example.com"]);

    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    const blockedSrcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(blockedSrcdoc).toContain(`src="${CID_PNG_DATA_URL}"`);
    expect(blockedSrcdoc).toContain('data-hearth-src="http://images.example.com/banner.png"');
    expect(blockedSrcdoc).toContain('data-hearth-src="https://cdn.example.com/hero.png"');
    expect(blockedSrcdoc).toContain('data-hearth-src="http://track.example.com/1x1.gif"');
    expect(document.querySelector(".msg-images-banner")).not.toBeNull();

    // Clicking "Load images" reveals http://, https://, and 1x1 pixel without re-fetching cid:.
    const loadBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Load images",
    )!;
    await act(async () => {
      loadBtn.click();
    });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".msg-images-banner")).toBeNull();
    const allowedSrcdoc = frame.getAttribute("srcdoc") ?? "";
    expect(allowedSrcdoc).toContain(`src="${CID_PNG_DATA_URL}"`);
    expect(allowedSrcdoc).toContain('src="http://images.example.com/banner.png"');
    expect(allowedSrcdoc).toContain('src="https://cdn.example.com/hero.png"');
    expect(allowedSrcdoc).toContain('src="http://track.example.com/1x1.gif"');
  });

  it("neutralizes viewport-height CSS units and fixed/sticky positioning across style blocks and inline styles", () => {
    expect(
      neutralizeViewportHeightCss(
        '.wrap{min-height:100vh !important;height:calc(100dvh - 20px);max-height:100svh;padding:5vh 0;font-size:2vmax;position:fixed}/* height:100vh */.note::after{content:"100vh fixed"}',
      ),
    ).toBe(
      '.wrap{min-height:0 !important;height:auto;max-height:none;padding:30px 0;font-size:2vw;position:static}/* height:100vh */.note::after{content:"100vh fixed"}',
    );

    const auth0LikeHtml = `<!doctype html><html><head>
      <style>
        .bg { min-height: 100vh; background: #f4f4f7; padding: 4vh 0; }
        .overlay { position: fixed; inset: 0; }
        @media (max-width: 600px) { .card { height: 100dvh; } }
      </style>
    </head><body>
      <div id="wrap" class="bg" style="min-height: 100vh; padding-top: 5vh; position: sticky;">
        <table style="width:100%; height: 100vh;"><tr><td valign="middle">Your code: 123456</td></tr></table>
      </div>
    </body></html>`;
    const prepared = prepareEmailHtml(auth0LikeHtml, { allowRemoteImages: true });
    expect(prepared.document).not.toMatch(/\b100(?:d|s|l)?vh\b/i);
    expect(prepared.document).not.toMatch(/position\s*:\s*(?:fixed|sticky)/i);
    expect(prepared.document).toContain("min-height: 0;");
    expect(prepared.document).toContain("height: auto;");
    expect(prepared.document).toContain("position: static;");
    expect(prepared.document).toContain("padding: 24px 0;");
    expect(prepared.document).toContain("padding-top: 30px;");
    expect(prepared.document).toContain("Your code: 123456");
    // Preserves exact style tag count (1 base + 1 sender).
    expect(prepared.document.match(/<style\b[^>]*>/g)?.length).toBe(2);
  });

  it("ignores fixed and bottom-pinned absolute children in measureEmailDocumentHeight so body padding never loops", () => {
    const mockDoc = createIframeDoc({
      initialBodyHeight: 200,
      initialRootHeight: 200,
      readyState: "complete",
      bodyHtml:
        '<div id="bg" style="position:absolute;top:0;bottom:0;left:0;right:0"></div>' +
        '<div id="bar" style="position:fixed;bottom:0;height:40px"></div>' +
        '<div id="content"><p>Code: 123456</p></div>',
    });

    const body = mockDoc.doc.body;
    Object.defineProperty(body, "getBoundingClientRect", {
      value: () => ({ top: 0, bottom: 200, height: 200, width: 600, left: 0, right: 600 }),
      configurable: true,
    });
    const bg = mockDoc.doc.getElementById("bg")!;
    const bar = mockDoc.doc.getElementById("bar")!;
    const content = mockDoc.doc.getElementById("content")!;
    Object.defineProperty(bg, "getBoundingClientRect", {
      value: () => ({ top: 0, bottom: 200, height: 200, width: 600, left: 0, right: 600 }),
      configurable: true,
    });
    Object.defineProperty(bar, "getBoundingClientRect", {
      value: () => ({ top: 160, bottom: 200, height: 40, width: 600, left: 0, right: 600 }),
      configurable: true,
    });
    Object.defineProperty(content, "getBoundingClientRect", {
      value: () => ({ top: 4, bottom: 180, height: 176, width: 600, left: 0, right: 600 }),
      configurable: true,
    });
    const origGetComputedStyle = mockDoc.doc.defaultView?.getComputedStyle;
    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      if (el === body) return { paddingBottom: "8px", position: "relative", bottom: "auto" } as CSSStyleDeclaration;
      if (el === bg) return { position: "absolute", bottom: "0px" } as CSSStyleDeclaration;
      if (el === bar) return { position: "fixed", bottom: "0px" } as CSSStyleDeclaration;
      if (el === content) return { position: "static", bottom: "auto" } as CSSStyleDeclaration;
      return origGetComputedStyle ? origGetComputedStyle(el) : ({} as CSSStyleDeclaration);
    });
    try {
      // Without skipping fixed/bottom-pinned absolute elements, `200 + 8 = 208` would grow forever.
      expect(measureEmailDocumentHeight(mockDoc.doc, 200)).toBe(200);
    } finally {
      styleSpy.mockRestore();
    }
  });

  it("halts consecutive resize-observer-only runaway growth loops while allowing media/width growth", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const { flushFrame } = createControlledRaf();
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    let currentDoc: Document | null = null;
    vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(
      () => currentDoc,
    );

    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html='<p>Auth0 code</p><img id="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">' openLink={() => {}} />);
    });

    const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const mockDoc = createIframeDoc({
      initialBodyHeight: 200,
      readyState: "complete",
      bodyHtml: '<p>Auth0 code</p><img id="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    });
    Object.defineProperty(frame, "clientHeight", {
      get: () => Number.parseInt(frame.style.height || "180", 10),
      configurable: true,
    });
    currentDoc = mockDoc.doc;

    await flushFrame();
    await flushFrame();
    expect(frame.style.height).toBe("200px");

    const docResizeObs = MockResizeObserver.instances.find(
      (obs) => obs.observed.has(mockDoc.doc.body) && obs.observed.has(mockDoc.doc.documentElement),
    )!;
    expect(docResizeObs).toBeDefined();

    // Simulate a pathological layout growing +12px on every resize observer tick.
    let syntheticHeight = 200;
    for (let i = 0; i < 12; i += 1) {
      syntheticHeight += 12;
      mockDoc.setHeights(syntheticHeight);
      await act(async () => {
        docResizeObs.trigger();
      });
      await flushFrame();
    }
    // Circuit breaker halts runaway growth after 4 consecutive rapid resize-only increments (200 + 4*12 = 248).
    expect(Number.parseInt(frame.style.height, 10)).toBe(248);

    // An actual image load resets the breaker and allows legitimate expansion.
    const logo = mockDoc.doc.getElementById("logo") as HTMLImageElement;
    mockDoc.setHeights(420);
    await act(async () => {
      logo.dispatchEvent(new Event("load"));
    });
    await flushFrame();
    expect(frame.style.height).toBe("420px");
  });
});

/** Sanitizes `html` like the reader does and mounts its body into the test document. */
function mount(html: string) {
  const { document: doc } = prepareEmailHtml(html, { allowRemoteImages: false });
  document.body.innerHTML = doc.slice(doc.indexOf("<body>") + 6, doc.lastIndexOf("</body>"));
  return (id: string) => document.getElementById(id);
}

describe("links never navigate the frame", () => {
  it("moves every link target off href, including SVG and image maps", () => {
    const el = mount(`
      <a id="a" href=" https://example.com/a "><span id="inner">x</span></a>
      <map name="m"><area id="area" href="https://example.com/area"></map>
      <svg><a id="svg" href="https://example.com/svg"><text id="svgtext">t</text></a></svg>
      <svg><a id="xl" xlink:href="https://example.com/xl"><text id="xltext">t</text></a></svg>
      <a id="frag" href="#section">jump</a>
      <a id="nohref">plain</a>
      <p id="p">text</p>`);
    for (const node of document.querySelectorAll("a, area")) {
      expect(node.hasAttribute("href"), node.id).toBe(false);
      expect(node.hasAttribute("xlink:href"), node.id).toBe(false);
    }
    expect(el("a")!.getAttribute("tabindex")).toBe("0");
    expect(linkTargetForClick(el("inner"))).toEqual({ kind: "external", url: "https://example.com/a" });
    expect(linkTargetForClick(el("area"))).toEqual({ kind: "external", url: "https://example.com/area" });
    expect(linkTargetForClick(el("svgtext"))).toEqual({ kind: "external", url: "https://example.com/svg" });
    expect(linkTargetForClick(el("xltext"))).toEqual({ kind: "external", url: "https://example.com/xl" });
    expect(linkTargetForClick(el("frag"))).toEqual({ kind: "in-page", fragment: "section" });
    expect(linkTargetForClick(el("nohref"))).toBeNull();
    expect(linkTargetForClick(el("p"))).toBeNull();
    expect(linkTargetForClick(null)).toBeNull();
  });

  it("strips href from MathML and other non-link elements", () => {
    const el = mount(`
      <math><mi id="mi" href="https://evil.example/m">Click</mi></math>
      <svg><use id="use-remote" href="https://evil.example/s.svg#x"></use><use id="use-local" href="#shape"></use></svg>`);
    expect(el("mi")!.hasAttribute("href")).toBe(false);
    expect(linkTargetForClick(el("mi"))).toBeNull();
    // DOMPurify drops SVG <use> altogether.
    expect(document.querySelector("use")).toBeNull();
    expect(document.querySelector("[href]")).toBeNull();
  });

  it("an inner link without href can't hand the click to an outer link", () => {
    const el = mount('<a href="https://evil.example/x"><svg><a><text id="t">Click</text></a></svg></a>');
    expect(el("t")).toBeTruthy();
    expect(document.querySelector("[href]")).toBeNull();
    // Resolves to the outer link, which can only open through open_email_link's allowlist.
    expect(linkTargetForClick(el("t"))).toEqual({ kind: "external", url: "https://evil.example/x" });
  });

  it("treats empty and bare-# links as no-ops", () => {
    const el = mount('<a id="empty" href="">e</a><a id="spaces" href="   ">s</a><a id="hash" href="#">h</a>');
    for (const id of ["empty", "spaces", "hash"]) {
      expect(linkTargetForClick(el(id)), id).toEqual({ kind: "external", url: null });
    }
  });
});
