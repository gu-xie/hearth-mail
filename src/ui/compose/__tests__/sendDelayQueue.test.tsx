// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  Message,
  QueueSendResult,
  QueuedSendRequest,
  UndoQueuedSendResult,
} from "../../../contracts/types";
import {
  ComposeModal,
  ReplyDraftCard,
} from "../index";
import {
  localDraftId,
  newComposeId,
  readLocalDraft,
  restoreQueuedSendToLocalDraft,
  type ComposeLocalDraft,
  type ReplyLocalDraft,
} from "../localDraftStore";
import { loadOrCreateIdempotencyKey } from "../sendSafety";
import {
  editField,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "./editorTestUtils";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    thread_id: "thr-1",
    account_id: "acc-1",
    provider_message_id: "pm-1",
    from_addr: { name: "Jordan Reed", email: "jordan@example.com" },
    to_addrs: [{ name: "Alex", email: "alex@example.com" }],
    cc_addrs: [{ name: "Sam Chen", email: "sam@example.com" }],
    bcc_addrs: [],
    subject: "Design review",
    snippet: "Please review the attached notes.",
    body_text: "Please review the attached notes.",
    body_html: "<p>Please review the <strong>attached</strong> notes.</p>",
    sent_at: "2026-12-14T10:00:00Z",
    is_unread: false,
    is_draft: false,
    has_attachments: false,
    headers_json: { "Message-ID": "<msg-1@example.com>" },
    label_ids: ["INBOX"],
    created_at: "2026-12-14T10:00:00Z",
    ...overrides,
  };
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  expect(check()).toBe(true);
}

