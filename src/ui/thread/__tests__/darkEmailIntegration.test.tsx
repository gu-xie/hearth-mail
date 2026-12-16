// @vitest-environment jsdom
// @ts-expect-error Vitest executes in Node; tsconfig omits @types/node.
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  hearthApi,
  type AppConfig,
  type DarkEmailSenderPref,
  type FetchedThread,
  type Message,
} from "../../../contracts";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_CONFIG } from "../../../demoFallback";
import { buildForwardedHtmlPayload, extractForwardedHtml } from "../../compose/helpers";
import { ShortcutsHud, SplitInboxView, buildCommandPaletteItems } from "../../inbox";
import { PopoutHost } from "../../popout/PopoutHost";
import { setPlatformOverrideForTest } from "../../shared/platform";
import { HtmlEmailBody } from "../HtmlEmailBody";
import { ThreadView } from "../ThreadView";
import { DARK_EMAIL_STYLE_ID, HEARTH_BASE_STYLE_ATTR, clearDarkEmailCache, parseColor } from "../darkEmail";
import { prepareEmailHtml } from "../htmlEmail";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "popout-thread",
    listen: async () => () => {},
    isFullscreen: async () => false,
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 960, height: 720 }),
    setTitle: async () => {},
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
    onCloseRequested: async () => () => {},
    startDragging: async () => {},
    close: async () => {},
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

const LIGHT_NEWSLETTER_HTML = `<!doctype html><html><head><style>
  body { background-color: #ffffff; color: #222222; }
  .card { background-color: #f6f8fa; color: #1f2328; border: 1px solid #d0d7de; }
</style></head><body style="background-color:#ffffff;color:#222222">
  <div class="card" style="background-color:#f6f8fa;color:#1f2328;padding:16px">
    <h1 style="color:#111111">Weekly Digest</h1>
    <p style="color:#333333">Fresh notes for your reading queue.</p>
    <a id="story-link" href="https://example.com/story" style="color:#1a56db">Read story</a>
    <img src="https://cdn.example.com/photo.png" alt="Story banner" />
  </div>
</body></html>`;

const DARK_AWARE_HTML = `<!doctype html><html><head>
  <meta name="color-scheme" content="light dark">
  <meta name="supported-color-schemes" content="light dark">
  <style>
    body { background-color: #ffffff; color: #1f2328; }
    @media (prefers-color-scheme: dark) {
      body { background-color: #0d1117; color: #e6edf3; }
    }
  </style>
</head><body style="background-color:#ffffff;color:#1f2328">
  <p>Dark-aware announcement from Example Corp.</p>
</body></html>`;

const ALREADY_DARK_HTML = `<!doctype html><html><head><style>
  body { background-color: #101318; color: #e8ecf2; }
</style></head><body>
  <div class="dark-page" style="background-color:#101318;color:#e8ecf2;padding:24px">
    <p>Authored dark without media queries.</p>
  </div>
</body></html>`;

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    thread_id: "thr-1",
    account_id: "acc-1",
    provider_message_id: "pm-1",
    from_addr: { name: "Alice Rivera", email: "Alice@Example.com" },
    to_addrs: [{ name: "Sam Lee", email: "sam@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Weekly Digest",
    snippet: "Fresh notes for your reading queue.",
    body_text: "Fresh notes for your reading queue.",
    body_html: LIGHT_NEWSLETTER_HTML,
    sent_at: "2026-12-15T10:00:00Z",
    is_unread: false,
    is_draft: false,
    has_attachments: false,
    headers_json: null,
    label_ids: [],
    created_at: "2026-12-15T10:00:00Z",
    ...overrides,
  };
}

function makeFetchedThread(messages: Message[]): FetchedThread {
  const first = messages[0];
  return {
    thread: {
      id: first?.thread_id ?? "thr-1",
      account_id: first?.account_id ?? "acc-1",
      provider_thread_id: "pt-1",
      subject: first?.subject ?? "Weekly Digest",
      snippet: first?.snippet ?? "",
      participants: messages.map((m) => m.from_addr),
      category_id: "primary",
      is_unread: false,
      is_starred: false,
      is_archived: false,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: first?.sent_at ?? "2026-12-15T10:00:00Z",
      message_count: messages.length,
      label_ids: ["INBOX"],
      ai_confidence: null,
      ai_provider_id: null,
      created_at: first?.created_at ?? "2026-12-15T10:00:00Z",
      updated_at: first?.created_at ?? "2026-12-15T10:00:00Z",
    },
    labels: [],
    messages,
  };
}

/**
 * Installs a jsdom iframe `contentDocument` harness that parses `srcdoc` into a real
 * HTMLDocument with working `getComputedStyle`, `getBoundingClientRect`, and `styleSheets`.
 */
