// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { PrivacyBadgePill } from "../PrivacyBadgePill";
import {
  areAllNoReplyRecipients,
  isNonConversationalCategory,
  isNoReplyAddress,
  shouldSkipAutoGhostForContext,
} from "../helpers";
import type {
  DraftRequest,
  DraftResponse,
  Message,
  PrivacyBadge,
} from "../../../contracts/types";

const LOCAL_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

const LAN_BADGE: PrivacyBadge = {
  scope: "on_your_network",
  host: "10.110.30.99",
  label: "Stays on your network",
  leaves_device: true,
  is_cloud: false,
};

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    thread_id: "thr-1",
    account_id: "acc-work",
    provider_message_id: "pm-1",
    from_addr: { name: "Sam Lee", email: "sam@example.com" },
    to_addrs: [
      { name: "Alex Example", email: "alex@example.com" },
      { name: "Priya Patel", email: "priya@example.com" },
    ],
    cc_addrs: [{ name: "Jordan Kim", email: "jordan@example.com" }],
    bcc_addrs: [],
    subject: "Q4 Launch Plan",
    snippet: "Can we review the checklist?",
    body_text: "Can we review the launch checklist tomorrow morning?",
    body_html: null,
    sent_at: "2026-12-14T10:00:00Z",
    is_unread: false,
    is_draft: false,
    has_attachments: false,
    headers_json: null,
    label_ids: [],
    created_at: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

