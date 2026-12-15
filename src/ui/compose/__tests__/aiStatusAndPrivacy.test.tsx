// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  DraftRequest,
  DraftResponse,
  PrivacyBadge,
} from "../../../contracts/types";
import {
  buildAiActionDraftRequest,
  isCloudBlockedError,
  isDraftCancelledError,
  isDraftingOfflineError,
} from "../aiStatus";
import { PrivacyBadgePill } from "../PrivacyBadgePill";
import {
  useGhostAutocomplete,
  type UseGhostAutocompleteResult,
} from "../useGhostAutocomplete";

const LOCAL_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1:11434",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

const LAN_BADGE: PrivacyBadge = {
  scope: "on_your_network",
  host: "192.168.1.42:11434",
  label: "Stays on your network",
  leaves_device: true,
  is_cloud: false,
};

const CLOUD_BADGE: PrivacyBadge = {
  scope: "external_host",
  host: "api.example.com",
  label: "Sends email text to api.example.com",
  leaves_device: true,
  is_cloud: true,
};

describe("aiStatus helpers", () => {
  it("classifies cancelled, cloud-blocked, and offline errors accurately", () => {
    expect(isDraftCancelledError("draft request cancelled")).toBe(true);
    expect(isDraftCancelledError(new Error("draft request cancelled"))).toBe(
      true,
    );
    expect(
      isDraftCancelledError(new DOMException("Aborted", "AbortError")),
    ).toBe(true);
    expect(isDraftingOfflineError("draft request cancelled")).toBe(false);
    expect(isCloudBlockedError("draft request cancelled")).toBe(false);

    const localOnlyErr =
      "cloud drafting profile 'cloud' is blocked by privacy.local_only_mode";
    const approvalErr =
      "cloud fallback from 'local' to 'cloud' requires user approval";
    const missingKeyErr =
      "cloud drafting profile 'cloud' (host 'api.example.com') requires an API key before any mail text can leave this device";

    expect(isCloudBlockedError(localOnlyErr)).toBe(true);
    expect(isCloudBlockedError(approvalErr)).toBe(true);
    expect(isCloudBlockedError(missingKeyErr)).toBe(true);
    expect(isDraftingOfflineError(localOnlyErr)).toBe(false);
    expect(isDraftingOfflineError(approvalErr)).toBe(false);
    expect(isDraftingOfflineError(missingKeyErr)).toBe(false);

    expect(isDraftingOfflineError(new Error("Connection refused"))).toBe(true);
    expect(isDraftingOfflineError("Request timed out after 15000ms")).toBe(
      true,
    );
    expect(isDraftingOfflineError("HTTP 503 Service Unavailable")).toBe(true);
    expect(isDraftingOfflineError("Host unreachable")).toBe(true);
    expect(isDraftingOfflineError("no drafting profiles succeeded")).toBe(true);
    expect(isDraftingOfflineError("drafting profile 'off' is disabled")).toBe(
      false,
    );
  });

  it("buildAiActionDraftRequest always uses suggestion_kind='manual', tone=null, and structured prompts", () => {
    const base = {
      accountId: "acc-1",
      threadId: "thr-1",
      replyMode: "reply" as const,
      to: ["sam@example.com"],
      cc: [],
      subject: "Re: Q4 launch",
      selfAddress: "alex@example.com",
      threadContext: "Sam: Can we ship Friday?",
      category: "Important",
    };

    const shortenReq = buildAiActionDraftRequest({
      ...base,
      action: "shorten",
      scope: "selection",
      selectedText: "I wanted to take a moment to let you know that Friday works well.",
      currentBodyText:
        "Hi Sam,\n\nI wanted to take a moment to let you know that Friday works well.\n\nBest,\nAlex",
    });
    expect(shortenReq.suggestion_kind).toBe("manual");
    expect(shortenReq.tone).toBeNull();
    expect(shortenReq.typed_prefix).toBeNull();
    expect(shortenReq.prompt).toContain("Shorten");
    expect(shortenReq.prompt).toContain("Friday works well");
    expect(shortenReq.prompt).toContain("Full draft context");

    const friendlierReq = buildAiActionDraftRequest({
      ...base,
      action: "friendlier",
      scope: "paragraph",
      selectedText: "Send the report today.",
    });
    expect(friendlierReq.tone).toBeNull();
    expect(friendlierReq.prompt).toContain("warmer, friendlier");
    expect(friendlierReq.prompt).toContain("Send the report today.");

    const grammarReq = buildAiActionDraftRequest({
      ...base,
      action: "grammar",
      scope: "whole",
      currentBodyText: "Me and Sam goes Friday.",
    });
    expect(grammarReq.tone).toBeNull();
    expect(grammarReq.prompt).toContain("Fix grammar");
    expect(grammarReq.prompt).toContain("Me and Sam goes Friday.");

    const customReq = buildAiActionDraftRequest({
      ...base,
      action: "custom",
      scope: "empty",
      instruction: "Politely decline and suggest next Tuesday",
    });
    expect(customReq.tone).toBeNull();
    expect(customReq.prompt).toBe("Politely decline and suggest next Tuesday");

    const draftReq = buildAiActionDraftRequest({
      ...base,
      action: "draft",
      scope: "empty",
    });
    expect(draftReq.tone).toBeNull();
    expect(draftReq.suggestion_kind).toBe("manual");
    expect(draftReq.prompt.length).toBeGreaterThan(10);

    const summarizeReq = buildAiActionDraftRequest({
      ...base,
      action: "summarize",
      scope: "whole",
    });
    expect(summarizeReq.tone).toBeNull();
    expect(summarizeReq.prompt).toContain("Thread so far:");
  });
});

