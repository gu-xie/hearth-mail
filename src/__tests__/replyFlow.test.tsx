// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { App } from "../App";
import { hearthApi, type Account, type FetchedThread, type Message, type SendMessageRequest, type Thread } from "../contracts";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_CONFIG, BROWSER_DEMO_THREADS } from "../demoFallback";
import { defaultInboxApi, type InboxApiAdapter } from "../ui/inbox";
import { localDraftId, readLocalDraft } from "../ui/compose/localDraftStore";
import { saveSelfAliases } from "../ui/compose/selfAliases";
import { openPopout } from "../ui/popout/popout";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }),
}));
vi.mock("../ui/popout/popout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../ui/popout/popout")>();
  return { ...actual, openPopout: vi.fn().mockResolvedValue(undefined) };
});

async function settleUntil(done: () => boolean) {
  const deadline = Date.now() + 5000; // generous: the full suite runs files in parallel
  while (!done() && Date.now() < deadline) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  }
  expect(done()).toBe(true);
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-default",
    thread_id: "t-1",
    account_id: "acc-1",
    provider_message_id: "pm-default",
    from_addr: { name: "Sender", email: "sender@example.com" },
    to_addrs: [{ email: "one@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Thread Subject",
    snippet: "Snippet",
    body_text: "Body text",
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

const TWO_ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "one@example.com",
    display_name: "Account One",
    last_sync_at: "2026-12-14T12:00:00Z",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T12:00:00Z",
  },
  {
    id: "acc-2",
    provider: "gmail",
    email: "two@example.com",
    display_name: "Account Two",
    last_sync_at: "2026-12-14T12:00:00Z",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T12:00:00Z",
  },
];

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t-1",
    account_id: "acc-1",
    provider_thread_id: "pt-1",
    subject: "Architecture Review",
    snippet: "Latest snippet",
    participants: [
      { name: "Alice", email: "a@example.com" },
      { name: "Bob", email: "b@example.com" },
    ],
    category_id: "important",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T11:00:00Z",
    message_count: 2,
    label_ids: ["INBOX"],
    ai_confidence: 0.9,
    ai_provider_id: "local",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T11:00:00Z",
    ...overrides,
  };
}

