// @vitest-environment jsdom
import { act, createRef, StrictMode, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Editor } from "@tiptap/react";
import type {
  DraftRequest,
  DraftResponse,
  OutboxItem,
  PrivacyBadge,
  QueueSendResult,
  QueuedSendRequest,
  UndoQueuedSendResult,
} from "../contracts";
import { hearthApi } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { SlashMenu } from "../ui/compose/SlashMenu";
import { InlineDiffBar } from "../ui/compose/InlineDiffBar";
import {
  RichTextEditor,
  hasLiveEditorView,
  type RichTextEditorHandle,
} from "../ui/compose/RichTextEditor";
import {
  useGhostAutocomplete,
  type ComposeBodyAdapter,
  type UseGhostAutocompleteResult,
} from "../ui/compose/useGhostAutocomplete";
import { editField, isEditorEnabled } from "../ui/compose/__tests__/editorTestUtils";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    startDragging: async () => undefined,
    listen: async () => () => {},
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

import { App } from "../App";

const LOCAL_MAC_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  label: "Stays on this Mac",
  host: "127.0.0.1",
  leaves_device: false,
  is_cloud: false,
};

function setNavigatorPlatform(platform: string) {
  Object.defineProperty(navigator, "platform", {
    value: platform,
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgent", {
    value:
      platform === "Win32"
        ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
        : "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)",
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgentData", {
    value: undefined,
    configurable: true,
  });
}

async function settleUntil(check: () => boolean | Promise<boolean>, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check()) && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  expect(await check()).toBe(true);
}

function mockTauriAppBase(outboxItems: OutboxItem[] = []) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    value: {},
    configurable: true,
    writable: true,
  });
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => BROWSER_DEMO_FETCHED[id]);
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
    ...BROWSER_DEMO_CONFIG,
    sending: { delay_seconds: 10 },
    onboarding: { completed: true },
  });
  vi.spyOn(hearthApi, "listOutbox").mockResolvedValue(outboxItems);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
  vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
  vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
    configured: true,
    source: "keychain",
    has_client_secret: true,
    hearth_oauth_available: true,
  });
  vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
    accounts: [],
    gmail_client: {
      configured: true,
      source: "keychain",
      has_client_secret: true,
      hearth_oauth_available: true,
    },
    demo_mode: false,
    checked_at: "2026-12-15T12:00:00Z",
  });
  vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
    status: "idle",
    current_version: "0.12.1",
  });
  vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
    macos_contacts: {
      supported: false,
      enabled: false,
      permission: "not_determined",
      synced_count: 0,
    },
    google_people: [],
    google_contacts_reconnect_prompt: {
      should_show: false,
      dismissed: false,
      accounts: [],
    },
  });
}