function installSrcdocIframeHarness() {
  const docMap = new WeakMap<HTMLIFrameElement, { srcdoc: string; doc: Document }>();
  const srcdocSets: Array<{ frame: HTMLIFrameElement; value: string }> = [];

  const origSetAttr = HTMLIFrameElement.prototype.setAttribute;
  vi.spyOn(HTMLIFrameElement.prototype, "setAttribute").mockImplementation(function (
    this: HTMLIFrameElement,
    name: string,
    value: string,
  ) {
    if (name.toLowerCase() === "srcdoc") {
      srcdocSets.push({ frame: this, value });
    }
    return origSetAttr.call(this, name, value);
  });

  const buildDoc = (srcdoc: string): Document => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(srcdoc, "text/html");
    const fakeWin = {
      getComputedStyle: (el: Element): CSSStyleDeclaration => {
        const base = window.getComputedStyle(el);
        const inlineStyle = (el as HTMLElement).style;
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === "backgroundColor") {
              // Check active `<style>` rules matching `body` if inline background isn't overridden
              const activeRuleBg = readActiveStyleProp(doc, el, "background-color");
              if (activeRuleBg) return activeRuleBg;
              if (inlineStyle?.backgroundColor) return inlineStyle.backgroundColor;
              if (
                el === doc.documentElement &&
                doc.querySelector(`style[${HEARTH_BASE_STYLE_ATTR}]`)
              ) {
                return "rgb(255, 255, 255)";
              }
              return target.backgroundColor || "rgba(0, 0, 0, 0)";
            }
            if (prop === "color") {
              const activeRuleColor = readActiveStyleProp(doc, el, "color");
              if (activeRuleColor) return activeRuleColor;
              if (inlineStyle?.color) return inlineStyle.color;
              return target.color || "rgb(31, 35, 40)";
            }
            const val = Reflect.get(target, prop, receiver);
            return typeof val === "function" ? val.bind(target) : val;
          },
        });
      },
      KeyboardEvent: window.KeyboardEvent,
    };

    Object.defineProperty(doc, "defaultView", {
      value: fakeWin,
      configurable: true,
    });
    Object.defineProperty(doc, "readyState", {
      value: "complete",
      configurable: true,
    });
    Object.defineProperty(doc.body, "scrollHeight", {
      value: 320,
      configurable: true,
    });
    Object.defineProperty(doc.body, "offsetHeight", {
      value: 320,
      configurable: true,
    });
    Object.defineProperty(doc.documentElement, "scrollHeight", {
      value: 320,
      configurable: true,
    });

    // Give elements non-zero bounding rects so `analyze` / `pageLightness` measure areas accurately.
    const rectFor = (el: Element) => {
      const tag = el.tagName.toLowerCase();
      if (el.classList.contains("dark-hdr")) {
        return { width: 600, height: 100, top: 0, left: 0, bottom: 100, right: 600, x: 0, y: 0, toJSON: () => ({}) };
      }
      if (el.classList.contains("dark-hero")) {
        return { width: 600, height: 160, top: 0, left: 0, bottom: 160, right: 600, x: 0, y: 0, toJSON: () => ({}) };
      }
      if (
        tag === "html" ||
        tag === "body" ||
        el.classList.contains("dark-page") ||
        (tag === "table" && el.getAttribute("width") === "100%")
      ) {
        return { width: 600, height: 400, top: 0, left: 0, bottom: 400, right: 600, x: 0, y: 0, toJSON: () => ({}) };
      }
      if (tag === "img") {
        const w = Number.parseFloat(el.getAttribute("width") ?? "0") || 0;
        const h = Number.parseFloat(el.getAttribute("height") ?? "0") || 0;
        return { width: w, height: h, top: 0, left: 0, bottom: h, right: w, x: 0, y: 0, toJSON: () => ({}) };
      }
      return { width: 560, height: 120, top: 10, left: 10, bottom: 130, right: 570, x: 10, y: 10, toJSON: () => ({}) };
    };
    const origGetBcr = Element.prototype.getBoundingClientRect;
    for (const el of [doc.documentElement, doc.body, ...doc.body.querySelectorAll("*")]) {
      if (el.getBoundingClientRect === origGetBcr) {
        Object.defineProperty(el, "getBoundingClientRect", {
          value: () => rectFor(el),
          configurable: true,
        });
      }
    }

    // Parse `<style>` tags into lightweight mock `styleSheets` supporting `@media (prefers-color-scheme: ...)`
    const sheets: Array<{ ownerNode: Element; cssRules: unknown[] }> = [];
    for (const styleEl of doc.querySelectorAll("style")) {
      const css = styleEl.textContent ?? "";
      const rules: unknown[] = [];
      const mediaRe = /@media\s*\(([^)]+)\)\s*\{([\s\S]*?)\}\s*\}/gi;
      let m: RegExpExecArray | null;
      while ((m = mediaRe.exec(css))) {
        const cond = `(${m[1].trim()})`;
        const inner = m[2];
        const mediaObj = { mediaText: cond };
        rules.push({
          media: mediaObj,
          conditionText: cond,
          cssText: `@media ${cond} { ${inner} }`,
          _innerCss: inner,
        });
      }
      sheets.push({ ownerNode: styleEl, cssRules: rules });
    }
    Object.defineProperty(doc, "styleSheets", {
      value: sheets,
      configurable: true,
    });

    return doc;
  };

  vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockImplementation(function (
    this: HTMLIFrameElement,
  ) {
    const srcdoc = this.getAttribute("srcdoc") ?? "";
    if (!srcdoc) return null;
    const cached = docMap.get(this);
    if (cached && cached.srcdoc === srcdoc) {
      return cached.doc;
    }
    const doc = buildDoc(srcdoc);
    docMap.set(this, { srcdoc, doc });
    return doc;
  });

  return {
    getDoc(frame: HTMLIFrameElement): Document | null {
      return frame.contentDocument;
    },
    srcdocSets,
  };
}

function readActiveStyleProp(doc: Document, el: Element, prop: string): string | null {
  const tag = el.tagName.toLowerCase();
  const sheets = doc.styleSheets as unknown as Array<{
    cssRules?: Array<{ media?: { mediaText: string }; _innerCss?: string }>;
  }>;
  if (sheets && tag === "body") {
    for (const sheet of sheets) {
      for (const rule of sheet.cssRules ?? []) {
        if (rule.media?.mediaText === "all" && rule._innerCss) {
          const match = new RegExp(`body\\s*\\{[^}]*${prop}\\s*:\\s*([^;!}]+)`, "i").exec(
            rule._innerCss,
          );
          if (match) return match[1].trim();
        }
      }
    }
  }
  return null;
}