async function editInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function changeSelect(element: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(element, value);
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("resumes a collapsed reply via R and announces a simulated send after closing", async () => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (key: string) => act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
  try {
    await act(async () => root.render(<App />));
    await act(async () => {
      const all =
        host.querySelector<HTMLButtonElement>(".nav-inbox-btn") ??
        Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
          .find((tab) => tab.textContent?.includes("All"));
      all?.click();
    });
    expect(host.querySelector('.reader-toolbar button[aria-label="Reply"]')).not.toBeNull();
    await press("r");
    await settleUntil(() => !!host.querySelector(".ai-draft-editor:enabled"));
    const editor = host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    expect(document.activeElement).toBe(editor);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "Keep me");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press("Escape");
    expect(host.textContent).toContain("Resume reply");
    await press("r");
    await settleUntil(() => !!host.querySelector(".ai-draft-editor:enabled"));
    expect(host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")?.value).toBe("Keep me");
    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click(); });
    await settleUntil(() => !!host.querySelector(".sent-notice"));
    expect(host.querySelector(".ai-draft-editor")).toBeNull();
    expect(host.querySelector(".sent-notice")?.textContent).toContain("No email sent");
    await press("r");
    await settleUntil(() => !!host.querySelector(".ai-draft-editor:enabled"));
    expect(host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")?.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

it("auto-generates ghost reply text in demo reply flow and accepts it with Tab without sending", async () => {
  localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<App />));
    await settleUntil(() => !!host.querySelector(".message-card"));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector(".ghost-editor-text"));

    const editor = host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    const ghostText = host.querySelector(".ghost-editor-text")!.textContent!;
    expect(ghostText.length).toBeGreaterThan(0);
    expect(editor.value).toBe("");

    await act(async () => {
      editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(editor.value).toBe(ghostText);
    expect(host.querySelector(".ghost-editor-text")).toBeNull();
    expect(host.querySelector(".sent-notice")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  }
});

describe("reply envelope, self aliases, per-message targeting, and multi-account compose", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let sentRequests: SendMessageRequest[];

  beforeEach(() => {
    localStorage.clear();
    sentRequests = [];
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(TWO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "sendMessage").mockImplementation(async (req) => {
      sentRequests.push(req);
      return {
        provider_message_id: `sent-${sentRequests.length}`,
        provider_thread_id: req.thread_id ?? "new-thread",
        sent_at: "2026-12-14T12:05:00Z",
      };
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function renderWithThreads(threads: Thread[], fetchedById: Record<string, FetchedThread>) {
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(threads);
    vi.spyOn(defaultInboxApi as Required<InboxApiAdapter>, "getThread").mockImplementation(async (id: string) => fetchedById[id]);
    await act(async () => { root.render(<App />); });
    await act(async () => {
      const all =
        host.querySelector<HTMLButtonElement>(".nav-inbox-btn") ??
        Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
          .find((tab) => tab.textContent?.includes("All"));
      all?.click();
    });
    await settleUntil(() => !!host.querySelector(".message-card"));
  }

  it("addresses B when A starts and B replies, shows editable To and From before typing, and distinguishes Reply, Reply All, and Forward", async () => {
    const thread = makeThread();
    const fetched: FetchedThread = {
      thread,
      labels: [],
      messages: [
        makeMessage({
          id: "m-1",
          from_addr: { name: "Alice", email: "a@example.com" },
          to_addrs: [{ email: "one@example.com" }],
          body_text: "Alice starts",
          sent_at: "2026-12-14T10:00:00Z",
        }),
        makeMessage({
          id: "m-2",
          from_addr: { name: "Bob", email: "b@example.com" },
          to_addrs: [{ email: "one@example.com" }, { email: "a@example.com" }],
          cc_addrs: [{ email: "c@example.com" }],
          body_text: "Bob replies",
          sent_at: "2026-12-14T11:00:00Z",
          is_unread: true,
        }),
      ],
    };

    await renderWithThreads([thread], { [thread.id]: fetched });
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector("#reply-To"));

    const toInput = host.querySelector<HTMLInputElement>("#reply-To")!;
    const ccInput = host.querySelector<HTMLInputElement>("#reply-Cc")!;
    const recipientValue = (input: HTMLInputElement) =>
      input.closest<HTMLElement>(".recipient-field")?.dataset.recipientValue ?? input.value;
    const fromSelect = host.querySelector<HTMLSelectElement>("#reply-From")!;
    const modeSelect = host.querySelector<HTMLSelectElement>("#reply-mode")!;
    const editor = host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;

    expect(editor.value).toBe("");
    expect(toInput.disabled).toBe(false);
    expect(fromSelect.disabled).toBe(false);
    expect(fromSelect.value).toBe("acc-1");
    expect(recipientValue(toInput)).toBe("Bob <b@example.com>");
    expect(recipientValue(ccInput)).toBe("");

    await changeSelect(modeSelect, "replyAll");
    expect(recipientValue(toInput)).toBe("Bob <b@example.com>");
    expect(recipientValue(ccInput)).toBe("a@example.com, c@example.com");

    await changeSelect(modeSelect, "forward");
    expect(recipientValue(toInput)).toBe("");
    expect(recipientValue(ccInput)).toBe("");
    expect(editor.value).toContain("Forwarded message");
    expect(editor.value).toContain("Bob replies");
  });

  it("excludes declared self aliases, live-updates when aliases change, and prompts when only self/aliases exist", async () => {
    saveSelfAliases(["alias@example.com"]);
    const threadExternal = makeThread({ id: "t-alias", subject: "Alias Thread" });
    const fetchedExternal: FetchedThread = {
      thread: threadExternal,
      labels: [],
      messages: [
        makeMessage({
          id: "m-alias",
          thread_id: "t-alias",
          from_addr: { email: "Alias@example.com" },
          to_addrs: [{ email: "one@example.com" }, { email: "external@example.com" }],
          body_text: "Sent from my alias",
          is_unread: true,
        }),
      ],
    };

    const threadSelfOnly = makeThread({ id: "t-self", subject: "Self Only Thread" });
    const fetchedSelfOnly: FetchedThread = {
      thread: threadSelfOnly,
      labels: [],
      messages: [
        makeMessage({
          id: "m-self",
          thread_id: "t-self",
          from_addr: { email: "alias@example.com" },
          to_addrs: [{ email: "one@example.com" }, { email: "two@example.com" }],
          body_text: "Only self addresses",
          is_unread: true,
        }),
      ],
    };

    await renderWithThreads([threadExternal, threadSelfOnly], {
      [threadExternal.id]: fetchedExternal,
      [threadSelfOnly.id]: fetchedSelfOnly,
    });

    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector("#reply-To"));
    const replyToValue = () => {
      const input = host.querySelector<HTMLInputElement>("#reply-To")!;
      return input.closest<HTMLElement>(".recipient-field")?.dataset.recipientValue ?? input.value;
    };
    expect(replyToValue()).toBe("external@example.com");

    // Live alias update while card is open
    await act(async () => {
      saveSelfAliases(["alias@example.com", "external@example.com"]);
    });
    expect(replyToValue()).toBe("");
    expect(host.querySelector(".reply-ambiguous-prompt")?.textContent).toContain("Only your own addresses");

    await act(async () => {
      host.querySelectorAll<HTMLButtonElement>(".ai-draft-actions button")
        .forEach((btn) => { if (btn.textContent === "Discard") btn.click(); });
    });
    await settleUntil(() => !host.querySelector("#reply-To"));

    // Switch to self-only thread and verify ambiguity prompt
    await act(async () => {
      host.querySelector<HTMLElement>('[data-thread-id="t-self"]')!.click();
    });
    await settleUntil(() => !!host.querySelector('[data-message-id="m-self"]'));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector("#reply-To"));
    expect(replyToValue()).toBe("");
    expect(host.querySelector(".reply-ambiguous-prompt")?.textContent).toContain("Only your own addresses");
    expect(host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.disabled).toBe(true);
  });

  it("targets the chosen earlier message on per-message Reply while keyboard R still targets the latest message", async () => {
    const thread = makeThread({ id: "t-multi", subject: "Alpha Topic", message_count: 3 });
    const fetched: FetchedThread = {
      thread,
      labels: [],
      messages: [
        makeMessage({
          id: "m-1",
          thread_id: "t-multi",
          from_addr: { name: "Alice", email: "alice@example.com" },
          to_addrs: [{ email: "one@example.com" }],
          subject: "Initial Alpha",
          body_text: "First message body",
          headers_json: { "Message-ID": "<m1@example.com>", "Reply-To": "Alice Reply <alice-reply@example.com>" },
          sent_at: "2026-12-14T09:00:00Z",
        }),
        makeMessage({
          id: "m-2",
          thread_id: "t-multi",
          from_addr: { name: "Bob", email: "bob@example.com" },
          to_addrs: [{ email: "one@example.com" }],
          subject: "Re: Initial Alpha",
          body_text: "Second message body",
          headers_json: { "Message-ID": "<m2@example.com>" },
          sent_at: "2026-12-14T10:00:00Z",
        }),
        makeMessage({
          id: "m-3",
          thread_id: "t-multi",
          from_addr: { name: "Carol", email: "carol@example.com" },
          to_addrs: [{ email: "one@example.com" }],
          subject: "Re: Initial Alpha",
          body_text: "Latest Carol body",
          headers_json: { "Message-ID": "<m3@example.com>" },
          sent_at: "2026-12-14T11:00:00Z",
          is_unread: true,
        }),
      ],
    };

    await renderWithThreads([thread], { [thread.id]: fetched });

    const firstMsg = host.querySelector('[data-message-id="m-1"]')!;
    await act(async () => { firstMsg.querySelector<HTMLButtonElement>(".msg-head")!.click(); });
    const firstReplyBtn = Array.from(firstMsg.querySelectorAll<HTMLButtonElement>(".msg-actions button"))
      .find((btn) => btn.textContent === "Reply")!;
    await act(async () => { firstReplyBtn.click(); });
    await settleUntil(() => !!host.querySelector("#reply-To"));
    const currentReplyTo = () => {
      const input = host.querySelector<HTMLInputElement>("#reply-To")!;
      return input.closest<HTMLElement>(".recipient-field")?.dataset.recipientValue ?? input.value;
    };

    expect(currentReplyTo()).toBe("Alice Reply <alice-reply@example.com>");
    await editInput(host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!, "Replying to message 1");
    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click(); });
    await settleUntil(() => sentRequests.length === 1);

    expect(sentRequests[0]).toMatchObject({
      account_id: "acc-1",
      to: [{ name: "Alice Reply", email: "alice-reply@example.com" }],
      subject: "Re: Initial Alpha",
      in_reply_to_message_id: "<m1@example.com>",
      thread_id: "t-multi",
    });

    // Keyboard R after closing targets the latest message m-3. Wait for the first composer to
    // close, or the next check can read its stale #reply-To under a loaded test run.
    await settleUntil(() => !host.querySelector("#reply-To"));
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector("#reply-To"));
    expect(currentReplyTo()).toBe("Carol <carol@example.com>");
    await editInput(host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!, "Replying to latest");
    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click(); });
    await settleUntil(() => sentRequests.length === 2);
    expect(sentRequests[1]).toMatchObject({
      to: [{ name: "Carol", email: "carol@example.com" }],
      in_reply_to_message_id: "<m3@example.com>",
    });
  });

  it("composing from account two uses account two in the envelope", async () => {
    const thread = makeThread({ id: "t-acc2", account_id: "acc-2" });
    const fetched: FetchedThread = {
      thread,
      labels: [],
      messages: [
        makeMessage({
          id: "m-acc2",
          thread_id: "t-acc2",
          account_id: "acc-2",
          from_addr: { email: "partner@example.com" },
          to_addrs: [{ email: "two@example.com" }],
          is_unread: true,
        }),
      ],
    };

    await renderWithThreads([thread], { [thread.id]: fetched });

    const accountTwoBtn = Array.from(
      host.querySelectorAll<HTMLButtonElement>(".nav-item .nav-inbox-btn, button.nav-item"),
    ).find((btn) => btn.textContent?.includes("Account Two"))!;
    await act(async () => { accountTwoBtn.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-compose")!.click(); });
    await settleUntil(() => !!host.querySelector("#compose-from"));

    expect(host.querySelector<HTMLSelectElement>("#compose-from")!.value).toBe("acc-2");
    await editInput(host.querySelector<HTMLInputElement>("#compose-to")!, "dest@example.com");
    await editInput(host.querySelector<HTMLInputElement>("#compose-subject")!, "From Account Two");
    await editInput(host.querySelector<HTMLTextAreaElement>("#compose-body")!, "Hello from two");
    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click(); });
    await settleUntil(() => sentRequests.length === 1);

    expect(sentRequests[0]).toMatchObject({
      account_id: "acc-2",
      to: [{ email: "dest@example.com" }],
      subject: "From Account Two",
      body_text: "Hello from two",
      user_confirmed_send: true,
    });
  });

  it("enables Pop-out on ReplyDraftCard and ComposeModal in native Tauri even when viewing the Demo Inbox", async () => {
    vi.mocked(hearthApi.listAccounts).mockResolvedValue([]);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue([]);
    vi.mocked(hearthApi.getConfig).mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { ...BROWSER_DEMO_CONFIG.onboarding, completed: false },
    });
    vi.mocked(openPopout).mockClear();

    await act(async () => { root.render(<App />); });
    await settleUntil(() => !!Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.includes("Explore the demo inbox")));

    const exploreBtn = Array.from(host.querySelectorAll<HTMLButtonElement>("button"))
      .find((b) => b.textContent?.includes("Explore the demo inbox"))!;
    await act(async () => { exploreBtn.click(); });

    await settleUntil(() => !!host.querySelector(".app-frame .hearth-demo-banner"));
    expect(host.querySelector(".app-frame .app-shell")).not.toBeNull();

    await act(async () => {
      const all =
        host.querySelector<HTMLButtonElement>(".nav-inbox-btn") ??
        Array.from(host.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
          .find((tab) => tab.textContent?.includes("All"));
      all?.click();
    });
    await settleUntil(() => !!host.querySelector(".message-card"));

    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
    });
    await settleUntil(() => !!host.querySelector(".reply-draft-header .btn-popout"));

    const replyPopoutBtn = host.querySelector<HTMLButtonElement>(".reply-draft-header .btn-popout")!;
    expect(replyPopoutBtn.textContent).toContain("Pop out");
    await editInput(host.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!, "Demo reply handoff");
    await act(async () => { replyPopoutBtn.click(); });
    await settleUntil(() => vi.mocked(openPopout).mock.calls.length === 1);

    const selectedId = host.querySelector<HTMLElement>(".thread-row.selected")?.getAttribute("data-thread-id");
    const demoThread = BROWSER_DEMO_THREADS.find((t) => t.id === selectedId) ?? BROWSER_DEMO_THREADS[1];
    expect(openPopout).toHaveBeenCalledWith({ kind: "reply", id: demoThread.id, accountId: demoThread.account_id });
    expect(await readLocalDraft<{ body: string }>(localDraftId(true, demoThread.account_id, demoThread.id))).toMatchObject({
      body: "Demo reply handoff",
    });

    await act(async () => { host.querySelector<HTMLButtonElement>(".btn-compose")!.click(); });
    await settleUntil(() => !!host.querySelector("#compose-body:enabled") && !!host.querySelector(".compose-modal .btn-popout:enabled"));
    const composePopoutBtn = host.querySelector<HTMLButtonElement>(".compose-modal .btn-popout")!;
    expect(composePopoutBtn.textContent).toContain("Pop out");
    await editInput(host.querySelector<HTMLTextAreaElement>("#compose-body")!, "Demo compose handoff");
    await act(async () => { composePopoutBtn.click(); });
    await settleUntil(() => vi.mocked(openPopout).mock.calls.length === 2);

    const demoDraftId = localDraftId(true, BROWSER_DEMO_ACCOUNTS[0].id);
    expect(openPopout).toHaveBeenLastCalledWith({
      kind: "compose",
      id: demoDraftId,
      accountId: BROWSER_DEMO_ACCOUNTS[0].id,
    });
    expect(await readLocalDraft<{ bodyText: string }>(demoDraftId)).toMatchObject({
      bodyText: "Demo compose handoff",
    });
  });
});
