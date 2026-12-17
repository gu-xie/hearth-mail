// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { hearthApi, type Account, type Category, type FetchedThread, type PrivacyBadge } from "../../../contracts";
import { ThreadView, extractSafeTextFromHtml, renderSafeEmailBody } from "../index";
import { ThreadMessageActionContext } from "../ThreadView";

const nativeWindow = vi.hoisted(() => ({
  startDragging: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => nativeWindow,
}));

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

      const second = host.querySelector('[data-message-id="m-2"]')!;
      await act(async () => { (second.querySelector('.msg-head') as HTMLButtonElement).click(); });
      const secondForward = Array.from(second.querySelectorAll<HTMLButtonElement>('.msg-actions button'))
        .find((button) => button.textContent === "Forward")!;
      await act(async () => { secondForward.click(); });

      const latest = host.querySelector('[data-message-id="m-3"]')!;
      expect(latest.querySelector(".msg-actions")).toBeNull();
      expect(host.querySelector(".reader-bottom-actions")).toBeNull();

      expect(onMessageAction.mock.calls.map((call) => [call[1].id, call[2]])).toEqual([
        ["m-1", "reply"],
        ["m-2", "forward"],
      ]);

      // Single-message threads never render .msg-actions or .reader-bottom-actions
      const singleMessageThread: FetchedThread = {
        ...SAMPLE_FETCHED_THREAD,
        thread: { ...SAMPLE_FETCHED_THREAD.thread, message_count: 1 },
        messages: [SAMPLE_FETCHED_THREAD.messages[1]],
      };
      await act(async () => {
        root.render(
          <ThreadMessageActionContext.Provider value={onMessageAction}>
            <ThreadView thread={singleMessageThread} />
          </ThreadMessageActionContext.Provider>,
        );
      });
      expect(host.querySelector(".msg-actions")).toBeNull();
      expect(host.querySelector(".reader-bottom-actions")).toBeNull();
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

