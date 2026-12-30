// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import {
  localDraftId,
  readLocalDraft,
  restoreDeletedLocalDraft,
  type ComposeLocalDraft,
  type DeletedDraftSnapshot,
  type ReplyLocalDraft,
} from "../localDraftStore";
import { setAccountSignature } from "../signatureStore";
import {
  dispatchKey,
  editField,
  getEditorText,
  isEditorEnabled,
} from "./editorTestUtils";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  PrivacyBadge,
  QueueSendResult,
  QueuedSendRequest,
  SendMessageRequest,
} from "../../../contracts/types";

const ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const LOCAL_MAC_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

const LAN_BADGE: PrivacyBadge = {
  scope: "on_your_network",
  host: "192.0.2.10",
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

function makeResponse(bodyText: string, requestId = "req-1"): DraftResponse {
  return {
    request_id: requestId,
    provider_id: "local",
    model: "qwen2.5:7b",
    body_text: bodyText,
    latency_ms: 12,
    leaves_device: false,
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  if (await predicate()) return;
  throw new Error("Timed out waiting for condition");
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.stubGlobal("indexedDB", new IDBFactory());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Compose v1 Phase 1 Shell (AC 14, 16–27, 30 & Pending AI Review)", () => {
  it("AC 14: retires all Phase 0 UI (no tone pills, no Draft with AI button, no preview screen, no suggestion card, no 2-step confirm)", async () => {
    await act(async () => {
      root.render(
        <div>
          <ComposeModal
            isOpen
            accounts={ACCOUNTS}
            initialAccountId="acc-work"
            initialTo="maya@example.com"
            initialSubject="Sync"
            initialBody="Hello Maya"
            privacyBadge={LOCAL_MAC_BADGE}
            autoDraftOnReply={false}
          />
          <ReplyDraftCard
            accounts={ACCOUNTS}
            accountId="acc-work"
            accountEmail="alex@example.com"
            threadId="thr-ac14"
            subject="Sync"
            to={[{ name: "Maya", email: "maya@example.com" }]}
            initialBody="Hello Maya"
            privacyBadge={LOCAL_MAC_BADGE}
            autoDraftOnReply={false}
          />
        </div>,
      );
    });

    expect(container.querySelector(".tone-pills")).toBeNull();
    expect(container.querySelector(".tone-pill")).toBeNull();
    expect(container.querySelector(".ai-draft-preview-card")).toBeNull();
    expect(container.querySelector(".ai-draft-suggestion-card")).toBeNull();
    expect(container.querySelector(".ai-draft-confirm")).toBeNull();
    expect(container.querySelector(".ai-draft-instruction-input")).toBeNull();
    expect(container.textContent).not.toContain("Draft with AI");
    expect(container.textContent).not.toContain("Show previous");
    expect(container.textContent).not.toContain("Review what will be sent");
  });

  it("AC 16: collapses empty Cc/Bcc rows behind links, reveals & focuses on click or Cmd+Shift+C / Cmd+Shift+B, and auto-shows populated rows", async () => {
    // 1. ComposeModal: empty Cc/Bcc hidden by default
    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
        />,
      );
    });

    expect(container.querySelector("#compose-cc")).toBeNull();
    expect(container.querySelector("#compose-bcc")).toBeNull();
    expect(container.querySelector('[data-testid="toggle-cc"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="toggle-bcc"]')).not.toBeNull();

    // Click Cc toggle -> reveals and focuses #compose-cc
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc");
    expect(ccInput).not.toBeNull();
    expect(document.activeElement).toBe(ccInput);
    expect(container.querySelector('[data-testid="toggle-cc"]')).toBeNull();

    // Cmd+Shift+B -> reveals and focuses #compose-bcc
    await dispatchKey(ccInput!, { key: "b", metaKey: true, shiftKey: true });
    const bccInput = container.querySelector<HTMLInputElement>("#compose-bcc");
    expect(bccInput).not.toBeNull();
    expect(document.activeElement).toBe(bccInput);
    expect(container.querySelector('[data-testid="toggle-bcc"]')).toBeNull();

    // 2. ReplyDraftCard: pre-populated Cc (Reply All) shows Cc automatically while Bcc stays collapsed until Cmd+Shift+C/B
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accounts={ACCOUNTS}
          accountId="acc-work"
          threadId="thr-ac16"
          subject="Project"
          initialMode="replyAll"
          to={[{ email: "maya@example.com" }]}
          cc={[{ email: "team@example.com" }]}
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
        />,
      );
    });

    expect(container.querySelector("#reply-Cc")).not.toBeNull();
    expect(container.querySelector('[data-testid="toggle-cc"]')).toBeNull();
    expect(container.querySelector("#reply-Bcc")).toBeNull();
    expect(container.querySelector('[data-testid="toggle-bcc"]')).not.toBeNull();

    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await dispatchKey(editor, { key: "b", metaKey: true, shiftKey: true });
    const replyBcc = container.querySelector<HTMLInputElement>("#reply-Bcc");
    expect(replyBcc).not.toBeNull();
    expect(document.activeElement).toBe(replyBcc);
  });

  it("AC 18: inserts configured account signature once at bottom of fresh compose/reply, allows deleting it freely, and supports manual footer button", async () => {
    setAccountSignature("acc-work", "Alex Example\nEngineering");

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
        />,
      );
    });
    await flushMicrotasks();

    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    expect(getEditorText(editor)).toContain("--");
    expect(getEditorText(editor)).toContain("Alex Example");
    expect(getEditorText(editor)).toContain("Engineering");

    // User can edit/remove signature freely and it is NOT re-inserted automatically
    await editField(editor, "Just a quick note without signature.");
    await flushMicrotasks();
    expect(getEditorText(editor)).toBe("Just a quick note without signature.");

    // Clicking the footer signature button inserts it again on demand
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="composer-signature-btn"]')!.click();
    });
    expect(getEditorText(editor)).toContain("Just a quick note without signature.");
    expect(getEditorText(editor)).toContain("Alex Example");
  });

  it("AC 19, 20, 21, 22: single Cmd+Enter queues send immediately, blocks & pulses during active inline diff, and enables Send later & Attach controls", async () => {
    const queuedCalls: QueuedSendRequest[] = [];
    const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
      queuedCalls.push(req);
      return {
        id: "q-1",
        idempotency_key: req.idempotency_key ?? "idem-1",
        status: "queued",
        send_at: new Date(Date.now() + 10_000).toISOString(),
        delay_seconds: 10,
      };
    });
    const onQueued = vi.fn();
    const generate = vi.fn(async (_req: DraftRequest) =>
      makeResponse("Shorter version of message."),
    );

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialTo="maya@example.com"
          initialSubject="Launch plan"
          initialBody="Here is the full launch plan for Q4."
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          sendDelaySeconds={10}
          onGenerateDraft={generate}
          onQueueSend={onQueueSend}
          onQueued={onQueued}
        />,
      );
    });

    // Phase 3 enables Send later chevron; Phase 2 enables Attach paperclip
    const sendLaterBtn = container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]');
    expect(sendLaterBtn).not.toBeNull();
    expect(sendLaterBtn?.classList.contains("btn-send-more")).toBe(true);
    expect(sendLaterBtn?.disabled).toBe(false);
    const attachBtn = container.querySelector<HTMLButtonElement>('[data-testid="composer-attach-btn"]');
    expect(attachBtn).not.toBeNull();
    expect(attachBtn?.disabled).toBe(false);

    // Start an inline diff via Ask AI
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await editField(
      container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!,
      "Shorten",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await flushMicrotasks();

    const diffBar = container.querySelector<HTMLElement>('[data-testid="inline-diff-bar"]')!;
    expect(diffBar).not.toBeNull();

    // AC 21: Cmd+Enter while diff is active MUST NOT send; pulses diff bar & keeps review open
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await dispatchKey(editor, { key: "Enter", metaKey: true });
    expect(onQueueSend).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).not.toBeNull();
    expect(diffBar.classList.contains("is-pulsing")).toBe(true);

    // Clicking Send button while diff is active ALSO does not send
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    expect(onQueueSend).not.toHaveBeenCalled();

    // Clicking Send later chevron or pressing Cmd+Shift+Enter while diff is active MUST NOT open menu
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="send-later-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="send-later-menu"]')).toBeNull();
    await dispatchKey(editor, { key: "Enter", metaKey: true, shiftKey: true });
    expect(container.querySelector('[data-testid="send-later-menu"]')).toBeNull();
    expect(onQueueSend).not.toHaveBeenCalled();

    // Accept the diff -> single Cmd+Enter sends immediately via send-delay queue (AC 19)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).toBeNull();

    await dispatchKey(editor, { key: "Enter", metaKey: true });
    await waitFor(() => onQueued.mock.calls.length === 1);
    expect(onQueueSend).toHaveBeenCalledTimes(1);
    expect(queuedCalls[0].body_text).toBe("Shorter version of message.");
    expect(queuedCalls[0].user_confirmed_send).toBe(true);
  });

  it("AC 23, 24, 25: shows always-visible footer privacy pill, surfaces offline banner on unreachable local AI without falling back to cloud, retries on Retry, and keeps typing & sending working", async () => {
    const onOpenAiSettings = vi.fn();
    const send = vi.fn(async (_req: SendMessageRequest) => undefined);
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new Error("Connection refused: http://127.0.0.1:11434"))
      .mockResolvedValueOnce(makeResponse("Recovered local draft."));

    await act(async () => {
      root.render(
        <ReplyDraftCard
          accounts={ACCOUNTS}
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-offline"
          subject="Status"
          to={[{ email: "maya@example.com" }]}
          privacyBadge={LOCAL_MAC_BADGE}
          onOpenAiSettings={onOpenAiSettings}
          onGenerateDraft={generate}
          onSend={send}
        />,
      );
    });
    await flushMicrotasks();

    // Initial ghost failed with connection refused -> offline banner + Local AI offline pill
    const banner = container.querySelector('[data-testid="ai-offline-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain(
      "Local AI isn't responding. Your draft is safe, and you can keep writing and formatting.",
    );

    const footerPill = container.querySelector('.ai-draft-footer [data-ai-offline="true"]');
    expect(footerPill).not.toBeNull();
    expect(footerPill?.textContent).toContain("Local AI offline");
    // Never fell back to External Cloud
    expect(container.textContent).not.toContain("External Cloud");
    expect(generate).toHaveBeenCalledTimes(1);

    // AI settings button in offline banner calls onOpenAiSettings
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ai-offline-settings"]')!.click();
    });
    expect(onOpenAiSettings).toHaveBeenCalledTimes(1);

    // Clicking footer pill opens destination popover with Open AI settings…
    await act(async () => {
      footerPill!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="privacy-destination-popover"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="privacy-open-ai-settings"]')!.click();
    });
    expect(onOpenAiSettings).toHaveBeenCalledTimes(2);

    // Clicking Retry clears offline state and retries initial ghost while empty
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ai-offline-retry"]')!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="ai-offline-banner"]')).toBeNull();
    expect(container.querySelector('.ai-draft-footer [data-privacy-scope="on_this_mac"]')?.textContent).toContain("Stays on this Mac");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Recovered local draft.");

    // Also verify LAN & Cloud compact pill labels
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accounts={ACCOUNTS}
          accountId="acc-work"
          threadId="thr-offline"
          subject="Status"
          to={[{ email: "maya@example.com" }]}
          privacyBadge={LAN_BADGE}
          autoDraftOnReply={false}
          onSend={send}
        />,
      );
    });
    expect(container.querySelector('.ai-draft-footer [data-privacy-scope="on_your_network"]')?.textContent).toContain("Stays on your network");

    await act(async () => {
      root.render(
        <ReplyDraftCard
          accounts={ACCOUNTS}
          accountId="acc-work"
          threadId="thr-offline"
          subject="Status"
          to={[{ email: "maya@example.com" }]}
          privacyBadge={CLOUD_BADGE}
          autoDraftOnReply={false}
          onSend={send}
        />,
      );
    });
    expect(container.querySelector('.ai-draft-footer [data-privacy-scope="external_host"]')?.textContent).toContain("External Cloud");

    // Typing and sending work even if AI goes offline
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await editField(editor, "Written by hand while offline.");
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-send-explicit")!.click();
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].body_text).toBe("Written by hand while offline.");
  });

  it("AC 26, 27, 30: shows Saved status, Cmd+S saves immediately, never persists unreviewed inline diff to IDB, and Discard emits restorable snapshot", async () => {
    const draftId = localDraftId(false, "acc-work");
    const onDraftDiscarded = vi.fn<(snapshot: DeletedDraftSnapshot) => void>();
    const generate = vi.fn(async () => makeResponse("Unreviewed AI rewrite"));

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          draftId={draftId}
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialTo="maya@example.com"
          initialSubject="Quarterly notes"
          initialBody="Original clean body"
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          onGenerateDraft={generate}
          onDraftDiscarded={onDraftDiscarded}
        />,
      );
    });

    await waitFor(
      async () =>
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")) &&
        (await readLocalDraft<ComposeLocalDraft>(draftId))?.bodyText === "Original clean body",
    );

    // Header shows "Saved"
    expect(container.querySelector('[data-testid="draft-save-status"]')?.textContent).toBe("Saved");

    // Cmd+S saves immediately
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await editField(editor, "Updated clean body");
    await dispatchKey(editor, { key: "s", metaKey: true });
    await waitFor(
      async () =>
        (await readLocalDraft<ComposeLocalDraft>(draftId))?.bodyText === "Updated clean body",
    );
    expect(container.querySelector('[data-testid="draft-save-status"]')?.textContent).toBe("Saved");

    // AC 30: Start inline diff -> IDB MUST still hold "Updated clean body" (NOT "Unreviewed AI rewrite")
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await editField(
      container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!,
      "Rewrite",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).not.toBeNull();

    const storedDuringDiff = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(storedDuringDiff?.bodyText).toBe("Updated clean body");
    expect(storedDuringDiff?.bodyText).not.toContain("Unreviewed AI rewrite");

    // Accept diff -> origin becomes ai-assisted and clean accepted body persists
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    await waitFor(
      async () =>
        (await readLocalDraft<ComposeLocalDraft>(draftId))?.bodyText === "Unreviewed AI rewrite",
    );
    const storedAfterAccept = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(storedAfterAccept?.origin).toBe("ai-assisted");

    // AC 27: Discard deletes draft and invokes onDraftDiscarded(snapshot); Undo restores it
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="composer-discard-btn"]')!.click();
    });
    await waitFor(() => onDraftDiscarded.mock.calls.length === 1);
    expect(await readLocalDraft(draftId)).toBeUndefined();

    const snapshot = onDraftDiscarded.mock.calls[0][0];
    expect(snapshot.id).toBe(draftId);
    expect(await restoreDeletedLocalDraft(snapshot)).toBe(true);
    const restored = await readLocalDraft<ComposeLocalDraft>(draftId);
    expect(restored?.bodyText).toBe("Unreviewed AI rewrite");
  });

  it("Spec §9.4 & AC 17: opens Pending AI reply in review mode (Keep / Discard / Try again), clears pendingAiReply when kept, and toggles collapsed quotedReply", async () => {
    const draftId = localDraftId(false, "acc-work", "thr-pending-ai");
    const send = vi.fn(async () => undefined);

    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accounts={ACCOUNTS}
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-pending-ai"
          subject="Q4 Review"
          to={[{ name: "Maya", email: "maya@example.com" }]}
          initialPendingAiDraft={{
            body: "Yes, the 150ms target holds for multi-account sync.",
            aiLabel: "Triage reply",
          }}
          quotedReply={{
            attribution: "On Dec 14, Maya <maya@example.com> wrote:",
            bodyText: "Does the 150ms target hold for multi-account sync?",
          }}
          privacyBadge={LOCAL_MAC_BADGE}
          autoDraftOnReply={false}
          onSend={send}
        />,
      );
    });

    await waitFor(
      () => container.querySelector('[data-testid="inline-diff-bar"]') !== null,
    );

    const diffBar = container.querySelector('[data-testid="inline-diff-bar"]')!;
    expect(diffBar.textContent).toContain("Keep");
    expect(diffBar.textContent).toContain("Discard");
    expect(diffBar.textContent).toContain("Try again");
    expect(send).not.toHaveBeenCalled();

    // AC 17: quotedReply is collapsed behind "•••" by default and expands on click
    const quoteToggle = container.querySelector<HTMLButtonElement>('[data-testid="quoted-reply-toggle"]')!;
    const quoteBody = container.querySelector<HTMLElement>('[data-testid="quoted-reply-body"]')!;
    expect(quoteToggle.textContent).toBe("•••");
    expect(quoteBody.hidden).toBe(true);

    await act(async () => {
      quoteToggle.click();
    });
    expect(quoteBody.hidden).toBe(false);
    expect(quoteBody.textContent).toContain("Does the 150ms target hold");

    // Clicking Keep clears pendingAiReply in saved local draft and keeps origin "ai-drafted"
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    await waitFor(
      async () => (await readLocalDraft<ReplyLocalDraft>(draftId))?.pendingAiReply === false,
    );
    const saved = await readLocalDraft<ReplyLocalDraft>(draftId);
    expect(saved?.pendingAiReply).toBe(false);
    expect(saved?.origin).toBe("ai-drafted");
    expect(saved?.quotedReplyExpanded).toBe(true);
    expect(saved?.body).toContain("Yes, the 150ms target holds");
    expect(send).not.toHaveBeenCalled();
  });
});
