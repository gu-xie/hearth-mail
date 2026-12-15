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
    expect(doc).toContain('href="https://example.com/post"');
    expect(doc).toContain(".hero { color: #333 }");
    expect(doc).toContain(
      "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:\"",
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
    expect(doc).toContain('href="https://example.com/x"');
    expect(doc).toContain('rel="noopener noreferrer"');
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

  it("renders a script-free sandboxed frame and loads images on request", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<HtmlEmailBody html={NEWSLETTER} openLink={() => {}} />);
    });

    const frame = document.querySelector("iframe.msg-html-frame") as HTMLIFrameElement;
    expect(frame).toBeTruthy();
    expect(frame.getAttribute("sandbox")).toBe("allow-same-origin");
    expect(frame.getAttribute("srcdoc")).toContain("data-hearth-src");
    expect(document.body.textContent).toContain("Remote images are hidden");

    const loadBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent === "Load images",
    )!;
    await act(async () => loadBtn.click());
    expect(document.body.textContent).not.toContain("Remote images are hidden");
    expect(frame.getAttribute("srcdoc")).toContain('src="https://cdn.example.com/hero.png"');
  });
});

describe("linkTargetForClick", () => {
  it("resolves HTML anchors, image-map areas and SVG links", () => {
    document.body.innerHTML = `
      <a id="a" href=" https://example.com/a "><span id="inner">x</span></a>
      <map name="m"><area id="area" href="https://example.com/area"></map>
      <svg><a id="svg" href="https://example.com/svg"><text id="svgtext">t</text></a></svg>
      <svg><a id="xl" xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="https://example.com/xl"><text id="xltext">t</text></a></svg>
      <a id="frag" href="#section">jump</a>
      <a id="nohref">plain</a>
      <p id="p">text</p>`;
    const el = (id: string) => document.getElementById(id);
    expect(linkTargetForClick(el("inner"))).toEqual({ kind: "external", url: "https://example.com/a" });
    expect(linkTargetForClick(el("area"))).toEqual({ kind: "external", url: "https://example.com/area" });
    expect(linkTargetForClick(el("svgtext"))).toEqual({ kind: "external", url: "https://example.com/svg" });
    expect(linkTargetForClick(el("xltext"))).toEqual({ kind: "external", url: "https://example.com/xl" });
    expect(linkTargetForClick(el("frag"))).toEqual({ kind: "in-page" });
    expect(linkTargetForClick(el("nohref"))).toBeNull();
    expect(linkTargetForClick(el("p"))).toBeNull();
    expect(linkTargetForClick(null)).toBeNull();
  });

  it("never lets an inner link without href hand the click to an outer link", () => {
    // Survives DOMPurify unchanged; the inner SVG <a> has no href.
    const { document: doc } = prepareEmailHtml(
      '<a href="https://evil.example/x"><svg><a><text id="t">Click</text></a></svg></a>',
      { allowRemoteImages: false },
    );
    document.body.innerHTML = doc.slice(doc.indexOf("<body>") + 6, doc.indexOf("</body>"));
    const text = document.getElementById("t");
    expect(text).toBeTruthy();
    // Resolved to the outer link (so the frame navigation is cancelled and the URL goes
    // through open_email_link's allowlist) instead of null.
    expect(linkTargetForClick(text)).toEqual({ kind: "external", url: "https://evil.example/x" });
  });

  it("cancels empty and bare-# links instead of navigating the frame", () => {
    document.body.innerHTML = `
      <a id="empty" href="">e</a>
      <a id="spaces" href="   ">s</a>
      <a id="hash" href="#">h</a>`;
    for (const id of ["empty", "spaces", "hash"]) {
      expect(linkTargetForClick(document.getElementById(id)), id).toEqual({ kind: "external", url: null });
    }
  });
});