describe("Dark email UI & reader integration", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    clearDarkEmailCache();
    setPlatformOverrideForTest(null);
    document.documentElement.dataset.theme = "dark";
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    delete document.documentElement.dataset.theme;
    setPlatformOverrideForTest(null);
    clearDarkEmailCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps light mode 100% unchanged: no data-hdm, no override stylesheet, no data-canvas, no toggle (AC #2, #22)", async () => {
    const harness = installSrcdocIframeHarness();
    document.documentElement.dataset.theme = "light";
    const thread = makeFetchedThread([makeMessage()]);

    await act(async () => {
      root.render(<ThreadView thread={thread} theme="light" darkEmailMode="needed" />);
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    const doc = harness.getDoc(frame)!;

    expect(canvas.hasAttribute("data-canvas")).toBe(false);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.querySelector("[data-hdm]")).toBeNull();
    expect(host.querySelector(".de-toggle")).toBeNull();
    expect(host.querySelector(".de-state")).toBeNull();
    expect(host.querySelector(".de-remember")).toBeNull();
  });

  it("leaves emails untouched when setting is Off in dark mode (AC #3, #22)", async () => {
    const harness = installSrcdocIframeHarness();
    const thread = makeFetchedThread([makeMessage()]);

    await act(async () => {
      root.render(<ThreadView thread={thread} theme="dark" darkEmailMode="off" />);
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    const doc = harness.getDoc(frame)!;

    expect(canvas.hasAttribute("data-canvas")).toBe(false);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.querySelector("[data-hdm]")).toBeNull();
    expect(host.querySelector(".de-toggle")).toBeNull();
  });

  it("detects dark support on RAW HTML before prepareEmailHtml strips <meta> and keeps FORBID_TAGS intact (AC #4, #5)", () => {
    const prepared = prepareEmailHtml(
      `${DARK_AWARE_HTML}<script>window.evil=1</script><form><input></form>`,
      { allowRemoteImages: false },
    );

    expect(prepared.darkSupport.supported).toBe(true);
    expect(prepared.darkSupport.via).toContain("meta");
    expect(prepared.document).not.toContain('name="color-scheme"');
    expect(prepared.document).not.toContain("<script");
    expect(prepared.document).not.toContain("<form");
    expect(prepared.document).not.toContain("<input");
  });

  it("adapts light emails in dark mode before reveal with zero white flash, accessible toggle, and in-place switch without reload or scroll loss (AC #1, #22, #23, #28, #37)", async () => {
    const harness = installSrcdocIframeHarness();
    const thread = makeFetchedThread([makeMessage()]);

    await act(async () => {
      root.render(<ThreadView thread={thread} theme="dark" darkEmailMode="needed" />);
    });

    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const doc = harness.getDoc(frame)!;

    expect(frame.classList.contains("is-measuring")).toBe(false);
    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    const injectedStyle = doc.getElementById(DARK_EMAIL_STYLE_ID) as HTMLStyleElement | null;
    expect(injectedStyle).not.toBeNull();
    expect(injectedStyle?.disabled).toBe(false);

    const toggle = host.querySelector<HTMLButtonElement>(".de-toggle")!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe("Show original colors");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("title")).toBe("Show original colors (H)");
    expect(toggle.textContent).toContain("Show original");

    // Simulate user scrolled partway down the reader and record srcdoc writes before toggling
    const scroller = host.querySelector<HTMLElement>(".reader-scroll")!;
    scroller.scrollTop = 185;
    const srcdocCountBefore = harness.srcdocSets.length;

    const t0 = performance.now();
    await act(async () => {
      toggle.click();
    });
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    // In-place toggle: NO srcdoc reload and scroll position preserved!
    expect(harness.srcdocSets.length).toBe(srcdocCountBefore);
    expect(scroller.scrollTop).toBe(185);
    expect(injectedStyle?.disabled).toBe(true);
    expect(canvas.hasAttribute("data-canvas")).toBe(false);
    expect(toggle.getAttribute("aria-label")).toBe("Show dark colors");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.textContent).toContain("Show dark");
    expect(host.querySelector(".de-state")?.textContent).toBe("Original colors");

    // Toggle back to dark in place
    await act(async () => {
      toggle.click();
    });
    expect(harness.srcdocSets.length).toBe(srcdocCountBefore);
    expect(injectedStyle?.disabled).toBe(false);
    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("uses sender's dark mode when mode=needed, shows SENDER'S DARK MODE chip, and hides toggle on already-dark emails (AC #4, #8, #22)", async () => {
    installSrcdocIframeHarness();
    const darkAwareThread = makeFetchedThread([
      makeMessage({ id: "msg-aware", body_html: DARK_AWARE_HTML }),
    ]);

    await act(async () => {
      root.render(<ThreadView thread={darkAwareThread} theme="dark" darkEmailMode="needed" />);
    });

    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    expect(canvas.getAttribute("data-canvas")).toBe("sender-dark");
    expect(host.querySelector(".de-state")?.textContent).toBe("Sender's dark mode");
    const toggle = host.querySelector<HTMLButtonElement>(".de-toggle")!;
    expect(toggle).not.toBeNull();

    // Toggling switches to the sender's light design
    await act(async () => {
      toggle.click();
    });
    expect(canvas.hasAttribute("data-canvas")).toBe(false);
    expect(host.querySelector(".de-state")?.textContent).toBe("Original colors");

    // Already-dark email without declared dark support: no toggle button
    const alreadyDarkThread = makeFetchedThread([
      makeMessage({ id: "msg-dark", body_html: ALREADY_DARK_HTML }),
    ]);
    await act(async () => {
      root.render(<ThreadView thread={alreadyDarkThread} theme="dark" darkEmailMode="needed" />);
    });
    expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas")).toBe(
      "sender-dark",
    );
    expect(host.querySelector(".de-toggle")).toBeNull();
  });

  it("handles H shortcut on reader and inside iframe, and blocks H in editable fields, modifiers, and Windows AltGr (AC #23, #24)", async () => {
    const harness = installSrcdocIframeHarness();
    const thread = makeFetchedThread([makeMessage()]);

    await act(async () => {
      root.render(
        <ThreadView
          thread={thread}
          theme="dark"
          darkEmailMode="needed"
          renderReplySlot={() => (
            <div>
              <input data-testid="reply-input" />
              <textarea data-testid="reply-textarea" />
              <div data-testid="reply-ce" contentEditable="true" suppressContentEditableWarning />
            </div>
          )}
        />,
      );
    });

    const toggle = () => host.querySelector<HTMLButtonElement>(".de-toggle")!;
    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const doc = harness.getDoc(frame)!;

    expect(toggle().getAttribute("aria-pressed")).toBe("false");

    // Plain H toggles to original
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true }));
    });
    expect(toggle().getAttribute("aria-pressed")).toBe("true");

    // H from INSIDE the iframe forwards to host and toggles back to dark
    await act(async () => {
      doc.body.dispatchEvent(new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true }));
    });
    expect(toggle().getAttribute("aria-pressed")).toBe("false");

    // Blocked in input, textarea, contenteditable
    for (const sel of ['[data-testid="reply-input"]', '[data-testid="reply-textarea"]', '[data-testid="reply-ce"]']) {
      const el = host.querySelector<HTMLElement>(sel)!;
      el.focus();
      const evt = new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true });
      await act(async () => {
        el.dispatchEvent(evt);
      });
      expect(evt.defaultPrevented, sel).toBe(false);
      expect(toggle().getAttribute("aria-pressed"), sel).toBe("false");
    }
    (document.activeElement as HTMLElement | null)?.blur?.();

    // Blocked with Meta, Ctrl, Alt, Shift, and Windows AltGr (ctrlKey + altKey, with/without modifierAltGraph)
    setPlatformOverrideForTest("windows");
    const modifierCases: KeyboardEventInit[] = [
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true },
      { ctrlKey: true, altKey: true },
      { ctrlKey: true, altKey: true, modifierAltGraph: true },
    ];
    for (const mods of modifierCases) {
      const evt = new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true, ...mods });
      await act(async () => {
        document.body.dispatchEvent(evt);
      });
      expect(evt.defaultPrevented).toBe(false);
      expect(toggle().getAttribute("aria-pressed")).toBe("false");

      // Also blocked inside iframe with Windows AltGr
      const iframeEvt = new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true, ...mods });
      await act(async () => {
        doc.body.dispatchEvent(iframeEvt);
      });
      expect(iframeEvt.defaultPrevented).toBe(false);
      expect(toggle().getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("isolates per-message toggles and persists Remember / Forget per lowercase sender address (AC #25, #26)", async () => {
    installSrcdocIframeHarness();
    const msg1 = makeMessage({
      id: "msg-alice",
      from_addr: { name: "Alice Rivera", email: "Alice@Example.com" },
      is_unread: true,
    });
    const msg2 = makeMessage({
      id: "msg-bob",
      from_addr: { name: "Bob Chen", email: "bob@example.com" },
      is_unread: true,
    });
    const thread = makeFetchedThread([msg1, msg2]);

    let senderPrefs: Record<string, DarkEmailSenderPref> = {};
    const onSetSenderPref = vi.fn((senderEmail: string, pref: DarkEmailSenderPref | null) => {
      if (pref === null) {
        const next = { ...senderPrefs };
        delete next[senderEmail];
        senderPrefs = next;
      } else {
        senderPrefs = { ...senderPrefs, [senderEmail]: pref };
      }
    });

    const rerender = async () => {
      await act(async () => {
        root.render(
          <ThreadView
            thread={thread}
            theme="dark"
            darkEmailMode="needed"
            darkEmailSenderPrefs={senderPrefs}
            onSetDarkEmailSenderPref={onSetSenderPref}
          />,
        );
      });
    };

    await rerender();

    const toggleAlice = () => host.querySelector<HTMLButtonElement>('[data-testid="de-toggle-msg-alice"]')!;
    const toggleBob = () => host.querySelector<HTMLButtonElement>('[data-testid="de-toggle-msg-bob"]')!;
    expect(toggleAlice().getAttribute("aria-pressed")).toBe("false");
    expect(toggleBob().getAttribute("aria-pressed")).toBe("false");

    // Toggling Alice does NOT affect Bob
    await act(async () => {
      toggleAlice().click();
    });
    expect(toggleAlice().getAttribute("aria-pressed")).toBe("true");
    expect(toggleBob().getAttribute("aria-pressed")).toBe("false");

    // Inline Remember prompt appears under Alice's header
    const rememberBar = host.querySelector<HTMLElement>('[data-testid="de-remember-msg-alice"]')!;
    expect(rememberBar).not.toBeNull();
    expect(rememberBar.textContent).toContain("Always show original colors from Alice Rivera?");
    const rememberBtn = rememberBar.querySelector("button")!;
    expect(rememberBtn.textContent).toBe("Remember");

    await act(async () => {
      rememberBtn.click();
    });
    expect(onSetSenderPref).toHaveBeenCalledWith("alice@example.com", "original");

    // Re-render with updated persisted prefs: remembered line + Forget button appear
    await rerender();
    const rememberedBar = host.querySelector<HTMLElement>('[data-testid="de-remember-msg-alice"]')!;
    expect(rememberedBar.textContent).toContain("Remembered for Alice Rivera: original colors");
    const forgetBtn = rememberedBar.querySelector("button")!;
    expect(forgetBtn.textContent).toBe("Forget");

    // New thread from ALICE@EXAMPLE.COM opens directly in original colors
    const laterAliceThread = makeFetchedThread([
      makeMessage({
        id: "msg-alice-2",
        thread_id: "thr-2",
        from_addr: { name: "Alice Rivera", email: "ALICE@EXAMPLE.COM" },
      }),
    ]);
    await act(async () => {
      root.render(
        <ThreadView
          thread={laterAliceThread}
          theme="dark"
          darkEmailMode="needed"
          darkEmailSenderPrefs={senderPrefs}
          onSetDarkEmailSenderPref={onSetSenderPref}
        />,
      );
    });
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="de-toggle-msg-alice-2"]')?.getAttribute("aria-pressed"),
    ).toBe("true");

    // Clicking Forget clears preference and switches back to dark
    const laterForget = host.querySelector<HTMLButtonElement>('[data-testid="de-remember-msg-alice-2"] button')!;
    await act(async () => {
      laterForget.click();
    });
    expect(onSetSenderPref).toHaveBeenCalledWith("alice@example.com", null);

    await act(async () => {
      root.render(
        <ThreadView
          thread={laterAliceThread}
          theme="dark"
          darkEmailMode="needed"
          darkEmailSenderPrefs={senderPrefs}
          onSetDarkEmailSenderPref={onSetSenderPref}
        />,
      );
    });
    expect(
      host.querySelector<HTMLButtonElement>('[data-testid="de-toggle-msg-alice-2"]')?.getAttribute("aria-pressed"),
    ).toBe("false");
    expect(host.querySelector('[data-testid="de-remember-msg-alice-2"]')).toBeNull();
  });

  it("shows no toggle for plain-text messages and ignores H (AC #19, #22)", async () => {
    const plainThread = makeFetchedThread([
      makeMessage({ id: "msg-plain", body_html: null, body_text: "Just plain text." }),
    ]);

    await act(async () => {
      root.render(<ThreadView thread={plainThread} theme="dark" darkEmailMode="needed" />);
    });

    expect(host.querySelector(".msg-body")?.textContent).toContain("Just plain text.");
    expect(host.querySelector(".de-toggle")).toBeNull();
    expect(host.querySelector(".de-state")).toBeNull();
    expect(host.querySelector(".de-remember")).toBeNull();

    const evt = new KeyboardEvent("keydown", { key: "h", bubbles: true, cancelable: true });
    await act(async () => {
      document.body.dispatchEvent(evt);
    });
    expect(evt.defaultPrevented).toBe(false);
  });

  it("updates open messages immediately when documentElement[data-theme] toggles between dark and light (AC #33)", async () => {
    const harness = installSrcdocIframeHarness();
    document.documentElement.dataset.theme = "dark";
    const thread = makeFetchedThread([makeMessage()]);

    // Omit explicit `theme` prop so ThreadView & HtmlEmailBody observe `data-theme`
    await act(async () => {
      root.render(<ThreadView thread={thread} darkEmailMode="needed" />);
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    const doc = harness.getDoc(frame)!;

    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
    expect(host.querySelector(".de-toggle")).not.toBeNull();

    // Switch to light via `data-theme` (as `L` shortcut / Settings does)
    await act(async () => {
      document.documentElement.dataset.theme = "light";
      await Promise.resolve();
    });

    expect(canvas.hasAttribute("data-canvas")).toBe(false);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.querySelector("[data-hdm]")).toBeNull();
    expect(host.querySelector(".de-toggle")).toBeNull();

    // Switch back to dark: re-adapts immediately
    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      await Promise.resolve();
    });

    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
    expect(host.querySelector(".de-toggle")).not.toBeNull();
  });

  it("keeps link click handling and remote-images banner working and re-adapts cleanly without white flash when loading remote images (AC #34)", async () => {
    const harness = installSrcdocIframeHarness();
    const openLink = vi.fn();

    await act(async () => {
      root.render(
        <HtmlEmailBody
          html={LIGHT_NEWSLETTER_HTML}
          messageId="msg-remote"
          loadRemoteImagesByDefault={false}
          theme="dark"
          darkEmailMode="needed"
          openLink={openLink}
        />,
      );
    });

    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const docBefore = harness.getDoc(frame)!;

    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    expect(docBefore.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
    expect(host.querySelector(".msg-images-banner")).not.toBeNull();

    // Link click inside adapted email still opens through openLink
    const link = docBefore.getElementById("story-link")!;
    await act(async () => {
      link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(openLink).toHaveBeenCalledWith("https://example.com/story");

    // Clicking "Load images" reloads with remote images allowed and stays dark without white flash
    const loadBtn = host.querySelector<HTMLButtonElement>(".msg-images-banner button")!;
    await act(async () => {
      loadBtn.click();
    });

    expect(host.querySelector(".msg-images-banner")).toBeNull();
    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    const docAfter = harness.getDoc(frame)!;
    expect(docAfter.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
    expect(frame.getAttribute("srcdoc")).toContain('src="https://cdn.example.com/photo.png"');
  });

  it("wires dark-email settings and sender prefs inside PopoutHost thread windows (AC #39)", async () => {
    const harness = installSrcdocIframeHarness();
    const popoutThread = makeFetchedThread([
      makeMessage({
        id: "msg-popout",
        thread_id: "thr-popout",
        from_addr: { name: "Dana Patel", email: "dana@example.com" },
      }),
    ]);
    const popoutConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      layout: {
        ...BROWSER_DEMO_CONFIG.layout,
        theme: "dark",
        dark_email_mode: "needed",
        dark_email_dim_images: false,
        dark_email_sender_prefs: {},
      },
    };

    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(popoutConfig);
    const saveConfigSpy = vi
      .spyOn(hearthApi, "saveConfig")
      .mockImplementation(async (next) => next);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "getThread").mockResolvedValue(popoutThread);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);

    await act(async () => {
      root.render(<PopoutHost route={{ kind: "thread", id: "thr-popout" }} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const canvas = host.querySelector<HTMLElement>(".msg-html-canvas")!;
    expect(canvas.getAttribute("data-canvas")).toBe("dark");
    expect(harness.getDoc(frame)?.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="de-toggle-msg-popout"]')!;
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle.click();
    });
    const rememberBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="de-remember-msg-popout"] button',
    )!;
    await act(async () => {
      rememberBtn.click();
    });

    expect(saveConfigSpy).toHaveBeenCalledTimes(1);
    expect(saveConfigSpy.mock.calls[0][0].layout.dark_email_sender_prefs).toEqual({
      "dana@example.com": "original",
    });
  });

  it("lists Show original colors (H) in ShortcutsHud and CommandPalette, and wires it in SplitInboxView (SPEC section 6)", async () => {
    installSrcdocIframeHarness();
    const hudHtml = renderToStaticMarkup(<ShortcutsHud open onClose={() => {}} />);
    expect(hudHtml).toContain("Show original colors");
    expect(hudHtml).toContain(">H<");

    const thread = makeFetchedThread([makeMessage()]);
    const onToggleOriginalColors = vi.fn();
    const paletteDark = buildCommandPaletteItems({
      selectedThread: thread.thread,
      categories: BROWSER_DEMO_CATEGORIES,
      accounts: BROWSER_DEMO_ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
      onToggleOriginalColors,
      canToggleOriginalColors: true,
      showingOriginalColors: false,
    });
    const item = paletteDark.find((i) => i.id === "toggle-original-colors")!;
    expect(item).toBeDefined();
    expect(item.label).toBe("Show original colors");
    expect(item.hint).toBe("H");
    item.run();
    expect(onToggleOriginalColors).toHaveBeenCalledTimes(1);

    const paletteOriginal = buildCommandPaletteItems({
      selectedThread: thread.thread,
      categories: BROWSER_DEMO_CATEGORIES,
      accounts: BROWSER_DEMO_ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
      onToggleOriginalColors,
      canToggleOriginalColors: true,
      showingOriginalColors: true,
    });
    expect(paletteOriginal.find((i) => i.id === "toggle-original-colors")?.label).toBe(
      "Show dark colors",
    );

    // SplitInboxView wires Command Palette action directly to ThreadView's active message
    await act(async () => {
      root.render(
        <SplitInboxView
          categories={BROWSER_DEMO_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={[thread.thread]}
          fetchedThreadsById={{ [thread.thread.id]: thread }}
          initialTheme="dark"
          darkEmailMode="needed"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });
    const toggleBtn = () => host.querySelector<HTMLButtonElement>(".de-toggle")!;
    expect(toggleBtn().getAttribute("aria-pressed")).toBe("false");

    // Open Command Palette (Cmd+K) and click "Show original colors"
    await act(async () => {
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    const paletteOptions = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    const showOrigOption = paletteOptions.find((el) =>
      el.textContent?.includes("Show original colors"),
    );
    expect(showOrigOption).toBeDefined();
    await act(async () => {
      showOrigOption!.click();
    });
    expect(toggleBtn().getAttribute("aria-pressed")).toBe("true");
  });

  it("never mutates message.body_html and preserves original light colors when forwarding an adapted message (AC #32)", async () => {
    installSrcdocIframeHarness();
    const msg = makeMessage({ body_html: LIGHT_NEWSLETTER_HTML });
    const snapshotBefore = msg.body_html;
    const forwardedBefore = extractForwardedHtml(msg)!;
    const thread = makeFetchedThread([msg]);

    await act(async () => {
      root.render(<ThreadView thread={thread} theme="dark" darkEmailMode="needed" />);
    });

    expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas")).toBe(
      "dark",
    );
    expect(msg.body_html).toBe(snapshotBefore);
    expect(msg.body_html).toContain("#f6f8fa");
    expect(msg.body_html).not.toContain("data-hdm");

    const forwardedHtml = extractForwardedHtml(msg)!;
    expect(forwardedHtml).toBe(forwardedBefore);
    expect(forwardedHtml).not.toContain("data-hdm");
    expect(forwardedHtml).not.toContain(DARK_EMAIL_STYLE_ID);

    const payload = buildForwardedHtmlPayload(msg)!;
    expect(payload.bodyHtml).toContain("Weekly Digest");
    expect(payload.bodyHtml).not.toContain("data-hdm");
  });

  it("bypasses stale cache when an inline data: logo finishes decoding after initial attach (AC #12)", async () => {
    const harness = installSrcdocIframeHarness();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const dataLogoHtml = `<!doctype html><html><body style="background-color:#ffffff;color:#1f2328">
      <img id="inline-logo" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" alt="Logo" />
      <p>Hello from Example Corp.</p>
    </body></html>`;

    await act(async () => {
      root.render(
        <HtmlEmailBody
          html={dataLogoHtml}
          messageId="msg-inline-logo"
          theme="dark"
          darkEmailMode="needed"
        />,
      );
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const doc = harness.getDoc(frame)!;
    const img = doc.getElementById("inline-logo") as HTMLImageElement;

    // Mock 2D canvas to return a transparent dark logo (50% transparent, dark opaque pixels)
    const pixels = new Uint8ClampedArray(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i += 1) {
      const o = i * 4;
      if (i % 2 === 0) {
        pixels[o + 3] = 0; // transparent
      } else {
        pixels[o] = 16;
        pixels[o + 1] = 18;
        pixels[o + 2] = 22;
        pixels[o + 3] = 255; // opaque dark pixel
      }
    }
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: () => {},
      getImageData: () => ({ data: pixels }),
    } as unknown as CanvasRenderingContext2D);

    // Initially adapted without canvas mock -> no logo chip in cached style
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent).not.toContain("#eceef1");

    // Simulate async decode completing for the inline data: logo
    Object.defineProperty(img, "getBoundingClientRect", {
      value: () => ({ width: 120, height: 32, top: 0, left: 0, bottom: 32, right: 120, x: 0, y: 0, toJSON: () => ({}) }),
      configurable: true,
    });
    await act(async () => {
      img.dispatchEvent(new Event("load"));
      const batch = rafQueue.splice(0);
      for (const cb of batch) cb(performance.now());
    });

    // Re-adaptation bypassed the stale cache and added the light rounded logo chip
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent).toContain("#eceef1");
  });

  it("classifies <body bgcolor='#111111'>, dark table emails, and light table emails accurately in ThreadView (AC #8, #22)", async () => {
    const harness = installSrcdocIframeHarness();

    // 1. Dark email with <body bgcolor="#111111">: already-dark, no toggle, html & body painted dark, untouched in light mode
    const darkBodyBgHtml =
      '<!doctype html><html><body bgcolor="#111111"><p style="color:#f0f2f5">Dark notice from ops@example.com</p></body></html>';
    const darkBodyThread = makeFetchedThread([
      makeMessage({ id: "msg-dark-body-bg", body_html: darkBodyBgHtml }),
    ]);

    await act(async () => {
      root.render(<ThreadView thread={darkBodyThread} theme="dark" darkEmailMode="needed" />);
    });
    const darkBodyFrame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const darkBodyDoc = harness.getDoc(darkBodyFrame)!;
    expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas")).toBe(
      "sender-dark",
    );
    expect(host.querySelector(".de-toggle")).toBeNull();
    expect(darkBodyDoc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(parseColor(darkBodyDoc.documentElement.style.getPropertyValue("background-color"))).toEqual({
      r: 17,
      g: 17,
      b: 17,
      a: 1,
    });
    expect(parseColor(darkBodyDoc.body.style.getPropertyValue("background-color"))).toEqual({
      r: 17,
      g: 17,
      b: 17,
      a: 1,
    });

    // Switch to light mode: restores html & body cleanly
    await act(async () => {
      root.render(<ThreadView thread={darkBodyThread} theme="light" darkEmailMode="needed" />);
    });
    expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.hasAttribute("data-canvas")).toBe(false);
    expect(darkBodyDoc.documentElement.style.getPropertyValue("background-color")).toBe("");
    expect(darkBodyDoc.body.style.getPropertyValue("background-color")).toBe("");

    // 2. Full-width dark table email (<table bgcolor="#111111"> and CSS dark table) -> already-dark, no toggle, html painted dark
    for (const [id, tableHtml] of [
      [
        "msg-dark-table-attr",
        '<!doctype html><html><body><table width="100%" bgcolor="#111111"><tr><td><p style="color:#e6e9ee">Dark table from team@example.com</p></td></tr></table></body></html>',
      ],
      [
        "msg-dark-table-css",
        '<!doctype html><html><body><table width="100%" style="background-color:#14171c"><tr><td><p style="color:#e6e9ee">CSS dark table from team@example.com</p></td></tr></table></body></html>',
      ],
    ] as const) {
      const thread = makeFetchedThread([makeMessage({ id, body_html: tableHtml })]);
      await act(async () => {
        root.render(<ThreadView thread={thread} theme="dark" darkEmailMode="needed" />);
      });
      const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
      const doc = harness.getDoc(frame)!;
      expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas"), id).toBe(
        "sender-dark",
      );
      expect(host.querySelector(".de-toggle"), id).toBeNull();
      expect(doc.getElementById(DARK_EMAIL_STYLE_ID), id).toBeNull();
      expect(doc.documentElement.style.getPropertyValue("background-color"), id).not.toBe("");
    }

    // 3. Light table-layout email (<table bgcolor="#ffffff">) -> adapted, toggle shown
    const lightTableHtml =
      '<!doctype html><html><body><table width="100%" bgcolor="#ffffff"><tr><td><p style="color:#222">Light invoice from billing@example.com</p></td></tr></table></body></html>';
    const lightTableThread = makeFetchedThread([
      makeMessage({ id: "msg-light-table", body_html: lightTableHtml }),
    ]);
    await act(async () => {
      root.render(<ThreadView thread={lightTableThread} theme="dark" darkEmailMode="needed" />);
    });
    const lightFrame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas")).toBe("dark");
    expect(harness.getDoc(lightFrame)?.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
    expect(host.querySelector(".de-toggle")).not.toBeNull();

    // 4. Light transparent-body email with 25% nested dark header or 40% dark hero -> stays adapted with toggle shown
    for (const [id, partialDarkHtml] of [
      [
        "msg-nested-dark-header",
        '<!doctype html><html><body><table class="dark-hdr" bgcolor="#1f3a5f"><tr><td class="dark-hdr" bgcolor="#1f3a5f"><p style="color:#ffffff">Header</p></td></tr></table><p style="color:#222">Main copy from team@example.com</p></body></html>',
      ],
      [
        "msg-dark-hero-banner",
        '<!doctype html><html><body><div class="dark-hero" style="background-color:#14171c;color:#ffffff">Hero banner</div><p style="color:#222">Main copy from news@example.com</p></body></html>',
      ],
    ] as const) {
      const thread = makeFetchedThread([makeMessage({ id, body_html: partialDarkHtml })]);
      await act(async () => {
        root.render(<ThreadView thread={thread} theme="dark" darkEmailMode="needed" />);
      });
      const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
      expect(host.querySelector<HTMLElement>(".msg-html-canvas")?.getAttribute("data-canvas"), id).toBe(
        "dark",
      );
      expect(harness.getDoc(frame)?.getElementById(DARK_EMAIL_STYLE_ID), id).not.toBeNull();
      expect(host.querySelector(".de-toggle"), id).not.toBeNull();
    }
  });

  it("repaints html background in authored-dark mode and restores on toggle/light in both ThreadView and PopoutHost", async () => {
    const harness = installSrcdocIframeHarness();
    const darkAwareThread = makeFetchedThread([
      makeMessage({ id: "msg-aware-bg", thread_id: "thr-aware-bg", body_html: DARK_AWARE_HTML }),
    ]);

    // Reader (ThreadView)
    await act(async () => {
      root.render(<ThreadView thread={darkAwareThread} theme="dark" darkEmailMode="needed" />);
    });
    const readerFrame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const readerDoc = harness.getDoc(readerFrame)!;
    expect(parseColor(readerDoc.documentElement.style.getPropertyValue("background-color"))).toEqual({
      r: 13,
      g: 17,
      b: 23,
      a: 1,
    });

    // Toggle to original light -> html background restored
    const toggle = host.querySelector<HTMLButtonElement>(".de-toggle")!;
    await act(async () => {
      toggle.click();
    });
    expect(readerDoc.documentElement.style.getPropertyValue("background-color")).toBe("");

    // Toggle back to authored dark -> html background repainted dark
    await act(async () => {
      toggle.click();
    });
    expect(parseColor(readerDoc.documentElement.style.getPropertyValue("background-color"))).toEqual({
      r: 13,
      g: 17,
      b: 23,
      a: 1,
    });

    // PopoutHost: identical behaviour
    const popoutConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      layout: {
        ...BROWSER_DEMO_CONFIG.layout,
        theme: "dark",
        dark_email_mode: "needed",
        dark_email_dim_images: false,
        dark_email_sender_prefs: {},
      },
    };
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(popoutConfig);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "getThread").mockResolvedValue(darkAwareThread);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);

    await act(async () => {
      root.render(<PopoutHost route={{ kind: "thread", id: "thr-aware-bg" }} />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const popoutFrame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const popoutDoc = harness.getDoc(popoutFrame)!;
    expect(parseColor(popoutDoc.documentElement.style.getPropertyValue("background-color"))).toEqual({
      r: 13,
      g: 17,
      b: 23,
      a: 1,
    });
  });

  it("re-adapts and applies soft plate when an un-dimensioned remote logo finishes loading (zero canvas reads)", async () => {
    const harness = installSrcdocIframeHarness();
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const remoteLogoHtml = `<!doctype html><html><body style="background-color:#ffffff;color:#1f2328">
      <img id="remote-logo" src="https://cdn.example.com/brand-logo.png" alt="Example Brand" />
      <img id="remote-photo" src="https://cdn.example.com/hero-photo.jpg" alt="Hero" />
      <p>Verification code from no-reply@example.com.</p>
    </body></html>`;

    const canvasSpy = vi.spyOn(HTMLCanvasElement.prototype, "getContext");

    await act(async () => {
      root.render(
        <HtmlEmailBody
          html={remoteLogoHtml}
          messageId="msg-remote-logo"
          theme="dark"
          darkEmailMode="needed"
          loadRemoteImagesByDefault={true}
        />,
      );
    });

    const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
    const doc = harness.getDoc(frame)!;
    const logo = doc.getElementById("remote-logo") as HTMLImageElement;
    const photo = doc.getElementById("remote-photo") as HTMLImageElement;

    // Initially 0x0 -> no soft plate yet
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent).not.toContain(
      "rgba(236,238,241,0.88)",
    );

    // Remote logo and photo finish loading
    Object.defineProperty(logo, "getBoundingClientRect", {
      value: () => ({ width: 180, height: 40, top: 0, left: 0, bottom: 40, right: 180, x: 0, y: 0, toJSON: () => ({}) }),
      configurable: true,
    });
    Object.defineProperty(photo, "getBoundingClientRect", {
      value: () => ({ width: 260, height: 150, top: 0, left: 0, bottom: 150, right: 260, x: 0, y: 0, toJSON: () => ({}) }),
      configurable: true,
    });

    await act(async () => {
      logo.dispatchEvent(new Event("load"));
      photo.dispatchEvent(new Event("load"));
      const batch = rafQueue.splice(0);
      for (const cb of batch) cb(performance.now());
    });

    const css = doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent ?? "";
    const logoId = logo.getAttribute("data-hdm");
    expect(logoId).not.toBeNull();
    expect(css).toContain(
      `[data-hdm="${logoId}"]{background:rgba(236,238,241,0.88) !important;border-radius:6px !important;padding:3px 6px !important;box-sizing:content-box !important}`,
    );
    expect(photo.getAttribute("data-hdm")).toBeNull();
    // Zero canvas inspection for remote images
    expect(canvasSpy).not.toHaveBeenCalled();
  });

  it("disables canvas and toggle transitions under prefers-reduced-motion: reduce (AC #38)", () => {
    const css = readFileSync("src/ui/thread/thread.css", "utf8");
    const reducedBlock = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/);
    expect(reducedBlock).not.toBeNull();
    expect(reducedBlock![1]).toContain(".msg-html-canvas");
    expect(reducedBlock![1]).toContain(".de-toggle");
    expect(reducedBlock![1]).toContain("transition: none");
  });
});
