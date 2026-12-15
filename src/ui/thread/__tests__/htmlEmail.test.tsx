// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HtmlEmailBody, linkTargetForClick } from "../HtmlEmailBody";
import { hasRenderableHtml, prepareEmailHtml } from "../htmlEmail";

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

  it("holds back obfuscated, relative and SVG image sources and disables DNS prefetch", () => {
    const tricky = [
      '<img src="ht&#9;tps://track.example.com/a.gif">',
      '<img src="&#1;https://track.example.com/b.gif">',
      '<img src="//track.example.com/c.gif">',
      '<img src="cid:logo@example.com">',
      '<svg><image href="https://track.example.com/d.png"></image></svg>',
      '<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">',
    ].join("");
    const blocked = prepareEmailHtml(tricky, { allowRemoteImages: false });
    expect(blocked.blockedRemoteImages).toBe(5);
    expect(blocked.document).not.toMatch(/\s(src|href)="[^"]*track\.example\.com/);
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
});

describe("HtmlEmailBody", () => {
  let root: Root | null = null;
  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";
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