describe("Phase B send-delay queueing in ComposeModal, ReplyDraftCard, and localDraftStore", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("ComposeModal queues rich HTML via queueSend when delay > 0, clears draft, and sends immediately when delay === 0", async () => {
    const draftId = newComposeId("acc-1");
    const queuedPayloads: QueuedSendRequest[] = [];
    const onSend = vi.fn();
    const onQueued = vi.fn();
    const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      queuedPayloads.push(req);
      return {
        id: "queue-compose-1",
        idempotency_key: req.idempotency_key ?? "k",
        status: "queued",
        delay_seconds: 10,
        send_at: "2026-12-15T12:00:10Z",
        send_result: null,
      };
    });

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          draftId={draftId}
          accounts={ACCOUNTS}
          initialAccountId="acc-1"
          initialTo="taylor@example.com"
          initialSubject="Rich note"
          sendDelaySeconds={10}
          onSend={onSend}
          onQueueSend={onQueueSend}
          onQueued={onQueued}
          autoDraftOnOpen={false}
        />,
      );
    });

    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));
    const editorEl = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editorEl, "Hello world");
    await setEditorSelection(editorEl, 6, 11);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });

    const initialKey = loadOrCreateIdempotencyKey(draftId);
    const sendBtn = container.querySelector<HTMLButtonElement>(".btn-send-explicit")!;
    await act(async () => {
      sendBtn.click();
    });
    await settleUntil(() => onQueued.mock.calls.length === 1);

    expect(onSend).not.toHaveBeenCalled();
    expect(onQueueSend).toHaveBeenCalledTimes(1);
    expect(queuedPayloads[0]).toMatchObject({
      account_id: "acc-1",
      to: [{ email: "taylor@example.com" }],
      subject: "Rich note",
      body_text: "Hello world",
      kind: "new",
      draft_id: draftId,
      idempotency_key: initialKey,
      user_confirmed_send: true,
    });
    expect(queuedPayloads[0].body_html).toContain("<strong>world</strong>");
    expect(await readLocalDraft(draftId)).toBeUndefined();
    expect(loadOrCreateIdempotencyKey(draftId)).not.toBe(initialKey);

    // delay === 0 uses immediate send path and never calls onQueueSend/onQueued
    const immediateDraftId = newComposeId("acc-1");
    const immediateSend = vi.fn().mockResolvedValue({
      provider_message_id: "pm-imm",
      provider_thread_id: "pt-imm",
      sent_at: "2026-12-15T12:00:00Z",
    });
    const immediateSent = vi.fn();
    onQueueSend.mockClear();
    onQueued.mockClear();

    await act(async () => {
      root.render(
        <ComposeModal
          key={immediateDraftId}
          isOpen
          draftId={immediateDraftId}
          accounts={ACCOUNTS}
          initialAccountId="acc-1"
          initialTo="taylor@example.com"
          initialSubject="Immediate note"
          initialBody="Send now"
          sendDelaySeconds={0}
          onSendWithIdempotency={immediateSend}
          onQueueSend={onQueueSend}
          onQueued={onQueued}
          onSent={immediateSent}
          autoDraftOnOpen={false}
        />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settleUntil(() => immediateSent.mock.calls.length === 1);

    expect(immediateSend).toHaveBeenCalledTimes(1);
    expect(onQueueSend).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
  });

  it("ReplyDraftCard queues reply, replyAll, and forward with proper kind + body_html when delay > 0, and sends immediately at delay === 0", async () => {
    const msg = makeMessage();

    for (const testCase of [
      { mode: "reply" as const, expectedKind: "reply" as const, to: [{ email: "jordan@example.com" }] },
      { mode: "replyAll" as const, expectedKind: "reply" as const, to: [{ email: "jordan@example.com" }] },
      { mode: "forward" as const, expectedKind: "forward" as const, to: [{ email: "casey@example.com" }] },
    ]) {
      const draftId = localDraftId(false, "acc-1", `thr-${testCase.mode}`);
      const onSend = vi.fn();
      const onQueued = vi.fn();
      const queued: QueuedSendRequest[] = [];
      const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
        queued.push(req);
        return {
          id: `queue-${testCase.mode}`,
          idempotency_key: req.idempotency_key ?? "k",
          status: "queued",
          delay_seconds: 10,
          send_at: "2026-12-15T12:00:10Z",
          send_result: null,
        };
      });

      await act(async () => {
        root.render(
          <ReplyDraftCard
            key={draftId}
            draftId={draftId}
            accounts={ACCOUNTS}
            accountId="acc-1"
            threadId={`thr-${testCase.mode}`}
            subject={msg.subject}
            to={testCase.to}
            cc={testCase.mode === "replyAll" ? [{ email: "sam@example.com" }] : []}
            initialMode={testCase.mode}
            message={msg}
            selfEmails={["alex@example.com"]}
            inReplyToMessageId="<msg-1@example.com>"
            sendDelaySeconds={10}
            onSend={onSend}
            onQueueSend={onQueueSend}
            onQueued={onQueued}
            autoDraftOnOpen={false}
          />,
        );
      });

      await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));
      if (testCase.mode === "forward") {
        await editField(container.querySelector<HTMLInputElement>("#reply-To")!, "casey@example.com");
      }
      const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
      const noteText = `Note for ${testCase.mode}`;
      await editField(editorEl, noteText);
      await setEditorSelection(editorEl, "Note for ".length, noteText.length);
      await act(async () => {
        getToolbarButton(container, "italic").click();
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
      });
      await settleUntil(() => onQueued.mock.calls.length === 1);

      expect(onSend).not.toHaveBeenCalled();
      expect(onQueueSend).toHaveBeenCalledTimes(1);
      expect(queued[0].kind).toBe(testCase.expectedKind);
      expect(queued[0].draft_id).toBe(draftId);
      expect(queued[0].user_confirmed_send).toBe(true);
      expect(queued[0].body_html).toContain(`<em>${testCase.mode}</em>`);
      if (testCase.mode === "forward") {
        expect(queued[0].thread_id).toBeNull();
        expect(queued[0].body_html).toContain("attached");
      } else {
        expect(queued[0].thread_id).toBe(`thr-${testCase.mode}`);
      }
      expect(await readLocalDraft(draftId)).toBeUndefined();
    }

    // delay === 0 sends immediately via onSend
    const immDraftId = localDraftId(false, "acc-1", "thr-imm");
    const immSend = vi.fn().mockResolvedValue({
      provider_message_id: "pm-r",
      provider_thread_id: "thr-imm",
      sent_at: "2026-12-15T12:00:00Z",
    });
    const immQueue = vi.fn();
    const immSent = vi.fn();

    await act(async () => {
      root.render(
        <ReplyDraftCard
          key={immDraftId}
          draftId={immDraftId}
          accounts={ACCOUNTS}
          accountId="acc-1"
          threadId="thr-imm"
          subject="Immediate reply"
          to={[{ email: "jordan@example.com" }]}
          initialMode="reply"
          initialBody="Immediate reply text"
          sendDelaySeconds={0}
          onSend={immSend}
          onQueueSend={immQueue}
          onSent={immSent}
          autoDraftOnOpen={false}
        />,
      );
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")));
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    await settleUntil(() => immSent.mock.calls.length === 1);
    expect(immSend).toHaveBeenCalledTimes(1);
    expect(immQueue).not.toHaveBeenCalled();
  });

  it("restoreQueuedSendToLocalDraft preserves body_html and issues a NEW idempotency_key for compose, reply, and forward", async () => {
    const oldComposeDraftId = newComposeId("acc-1");
    const oldComposeKey = loadOrCreateIdempotencyKey(oldComposeDraftId);
    const undoneCompose: UndoQueuedSendResult = {
      id: "q-compose",
      account_id: "acc-1",
      draft_id: oldComposeDraftId,
      kind: "new",
      request: {
        account_id: "acc-1",
        to: [{ name: "Taylor", email: "taylor@example.com" }],
        cc: [{ email: "cc@example.com" }],
        bcc: [],
        subject: "Formatted proposal",
        body_text: "Hello bold world",
        body_html: "<p>Hello <strong>bold</strong> world</p>",
        user_confirmed_send: true,
      },
    };

    const restoredCompose = await restoreQueuedSendToLocalDraft(undoneCompose, {
      previousIdempotencyKey: oldComposeKey,
    });
    expect(restoredCompose.idempotencyKey).toBeTruthy();
    expect(restoredCompose.idempotencyKey).not.toBe(oldComposeKey);
    expect(loadOrCreateIdempotencyKey(restoredCompose.draftId)).toBe(
      restoredCompose.idempotencyKey,
    );
    const storedCompose = await readLocalDraft<ComposeLocalDraft>(restoredCompose.draftId);
    expect(storedCompose).toMatchObject({
      accountId: "acc-1",
      toRaw: "Taylor <taylor@example.com>",
      ccRaw: "cc@example.com",
      subject: "Formatted proposal",
      bodyText: "Hello bold world",
      bodyHtml: "<p>Hello <strong>bold</strong> world</p>",
    });

    // Forward draft with thread_id: null still resolves threadId from draft_id
    const oldForwardDraftId = localDraftId(false, "acc-1", "thr-fwd-9");
    const oldForwardKey = loadOrCreateIdempotencyKey(oldForwardDraftId);
    const undoneForward: UndoQueuedSendResult = {
      id: "q-fwd",
      account_id: "acc-1",
      draft_id: oldForwardDraftId,
      kind: "forward",
      request: {
        account_id: "acc-1",
        to: [{ email: "casey@example.com" }],
        cc: [],
        bcc: [],
        subject: "Fwd: Design review",
        body_text: "FYI see below",
        body_html: "<p><em>FYI</em> see below</p>",
        thread_id: null,
        user_confirmed_send: true,
      },
    };

    const restoredForward = await restoreQueuedSendToLocalDraft(undoneForward, {
      previousIdempotencyKey: oldForwardKey,
    });
    expect(restoredForward.threadId).toBe("thr-fwd-9");
    expect(restoredForward.draftId).toBe(oldForwardDraftId);
    expect(restoredForward.mode).toBe("forward");
    expect(restoredForward.idempotencyKey).not.toBe(oldForwardKey);
    expect(loadOrCreateIdempotencyKey(restoredForward.draftId)).toBe(
      restoredForward.idempotencyKey,
    );
    const storedForward = await readLocalDraft<ReplyLocalDraft>(restoredForward.draftId);
    expect(storedForward).toMatchObject({
      mode: "forward",
      body: "FYI see below",
      bodyHtml: "<p><em>FYI</em> see below</p>",
      to: "casey@example.com",
    });

    // HTML forward with quoted-forward wrapper splits note from quotedForwardHeader/quotedForwardHtml
    const htmlFwdDraftId = localDraftId(false, "acc-1", "thr-fwd-html-10");
    const htmlFwdKey = loadOrCreateIdempotencyKey(htmlFwdDraftId);
    const undoneHtmlForward: UndoQueuedSendResult = {
      id: "q-fwd-html",
      account_id: "acc-1",
      draft_id: htmlFwdDraftId,
      kind: "forward",
      request: {
        account_id: "acc-1",
        to: [{ email: "casey@example.com" }],
        cc: [],
        bcc: [],
        subject: "Fwd: Design review",
        body_text:
          "See attached\n\n---------- Forwarded message ----------\nFrom: Jordan Reed <jordan@example.com>\nSubject: Design review\n\nPlease review the attached notes.",
        body_html:
          "<p>See attached</p><div><p>---------- Forwarded message ----------<br>From: Jordan Reed &lt;jordan@example.com&gt;<br>Subject: Design review</p><div><p>Please review the <strong>attached</strong> notes.</p></div></div>",
        thread_id: null,
        user_confirmed_send: true,
      },
    };
    const restoredHtmlForward = await restoreQueuedSendToLocalDraft(undoneHtmlForward, {
      previousIdempotencyKey: htmlFwdKey,
    });
    expect(restoredHtmlForward.idempotencyKey).not.toBe(htmlFwdKey);
    const storedHtmlForward = await readLocalDraft<ReplyLocalDraft>(restoredHtmlForward.draftId);
    expect(storedHtmlForward).toMatchObject({
      mode: "forward",
      body: "See attached",
      quotedForwardHeader:
        "---------- Forwarded message ----------\nFrom: Jordan Reed <jordan@example.com>\nSubject: Design review",
      quotedForwardHtml: "<p>Please review the <strong>attached</strong> notes.</p>",
      to: "casey@example.com",
    });
    expect(storedHtmlForward?.bodyHtml).toBeUndefined();
    expect(restoredHtmlForward.composeDraft).toMatchObject({
      bodyText: "See attached",
      quotedForwardHeader:
        "---------- Forwarded message ----------\nFrom: Jordan Reed <jordan@example.com>\nSubject: Design review",
      quotedForwardHtml: "<p>Please review the <strong>attached</strong> notes.</p>",
    });
  });
});