describe("PrivacyBadgePill compact mode and read-only destination menu (AC 23)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders exact AC 23 labels for Mac, LAN, External Cloud, and Local AI offline", () => {
    act(() => {
      root.render(
        <>
          <PrivacyBadgePill badge={LOCAL_BADGE} compact />
          <PrivacyBadgePill badge={LAN_BADGE} compact />
          <PrivacyBadgePill badge={CLOUD_BADGE} compact />
          <PrivacyBadgePill badge={LOCAL_BADGE} compact offline />
        </>,
      );
    });

    const pills = Array.from(container.querySelectorAll<HTMLElement>(".privacy-pill"));
    expect(pills).toHaveLength(4);

    expect(pills[0].textContent).toBe("Stays on this Mac");
    expect(pills[0].classList.contains("badge-mac")).toBe(true);
    expect(pills[0].getAttribute("data-privacy-scope")).toBe("on_this_mac");

    expect(pills[1].textContent).toBe("Stays on your network");
    expect(pills[1].classList.contains("badge-lan")).toBe(true);
    expect(pills[1].getAttribute("data-privacy-scope")).toBe("on_your_network");

    expect(pills[2].textContent).toBe("External Cloud");
    expect(pills[2].classList.contains("badge-cloud")).toBe(true);
    expect(pills[2].getAttribute("data-privacy-scope")).toBe("external_host");

    expect(pills[3].textContent).toBe("Local AI offline");
    expect(pills[3].classList.contains("badge-offline")).toBe(true);
    expect(pills[3].getAttribute("data-privacy-scope")).toBe("offline");
  });

  it("opens a keyboard-accessible read-only destination popover with 'Open AI settings…' and never offers a cloud toggle", () => {
    const onOpenAiSettings = vi.fn();

    act(() => {
      root.render(
        <PrivacyBadgePill
          badge={LOCAL_BADGE}
          compact
          onOpenAiSettings={onOpenAiSettings}
        />,
      );
    });

    const pillBtn = container.querySelector<HTMLButtonElement>(
      "button.privacy-pill-button",
    )!;
    expect(pillBtn).not.toBeNull();
    expect(pillBtn.getAttribute("aria-expanded")).toBe("false");
    expect(
      container.querySelector('[data-testid="privacy-destination-popover"]'),
    ).toBeNull();

    // Click opens popover
    act(() => {
      pillBtn.click();
    });
    expect(pillBtn.getAttribute("aria-expanded")).toBe("true");
    const popover = container.querySelector<HTMLElement>(
      '[data-testid="privacy-destination-popover"]',
    )!;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain("Stays on this Mac");
    expect(popover.textContent).toContain("127.0.0.1:11434");
    expect(popover.textContent).toContain("AI prompts and draft text");
    // Must never claim email itself never leaves the Mac
    expect(popover.textContent?.toLowerCase()).not.toContain(
      "mail never leaves",
    );
    // Must NEVER contain any toggle/checkbox/switch to enable External Cloud
    expect(popover.querySelector('input[type="checkbox"]')).toBeNull();
    expect(popover.querySelector('[role="switch"]')).toBeNull();

    // Escape closes popover and returns focus to button
    act(() => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(
      container.querySelector('[data-testid="privacy-destination-popover"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(pillBtn);

    // Reopen and click "Open AI settings…"
    act(() => {
      pillBtn.click();
    });
    const settingsBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="privacy-open-ai-settings"]',
    )!;
    expect(settingsBtn.textContent).toBe("Open AI settings…");
    act(() => {
      settingsBtn.click();
    });
    expect(onOpenAiSettings).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="privacy-destination-popover"]'),
    ).toBeNull();
  });
});

