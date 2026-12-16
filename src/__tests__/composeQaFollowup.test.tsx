// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  PrivacyBadge,
  QueueSendResult,
  QueuedSendRequest,
  SendMessageRequest,
  SendResult,
  UndoQueuedSendResult,
} from "../contracts";
import { hearthApi } from "../contracts";
import * as demoFallback from "../demoFallback";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import {
  ComposeModal,
  ReplyDraftCard,
  getComposeModalEditorHandle,
} from "../ui/compose";
import {
  acquireDraft,
  listAllLocalDrafts,
  mutateOwnedDraft,
  newComposeId,
  readLocalDraft,
  resolveDraftConflict,
  writeLocalDraft,
  type ComposeLocalDraft,
} from "../ui/compose/localDraftStore";
import { getSlashMenuItems } from "../ui/compose/SlashMenu";
import { DraftsView } from "../ui/inbox/DraftsView";
import {
  dispatchKey,
  editField,
  getEditorText,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "../ui/compose/__tests__/editorTestUtils";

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

const ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-15T10:00:00Z",
    updated_at: "2026-12-15T10:00:00Z",
  },
];

const LOCAL_MAC_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  label: "Stays on this Mac",
  host: "127.0.0.1",
  leaves_device: false,
  is_cloud: false,
};