describe("Compose polish after PR #169 re-check (R1, P1, P2, TipTap guard)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    setNavigatorPlatform("MacIntel");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    localStorage.clear();
    setNavigatorPlatform("MacIntel");
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("R1 (browser demo, Mac): undo-send suppresses top 'Moved back to drafts', shows bottom-centre 'Send undone · back in Drafts' for 3s, then dismisses", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      shouldAdvanceTime: true,
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector('button[aria-label="Reply"]')));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));
    await editField(container.querySelector<HTMLElement>(".ai-draft-editor")!, "Checking undo toast slot");

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ai-draft-card .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));

    // Undo via bottom-centre toast
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-delay-toast-undo"]')!.click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-delay-toast"]') === null &&
        Boolean(container.querySelector('[data-testid="send-undone-toast"]')) &&
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")),
    );

    // No top "Moved back to drafts" toast covering thread subject
    expect(container.querySelector(".sent-notice")).toBeNull();

    // Confirmation sits in the bottom-centre send-delay toast slot
    const undoneToast = container.querySelector<HTMLElement>('[data-testid="send-undone-toast"]')!;
    expect(undoneToast.textContent).toBe("Send undone · back in Drafts");
    expect(undoneToast.classList.contains("send-delay-toast")).toBe(true);
    expect(undoneToast.classList.contains("sent-notice")).toBe(false);

    // Still visible at 2.5s, then dismissed after 3s
    await act(async () => {
      vi.advanceTimersByTime(2_500);
    });
    expect(container.querySelector('[data-testid="send-undone-toast"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(container.querySelector('[data-testid="send-undone-toast"]')).toBeNull();

    // Exit fallback unmounts it completely
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector(".send-undone-toast")).toBeNull();
  });

  it("R1 (Tauri, Windows + reduced motion): Ctrl+Z undo-send shows bottom-centre 'Send undone · back in Drafts' without top toast and dismisses immediately at 3s", async () => {
    setNavigatorPlatform("Win32");
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      shouldAdvanceTime: true,
    });
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    mockTauriAppBase();
    const queuedReqs: QueuedSendRequest[] = [];
    vi.spyOn(hearthApi, "queueSend").mockImplementation(async (req): Promise<QueueSendResult> => {
      queuedReqs.push(req);
      return {
        id: "q-r1-win",
        idempotency_key: req.idempotency_key ?? "idem-r1-win",
        status: "queued",
        delay_seconds: 10,
        send_at: new Date(Date.now() + 10_000).toISOString(),
        send_result: null,
      };
    });
    vi.spyOn(hearthApi, "undoQueuedSend").mockImplementation(
      async (id): Promise<UndoQueuedSendResult> => {
        const last = queuedReqs[0];
        return {
          id,
          account_id: last.account_id,
          draft_id: last.draft_id ?? null,
          kind: "new",
          request: {
            account_id: last.account_id,
            to: last.to,
            cc: last.cc,
            bcc: last.bcc,
            subject: last.subject,
            body_text: last.body_text,
            body_html: last.body_html ?? null,
            user_confirmed_send: true,
          },
        };
      },
    );

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));
    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "jordan@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Windows R1 check");
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Body text");

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(container.querySelector('[data-testid="send-delay-toast"]')?.textContent).toContain(
      "Undo Ctrl+Z",
    );

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settleUntil(
      () =>
        Boolean(container.querySelector('[data-testid="send-undone-toast"]')) &&
        Boolean(container.querySelector(".hearth-compose-root.is-open")),
    );

    expect(container.querySelector(".sent-notice")).toBeNull();
    expect(container.querySelector('[data-testid="send-undone-toast"]')?.textContent).toBe(
      "Send undone · back in Drafts",
    );

    // Under reduced motion, at 3000ms it dismisses and unmounts without waiting for an exit transition
    await act(async () => {
      vi.advanceTimersByTime(3_050);
    });
    expect(container.querySelector(".send-undone-toast")).toBeNull();
  });

  it("R1 (Outbox): undo from Outbox (where nothing reopens) keeps 'Moved back to drafts' top toast", async () => {
    const outboxRow: OutboxItem = {
      id: "q-outbox-only",
      idempotency_key: "idem-outbox-only",
      account_id: BROWSER_DEMO_ACCOUNTS[0].id,
      draft_id: null,
      kind: "new",
      to: [{ name: "Maya", email: "maya@example.com" }],
      cc: [],
      bcc: [],
      subject: "Outbox undo",
      status: "queued",
      send_at: new Date(Date.now() + 20_000).toISOString(),
      attempts: 0,
      created_at: "2026-12-15T10:00:00Z",
      updated_at: "2026-12-15T10:00:00Z",
      thread_id: null,
    };
    mockTauriAppBase([outboxRow]);
    vi.spyOn(hearthApi, "undoQueuedSend").mockResolvedValue({
      id: outboxRow.id,
      account_id: outboxRow.account_id,
      draft_id: null,
      kind: "new",
      request: {
        account_id: outboxRow.account_id,
        to: outboxRow.to,
        cc: [],
        bcc: [],
        subject: outboxRow.subject,
        body_text: "Queued in outbox",
        body_html: "<p>Queued in outbox</p>",
        user_confirmed_send: true,
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="sidebar-sent-nav"]')));

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-sent-nav"]')!.click();
    });
    await settleUntil(() =>
      Boolean(container.querySelector('[data-testid="outbox-undo-q-outbox-only"]')),
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="outbox-undo-q-outbox-only"]')!
        .click();
    });
    await settleUntil(
      () => container.querySelector(".sent-notice")?.textContent === "Moved back to drafts",
    );
    expect(container.querySelector('[data-testid="send-undone-toast"]')).toBeNull();
    expect(container.querySelector(".hearth-compose-root.is-open")).toBeNull();
  });

  it("P1: SlashMenu portals to document.body, measures rendered offsetWidth/offsetHeight, and clamps horizontally and vertically on mount and filter changes", async () => {
    const origWidth = window.innerWidth;
    const origHeight = window.innerHeight;
    let mockMenuWidth = 340;
    let mockMenuHeight = 360;

    const widthSpy = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "slash-menu") return mockMenuWidth;
      return 0;
    });
    const heightSpy = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset?.testid === "slash-menu") return mockMenuHeight;
      return 0;
    });

    try {
      Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });

      const anchorNearRightAndBottom = { left: 1320, top: 300, bottom: 320 };
      await act(async () => {
        root.render(
          <div className="ai-draft-card" style={{ backdropFilter: "blur(12px)" }}>
            <SlashMenu
              open
              query=""
              anchorRect={anchorNearRightAndBottom}
              onSelect={() => {}}
              onClose={() => {}}
            />
          </div>,
        );
      });

      const menu = document.querySelector<HTMLElement>('[data-testid="slash-menu"]')!;
      expect(menu).not.toBeNull();
      // Portaled directly under document.body so backdrop-filter / transform ancestors cannot shift fixed coords
      expect(menu.parentElement).toBe(document.body);
      expect(container.querySelector('[data-testid="slash-menu"]')).toBeNull();

      // Clamped horizontally using measured width 340: 1440 - 340 - 8 = 1092
      expect(menu.style.left).toBe("1092px");
      // Neither below (326 + 360 = 686 > 592) nor above (300 - 360 - 6 = -66 < 8) fits -> clamped to 600 - 360 - 8 = 232
      expect(menu.style.top).toBe("232px");

      // Content/filter change shrinks rendered width & height -> re-measures and re-clamps
      mockMenuWidth = 260;
      mockMenuHeight = 120;
      await act(async () => {
        root.render(
          <div className="ai-draft-card" style={{ backdropFilter: "blur(12px)" }}>
            <SlashMenu
              open
              query="code"
              anchorRect={anchorNearRightAndBottom}
              onSelect={() => {}}
              onClose={() => {}}
            />
          </div>,
        );
      });

      // Re-clamped horizontally using new measured width 260: 1440 - 260 - 8 = 1172
      expect(menu.style.left).toBe("1172px");
      // Now fits below: 320 + 6 = 326 (326 + 120 = 446 <= 592)
      expect(menu.style.top).toBe("326px");
    } finally {
      widthSpy.mockRestore();
      heightSpy.mockRestore();
      Object.defineProperty(window, "innerWidth", { value: origWidth, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: origHeight, configurable: true });
    }
  });

  it("P2: InlineDiffBar uses single-row nowrap layout with ellipsizing status, non-shrinking keyboard-reachable buttons on Mac and Windows", async () => {
    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const css = readFileSync(resolve("src/ui/compose/editor.css"), "utf8");
    const diffBarBlock = css.match(/\.inline-diff-bar\s*\{[^}]*\}/)?.[0] ?? "";
    const statusBlock = css.match(/\.diff-bar-status\s*\{[^}]*\}/)?.[0] ?? "";
    const btnBlock = css.match(/\.diff-bar-btn\s*\{[^}]*\}/)?.[0] ?? "";

    expect(diffBarBlock).toContain("flex-wrap: nowrap");
    expect(statusBlock).toContain("min-width: 0");
    expect(statusBlock).toContain("overflow: hidden");
    expect(statusBlock).toContain("text-overflow: ellipsis");
    expect(statusBlock).toContain("white-space: nowrap");
    expect(btnBlock).toContain("flex-shrink: 0");

    const onAccept = vi.fn();
    const onReject = vi.fn();
    const onRetry = vi.fn();

    // Render on Windows to verify Ctrl+J / Enter labels and button keyboard reachability
    setNavigatorPlatform("Win32");
    await act(async () => {
      root.render(
        <InlineDiffBar
          session={{
            id: "diff-rewrite-1",
            kind: "whole",
            actionLabel: 'Ctrl+J · "make it shorter and more direct for executives"',
            phase: "review",
            originalHtml: "<p>Original text</p>",
            originalPlainText: "Original text",
            suggestedText: "Shorter text",
            retryPayload: { action: "custom", scope: "whole", instruction: "make it shorter" },
          }}
          privacyBadge={LOCAL_MAC_BADGE}
          onStop={() => {}}
          onRetry={onRetry}
          onReject={onReject}
          onAccept={onAccept}
        />,
      );
    });

    const bar = container.querySelector<HTMLElement>('[data-testid="inline-diff-bar"]')!;
    const status = bar.querySelector<HTMLElement>(".diff-bar-status")!;
    expect(status.getAttribute("title")).toBe(
      'Ctrl+J · "make it shorter and more direct for executives" · review the change',
    );

    const retryBtn = bar.querySelector<HTMLButtonElement>('[data-testid="diff-retry-btn"]')!;
    const rejectBtn = bar.querySelector<HTMLButtonElement>('[data-testid="diff-reject-btn"]')!;
    const acceptBtn = bar.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!;

    // Buttons remain focusable and keyboard-reachable
    for (const btn of [retryBtn, rejectBtn, acceptBtn]) {
      btn.focus();
      expect(document.activeElement).toBe(btn);
    }
    expect(acceptBtn.textContent).toContain("Accept");
    expect(acceptBtn.textContent).toContain("Enter");

    await act(async () => {
      bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(onAccept).toHaveBeenCalledTimes(1);

    await act(async () => {
      bar.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onReject).toHaveBeenCalledTimes(1);
  });

  it("TipTap guard: hasLiveEditorView, RichTextEditor handle, and useGhostAutocomplete never touch view/isFocused on destroyed or torn-down editors", async () => {
    // 1. Unit-test hasLiveEditorView with a TipTap-like throwing view getter when destroyed
    const viewGetterSpy = vi.fn(() => {
      throw new Error("[tiptap error]: The editor view is not available.");
    });
    const destroyedEditor = {
      isDestroyed: true,
      get view() {
        return viewGetterSpy();
      },
    } as unknown as Editor;

    expect(hasLiveEditorView(null)).toBe(false);
    expect(hasLiveEditorView(undefined)).toBe(false);
    expect(hasLiveEditorView(destroyedEditor)).toBe(false);
    expect(viewGetterSpy).not.toHaveBeenCalled();

    const deadViewEditor = {
      isDestroyed: false,
      view: { isDestroyed: true, dom: document.createElement("div") },
    } as unknown as Editor;
    expect(hasLiveEditorView(deadViewEditor)).toBe(false);

    const liveEditor = {
      isDestroyed: false,
      view: { isDestroyed: false, dom: document.createElement("div") },
    } as unknown as Editor;
    expect(hasLiveEditorView(liveEditor)).toBe(true);

    // 2. Real RichTextEditor under StrictMode: calling handle methods after unmount must not throw TipTap view errors
    const editorRef = createRef<RichTextEditorHandle>();
    const consoleErrorSpy = vi.spyOn(console, "error");
    await act(async () => {
      root.render(
        <StrictMode>
          <RichTextEditor ref={editorRef} ariaLabel="Reply body" initialText="Hello" />
        </StrictMode>,
      );
    });
    await settleUntil(() => Boolean(editorRef.current) && editorRef.current?.isDestroyed?.() === false);
    const capturedHandle = editorRef.current!;
    expect(capturedHandle).not.toBeNull();
    expect(capturedHandle.isDestroyed?.()).toBe(false);

    await act(async () => {
      root.unmount();
    });

    expect(() => capturedHandle.isFocused()).not.toThrow();
    expect(capturedHandle.isFocused()).toBe(false);
    expect(capturedHandle.isDestroyed?.()).toBe(true);
    expect(capturedHandle.getSelection()).toBeNull();
    expect(capturedHandle.getEditorElement?.()).toBeNull();
    expect(() => capturedHandle.scrollIntoView?.()).not.toThrow();

    const tiptapErrors = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((a) => String(a).includes("The editor view is not available")),
    );
    expect(tiptapErrors).toHaveLength(0);

    // 3. useGhostAutocomplete never calls adapter.isFocused() / getSelection() when adapter reports destroyed or after unmount
    root = createRoot(container);
    let destroyed = false;
    const isFocusedSpy = vi.fn(() => {
      if (destroyed) {
        throw new Error("[tiptap error]: The editor view is not available.");
      }
      return true;
    });
    const getSelectionSpy = vi.fn(() => {
      if (destroyed) {
        throw new Error("[tiptap error]: The editor view is not available.");
      }
      return { start: 5, end: 5 };
    });

    const adapter: ComposeBodyAdapter = {
      focus: () => {},
      isDestroyed: () => destroyed,
      isFocused: isFocusedSpy,
      getSelection: getSelectionSpy,
      setSelectionRange: () => {},
      getPlainText: () => "Hello",
      getHtml: () => "<p>Hello</p>",
      insertPlainText: () => {},
      replaceWithPlainText: () => {},
      setContentFromHtml: () => {},
      setContentFromPlainText: () => {},
    };

    let resolveDraft!: (resp: DraftResponse) => void;
    const onGenerateDraft = vi.fn(
      (_req: DraftRequest) =>
        new Promise<DraftResponse>((res) => {
          resolveDraft = res;
        }),
    );

    let ghostApi!: UseGhostAutocompleteResult;
    function Harness() {
      const ref = useRef<ComposeBodyAdapter | null>(adapter);
      ghostApi = useGhostAutocomplete({
        enableInitialGhost: false,
        enabled: true,
        privacyBadgeReady: true,
        leaseOwned: true,
        suspended: false,
        skippedByContext: false,
        hasInvalidRecipients: false,
        recipientsEdited: false,
        note: "Hello",
        tail: "",
        replyMode: "reply",
        threadId: "thr-guard-1",
        accountId: "acc-1",
        subject: "Test",
        recipientsSig: "maya@example.com",
        to: ["maya@example.com"],
        cc: [],
        tone: "concise",
        threadContext: null,
        selfAddress: "alex@example.com",
        editorRef: ref,
        onGenerateDraft,
        onAcceptGhost: () => {},
      });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    // Mark editor destroyed while hook is tearing down
    destroyed = true;
    isFocusedSpy.mockClear();
    getSelectionSpy.mockClear();

    expect(() => ghostApi.handleSelectionChange()).not.toThrow();
    expect(() => ghostApi.handleBodyChange("Hello!", 6, 6)).not.toThrow();
    expect(() =>
      ghostApi.handleEditorKeyDown({
        key: "Tab",
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: () => {},
        stopPropagation: () => {},
      } as unknown as React.KeyboardEvent<HTMLElement>),
    ).not.toThrow();
    expect(isFocusedSpy).not.toHaveBeenCalled();
    expect(getSelectionSpy).not.toHaveBeenCalled();

    // Even if a draft promise resolves after unmount, nothing throws
    await act(async () => {
      root.unmount();
    });
    if (resolveDraft) {
      await act(async () => {
        resolveDraft({
          request_id: "r1",
          provider_id: "local",
          model: "qwen2.5:7b",
          subject_suggestion: null,
          body_text: " world",
          latency_ms: 10,
          leaves_device: false,
        });
      });
    }
    expect(isFocusedSpy).not.toHaveBeenCalled();
  });
});
