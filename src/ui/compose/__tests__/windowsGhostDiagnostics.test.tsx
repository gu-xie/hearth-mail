// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hearthApi, type Account, type AppConfig, type DraftRequest, type DraftResponse, type PrivacyBadge } from "../../../contracts";
import { DEFAULT_APP_CONFIG } from "../../settings/configUtils";
import { AiDraftingSettings } from "../../settings/AiDraftingSettings";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import {
  clearGhostRuntimeError,
  getLastGhostRuntimeError,
  recordGhostRuntimeError,
} from "../ghostDiagnostics";
import {
  dispatchKey,
  editField,
  focusEditor,
  getEditorText,
} from "./editorTestUtils";

const LAN_BADGE: PrivacyBadge = {
  scope: "on_your_network",
  host: "192.168.10.20",
  label: "Stays on your network",
  leaves_device: true,
  is_cloud: false,
};

const SYNTHETIC_ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "user@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-15T10:00:00Z",
    updated_at: "2026-12-15T10:00:00Z",
  },
];

function makeResponse(bodyText: string, requestId = "req-ghost"): DraftResponse {
  return {
    request_id: requestId,
    provider_id: "lan",
    model: "qwen2.5:7b",
    body_text: bodyText,
    latency_ms: 28,
    leaves_device: true,
  };
}