describe("useGhostAutocomplete offline suppression, error surfacing, and zero External Cloud fallback (AC 24)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function GhostHarness(props: {
    aiOffline?: boolean;
    note?: string;
    onGenerateDraft: (req: DraftRequest) => Promise<DraftResponse>;
    onError?: (err: unknown) => void;
    onSuccess?: () => void;
    onApi?: (api: UseGhostAutocompleteResult) => void;
  }) {
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const api = useGhostAutocomplete({
      enableInitialGhost: true,
      enabled: true,
      aiOffline: props.aiOffline,
      privacyBadgeReady: true,
      leaseOwned: true,
      suspended: false,
      skippedByContext: false,
      hasInvalidRecipients: false,
      recipientsEdited: false,
      note: props.note ?? "",
      tail: "",
      replyMode: "reply",
      threadId: "thr-1",
      accountId: "acc-1",
      subject: "Re: Standup",
      recipientsSig: "sam@example.com",
      to: ["sam@example.com"],
      cc: [],
      tone: "concise",
      threadContext: "Sam: Ready for standup?",
      selfAddress: "alex@example.com",
      textareaRef,
      onGenerateDraft: props.onGenerateDraft,
      onAcceptGhost: () => {},
      onError: props.onError,
      onSuccess: props.onSuccess,
    });
    props.onApi?.(api);
    return (
      <div>
        <textarea ref={textareaRef} defaultValue={props.note ?? ""} />
        <span data-testid="ghost-out">{api.ghostText ?? ""}</span>
      </div>
    );
  }

  it("surfaces non-cancel errors via onError, ignores cancel errors, and never issues External Cloud requests when offline (AC 24)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const outgoingRequests: DraftRequest[] = [];
    const onError = vi.fn();
    const onSuccess = vi.fn();

    // 1. Local AI is unreachable -> fails with connection refused, surfaces via onError, zero cloud fallback
    const failingLocalDraft = vi.fn(async (req: DraftRequest) => {
      outgoingRequests.push(req);
      throw new Error("Connection refused (127.0.0.1:11434)");
    });

    await act(async () => {
      root.render(
        <GhostHarness
          aiOffline={false}
          onGenerateDraft={failingLocalDraft}
          onError={onError}
          onSuccess={onSuccess}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(failingLocalDraft).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(isDraftingOfflineError(onError.mock.calls[0][0])).toBe(true);
    expect(onSuccess).not.toHaveBeenCalled();
    // Zero External Cloud network fetches ever issued
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Switching aiOffline=true suppresses all further ghost requests (no retry or cloud fallback)
    const offlineGenerate = vi.fn(async (req: DraftRequest): Promise<DraftResponse> => {
      outgoingRequests.push(req);
      return {
        request_id: req.request_id,
        provider_id: "cloud",
        model: "cloud-model",
        body_text: "Should never run",
        latency_ms: 10,
        leaves_device: true,
      };
    });

    let latestApi: UseGhostAutocompleteResult | null = null;
    await act(async () => {
      root.render(
        <GhostHarness
          aiOffline={true}
          note=""
          onGenerateDraft={offlineGenerate}
          onError={onError}
          onApi={(api) => {
            latestApi = api;
          }}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    // Simulate typing while offline: continuation ghost must NOT fire
    const textarea = container.querySelector("textarea")!;
    textarea.focus();
    textarea.value = "Sounds good";
    textarea.setSelectionRange(11, 11);
    await act(async () => {
      latestApi?.handleBodyChange("Sounds good", 11, 11);
      await new Promise((resolve) => setTimeout(resolve, 450));
    });

    expect(offlineGenerate).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="ghost-out"]')?.textContent).toBe(
      "",
    );

    // 3. Cancelled error does NOT trigger onError
    onError.mockClear();
    const cancelledDraft = vi.fn(async () => {
      throw new Error("draft request cancelled");
    });
    await act(async () => {
      root.render(
        <GhostHarness
          aiOffline={false}
          note=""
          onGenerateDraft={cancelledDraft}
          onError={onError}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(cancelledDraft).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    fetchSpy.mockRestore();
  });

  it("clears an active ghost immediately when aiOffline becomes true and calls onSuccess on success", async () => {
    const onSuccess = vi.fn();
    const okGenerate = vi.fn(async (req: DraftRequest): Promise<DraftResponse> => ({
      request_id: req.request_id,
      provider_id: "local-ollama",
      model: "qwen",
      body_text: "See you at 10am!",
      latency_ms: 42,
      leaves_device: false,
    }));

    await act(async () => {
      root.render(
        <GhostHarness
          aiOffline={false}
          onGenerateDraft={okGenerate}
          onSuccess={onSuccess}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="ghost-out"]')?.textContent).toBe(
      "See you at 10am!",
    );

    // Transition to offline -> active ghost must disappear immediately
    await act(async () => {
      root.render(
        <GhostHarness
          aiOffline={true}
          onGenerateDraft={okGenerate}
          onSuccess={onSuccess}
        />,
      );
    });
    expect(container.querySelector('[data-testid="ghost-out"]')?.textContent).toBe(
      "",
    );
  });
});