function setNavigatorPlatform(platform: string, userAgent?: string) {
  Object.defineProperty(navigator, "platform", {
    value: platform,
    configurable: true,
  });
  Object.defineProperty(navigator, "userAgent", {
    value: userAgent ?? (platform === "Win32" ? "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" : "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)"),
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

describe("Compose v1 QA follow-up: deltas 1-6, Windows parity, and verify list (AC 7, 20, 24, 33, 35)", () => {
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

  it("Delta 2 & 4: renders Send-later chevron and Attach paperclip in both ReplyDraftCard and ComposeModal with Windows Ctrl labels", async () => {
    setNavigatorPlatform("Win32");

    await act(async () => {
      root.render(
        <div>
          <ReplyDraftCard
            accountId="acc-work"
            threadId="thr-win-1"
            subject="Sync review"
            to={[{ name: "Maya", email: "maya@example.com" }]}
            initialMode="reply"
            privacyBadge={LOCAL_MAC_BADGE}
            autoDraftOnReply={false}
          />
          <ComposeModal
            isOpen
            accounts={ACCOUNTS}
            initialAccountId="acc-work"
            initialTo="maya@example.com"
            initialSubject="Windows labels"
            privacyBadge={LOCAL_MAC_BADGE}
            autoDraftOnReply={false}
          />
        </div>,
      );
    });

    // Phase 3 enables Send-later chevron with Windows Ctrl+Shift+Enter; Phase 2 enables paperclip with Ctrl+Shift+A
    const sendLaterBtns = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-testid="send-later-btn"]'),
    ];
    expect(sendLaterBtns).toHaveLength(2);
    for (const btn of sendLaterBtns) {
      expect(btn.classList.contains("btn-send-more")).toBe(true);
      expect(btn.title).toContain("Ctrl+Shift+Enter");
    }
    const attachBtns = [
      ...container.querySelectorAll<HTMLButtonElement>('[data-testid="composer-attach-btn"]'),
    ];
    expect(attachBtns).toHaveLength(2);
    for (const btn of attachBtns) {
      expect(btn.disabled).toBe(false);
      expect(btn.title).toContain("Ctrl+Shift+A");
    }

    // Windows Ctrl shortcut hints across ReplyDraftCard, ComposeModal, and SlashMenu
    const text = container.textContent ?? "";
    expect(text).toContain("Ctrl ↵");
    expect(text).toContain("Ctrl+J");
    expect(text).not.toContain("⌘↵");
    expect(text).not.toContain("⌘J");
    const sendButtons = [...container.querySelectorAll<HTMLButtonElement>(".btn-send-explicit")];
    expect(sendButtons.length).toBeGreaterThanOrEqual(2);
    for (const btn of sendButtons) {
      expect(btn.title).toContain("Ctrl+Enter");
    }

    const ccToggle = container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]');
    const bccToggle = container.querySelector<HTMLButtonElement>('[data-testid="toggle-bcc"]');
    expect(ccToggle?.title).toContain("Ctrl+Shift+C");
    expect(bccToggle?.title).toContain("Ctrl+Shift+B");

    const slashItems = getSlashMenuItems({ query: "", aiDisabled: false, showSummarize: true });
    expect(slashItems.find((i) => i.id === "ask")?.hint).toBe("Ctrl+J");
    expect(slashItems.find((i) => i.id === "codeBlock")?.hint).toBe("Ctrl+Alt+C");
    expect(slashItems.find((i) => i.id === "link")?.hint).toBe("Ctrl+K");
  });

  it("Delta 1, Delta 5 & AC 20: browser demo undo-send toast counts down live, supports Cmd+Z / Ctrl+Z, restores full composer state, and sends exactly once", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
      shouldAdvanceTime: true,
    });
    const sendSpy = vi.spyOn(demoFallback, "browserFallbackSendMessage");

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    // Open ComposeModal in browser demo mode (no __TAURI_INTERNALS__)
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    // Reveal Cc & Bcc and fill recipients, subject, and rich formatted body
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-bcc"]')!.click();
    });
    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "maya@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-cc")!, "sam@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-bcc")!, "audit@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Demo undo subject");

    const editorEl = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editorEl, "Please check status");
    await setEditorSelection(editorEl, "Please ".length, "Please check".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });

    // Send -> composer closes and bottom-center undo-send toast appears with live countdown
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(container.querySelector(".hearth-compose-root.is-open")).toBeNull();

    const toast = container.querySelector<HTMLElement>('[data-testid="send-delay-toast"]')!;
    expect(toast.classList.contains("send-delay-toast")).toBe(true);
    expect(toast.classList.contains("sent-notice")).toBe(false);
    expect(toast.textContent).toBe("Sending in 10s · Undo ⌘Z");

    // Undo button is focusable
    const undoBtn = container.querySelector<HTMLButtonElement>('[data-testid="send-delay-toast-undo"]')!;
    undoBtn.focus();
    expect(document.activeElement).toBe(undoBtn);
    undoBtn.blur();

    // Advance 2 seconds -> live countdown ticks down from 10s to 8s
    await act(async () => {
      vi.advanceTimersByTime(2_100);
    });
    expect(container.querySelector('[data-testid="send-delay-toast"]')?.textContent).toBe(
      "Sending in 8s · Undo ⌘Z",
    );

    // Undo via Cmd+Z -> reopens composer with To, Cc, Bcc, Subject, body, and bold formatting intact
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-delay-toast"]') === null &&
        Boolean(container.querySelector(".hearth-compose-root.is-open")) &&
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")),
    );

    const composeModalEl = container.querySelector<HTMLElement>(".compose-modal")!;
    expect(composeModalEl.textContent).toContain("maya@example.com");
    expect(composeModalEl.textContent).toContain("sam@example.com");
    expect(composeModalEl.textContent).toContain("audit@example.com");
    expect(container.querySelector<HTMLInputElement>("#compose-subject")?.value).toBe("Demo undo subject");
    const restoredHandle = getComposeModalEditorHandle(container.querySelector<HTMLElement>("#compose-body")!)!;
    expect(restoredHandle.getPlainText()).toBe("Please check status");
    expect(restoredHandle.getHtml()).toContain("<strong>check</strong>");

    // Advance past the original 10s window -> cancelled send MUST NOT fire
    await act(async () => {
      vi.advanceTimersByTime(12_000);
    });
    expect(sendSpy).not.toHaveBeenCalled();

    // Re-send and let delay expire -> sends EXACTLY ONCE
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(sendSpy).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(10_500);
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const sentReq = sendSpy.mock.calls[0][0];
    expect(sentReq.to.map((a) => a.email)).toEqual(["maya@example.com"]);
    expect(sentReq.cc.map((a) => a.email)).toEqual(["sam@example.com"]);
    expect(sentReq.bcc.map((a) => a.email)).toEqual(["audit@example.com"]);
    expect(sentReq.subject).toBe("Demo undo subject");
    expect(sentReq.body_html).toContain("<strong>check</strong>");

    // Advance further -> still exactly once (no duplicate send)
    await act(async () => {
      vi.advanceTimersByTime(15_000);
    });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Also verify browser demo inline reply undo reopens ReplyDraftCard with content & formatting intact
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Reply"]')!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));
    const replyEditor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(replyEditor, "Confirmed 150ms target");
    await setEditorSelection(replyEditor, "Confirmed ".length, "Confirmed 150ms".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ai-draft-card .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));
    expect(container.querySelector(".ai-draft-card")).toBeNull();

    // Click Undo button -> ReplyDraftCard reopens with formatted body restored
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-delay-toast-undo"]')!.click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-delay-toast"]') === null &&
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")),
    );
    const restoredReplyEditor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(getEditorText(restoredReplyEditor)).toBe("Confirmed 150ms target");
    expect(restoredReplyEditor.innerHTML).toContain("<strong>150ms</strong>");
  });

  it("Delta 1 & AC 20 (Windows): Ctrl+Z undoes the send-delay toast showing Ctrl+Z label and reopens composer intact", async () => {
    setNavigatorPlatform("Win32");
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
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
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
      current_version: "0.12.0",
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

    const queuedReqs: QueuedSendRequest[] = [];
    vi.spyOn(hearthApi, "queueSend").mockImplementation(async (req): Promise<QueueSendResult> => {
      queuedReqs.push(req);
      return {
        id: `q-win-${queuedReqs.length}`,
        idempotency_key: req.idempotency_key ?? `idem-win-${queuedReqs.length}`,
        status: "queued",
        delay_seconds: 10,
        send_at: new Date(Date.now() + 10_000).toISOString(),
        send_result: null,
      };
    });
    const undoSpy = vi.spyOn(hearthApi, "undoQueuedSend").mockImplementation(
      async (id): Promise<UndoQueuedSendResult> => {
        const last = queuedReqs[queuedReqs.length - 1];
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
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Windows Ctrl+Z Undo");
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Hello from Windows");

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="send-delay-toast"]')));

    const toast = container.querySelector<HTMLElement>('[data-testid="send-delay-toast"]')!;
    expect(toast.textContent).toBe("Sending in 10s · Undo Ctrl+Z");
    expect(
      container.querySelector('[data-testid="send-delay-toast-undo"]')?.getAttribute("title"),
    ).toBe("Undo send (Ctrl+Z)");

    // Press Ctrl+Z on Windows -> undoes and reopens ComposeModal
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="send-delay-toast"]') === null &&
        Boolean(container.querySelector(".hearth-compose-root.is-open")) &&
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")),
    );
    expect(undoSpy).toHaveBeenCalledWith("q-win-1");
    expect(container.querySelector<HTMLInputElement>("#compose-subject")?.value).toBe("Windows Ctrl+Z Undo");
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Hello from Windows");
  });

  it("Delta 6: under React StrictMode, ReplyDraftCard keeps focus in the editor so the very first Tab accepts the ghost", async () => {
    const generate = vi.fn(async (req: DraftRequest): Promise<DraftResponse> => ({
      request_id: req.request_id,
      provider_id: "local",
      model: "qwen2.5:7b",
      subject_suggestion: null,
      body_text: "Sounds good, let's lock Tuesday at 10am.",
      latency_ms: 15,
      leaves_device: false,
    }));

    await act(async () => {
      root.render(
        <StrictMode>
          <ReplyDraftCard
            accountId="acc-work"
            threadId="thr-strict-focus"
            subject="Schedule check"
            to={[{ name: "Maya", email: "maya@example.com" }]}
            initialMode="reply"
            actionSeq={1}
            privacyBadge={LOCAL_MAC_BADGE}
            autoDraftOnOpen
            autoDraftOnReply
            draftingEnabled
            onGenerateDraft={generate}
          />
        </StrictMode>,
      );
    });

    await settleUntil(
      () =>
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")) &&
        Boolean(container.querySelector(".ghost-editor-text")),
    );

    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    // Focus MUST be on the editor (not stolen to document.body by StrictMode remount)
    expect(document.activeElement).toBe(editor);

    // Very first Tab press accepts the ghost suggestion directly into the editor
    await dispatchKey(document.activeElement as HTMLElement, { key: "Tab" });
    await settleUntil(() => getEditorText(editor).includes("Sounds good, let's lock Tuesday at 10am."));
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("AC 7: inline code (Cmd+E) and code blocks (Opt+Cmd+C) survive local draft save/resume and outgoing send body_html", async () => {
    const draftId = newComposeId("acc-work");
    const sentRequests: SendMessageRequest[] = [];
    const queuedRequests: QueuedSendRequest[] = [];

    const onSend = vi.fn(async (req: SendMessageRequest): Promise<SendResult> => {
      sentRequests.push(req);
      return {
        provider_message_id: "msg-code-1",
        provider_thread_id: "thr-code-1",
        sent_at: "2026-12-15T12:00:00Z",
      };
    });
    const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      queuedRequests.push(req);
      return {
        id: "q-code-1",
        idempotency_key: req.idempotency_key ?? "idem-code-1",
        status: "queued",
        delay_seconds: 10,
        send_at: new Date(Date.now() + 10_000).toISOString(),
        send_result: null,
      };
    });

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          draftId={draftId}
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialTo="dev@example.com"
          initialSubject="Code snippets"
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          sendDelaySeconds={0}
          onSend={onSend}
        />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editor, "Run cargo test now\n\nconst ok = true;");

    // Apply inline code via Cmd+E to "cargo test"
    await setEditorSelection(editor, "Run ".length, "Run cargo test".length);
    await dispatchKey(editor, { key: "e", metaKey: true });

    // Apply code block via Opt+Cmd+C to the second paragraph "const ok = true;"
    const secondStart = getEditorText(editor).indexOf("const ok = true;");
    await setEditorSelection(editor, secondStart, secondStart + "const ok = true;".length);
    await dispatchKey(editor, { key: "c", code: "KeyC", metaKey: true, altKey: true });

    const handle = getComposeModalEditorHandle(editor)!;
    expect(handle.getHtml()).toContain("<code>cargo test</code>");
    expect(handle.getHtml()).toContain("<pre><code>const ok = true;</code></pre>");

    // Save draft now via Cmd+S, unmount, and verify saved IDB draft preserves both code formats
    await dispatchKey(editor, { key: "s", metaKey: true });
    await settleUntil(async () => {
      const saved = await readLocalDraft<ComposeLocalDraft>(draftId);
      return Boolean(saved?.bodyHtml?.includes("<pre><code>"));
    });

    const savedDraft = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(savedDraft?.bodyHtml).toContain("<code>cargo test</code>");
    expect(savedDraft?.bodyHtml).toContain("<pre><code>const ok = true;</code></pre>");

    // Send directly -> outgoing SendMessageRequest.body_html preserves <code> and <pre><code>
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".compose-modal .btn-send-explicit")!.click();
    });
    await settleUntil(() => sentRequests.length === 1);
    expect(sentRequests[0].body_html).toContain("<code>cargo test</code>");
    expect(sentRequests[0].body_html).toContain("<pre><code>const ok = true;</code></pre>");
    expect(sentRequests[0].body_text).toContain("cargo test");
    expect(sentRequests[0].body_text).toContain("const ok = true;");

    // Also verify queued send path (ReplyDraftCard with sendDelaySeconds > 0) preserves inline code & code block
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-code-reply"
          subject="Re: Code snippets"
          to={[{ name: "Dev", email: "dev@example.com" }]}
          initialMode="reply"
          initialDraft={{
            body: "Check npm test\n\necho ok",
            bodyHtml: "<p>Check <code>npm test</code></p><pre><code>echo ok</code></pre>",
            to: "Dev <dev@example.com>",
            cc: "",
            bcc: "",
            mode: "reply",
          }}
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          sendDelaySeconds={10}
          onQueueSend={onQueueSend}
        />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".ai-draft-card .btn-send-explicit")!.click();
    });
    await settleUntil(() => queuedRequests.length === 1);
    expect(queuedRequests[0].body_html).toContain("<code>npm test</code>");
    expect(queuedRequests[0].body_html).toContain("<pre><code>echo ok</code></pre>");
  });

  it("AC 33: same-device two-window draft conflict blocks silent overwrite and shows conflict panel with Keep this / Keep other / Keep both", async () => {
    const draftId = newComposeId("acc-work");
    const windowAOwner = "window-a-lease";
    const windowBOwner = "window-b-lease";

    const versionA: ComposeLocalDraft = {
      accountId: "acc-work",
      toRaw: "maya@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Q4 notes",
      bodyText: "Window A edits that must not be overwritten.",
      bodyHtml: "<p>Window A edits that must not be overwritten.</p>",
      tone: "concise",
      instruction: "",
      updatedAt: Date.now() - 5_000,
      origin: "hand-written",
    };

    // 1. Window A acquires the draft lease and saves Version A
    const acqA = await acquireDraft<ComposeLocalDraft>(draftId, windowAOwner);
    expect(acqA.acquired).toBe(true);
    expect(await mutateOwnedDraft(draftId, windowAOwner, versionA, "write")).toBe(true);

    // 2. Window B tries to acquire & write the same draft while Window A holds the lease ->
    //    rejected, and Window A's version is NOT overwritten!
    const acqB = await acquireDraft<ComposeLocalDraft>(draftId, windowBOwner);
    expect(acqB.acquired).toBe(false);
    const wroteB = await mutateOwnedDraft(
      draftId,
      windowBOwner,
      {
        ...versionA,
        bodyText: "Window B attempted silent overwrite",
      },
      "write",
    );
    expect(wroteB).toBe(false);
    const storedBeforeChoice = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(storedBeforeChoice?.bodyText).toBe("Window A edits that must not be overwritten.");

    // 3. While Window A's external lease is active, listAllLocalDrafts flags hasConflict = true
    const leaseConflictEntries = await listAllLocalDrafts([ACCOUNTS[0].id]);
    expect(leaseConflictEntries).toHaveLength(1);
    expect(leaseConflictEntries[0].hasConflict).toBe(true);

    // Also attach a diverging conflictSnapshot representing edits from the other window
    await mutateOwnedDraft(draftId, windowAOwner, undefined, "release");
    await writeLocalDraft<ComposeLocalDraft>(draftId, {
      ...versionA,
      conflictSnapshot: {
        updatedAt: Date.now() - 1_000,
        bodyText: "Other window version saved concurrently.",
        bodyHtml: "<p>Other window version saved concurrently.</p>",
        sourceLabel: "Other window",
      },
    });

    const entries = await listAllLocalDrafts([ACCOUNTS[0].id]);
    expect(entries).toHaveLength(1);
    expect(entries[0].hasConflict).toBe(true);
    expect(entries[0].conflictSnapshot?.bodyText).toBe("Other window version saved concurrently.");

    // 4. Render DraftsView -> conflict badge + panel appear with all three choices
    const onResolve = vi.fn(async (entry, choice) => {
      await resolveDraftConflict(entry.id, choice);
    });

    await act(async () => {
      root.render(
        <DraftsView
          drafts={entries}
          accounts={ACCOUNTS}
          onCompose={() => {}}
          onResumeDraft={() => {}}
          onDeleteDraft={() => {}}
          onResolveConflict={onResolve}
        />,
      );
    });

    const conflictBadge = Array.from(
      container.querySelectorAll<HTMLElement>(".draft-conflict-badge"),
    ).find((el) => el.getAttribute("data-testid") === `draft-conflict-badge-${draftId}`);
    expect(conflictBadge).not.toBeUndefined();
    const panel = container.querySelector('[data-testid="draft-conflict-panel"]')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Keep this version");
    expect(panel.textContent).toContain("Keep other version");
    expect(panel.textContent).toContain("Keep both");

    // Nothing has been overwritten before the user clicks a resolution button
    const untouched = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(untouched?.bodyText).toBe("Window A edits that must not be overwritten.");
    expect(untouched?.conflictSnapshot?.bodyText).toBe("Other window version saved concurrently.");

    // 5. Choosing "Keep both" keeps this version under original ID and saves other version as a separate draft
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-both"]')!.click();
    });
    await settleUntil(() => onResolve.mock.calls.length === 1);

    const afterBoth = await listAllLocalDrafts([ACCOUNTS[0].id]);
    expect(afterBoth).toHaveLength(2);
    expect(afterBoth.every((d) => !d.hasConflict)).toBe(true);
    expect(afterBoth.map((d) => d.bodyText).sort()).toEqual([
      "Other window version saved concurrently.",
      "Window A edits that must not be overwritten.",
    ]);

    // 6. Also verify "Keep other version" and "Keep this version" directly on fresh conflict drafts
    const draftOtherId = newComposeId("acc-work");
    await writeLocalDraft<ComposeLocalDraft>(draftOtherId, {
      ...versionA,
      bodyText: "This version",
      conflictSnapshot: {
        updatedAt: Date.now(),
        bodyText: "Other version wins",
        sourceLabel: "Other window",
      },
    });
    await resolveDraftConflict(draftOtherId, "keep_other");
    const resolvedOther = await readLocalDraft<ComposeLocalDraft>(draftOtherId);
    expect(resolvedOther?.bodyText).toBe("Other version wins");
    expect(resolvedOther?.conflictSnapshot).toBeUndefined();

    const draftThisId = newComposeId("acc-work");
    await writeLocalDraft<ComposeLocalDraft>(draftThisId, {
      ...versionA,
      bodyText: "This version wins",
      conflictSnapshot: {
        updatedAt: Date.now(),
        bodyText: "Other version discarded",
        sourceLabel: "Other window",
      },
    });
    await resolveDraftConflict(draftThisId, "keep_this");
    const resolvedThis = await readLocalDraft<ComposeLocalDraft>(draftThisId);
    expect(resolvedThis?.bodyText).toBe("This version wins");
    expect(resolvedThis?.conflictSnapshot).toBeUndefined();
  });

  it("AC 24 (UI privacy): when local AI is offline, composer shows Local AI offline pill + banner and never falls back to External Cloud", async () => {
    const failingGenerate = vi.fn(async () => {
      throw new Error("Connection refused (local AI offline)");
    });

    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-offline-privacy"
          subject="Privacy check"
          to={[{ name: "Maya", email: "maya@example.com" }]}
          initialMode="reply"
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnOpen
          autoDraftOnReply
          draftingEnabled
          onGenerateDraft={failingGenerate}
        />,
      );
    });

    await settleUntil(() => Boolean(container.querySelector('[data-testid="ai-offline-banner"]')));
    expect(container.textContent).toContain("Local AI offline");
    expect(container.textContent).not.toContain("External Cloud");
    expect(container.querySelector('[data-testid="ai-offline-banner"]')?.textContent).toContain(
      "Local AI isn't responding",
    );
  });
});