function makeLanDraftingConfig(overrides: Partial<AppConfig["drafting"]> = {}): AppConfig {
  return {
    ...DEFAULT_APP_CONFIG,
    privacy: {
      ...DEFAULT_APP_CONFIG.privacy,
      local_only_mode: false,
    },
    drafting: {
      ...DEFAULT_APP_CONFIG.drafting,
      active: "lan",
      auto_draft_on_reply: true,
      profiles: {
        ...DEFAULT_APP_CONFIG.drafting.profiles,
        lan: {
          kind: "openai_compatible",
          base_url: "http://192.168.10.20:11434/v1",
          model: "qwen2.5:7b",
          keychain_item: null,
        },
      },
      ...overrides,
    },
  };
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe("Windows ghost-text parity, composition recovery, and Settings diagnostics (#207)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const originalUserAgent = navigator.userAgent;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    Object.defineProperty(navigator, "userAgent", {
      value:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      configurable: true,
    });
    clearGhostRuntimeError();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    clearGhostRuntimeError();
    Object.defineProperty(navigator, "userAgent", {
      value: originalUserAgent,
      configurable: true,
    });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows ghost-text continuations and Tab-accept on Windows WebView2 userAgent with LAN endpoint", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost"
          ? "Sounds good — let's review at 10 AM."
          : "for the quick update.",
        req.request_id,
      ),
    );

    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={SYNTHETIC_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LAN_BADGE}
          autoDraftOnOpen
          autoDraftOnReply
          draftingEnabled
          onGenerateDraft={generate}
        />,
      ),
    );

    const bodyEditor = container.querySelector<HTMLElement>("#compose-body")!;
    await focusEditor(bodyEditor, 0);
    await editField(bodyEditor, "Thanks ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0].suggestion_kind).toBe("continuation_ghost");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "for the quick update.",
    );

    await dispatchKey(bodyEditor, { key: "Tab" });
    expect(getEditorText(bodyEditor)).toBe("Thanks for the quick update.");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("recovers from stuck compositionstart without compositionend via compositioncancel, non-composing beforeinput, and printable keydown", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(` cont-${req.typed_prefix}`, req.request_id),
    );

    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={SYNTHETIC_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LAN_BADGE}
          autoDraftOnOpen
          autoDraftOnReply
          draftingEnabled
          onGenerateDraft={generate}
        />,
      ),
    );

    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await focusEditor(editor, 0);

    // 1. Stuck compositionstart followed by compositioncancel (no compositionend)
    await act(async () => {
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      editor.dispatchEvent(new CompositionEvent("compositioncancel", { bubbles: true }));
    });
    await editField(editor, "Hello ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " cont-Hello ",
    );

    // 2. Stuck compositionstart followed by non-composing beforeinput (Windows WebView2 TSF case)
    await act(async () => {
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const nonComposingBeforeInput = new Event("beforeinput", {
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(nonComposingBeforeInput, "isComposing", { value: false });
      Object.defineProperty(nonComposingBeforeInput, "inputType", { value: "insertText" });
      editor.dispatchEvent(nonComposingBeforeInput);
    });
    await editField(editor, "Hello world ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " cont-Hello world ",
    );

    // 3. Stuck compositionstart followed by non-composing printable keydown
    await act(async () => {
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    await dispatchKey(editor, { key: "a", isComposing: false });
    await editField(editor, "Hello world a ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(3);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " cont-Hello world a ",
    );
  });

  it("surfaces non-offline ghost errors (HTTP 400 and empty suggestion) in compose UI and records them for Settings instead of failing silently", async () => {
    vi.useFakeTimers();
    const onOpenAiSettings = vi.fn();
    const generate = vi
      .fn()
      .mockRejectedValueOnce(
        new Error("HTTP 400 from drafting endpoint: unknown field reasoning_effort"),
      )
      .mockResolvedValueOnce(makeResponse("   ", "req-empty"))
      .mockResolvedValueOnce(makeResponse("for following up.", "req-ok"));

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="user@example.com"
          threadId="thr-err-surface"
          subject="Project sync"
          to={[{ email: "colleague@example.com" }]}
          threadContext="Can we meet tomorrow?"
          privacyBadge={LAN_BADGE}
          autoDraftOnOpen
          autoDraftOnReply
          draftingEnabled
          onGenerateDraft={generate}
          onOpenAiSettings={onOpenAiSettings}
        />,
      ),
    );
    await flushMicrotasks();

    // HTTP 400 surfaces ghost-unavailable-banner and records runtime error
    const httpBanner = container.querySelector('[data-testid="ghost-unavailable-banner"]');
    expect(httpBanner).not.toBeNull();
    expect(httpBanner?.textContent).toContain("HTTP 400 bad response");
    expect(getLastGhostRuntimeError()?.category).toBe("http_error");

    const settingsBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="ghost-unavailable-settings"]',
    )!;
    await act(async () => {
      settingsBtn.click();
    });
    expect(onOpenAiSettings).toHaveBeenCalledTimes(1);

    // Next attempt returns empty whitespace suggestion -> surfaces empty suggestion error
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await focusEditor(editor, 0);
    await editField(editor, "Thanks ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    const emptyBanner = container.querySelector('[data-testid="ghost-unavailable-banner"]');
    expect(emptyBanner).not.toBeNull();
    expect(emptyBanner?.textContent).toContain("Empty suggestion");
    expect(getLastGhostRuntimeError()?.category).toBe("empty_suggestion");

    // Successful suggestion clears both banner and recorded runtime error
    await editField(editor, "Thanks again ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="ghost-unavailable-banner"]')).toBeNull();
    expect(getLastGhostRuntimeError()).toBeNull();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "for following up.",
    );
  });

  it("explains in Settings > AI Drafting why ghost text is unavailable and runs Test ghost text with continuation_ghost shape", async () => {
    const onChange = vi.fn();

    // 1. Drafting active === "off"
    act(() => {
      root.render(
        <AiDraftingSettings config={DEFAULT_APP_CONFIG} onChange={onChange} />,
      );
    });
    let statusBanner = container.querySelector('[data-testid="ghost-status-banner"]');
    expect(statusBanner?.getAttribute("data-ghost-status")).toBe("drafting_off");
    expect(statusBanner?.textContent).toContain("AI drafting is off");

    // 2. Active LAN profile, but Auto-suggest ghost replies is OFF (fresh install default)
    const offToggleConfig = makeLanDraftingConfig({ auto_draft_on_reply: false });
    act(() => {
      root.render(
        <AiDraftingSettings config={offToggleConfig} onChange={onChange} />,
      );
    });
    statusBanner = container.querySelector('[data-testid="ghost-status-banner"]');
    expect(statusBanner?.getAttribute("data-ghost-status")).toBe("off_setting");
    expect(statusBanner?.textContent).toContain("Auto-suggest ghost replies");
    expect(statusBanner?.textContent).toContain("Ctrl+J");

    // 3. Active LAN profile + Auto-suggest ON + recorded endpoint error
    recordGhostRuntimeError(new Error("HTTP 400 from drafting endpoint"));
    const enabledLanConfig = makeLanDraftingConfig({ auto_draft_on_reply: true });
    act(() => {
      root.render(
        <AiDraftingSettings config={enabledLanConfig} onChange={onChange} />,
      );
    });
    statusBanner = container.querySelector('[data-testid="ghost-status-banner"]');
    expect(statusBanner?.getAttribute("data-ghost-status")).toBe("endpoint_error");
    expect(statusBanner?.textContent).toContain("HTTP 400 bad response");

    // 4. Test ghost text sends actual continuation_ghost request shape via hearthApi.generateDraft
    const draftSpy = vi
      .spyOn(hearthApi, "generateDraft")
      .mockResolvedValueOnce({
        request_id: "req-ghost-ok",
        provider_id: "lan",
        model: "qwen2.5:7b",
        body_text: "I will review the notes this afternoon.",
        latency_ms: 47,
        leaves_device: true,
      })
      .mockRejectedValueOnce(new Error("request timed out"))
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockRejectedValueOnce(new Error("HTTP 400 from drafting endpoint"))
      .mockResolvedValueOnce({
        request_id: "req-ghost-empty",
        provider_id: "lan",
        model: "qwen2.5:7b",
        body_text: "   ",
        latency_ms: 33,
        leaves_device: true,
      });

    const ghostBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="test-ghost-text-btn"]',
    )!;
    expect(ghostBtn).not.toBeNull();
    expect(ghostBtn.textContent).toBe("Test ghost text");

    // 4a. OK result with latency + clears runtime error banner to ready
    await act(async () => {
      ghostBtn.click();
    });
    expect(draftSpy).toHaveBeenCalledTimes(1);
    expect(draftSpy.mock.calls[0][0]).toMatchObject({
      suggestion_kind: "continuation_ghost",
      prompt: "",
      reply_mode: "compose",
      typed_prefix: "Thanks for the update, ",
      to: ["colleague@example.com"],
      self_address: "user@example.com",
    });
    let resultBox = container.querySelector('[data-testid="ghost-test-result"]');
    expect(resultBox?.textContent).toContain("ghost-text=OK");
    expect(resultBox?.textContent).toContain("47ms");
    expect(resultBox?.textContent).toContain("I will review the notes this afternoon.");
    expect(
      container
        .querySelector('[data-testid="ghost-status-banner"]')
        ?.getAttribute("data-ghost-status"),
    ).toBe("ready");

    // 4b. Timed out
    await act(async () => {
      ghostBtn.click();
    });
    resultBox = container.querySelector('[data-testid="ghost-test-result"]');
    expect(resultBox?.textContent).toContain("ghost-text=error");
    expect(resultBox?.textContent).toContain("Timed out");

    // 4c. Connection refused
    await act(async () => {
      ghostBtn.click();
    });
    resultBox = container.querySelector('[data-testid="ghost-test-result"]');
    expect(resultBox?.textContent).toContain("Connection refused");

    // 4d. HTTP 400 bad response
    await act(async () => {
      ghostBtn.click();
    });
    resultBox = container.querySelector('[data-testid="ghost-test-result"]');
    expect(resultBox?.textContent).toContain("HTTP 400 bad response");

    // 4e. Empty suggestion
    await act(async () => {
      ghostBtn.click();
    });
    resultBox = container.querySelector('[data-testid="ghost-test-result"]');
    expect(resultBox?.textContent).toContain("Empty suggestion");

    // 5. Blocked by privacy.local_only_mode on an external cloud profile (zero network calls)
    draftSpy.mockClear();
    const blockedCloudConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      privacy: {
        ...DEFAULT_APP_CONFIG.privacy,
        local_only_mode: true,
      },
      drafting: {
        ...DEFAULT_APP_CONFIG.drafting,
        active: "cloud",
        auto_draft_on_reply: true,
        profiles: {
          ...DEFAULT_APP_CONFIG.drafting.profiles,
          cloud: {
            kind: "openai_compatible",
            base_url: "http://192.0.2.20:8080/v1",
            model: "external-test-model",
            keychain_item: "hearth.draft.cloud",
          },
        },
      },
    };
    act(() => {
      root.render(
        <AiDraftingSettings config={blockedCloudConfig} onChange={onChange} />,
      );
    });
    expect(
      container
        .querySelector('[data-testid="ghost-status-banner"]')
        ?.getAttribute("data-ghost-status"),
    ).toBe("blocked_privacy");
    const blockedBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="test-ghost-text-btn"]',
    )!;
    await act(async () => {
      blockedBtn.click();
    });
    expect(draftSpy).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-testid="ghost-test-result"]')?.textContent,
    ).toContain("Blocked by privacy settings");
  });
});
