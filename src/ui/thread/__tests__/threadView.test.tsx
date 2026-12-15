// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Account, Category, FetchedThread } from "../../../contracts";
import { ThreadView, extractSafeTextFromHtml, renderSafeEmailBody } from "../index";
import { ThreadMessageActionContext } from "../ThreadView";

const SAMPLE_ACCOUNT: Account = {
  id: "acc-work",
  provider: "gmail",
  email: "maya@pinecone.studio",
  display_name: "Work Gmail",
  created_at: "2026-12-14T09:00:00Z",
  updated_at: "2026-12-14T09:00:00Z",
};

const SAMPLE_CATEGORY: Category = {
  id: "important",
  slug: "important",
  name: "Important",
  sort_order: 1,
  is_system: true,
  color: "#f43f5e",
};

const SAMPLE_FETCHED_THREAD: FetchedThread = {
  thread: {
    id: "t-1",
    account_id: "acc-work",
    provider_thread_id: "gmail-t-1",
    subject: "Q1 Architecture Sign-off",
    snippet: "Please review the SQLite WAL thresholds.",
    participants: [
      { name: "Elena Vance", email: "elena@pinecone.studio" },
      { name: "Maya Lin", email: "maya@pinecone.studio" },
    ],
    category_id: "important",
    is_unread: true,
    is_starred: true,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:42:00Z",
    message_count: 2,
    label_ids: [],
    ai_confidence: 0.96,
    ai_provider_id: "strix",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T10:42:00Z",
  },
  labels: [],
  messages: [
    {
      id: "m-1",
      thread_id: "t-1",
      account_id: "acc-work",
      provider_message_id: "pm-1",
      from_addr: { name: "Elena Vance", email: "elena@pinecone.studio" },
      to_addrs: [{ name: "Maya Lin", email: "maya@pinecone.studio" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Q1 Architecture Sign-off",
      snippet: "Initial draft thresholds attached.",
      body_text: "Initial draft thresholds for WAL checkpointing.",
      body_html: null,
      sent_at: "2026-12-14T09:15:00Z",
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      headers_json: null,
      label_ids: [],
      created_at: "2026-12-14T09:15:00Z",
    },
    {
      id: "m-2",
      thread_id: "t-1",
      account_id: "acc-work",
      provider_message_id: "pm-2",
      from_addr: { name: "Elena Vance", email: "elena@pinecone.studio" },
      to_addrs: [{ name: "Maya Lin", email: "maya@pinecone.studio" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Q1 Architecture Sign-off",
      snippet: "Please review the SQLite WAL thresholds.",
      body_text: null,
      body_html:
        "<p>Hello Maya,</p><script>alert('xss')</script><p>Please review &amp; approve.</p>",
      sent_at: "2026-12-14T10:42:00Z",
      is_unread: true,
      is_draft: false,
      has_attachments: true,
      headers_json: null,
      label_ids: [],
      created_at: "2026-12-14T10:42:00Z",
    },
  ],
};

describe("ThreadView sanitization & SSR smoke tests", () => {
  it("targets the expanded message for each message action", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onMessageAction = vi.fn();
    try {
      await act(async () => { root.render(<ThreadView thread={SAMPLE_FETCHED_THREAD} onMessageAction={onMessageAction} />); });
      const older = host.querySelector('[data-message-id="m-1"]')!;
      await act(async () => { (older.querySelector('.msg-head') as HTMLButtonElement).click(); });
      const group = older.querySelector<HTMLElement>('.msg-actions[role="group"]')!;
      expect(group.getAttribute("aria-label")).toContain("Elena Vance");
      const buttons = Array.from(group.querySelectorAll<HTMLButtonElement>('button'));
      expect(buttons.map((button) => button.textContent)).toEqual(["Reply", "Reply All", "Forward"]);
      await act(async () => { buttons.forEach((button) => button.click()); });
      expect(onMessageAction.mock.calls.map((call) => [call[1].id, call[2]])).toEqual([
        ["m-1", "reply"], ["m-1", "replyAll"], ["m-1", "forward"],
      ]);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("wires per-message Reply, Reply All, and Forward through ThreadMessageActionContext across a 3-message thread", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onMessageAction = vi.fn();
    const threeMessageThread: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: { ...SAMPLE_FETCHED_THREAD.thread, message_count: 3 },
      messages: [
        SAMPLE_FETCHED_THREAD.messages[0],
        {
          ...SAMPLE_FETCHED_THREAD.messages[0],
          id: "m-2",
          from_addr: { name: "Bob", email: "bob@pinecone.studio" },
          sent_at: "2026-12-14T10:00:00Z",
          is_unread: false,
        },
        {
          ...SAMPLE_FETCHED_THREAD.messages[1],
          id: "m-3",
          from_addr: { name: "Carol", email: "carol@pinecone.studio" },
          sent_at: "2026-12-14T10:42:00Z",
          is_unread: true,
        },
      ],
    };

    try {
      await act(async () => {
        root.render(
          <ThreadMessageActionContext.Provider value={onMessageAction}>
            <ThreadView thread={threeMessageThread} />
          </ThreadMessageActionContext.Provider>,
        );
      });
      const first = host.querySelector('[data-message-id="m-1"]')!;
      await act(async () => { (first.querySelector('.msg-head') as HTMLButtonElement).click(); });
      const firstReply = Array.from(first.querySelectorAll<HTMLButtonElement>('.msg-actions button'))
        .find((button) => button.textContent === "Reply")!;
      await act(async () => { firstReply.click(); });

      const latest = host.querySelector('[data-message-id="m-3"]')!;
      const latestForward = Array.from(latest.querySelectorAll<HTMLButtonElement>('.msg-actions button'))
        .find((button) => button.textContent === "Forward")!;
      await act(async () => { latestForward.click(); });

      expect(onMessageAction.mock.calls.map((call) => [call[1].id, call[2]])).toEqual([
        ["m-1", "reply"],
        ["m-3", "forward"],
      ]);
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
      vi.unstubAllGlobals();
    }
  });
  it("strips dangerous HTML blocks and renders safe plain text", () => {
    const safe = extractSafeTextFromHtml(
      '<div>Hi &amp; welcome<style>.x{}</style><script>evil()</script><iframe src="https://evil.example"></iframe><p>Line 2</p></div>',
    );
    expect(safe).toBe("Hi & welcome\nLine 2");
    expect(safe).not.toContain("script");
    expect(safe).not.toContain("evil()");
    expect(safe).not.toContain("iframe");

    const fromMessage = renderSafeEmailBody(SAMPLE_FETCHED_THREAD.messages[1]);
    expect(fromMessage).toBe("Hello Maya,\n\nPlease review & approve.");
  });

  it("renders empty state and loading skeleton cleanly", () => {
    const emptyHtml = renderToStaticMarkup(<ThreadView thread={null} />);
    expect(emptyHtml).toContain("thread-empty-state");
    expect(emptyHtml).toContain("No thread selected");

    const loadingHtml = renderToStaticMarkup(<ThreadView isLoading={true} />);
    expect(loadingHtml).toContain("thread-loading-skeleton");
    expect(loadingHtml).toContain("Loading thread");
  });

  it("renders stacked collapsible messages, action bar, AI pill, and Phase 1F reply slot", () => {
    const html = renderToStaticMarkup(
      <ThreadView
        thread={SAMPLE_FETCHED_THREAD}
        account={SAMPLE_ACCOUNT}
        category={SAMPLE_CATEGORY}
        renderReplySlot={({ thread }) => (
          <div data-testid="reply-slot">Review-Only AI Draft for {thread.id}</div>
        )}
      />,
    );

    expect(html).toContain("Q1 Architecture Sign-off");
    expect(html).toContain("Important");
    expect(html).not.toContain("96%");
    expect(html).toContain("strix");
    expect(html).toContain("Elena Vance");
    expect(html).toContain("Maya Lin");
    expect(html).toContain("Attachment");
    // Older read message m-1 starts collapsed, latest unread m-2 starts expanded
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-expanded="true"');
    // HTML body rendered in a sandboxed frame whose CSP forbids script (srcdoc is attribute-escaped)
    expect(html).toContain('sandbox="allow-same-origin allow-scripts"');
    expect(html).toContain("script-src &#x27;none&#x27;");
    expect(html).toContain("Please review &amp;amp; approve.");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("alert(");
    // Reply slot embedded cleanly
    expect(html).toContain("Review-Only AI Draft for t-1");
  });
});