function makeThreeMessageThread(): FetchedThread {
  return {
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
}

describe("ThreadView toolbar integration props & privacy indicator", () => {
  it("wires optional Reply All, Forward, Trash, Popout, and leadingToolbar props without breaking backward compatibility", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onReplyAll = vi.fn();
    const onForward = vi.fn();
    const onTrash = vi.fn();
    const onPopout = vi.fn();

    try {
      // Without optional callbacks, optional toolbar actions stay omitted
      await act(async () => {
        root.render(<ThreadView thread={SAMPLE_FETCHED_THREAD} />);
      });
      expect(host.querySelector('.reader-toolbar button[aria-label="Reply All"]')).toBeNull();
      expect(host.querySelector('.reader-toolbar button[aria-label="Forward"]')).toBeNull();
      expect(host.querySelector('.reader-toolbar button[aria-label="Trash"]')).toBeNull();
      expect(host.querySelector('.reader-toolbar button[aria-label="Open thread in new window"]')).toBeNull();

      // With optional callbacks + leadingToolbar
      await act(async () => {
        root.render(
          <ThreadView
            thread={SAMPLE_FETCHED_THREAD}
            onReplyAll={onReplyAll}
            onForward={onForward}
            onTrash={onTrash}
            onPopout={onPopout}
            leadingToolbar={
              <button type="button" data-testid="back-to-inbox">
                ← Inbox
              </button>
            }
          />,
        );
      });

      const toolbar = host.querySelector(".reader-toolbar")!;
      expect(toolbar.querySelector('[data-testid="back-to-inbox"]')).not.toBeNull();

      await act(async () => {
        toolbar.querySelector<HTMLButtonElement>('button[aria-label="Reply All"]')!.click();
        toolbar.querySelector<HTMLButtonElement>('button[aria-label="Forward"]')!.click();
        toolbar.querySelector<HTMLButtonElement>('button[aria-label="Trash"]')!.click();
        toolbar.querySelector<HTMLButtonElement>('button[aria-label="Open thread in new window"]')!.click();
      });

      expect(onReplyAll).toHaveBeenCalledWith(SAMPLE_FETCHED_THREAD.thread);
      expect(onForward).toHaveBeenCalledWith(SAMPLE_FETCHED_THREAD.thread);
      expect(onTrash).toHaveBeenCalledWith(SAMPLE_FETCHED_THREAD.thread);
      expect(onPopout).toHaveBeenCalledWith(SAMPLE_FETCHED_THREAD.thread);

      // leadingToolbar also renders in loading and empty states
      const loadingHtml = renderToStaticMarkup(
        <ThreadView
          isLoading
          leadingToolbar={<button type="button">Show thread list</button>}
        />,
      );
      expect(loadingHtml).toContain("Show thread list");

      const emptyHtml = renderToStaticMarkup(
        <ThreadView
          thread={null}
          leadingToolbar={<button type="button">← Inbox</button>}
        />,
      );
      expect(emptyHtml).toContain("← Inbox");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders moment-of-action aiPrivacyBadge scope dot and tooltip inside the AI classification pill", () => {
    const badges: Array<[PrivacyBadge, string]> = [
      [
        {
          scope: "on_this_mac",
          host: "127.0.0.1",
          label: "Stays on this Mac",
          leaves_device: false,
          is_cloud: false,
        },
        "scope-mac",
      ],
      [
        {
          scope: "on_your_network",
          host: "mac-mini.local",
          label: "Stays on your network",
          leaves_device: true,
          is_cloud: false,
        },
        "scope-lan",
      ],
      [
        {
          scope: "external_host",
          host: "api.typesafe.ai",
          label: "Sends email text to api.typesafe.ai",
          leaves_device: true,
          is_cloud: true,
        },
        "scope-cloud",
      ],
      [
        {
          scope: "external_host",
          host: "api.openai.com",
          label: "Sends email text to api.openai.com",
          leaves_device: true,
          is_cloud: true,
        },
        "scope-cloud",
      ],
    ];

    for (const [badge, expectedClass] of badges) {
      const html = renderToStaticMarkup(
        <ThreadView
          thread={SAMPLE_FETCHED_THREAD}
          category={SAMPLE_CATEGORY}
          aiPrivacyBadge={badge}
        />,
      );
      expect(html).toContain(`data-privacy-scope="${badge.scope}"`);
      expect(html).toContain(expectedClass);
      expect(html).toContain(badge.label);
    }

    const withoutBadge = renderToStaticMarkup(
      <ThreadView thread={SAMPLE_FETCHED_THREAD} category={SAMPLE_CATEGORY} />,
    );
    expect(withoutBadge).not.toContain("thread-privacy-indicator");
  });

  it("starts window drag on .reader-toolbar mousedown in Tauri runtime but ignores buttons and non-Tauri runtime", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    nativeWindow.startDragging.mockClear();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    try {
      // Non-Tauri runtime: mousedown should not call startDragging
      await act(async () => {
        root.render(<ThreadView thread={SAMPLE_FETCHED_THREAD} />);
      });
      await act(async () => {
        host.querySelector(".reader-toolbar")!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 240, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).not.toHaveBeenCalled();

      // Tauri runtime
      Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });

      // Clicking a toolbar button does NOT trigger window drag
      await act(async () => {
        host.querySelector('.reader-toolbar button[aria-label="Reply"]')!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 240, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).not.toHaveBeenCalled();

      // Traffic lights zone does NOT trigger window drag
      await act(async () => {
        host.querySelector(".reader-toolbar")!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 24, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).not.toHaveBeenCalled();

      // Clicking open .reader-toolbar triggers startDragging across loaded, loading, and empty states
      await act(async () => {
        host.querySelector(".reader-toolbar")!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 240, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(<ThreadView isLoading />);
      });
      await act(async () => {
        host.querySelector(".reader-toolbar")!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 240, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).toHaveBeenCalledTimes(2);

      await act(async () => {
        root.render(<ThreadView thread={null} />);
      });
      await act(async () => {
        host.querySelector(".reader-toolbar")!.dispatchEvent(
          new MouseEvent("mousedown", { bubbles: true, button: 0, detail: 1, clientX: 240, clientY: 16 }),
        );
      });
      expect(nativeWindow.startDragging).toHaveBeenCalledTimes(3);
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("shows Move to Inbox on archived threads and invokes onArchive", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const onArchive = vi.fn();
    const archivedThread: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: { ...SAMPLE_FETCHED_THREAD.thread, is_archived: true },
    };

    try {
      await act(async () => {
        root.render(<ThreadView thread={archivedThread} onArchive={onArchive} />);
      });

      const moveBtn = host.querySelector<HTMLButtonElement>('.reader-toolbar button[aria-label="Move to Inbox"]');
      expect(moveBtn).not.toBeNull();
      expect(moveBtn!.getAttribute("title")).toBe("Move to Inbox (E)");
      expect(moveBtn!.textContent).toContain("Move to Inbox");
      expect(host.querySelector('.reader-toolbar button[aria-label="Archive"]')).toBeNull();

      await act(async () => {
        moveBtn!.click();
      });
      expect(onArchive).toHaveBeenCalledWith(archivedThread.thread);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("never renders redundant account chips in .reader-toolbar or .thread-header and omits empty secondary toolbar group", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    const singleMessageThread: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: { ...SAMPLE_FETCHED_THREAD.thread, message_count: 1 },
      messages: [SAMPLE_FETCHED_THREAD.messages[1]],
    };

    try {
      await act(async () => {
        root.render(
          <ThreadView
            thread={SAMPLE_FETCHED_THREAD}
            account={SAMPLE_ACCOUNT}
            category={SAMPLE_CATEGORY}
          />,
        );
      });

      const toolbar = host.querySelector(".reader-toolbar")!;
      expect(toolbar.querySelector(".reader-account-chip")).toBeNull();
      expect(toolbar.textContent).not.toContain(SAMPLE_ACCOUNT.display_name!);
      expect(toolbar.textContent).not.toContain(SAMPLE_ACCOUNT.email);
      expect(host.querySelector(".thread-meta-account")).toBeNull();
      expect(host.querySelector(".thread-header")!.textContent).not.toContain(SAMPLE_ACCOUNT.email);
      // Multi-message thread renders Expand all inside secondary group
      expect(toolbar.querySelector(".toolbar-group-secondary")).not.toBeNull();

      // Single-message thread without onPopout omits secondary toolbar group completely
      await act(async () => {
        root.render(
          <ThreadView
            thread={singleMessageThread}
            account={SAMPLE_ACCOUNT}
            category={SAMPLE_CATEGORY}
          />,
        );
      });
      expect(host.querySelector(".reader-toolbar .reader-account-chip")).toBeNull();
      expect(host.querySelector(".reader-toolbar .toolbar-group-secondary")).toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("forwards loadRemoteImagesByDefault to HtmlEmailBody (true by default, opt-in blocking when false)", () => {
    const threadWithRemoteImg: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      messages: [
        {
          ...SAMPLE_FETCHED_THREAD.messages[1],
          body_html: '<p>Banner</p><img src="https://cdn.example.com/banner.png" alt="banner">',
        },
      ],
    };

    const defaultHtml = renderToStaticMarkup(
      <ThreadView thread={threadWithRemoteImg} account={SAMPLE_ACCOUNT} />,
    );
    expect(defaultHtml).toContain("https://cdn.example.com/banner.png");
    expect(defaultHtml).not.toContain("Remote images are hidden");

    const blockedHtml = renderToStaticMarkup(
      <ThreadView
        thread={threadWithRemoteImg}
        account={SAMPLE_ACCOUNT}
        loadRemoteImagesByDefault={false}
      />,
    );
    expect(blockedHtml).toContain("Remote images are hidden");
    expect(blockedHtml).toContain("data-hearth-src=");
  });

  it("renders http:// images and resolves cid: inline images for the active message in ThreadView", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const CID_PNG_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const resolveSpy = vi
      .spyOn(hearthApi, "resolveMessageInlineImages")
      .mockResolvedValue({ "logo@example.com": CID_PNG_DATA_URL });
    const threadWithHttpAndCid: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      messages: [
        {
          ...SAMPLE_FETCHED_THREAD.messages[1],
          has_attachments: false,
          body_html:
            '<p>Update</p><img src="http://images.example.com/header.png" alt="header"><img src="cid:logo@example.com" alt="logo">',
        },
      ],
    };

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<ThreadView thread={threadWithHttpAndCid} account={SAMPLE_ACCOUNT} />);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(resolveSpy).toHaveBeenCalledWith(
        threadWithHttpAndCid.messages[0].thread_id,
        threadWithHttpAndCid.messages[0].id,
        ["logo@example.com"],
      );
      const frame = host.querySelector<HTMLIFrameElement>("iframe.msg-html-frame")!;
      const srcdoc = frame.getAttribute("srcdoc") ?? "";
      expect(srcdoc).toContain('src="http://images.example.com/header.png"');
      expect(srcdoc).toContain(`src="${CID_PNG_DATA_URL}"`);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      resolveSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});

describe("ThreadView keyboard navigation", () => {
  it("toggles message expand/collapse with Enter and Space, and roves focus with ArrowDown/ArrowUp/Home/End", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const threeMsgThread = makeThreeMessageThread();

    try {
      await act(async () => {
        root.render(<ThreadView thread={threeMsgThread} />);
      });

      const head = (id: string) =>
        host.querySelector<HTMLButtonElement>(`[data-message-id="${id}"] .msg-head`)!;

      expect(head("m-1").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-2").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-3").getAttribute("aria-expanded")).toBe("true");

      // Focus m-1 header and press Enter to expand
      await act(async () => {
        head("m-1").focus();
      });
      expect(document.activeElement).toBe(head("m-1"));
      await act(async () => {
        head("m-1").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("true");

      // Press Space to collapse m-1
      await act(async () => {
        head("m-1").dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("false");

      // ArrowDown roves focus from m-1 -> m-2 -> m-3 and clamps at m-3
      await act(async () => {
        head("m-1").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(head("m-2"));

      await act(async () => {
        head("m-2").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(head("m-3"));

      const clampedDown = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      await act(async () => {
        head("m-3").dispatchEvent(clampedDown);
      });
      expect(document.activeElement).toBe(head("m-3"));
      expect(clampedDown.defaultPrevented).toBe(true);

      // ArrowUp roves focus back to m-2, Home jumps to m-1, End jumps to m-3
      await act(async () => {
        head("m-3").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(head("m-2"));

      await act(async () => {
        head("m-2").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(head("m-1"));

      await act(async () => {
        head("m-1").dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(head("m-3"));
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("handles o and Shift+O inside the reader while ignoring editable reply inputs", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const threeMsgThread = makeThreeMessageThread();

    try {
      await act(async () => {
        root.render(
          <ThreadView
            thread={threeMsgThread}
            renderReplySlot={() => (
              <div className="inline-reply-test">
                <input data-testid="reply-input" />
                <textarea data-testid="reply-textarea" />
                <select data-testid="reply-select">
                  <option value="a">A</option>
                </select>
                <div data-testid="reply-editable" contentEditable="true" suppressContentEditableWarning />
              </div>
            )}
          />,
        );
      });

      const head = (id: string) =>
        host.querySelector<HTMLButtonElement>(`[data-message-id="${id}"] .msg-head`)!;

      // With focus on a toolbar button (no active message yet), 'o' toggles the last collapsed message (m-2)
      const replyBtn = host.querySelector<HTMLButtonElement>('.reader-toolbar button[aria-label="Reply"]')!;
      replyBtn.focus();
      await act(async () => {
        replyBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-2").getAttribute("aria-expanded")).toBe("true");
      expect(head("m-3").getAttribute("aria-expanded")).toBe("true");

      // Shift+O expands all messages
      await act(async () => {
        replyBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "O", shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("true");
      expect(head("m-2").getAttribute("aria-expanded")).toBe("true");
      expect(head("m-3").getAttribute("aria-expanded")).toBe("true");

      // Shift+O again collapses older messages leaving latest (m-3) expanded
      await act(async () => {
        replyBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "O", shiftKey: true, bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-2").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-3").getAttribute("aria-expanded")).toBe("true");

      // Focused on m-1 header, 'o' toggles m-1 directly
      await act(async () => {
        head("m-1").focus();
      });
      await act(async () => {
        head("m-1").dispatchEvent(new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true }));
      });
      expect(head("m-1").getAttribute("aria-expanded")).toBe("true");

      // Typing o / Shift+O inside input, textarea, select, or contenteditable must be ignored
      for (const selector of [
        '[data-testid="reply-input"]',
        '[data-testid="reply-textarea"]',
        '[data-testid="reply-select"]',
        '[data-testid="reply-editable"]',
      ]) {
        const editable = host.querySelector<HTMLElement>(selector)!;
        await act(async () => {
          editable.focus();
        });
        const oEvent = new KeyboardEvent("keydown", { key: "o", bubbles: true, cancelable: true });
        const shiftOEvent = new KeyboardEvent("keydown", {
          key: "O",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        });
        await act(async () => {
          editable.dispatchEvent(oEvent);
          editable.dispatchEvent(shiftOEvent);
        });
        expect(oEvent.defaultPrevented, selector).toBe(false);
        expect(shiftOEvent.defaultPrevented, selector).toBe(false);
      }

      // State stayed unchanged after typing in editable controls
      expect(head("m-1").getAttribute("aria-expanded")).toBe("true");
      expect(head("m-2").getAttribute("aria-expanded")).toBe("false");
      expect(head("m-3").getAttribute("aria-expanded")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders 'Spam' instead of 'Uncategorized' in .thread-ai-pill for spam threads without a matching category", () => {
    const spamByCategory: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: {
        ...SAMPLE_FETCHED_THREAD.thread,
        category_id: "cat-spam",
        label_ids: ["SPAM"],
      },
    };
    const spamByLabelOnly: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: {
        ...SAMPLE_FETCHED_THREAD.thread,
        category_id: null,
        label_ids: ["SPAM"],
      },
    };

    const htmlByCat = renderToStaticMarkup(
      <ThreadView thread={spamByCategory} isSpam />,
    );
    expect(htmlByCat).toContain("thread-ai-pill");
    expect(htmlByCat).toContain(">Spam<");
    expect(htmlByCat).not.toContain("Uncategorized");

    const htmlByLabel = renderToStaticMarkup(
      <ThreadView thread={spamByLabelOnly} />,
    );
    expect(htmlByLabel).toContain("thread-ai-pill");
    expect(htmlByLabel).toContain(">Spam<");
    expect(htmlByLabel).not.toContain("Uncategorized");
  });

  it("cleans collapsed message row previews so bracketed and bare tracking URLs never leak", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);

    const syntheticThread: FetchedThread = {
      thread: {
        id: "t-preview-clean",
        account_id: "acc-work",
        provider_thread_id: "gmail-t-preview",
        subject: "Monthly Summary",
        snippet: "Latest reply in thread.",
        participants: [
          { name: "Alerts", email: "alerts@example.com" },
          { name: "Reader", email: "reader@example.com" },
        ],
        category_id: "updates",
        is_unread: false,
        is_starred: false,
        is_archived: false,
        is_trashed: false,
        snoozed_until: null,
        last_message_at: "2026-12-15T12:00:00Z",
        message_count: 4,
        label_ids: [],
        ai_confidence: null,
        ai_provider_id: null,
        created_at: "2026-12-15T09:00:00Z",
        updated_at: "2026-12-15T12:00:00Z",
      },
      labels: [],
      messages: [
        {
          // Empty stored snippet + multipart with bracketed/bare URLs in text/plain and preheader in HTML.
          id: "m-collapsed-html",
          thread_id: "t-preview-clean",
          account_id: "acc-work",
          provider_message_id: "pm-c1",
          from_addr: { name: "Alerts", email: "alerts@example.com" },
          to_addrs: [{ name: "Reader", email: "reader@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: "Monthly Summary",
          snippet: "",
          body_text:
            "[https://cdn.example.com/banner.jpg]\nSender: https://click.e.example.com/u/?qs=abc123",
          body_html:
            '<html><head><style>body{margin:0}</style></head><body><div style="display:none">Your monthly report is ready&zwnj;&nbsp;&#847;</div><p>Open to review updates.</p></body></html>',
          sent_at: "2026-12-15T09:00:00Z",
          is_unread: false,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: [],
          created_at: "2026-12-15T09:00:00Z",
        },
        {
          // Empty stored snippet + plain-text-only with leading-label bare tracking URL, separators, and Markdown.
          id: "m-collapsed-plain",
          thread_id: "t-preview-clean",
          account_id: "acc-work",
          provider_message_id: "pm-c2",
          from_addr: { name: "Billing", email: "billing@example.com" },
          to_addrs: [{ name: "Reader", email: "reader@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: "Monthly Summary",
          snippet: "",
          body_text:
            "Sender: https://click.e.example.com/u/?qs=abc123\n-----\n## Account Update\n* Read [Details](https://example.com/details)",
          body_html: null,
          sent_at: "2026-12-15T10:00:00Z",
          is_unread: false,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: [],
          created_at: "2026-12-15T10:00:00Z",
        },
        {
          // Stale URL-only stored snippet falls through to readable HTML copy.
          id: "m-collapsed-stale",
          thread_id: "t-preview-clean",
          account_id: "acc-work",
          provider_message_id: "pm-c3",
          from_addr: { name: "Store", email: "deals@example.com" },
          to_addrs: [{ name: "Reader", email: "reader@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: "Monthly Summary",
          snippet: "[https://cdn.example.com/hero.jpg]",
          body_text: "[https://cdn.example.com/hero.jpg]",
          body_html: "<html><body><p>Spring collection starts today.</p></body></html>",
          sent_at: "2026-12-15T11:00:00Z",
          is_unread: false,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: [],
          created_at: "2026-12-15T11:00:00Z",
        },
        {
          // Latest message is expanded by default so the three earlier rows render collapsed.
          id: "m-latest-expanded",
          thread_id: "t-preview-clean",
          account_id: "acc-work",
          provider_message_id: "pm-c4",
          from_addr: { name: "Reader", email: "reader@example.com" },
          to_addrs: [{ name: "Alerts", email: "alerts@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: "Monthly Summary",
          snippet: "Latest reply in thread.",
          body_text: "Latest reply in thread.",
          body_html: null,
          sent_at: "2026-12-15T12:00:00Z",
          is_unread: false,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: [],
          created_at: "2026-12-15T12:00:00Z",
        },
      ],
    };

    try {
      await act(async () => {
        root.render(<ThreadView thread={syntheticThread} />);
      });

      const collapsedPreview = (id: string) =>
        host.querySelector(`[data-message-id="${id}"] .msg-collapsed-preview`)?.textContent ?? "";

      const htmlPreview = collapsedPreview("m-collapsed-html");
      expect(htmlPreview).toBe("Your monthly report is ready Open to review updates.");
      expect(htmlPreview).not.toMatch(/https?:\/\//i);

      const plainPreview = collapsedPreview("m-collapsed-plain");
      expect(plainPreview).toBe("Sender: Account Update Read Details");
      expect(plainPreview).not.toMatch(/https?:\/\//i);

      const stalePreview = collapsedPreview("m-collapsed-stale");
      expect(stalePreview).toBe("Spring collection starts today.");
      expect(stalePreview).not.toMatch(/https?:\/\//i);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
      vi.unstubAllGlobals();
    }
  });

  it("renders reader Needs Reply pill as a dismiss button when onToggleNeedsReply is provided and static span otherwise", async () => {
    const flagged: FetchedThread = {
      ...SAMPLE_FETCHED_THREAD,
      thread: {
        ...SAMPLE_FETCHED_THREAD.thread,
        needs_reply: true,
        needs_reply_source: "rule",
      },
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const onToggleNeedsReply = vi.fn();

    try {
      await act(async () => {
        root.render(<ThreadView thread={flagged} />);
      });
      const staticPill = host.querySelector('[data-testid="reader-needs-reply-badge"]');
      expect(staticPill?.tagName).toBe("SPAN");

      await act(async () => {
        root.render(<ThreadView thread={flagged} onToggleNeedsReply={onToggleNeedsReply} />);
      });
      const btn = host.querySelector('[data-testid="reader-needs-reply-badge"]') as HTMLButtonElement | null;
      expect(btn?.tagName).toBe("BUTTON");
      expect(btn?.getAttribute("aria-label")).toBe("Remove Needs Reply");

      await act(async () => {
        btn?.click();
      });
      expect(onToggleNeedsReply).toHaveBeenCalledTimes(1);
      expect(onToggleNeedsReply).toHaveBeenCalledWith(flagged.thread);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
