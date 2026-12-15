// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HtmlEmailBody } from "../HtmlEmailBody";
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