function makeResponse(bodyText: string): DraftResponse {
  return {
    request_id: "req-ghost",
    provider_id: "local",
    model: "qwen2.5:7b",
    body_text: bodyText,
    latency_ms: 12,
    leaves_device: false,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function editInput(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(element),
    "value",
  )!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function selectValue(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function findButton(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes(label),
  );
  if (!found) {
    throw new Error(`Missing button containing "${label}"`);
  }
  return found;
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("Auto-ghost context-aware AI autocomplete (HEA-62)", () => {
  it("fires automatically on open for reply, replyAll, and forward with exact DraftRequest context", async () => {
    const calls: DraftRequest[] = [];
    const generate = vi.fn(async (req: DraftRequest) => {
      calls.push(req);
      return makeResponse(`Draft for ${req.reply_mode}`);
    });

    // 1. Reply mode (also verifies LAN / on_your_network works!)
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          selfAddress="Alex Example <alex@example.com>"
          threadId="thr-1"
          subject="Q4 Launch Plan"
          to={[{ name: "Sam Lee", email: "sam@example.com" }]}
          cc={[]}
          initialMode="reply"
          threadContext="Can we review tomorrow?"
          privacyBadge={LAN_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      account_id: "acc-work",
      thread_id: "thr-1",
      reply_mode: "reply",
      to: ["Sam Lee <sam@example.com>"],
      cc: [],
      subject: "Re: Q4 Launch Plan",
      self_address: "Alex Example <alex@example.com>",
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Draft for reply",
    );

    // 2. Reply All mode
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-2"
          subject="Q4 Launch Plan"
          to={[{ name: "Sam Lee", email: "sam@example.com" }]}
          cc={[
            { name: "Priya Patel", email: "priya@example.com" },
            { name: "Jordan Kim", email: "jordan@example.com" },
          ]}
          initialMode="replyAll"
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      reply_mode: "reply_all",
      to: ["Sam Lee <sam@example.com>"],
      cc: [
        "Priya Patel <priya@example.com>",
        "Jordan Kim <jordan@example.com>",
      ],
      subject: "Re: Q4 Launch Plan",
      self_address: "alex@example.com",
    });

    // 3. Forward mode (triggers even when To is initially empty)
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          selfAddress="Alex Example <alex@example.com>"
          threadId="thr-3"
          subject="Q4 Launch Plan"
          to={[]}
          cc={[]}
          initialMode="forward"
          message={makeMessage()}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(calls).toHaveLength(3);
    expect(calls[2]).toMatchObject({
      reply_mode: "forward",
      to: [],
      cc: [],
      subject: "Fwd: Q4 Launch Plan",
      self_address: "Alex Example <alex@example.com>",
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Draft for forward",
    );
  });

  it("shows mode-specific loading labels, re-fires on mode switch, debounces To edits, and discards stale responses", async () => {
    vi.useFakeTimers();
    const pending: Array<{
      req: DraftRequest;
      resolve: (resp: DraftResponse) => void;
    }> = [];
    const generate = vi.fn(
      (req: DraftRequest) =>
        new Promise<DraftResponse>((resolve) => {
          pending.push({ req, resolve });
        }),
    );

    const msg = makeMessage();
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          selfEmails={["alex@example.com"]}
          threadId="thr-1"
          subject="Q4 Launch Plan"
          to={[{ name: "Sam Lee", email: "sam@example.com" }]}
          cc={[]}
          initialMode="reply"
          message={msg}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );

    expect(pending).toHaveLength(1);
    expect(container.querySelector(".ghost-editor-loading")?.textContent).toContain(
      "Drafting context-aware reply…",
    );

    // Switch Reply -> Reply All while first request is still in-flight
    const modeSelect = container.querySelector<HTMLSelectElement>("#reply-mode")!;
    await selectValue(modeSelect, "replyAll");

    expect(pending).toHaveLength(2);
    expect(pending[1].req.reply_mode).toBe("reply_all");
    expect(pending[1].req.cc).toEqual([
      "Priya Patel <priya@example.com>",
      "Jordan Kim <jordan@example.com>",
    ]);
    expect(container.querySelector(".ghost-editor-loading")?.textContent).toContain(
      "Drafting reply all…",
    );

    // Stale Reply response resolves late — must be discarded!
    await act(async () => {
      pending[0].resolve(makeResponse("STALE REPLY"));
      await Promise.resolve();
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-editor-loading")).not.toBeNull();

    // Switch Reply All -> Forward
    await selectValue(modeSelect, "forward");
    expect(pending).toHaveLength(3);
    expect(pending[2].req.reply_mode).toBe("forward");
    expect(pending[2].req.to).toEqual([]);
    expect(container.querySelector(".ghost-editor-loading")?.textContent).toContain(
      "Drafting forward note…",
    );

    // Resolve initial forward preview
    await act(async () => {
      pending[2].resolve(makeResponse("Sharing the launch plan below."));
      await Promise.resolve();
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Sharing the launch plan below.",
    );

    // Edit To in Forward mode: partial invalid email must NOT fire a request
    const toInput = container.querySelector<HTMLInputElement>("#reply-To")!;
    await editInput(toInput, "dana@");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(pending).toHaveLength(3);

    // Type valid email, then quickly change to another before 450ms debounce elapses
    await editInput(toInput, "dana@example.com");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(pending).toHaveLength(3);

    await editInput(toInput, "Dana Chen <dana@example.com>");
    await act(async () => {
      vi.advanceTimersByTime(449);
    });
    expect(pending).toHaveLength(3);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(pending).toHaveLength(4);
    expect(pending[3].req).toMatchObject({
      reply_mode: "forward",
      to: ["Dana Chen <dana@example.com>"],
      subject: "Fwd: Q4 Launch Plan",
    });

    // Resolve refined forward draft
    await act(async () => {
      pending[3].resolve(
        makeResponse("Hi Dana, forwarding the Q4 launch plan for your review."),
      );
      await Promise.resolve();
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Hi Dana, forwarding the Q4 launch plan for your review.",
    );

    // Switching Forward -> Reply (untouched forward body) clears quote and re-fires for Reply!
    await selectValue(modeSelect, "reply");
    expect(pending).toHaveLength(5);
    expect(pending[4].req.reply_mode).toBe("reply");
    expect(container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!.value).toBe("");
  });

  it("renders non-hijacking mirror ghost overlay and accepts via pill button or Tab (including prepending before Forward quote)", async () => {
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.reply_mode === "forward"
          ? "Hi Dana, see the notes below."
          : "Sounds great, let's meet tomorrow morning.",
      ),
    );

    // 1. Mirror overlay renders without click-hijacking role="button", and pill button accepts
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-apply-1"
          subject="Checklist"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    const ghostOverlay = container.querySelector<HTMLElement>(".ghost-editor-text")!;
    expect(ghostOverlay.textContent).toBe(
      "Sounds great, let's meet tomorrow morning.",
    );
    expect(ghostOverlay.getAttribute("role")).toBeNull();
    expect(container.querySelector(".ghost-editor-mirror")).not.toBeNull();

    const acceptBtn = container.querySelector<HTMLButtonElement>(".ghost-accept-btn")!;
    await act(async () => {
      acceptBtn.click();
    });

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    expect(editor.value).toBe("Sounds great, let's meet tomorrow morning.");
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe(editor.value.length);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-hint-pill")).toBeNull();

    // 2. Tab in Forward mode prepends note before forwarded quote with caret at end of note
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-apply-2"
          subject="Q4 Launch Plan"
          to={[]}
          initialMode="forward"
          message={makeMessage()}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fwdEditor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    expect(fwdEditor.value).toContain("---------- Forwarded message ----------");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Hi Dana, see the notes below.",
    );

    fwdEditor.focus();
    await act(async () => {
      fwdEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });

    expect(fwdEditor.value.startsWith("Hi Dana, see the notes below.\n\n---------- Forwarded message ----------")).toBe(
      true,
    );
    expect(document.activeElement).toBe(fwdEditor);
    expect(fwdEditor.selectionStart).toBe("Hi Dana, see the notes below.".length);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("dismisses ghost on Esc without closing the card on first press, or via pill Dismiss button", async () => {
    const generate = vi.fn(async () => makeResponse("Quick reply preview"));
    const onCollapse = vi.fn();

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-dismiss"
          subject="Dismiss test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onCollapse={onCollapse}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Quick reply preview",
    );

    // Click dismiss button in pill
    const dismissBtn = container.querySelector<HTMLButtonElement>(".ghost-dismiss-btn")!;
    await act(async () => {
      dismissBtn.click();
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(onCollapse).not.toHaveBeenCalled();

    // Switching mode brings a fresh ghost; first Esc dismisses, second Esc collapses
    const modeSelect = container.querySelector<HTMLSelectElement>("#reply-mode")!;
    await selectValue(modeSelect, "replyAll");
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.querySelector(".ghost-editor-text")).not.toBeNull();

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(onCollapse).not.toHaveBeenCalled();

    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onCollapse).toHaveBeenCalledTimes(1);
  });

  it("prevents automatic AI calls when autoDraftOnReply={false} while keeping manual Generate AI Draft & DraftRequestPreview context working", async () => {
    const generate = vi.fn(async (_req: DraftRequest) => makeResponse("Manual AI draft"));

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          selfAddress="Alex Example <alex@example.com>"
          threadId="thr-manual"
          subject="Budget Approval"
          to={[{ name: "Sam Lee", email: "sam@example.com" }]}
          cc={[{ name: "Priya Patel", email: "priya@example.com" }]}
          initialMode="replyAll"
          threadContext="Please approve Q4 budget."
          privacyBadge={LOCAL_BADGE}
          autoDraftOnReply={false}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-editor-loading")).toBeNull();

    // Open DraftRequestPreview via manual button and verify Action / From / To / Cc / Subject
    await act(async () => {
      findButton("Generate AI Draft").click();
    });
    expect(generate).not.toHaveBeenCalled();

    const preview = container.querySelector(".ai-draft-preview-card");
    expect(preview).not.toBeNull();
    expect(preview?.textContent).toContain("Action:");
    expect(preview?.textContent).toContain("Reply All");
    expect(preview?.textContent).toContain("From:");
    expect(preview?.textContent).toContain("Alex Example <alex@example.com>");
    expect(preview?.textContent).toContain("To:");
    expect(preview?.textContent).toContain("Sam Lee <sam@example.com>");
    expect(preview?.textContent).toContain("Cc:");
    expect(preview?.textContent).toContain("Priya Patel <priya@example.com>");
    expect(preview?.textContent).toContain("Subject:");
    expect(preview?.textContent).toContain("Re: Budget Approval");

    await act(async () => {
      findButton("Generate draft").click();
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject({
      reply_mode: "reply_all",
      to: ["Sam Lee <sam@example.com>"],
      cc: ["Priya Patel <priya@example.com>"],
      subject: "Re: Budget Approval",
      self_address: "Alex Example <alex@example.com>",
    });
    expect(container.textContent).toContain("Manual AI draft");
  });

  it("skips auto-ghost on reply/replyAll for Newsletters, Notifications, Receipts, Spam, and noreply senders, while still running on Forward and conversational buckets", async () => {
    // Unit-check helper coverage directly
    expect(isNonConversationalCategory("cat-newsletters")).toBe(true);
    expect(isNonConversationalCategory("Newsletters")).toBe(true);
    expect(isNonConversationalCategory("cat-notifications")).toBe(true);
    expect(isNonConversationalCategory("Notifications")).toBe(true);
    expect(isNonConversationalCategory("cat-receipts")).toBe(true);
    expect(isNonConversationalCategory("Receipts")).toBe(true);
    expect(isNonConversationalCategory("cat-spam")).toBe(true);
    expect(isNonConversationalCategory("Spam")).toBe(true);
    expect(isNonConversationalCategory("Important")).toBe(false);
    expect(isNonConversationalCategory("cat-needs-reply")).toBe(false);
    expect(isNonConversationalCategory("Other")).toBe(false);
    expect(isNonConversationalCategory(null)).toBe(false);

    expect(isNoReplyAddress("noreply@substack.com")).toBe(true);
    expect(isNoReplyAddress("Digest <no-reply@github.com>")).toBe(true);
    expect(isNoReplyAddress("donotreply@bank.com")).toBe(true);
    expect(isNoReplyAddress("do-not-reply@example.com")).toBe(true);
    expect(isNoReplyAddress("sam@example.com")).toBe(false);
    expect(areAllNoReplyRecipients(["noreply@a.com", "no-reply@b.com"])).toBe(true);
    expect(areAllNoReplyRecipients(["noreply@a.com", "sam@example.com"])).toBe(false);
    expect(
      shouldSkipAutoGhostForContext({
        mode: "forward",
        threadCategory: "Newsletters",
        toRecipients: ["noreply@a.com"],
      }),
    ).toBe(false);

    const generate = vi.fn(async (_req: DraftRequest) => makeResponse("Generated text"));

    // Skip on Newsletters / Notifications / Receipts / Spam in reply & replyAll
    for (const [category, mode] of [
      ["cat-newsletters", "reply"],
      ["Newsletters", "replyAll"],
      ["cat-notifications", "reply"],
      ["Receipts", "replyAll"],
      ["cat-spam", "reply"],
    ] as const) {
      generate.mockClear();
      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
      await act(async () =>
        root.render(
          <ReplyDraftCard
            accountId="acc-work"
            accountEmail="alex@example.com"
            threadId={`thr-${category}-${mode}`}
            subject="Digest"
            to={[{ email: "editor@newsletter.example" }]}
            initialMode={mode}
            threadCategory={category}
            privacyBadge={LOCAL_BADGE}
            onGenerateDraft={generate}
          />,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(generate).not.toHaveBeenCalled();
    }

    // Manual button STILL works on a Newsletter thread
    await act(async () => {
      findButton("Generate AI Draft").click();
    });
    await act(async () => {
      findButton("Generate draft").click();
    });
    expect(generate).toHaveBeenCalledTimes(1);

    // Skip on noreply@ sender in reply mode
    generate.mockClear();
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-noreply"
          subject="Receipt #42"
          to={[{ name: "Billing", email: "no-reply@stripe.example" }]}
          initialMode="reply"
          threadCategory="Other"
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(generate).not.toHaveBeenCalled();

    // STILL runs in Forward mode even on Newsletters!
    generate.mockClear();
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-fwd-newsletter"
          subject="Weekly AI Digest"
          to={[]}
          initialMode="forward"
          threadCategory="Newsletters"
          message={makeMessage({ subject: "Weekly AI Digest" })}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject({
      reply_mode: "forward",
      subject: "Fwd: Weekly AI Digest",
      category: "Newsletters",
    });

    // STILL runs on Important / Needs Reply / Other in reply mode
    for (const category of ["Important", "Needs Reply", "Other"] as const) {
      generate.mockClear();
      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
      await act(async () =>
        root.render(
          <ReplyDraftCard
            accountId="acc-work"
            accountEmail="alex@example.com"
            threadId={`thr-${category}`}
            subject="Action required"
            to={[{ email: "sam@example.com" }]}
            initialMode="reply"
            threadCategory={category}
            privacyBadge={LOCAL_BADGE}
            onGenerateDraft={generate}
          />,
        ),
      );
      await act(async () => {
        await Promise.resolve();
      });
      expect(generate).toHaveBeenCalledTimes(1);
      expect(generate.mock.calls[0][0].category).toBe(category);
    }
  });

  it("renders all cloud PrivacyBadgePills (including Jev and third-party cloud) in amber (badge-cloud)", async () => {
    await act(async () => {
      root.render(
        <>
          <PrivacyBadgePill
            badge={{
              scope: "external_host",
              host: "api.typesafe.ai",
              label: "Sends email text to api.typesafe.ai",
              leaves_device: true,
              is_cloud: true,
            }}
          />
          <PrivacyBadgePill
            badge={{
              scope: "external_host",
              host: "api.openai.com",
              label: "Sends email text to api.openai.com",
              leaves_device: true,
              is_cloud: true,
            }}
          />
        </>,
      );
    });
    const pills = container.querySelectorAll(".privacy-pill");
    expect(pills).toHaveLength(2);
    expect(pills[0].classList.contains("badge-cloud")).toBe(true);
    expect(pills[0].classList.contains("badge-mac")).toBe(false);
    expect(pills[0].getAttribute("data-jev-default")).toBeNull();
    expect(pills[1].classList.contains("badge-cloud")).toBe(true);
    expect(pills[1].getAttribute("data-jev-default")).toBeNull();
  });
});
