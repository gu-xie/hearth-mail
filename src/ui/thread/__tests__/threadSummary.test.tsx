// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ThreadView } from "../ThreadView";
import type { FetchedThread, Thread, ThreadSummaryResponse } from "../../../contracts";

const makeFetchedThread = (): FetchedThread => {
  const thread: Thread = {
    id: "t-sum-1",
    account_id: "acc-1",
    provider_thread_id: "pt-sum-1",
    subject: "Q4 Launch Plan",
    snippet: "Can you approve the Friday release checklist?",
    participants: [{ name: "Sam", email: "sam@example.com" }],
    category_id: "cat-primary",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    last_message_at: "2026-07-10T10:00:00Z",
    message_count: 2,
    label_ids: ["INBOX"],
    created_at: "2026-07-10T09:00:00Z",
    updated_at: "2026-07-10T10:00:00Z",
  };
  return {
    thread,
    labels: [],
    messages: [
      {
        id: "m1",
        thread_id: thread.id,
        account_id: thread.account_id,
        provider_message_id: "pm1",
        from_addr: { name: "Sam", email: "sam@example.com" },
        to_addrs: [{ email: "owner@example.com" }],
        cc_addrs: [],
        bcc_addrs: [],
        subject: thread.subject,
        snippet: thread.snippet,
        body_text: "Can you approve the Friday release checklist?",
        body_html: null,
        sent_at: "2026-07-10T10:00:00Z",
        is_unread: true,
        is_draft: false,
        has_attachments: false,
        label_ids: ["INBOX"],
        created_at: "2026-07-10T10:00:00Z",
      },
    ],
  };
};

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("Local AI Thread Summary UI", () => {
  it("loads TL;DR, key points, action items, and invokes review-only quick reply on click", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);

    const summaryResp: ThreadSummaryResponse = {
      thread_id: "t-sum-1",
      summary: "Sam wants your sign-off on Friday's release checklist.",
      key_points: ["Release scheduled for Friday"],
      action_items: ["Approve release checklist"],
      quick_replies: [
        { label: "Approve Friday", body: "Looks great — approved for Friday!" },
      ],
      provider_id: "local-ollama",
      model: "qwen3-local",
      latency_ms: 95,
      leaves_device: false,
      privacy_badge: {
        scope: "on_this_mac",
        label: "Stays on this Mac",
        host: "127.0.0.1",
        leaves_device: false,
        is_cloud: false,
      },
      cached: false,
    };

    const onSummarize = vi.fn(async () => summaryResp);
    const onUseQuickReply = vi.fn();
    const fetched = makeFetchedThread();

    act(() => {
      root!.render(
        <ThreadView
          thread={fetched}
          onSummarizeThread={onSummarize}
          onUseQuickReply={onUseQuickReply}
          summaryPrivacyBadge={summaryResp.privacy_badge}
        />,
      );
    });

    const btn = document.querySelector<HTMLButtonElement>('[data-testid="thread-summarize-btn"]')!;
    expect(btn).not.toBeNull();
    expect(btn.title).toContain("Stays on this Mac");

    await act(async () => {
      btn.click();
      await Promise.resolve();
    });

    expect(onSummarize).toHaveBeenCalledWith(fetched.thread, false);
    expect(document.querySelector('[data-testid="thread-summary-tldr"]')?.textContent).toContain(
      "Sam wants your sign-off",
    );
    expect(document.querySelector('[data-testid="thread-summary-action-items"]')?.textContent).toContain(
      "Approve release checklist",
    );

    const quickReplyBtn = document.querySelector<HTMLButtonElement>(".thread-summary-reply-chip")!;
    act(() => {
      quickReplyBtn.click();
    });
    expect(onUseQuickReply).toHaveBeenCalledWith(fetched.thread, summaryResp.quick_replies[0]);
  });
});
