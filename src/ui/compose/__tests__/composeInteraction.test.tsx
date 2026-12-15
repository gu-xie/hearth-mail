// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { localDraftId, readLocalDraft } from "../localDraftStore";
import { loadOrCreateIdempotencyKey } from "../sendSafety";
import {
  dispatchKey,
  editField,
  focusEditor,
  getEditorHtml,
  getEditorSelection,
  getEditorText,
  getToolbarButton,
  isEditorEnabled,
  setEditorSelection,
} from "./editorTestUtils";
import type { DraftRequest, DraftResponse, Message, PrivacyBadge, SendMessageRequest, SendResult } from "../../../contracts/types";

const response: DraftResponse = { request_id: "r", provider_id: "local", model: "model", body_text: "AI text", latency_ms: 1, leaves_device: false };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function edit(element: HTMLElement, value: string) {
  await editField(element, value);
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

describe("compose interactions", () => {
  it("runs Ask AI inline diff, preserves original until accepted, and sends only on explicit Send", async () => {
    let resolve!: (value: DraftResponse) => void;
    const generate = vi.fn(() => new Promise<DraftResponse>((r) => { resolve = r; }));
    const send = vi.fn(async () => undefined);
    await act(async () => root.render(<ComposeModal isOpen accounts={[]} initialAccountId="account" initialTo="sam@example.com" initialSubject="Hello" initialBody="Original" onGenerateDraft={generate} onSend={send} />));
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    expect(document.activeElement).toBe(editor);
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    expect(generate).not.toHaveBeenCalled();
    const askInput = container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!;
    await edit(askInput, "Rewrite clearly");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).not.toBeNull();
    await act(async () => resolve(response));
    expect(container.textContent).toContain("AI text");
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    expect(getEditorText(editor)).toBe("AI text");
    await click("Send");
    expect(send).toHaveBeenCalledTimes(1);
    expect(getEditorText(editor)).toBe("");
    expect(container.textContent).toContain("Sent");
  });

  it("ignores a stale AI response after discard and reopen and surfaces offline banner while retaining text", async () => {
    let resolve!: (value: DraftResponse) => void;
    const generate = vi.fn().mockImplementationOnce(() => new Promise<DraftResponse>((r) => { resolve = r; })).mockRejectedValueOnce(new Error("Offline"));
    const view = (open: boolean) => <ComposeModal isOpen={open} accounts={[]} initialBody="Keep me" onGenerateDraft={generate} />;
    await act(async () => root.render(view(true)));
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await edit(container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!, "Rewrite");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await click("Discard");
    await act(async () => root.render(view(false)));
    await act(async () => root.render(view(true)));
    await act(async () => resolve(response));
    expect(container.textContent).not.toContain("AI text");
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await edit(editor, "New text");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await edit(container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!, "Rewrite");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    expect(container.querySelector('[data-testid="ai-offline-banner"]')).not.toBeNull();
    expect(container.textContent).toContain("Local AI isn't responding");
    expect(getEditorText(editor)).toBe("New text");
  });

  it("blocks duplicate sends while pending and preserves failed content", async () => {
    let reject!: (reason: Error) => void;
    const send = vi.fn(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
    await act(async () => root.render(<ComposeModal isOpen accounts={[]} initialAccountId="a" initialTo="x@example.com" initialSubject="Topic" initialBody="Keep" onSend={send} />));
    await click("Send");
    expect(container.textContent).toContain("Sending...");
    await click("Sending...");
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => reject(new Error("Offline")));
    expect(container.textContent).toContain("Check Sent before retrying");
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Keep");
  });

  it("closes from the To field with Escape without sending", async () => {
    const close = vi.fn(); const send = vi.fn();
    await act(async () => root.render(<ComposeModal isOpen accounts={[]} onClose={close} onSend={send} />));
    const to = container.querySelector<HTMLInputElement>("#compose-to")!;
    expect(document.activeElement).toBe(to);
    await act(async () => to.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(close).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("focuses reply and Escape preserves it for resume", async () => {
    const send = vi.fn();
    await act(async () => root.render(<ReplyDraftCard accountId="a" threadId="t" subject="Topic" to={[{email:"x@example.com"}]} initialBody="Draft" onSend={send} />));
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(document.activeElement).toBe(editor);
    expect(getEditorSelection(editor).start).toBe(5);
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true})));
    await click("Resume reply");
    expect(getEditorText(container.querySelector<HTMLElement>(".ai-draft-editor")!)).toBe("Draft");
    expect(send).not.toHaveBeenCalled();
  });
  it("uses the active account and sends the edited envelope", async () => {
    const send = vi.fn(async () => undefined);
    const accounts = ["one", "two"].map((id) => ({ id, provider: "gmail" as const, email: `${id}@example.com`, created_at: "", updated_at: "" }));
    await act(async () => root.render(<ComposeModal isOpen accounts={accounts} initialAccountId="two" initialTo="b@example.com" initialSubject="Topic" initialBody="Hello" onSend={send} />));
    expect(container.querySelector<HTMLSelectElement>("#compose-from")!.value).toBe("two");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    await edit(container.querySelector<HTMLInputElement>("#compose-cc")!, "c@example.com");
    await click("Send");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ account_id: "two", to: [{email: "b@example.com"}], cc: [{email: "c@example.com"}], user_confirmed_send: true }));
  });

  it("sends edited reply recipients and restores the envelope on collapse", async () => {
    const send = vi.fn(async () => undefined);
    let saved: import("../ReplyDraftCard").ReplyDraftState | undefined;
    const view = (draft?: import("../ReplyDraftCard").ReplyDraftState) => <ReplyDraftCard accountId="a" threadId="t" subject="Topic" to={[{email:"b@example.com"}]} initialBody="Hello" initialDraft={draft} onCollapse={(value) => { saved = value; }} onSend={send} />;
    await act(async () => root.render(view()));
    const removeExisting = container.querySelector<HTMLButtonElement>('button[aria-label="Remove b@example.com"]')!;
    await act(async () => { removeExisting.click(); });
    await edit(container.querySelector<HTMLInputElement>("#reply-To")!, "new@example.com");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    await edit(container.querySelector<HTMLInputElement>("#reply-Cc")!, "copy@example.com");
    await act(async () => container.querySelector<HTMLElement>(".ai-draft-editor")!.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true})));
    await act(async () => { root.unmount(); root = createRoot(container); root.render(view(saved)); });
    const restoredToField = container.querySelector<HTMLInputElement>("#reply-To")!.closest<HTMLElement>(".recipient-field")!;
    expect(restoredToField.dataset.recipientValue).toBe("new@example.com");
    expect(restoredToField.querySelector('[data-recipient-raw="new@example.com"]')).not.toBeNull();
    await click("Send");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({to: [{email:"new@example.com"}], cc: [{email:"copy@example.com"}], user_confirmed_send: true}));
  });

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  if (await predicate()) return;
  throw new Error("Timed out waiting for condition");
}

async function flushAsync() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
}

  it("preserves idempotencyKey across definitive failure and clears draft only after confirmed send", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "a");
    const sentResult: SendResult = { provider_message_id: "msg-ok", provider_thread_id: "thr-ok", sent_at: "2026-12-14T00:00:00Z" };
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("Gmail API returned HTTP 400: Invalid recipient"))
      .mockResolvedValueOnce(sentResult);
    const onSent = vi.fn();

    await act(async () => root.render(
      <ComposeModal
        isOpen
        draftId={draftId}
        accounts={[]}
        initialAccountId="a"
        initialTo="x@example.com"
        initialSubject="Topic"
        initialBody="Body text"
        onSendWithIdempotency={send}
        onSent={onSent}
      />,
    ));
    await waitFor(
      async () =>
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")) &&
        (await readLocalDraft(draftId)) !== undefined,
    );

    const initialKey = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await waitFor(
      () =>
        send.mock.calls.length === 1 &&
        Boolean(container.textContent?.includes("HTTP 400: Invalid recipient")) &&
        Array.from(container.querySelectorAll("button")).some((b) => b.textContent?.includes("Retry send")),
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(initialKey);
    expect(container.textContent).toContain("HTTP 400: Invalid recipient");
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Body text");
    expect(await readLocalDraft(draftId)).toBeDefined();
    expect(onSent).not.toHaveBeenCalled();

    await click("Retry send");
    await waitFor(
      async () =>
        onSent.mock.calls.length === 1 &&
        (await readLocalDraft(draftId)) === undefined,
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toBe(initialKey);
    expect(onSent).toHaveBeenCalledWith(sentResult);
    expect(await readLocalDraft(draftId)).toBeUndefined();
    expect(loadOrCreateIdempotencyKey(draftId)).not.toBe(initialKey);
  });

  it("shows Check Sent recovery on unknown outcome and resolves confirmed delivery without resending", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "a");
    const send = vi.fn().mockRejectedValueOnce(new Error("request error: connection timed out"));
    const checkSent = vi.fn().mockResolvedValueOnce({
      idempotency_key: "k",
      status: "sent" as const,
      found_in_sent: true,
      provider_message_id: "gmail-msg-77",
      error_message: null,
    });
    const onSent = vi.fn();

    await act(async () => root.render(
      <ComposeModal
        isOpen
        draftId={draftId}
        accounts={[]}
        initialAccountId="a"
        initialTo="x@example.com"
        initialSubject="Topic"
        initialBody="Important message"
        onSendWithIdempotency={send}
        onCheckSent={checkSent}
        onSent={onSent}
      />,
    ));
    await waitFor(
      async () =>
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")) &&
        (await readLocalDraft(draftId)) !== undefined,
    );

    const key = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await waitFor(
      () =>
        send.mock.calls.length === 1 &&
        Boolean(container.textContent?.includes("Check Sent before retrying")) &&
        button("Send").disabled,
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Check Sent before retrying");
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Important message");
    // Send button stays disabled while send outcome is unknown.
    expect(button("Send").disabled).toBe(true);

    await click("Check Sent");
    await waitFor(
      async () =>
        onSent.mock.calls.length === 1 &&
        (await readLocalDraft(draftId)) === undefined,
    );
    expect(checkSent).toHaveBeenCalledWith(key);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(expect.objectContaining({ provider_message_id: "gmail-msg-77" }));
    expect(await readLocalDraft(draftId)).toBeUndefined();
  });

  it("allows Retry send after Check Sent verifies message is not in Sent, and supports Keep editing", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "a");
    const send = vi.fn()
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ provider_message_id: "msg-retry", provider_thread_id: "thr-retry", sent_at: "2026-12-14T00:00:00Z" });
    const checkSent = vi.fn().mockResolvedValueOnce({
      idempotency_key: "k",
      status: "failed" as const,
      found_in_sent: false,
      provider_message_id: null,
      error_message: "Not found in Sent. Safe to retry.",
    });

    await act(async () => root.render(
      <ComposeModal
        isOpen
        draftId={draftId}
        accounts={[]}
        initialAccountId="a"
        initialTo="x@example.com"
        initialSubject="Topic"
        initialBody="Draft body"
        onSendWithIdempotency={send}
        onCheckSent={checkSent}
      />,
    ));
    await waitFor(
      async () =>
        isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")) &&
        (await readLocalDraft(draftId)) !== undefined,
    );

    const key = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await waitFor(() => container.querySelector("fieldset")?.disabled === true);
    expect(container.querySelector("fieldset")!.disabled).toBe(true);

    // Keep editing unlocks the editor while keeping duplicate Send blocked until Check Sent.
    await click("Keep editing");
    await waitFor(() => container.querySelector("fieldset")?.disabled === false);
    expect(container.querySelector("fieldset")!.disabled).toBe(false);
    expect(button("Send").disabled).toBe(true);

    await click("Check Sent");
    await waitFor(() => Boolean(container.textContent?.includes("Not found in Sent. Safe to retry.")));
    expect(checkSent).toHaveBeenCalledWith(key);
    expect(container.textContent).toContain("Not found in Sent. Safe to retry.");

    await click("Retry send");
    await waitFor(
      async () =>
        send.mock.calls.length === 2 &&
        (await readLocalDraft(draftId)) === undefined,
    );
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toBe(key);
  });

  it("renders a prominent Pop-out button in ReplyDraftCard header and hands off the draft on click", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const { acquireDraft } = await import("../localDraftStore");
    const draftId = localDraftId(true, "acc-demo-work", "thr-demo-1");
    let popoutDone = false;
    const onPopout = vi.fn(async (key: string, _accountId: string) => {
      await acquireDraft(key, "popout-window");
      popoutDone = true;
    });

    await act(async () => root.render(
      <ReplyDraftCard
        draftId={draftId}
        accountId="acc-demo-work"
        threadId="thr-demo-1"
        subject="Q4 Architecture Review"
        to={[{ name: "Maya Lin", email: "maya.lin@northstar-demo.example" }]}
        onPopout={onPopout}
      />,
    ));
    await waitFor(
      () =>
        container.querySelector(".reply-draft-header") !== null &&
        isEditorEnabled(container.querySelector<HTMLElement>(".ai-draft-editor")),
    );

    const header = container.querySelector(".reply-draft-header");
    expect(header).not.toBeNull();
    const modeSelect = container.querySelector<HTMLSelectElement>("#reply-mode")!;
    expect(modeSelect.value).toBe("reply");

    await act(async () => {
      modeSelect.value = "replyAll";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(modeSelect.value).toBe("replyAll");

    const popoutBtn = header?.querySelector<HTMLButtonElement>("button.btn-popout");
    expect(popoutBtn).not.toBeNull();
    expect(popoutBtn?.textContent).toContain("Pop out");
    expect(popoutBtn?.getAttribute("title")).toBe("Open in New Window");
    expect(popoutBtn?.getAttribute("aria-label")).toBe("Pop out reply draft into new window");

    await edit(container.querySelector<HTMLElement>(".ai-draft-editor")!, "Hand off reply text");
    await act(async () => { popoutBtn!.click(); });
    await waitFor(() => popoutDone);

    expect(onPopout).toHaveBeenCalledWith(draftId, "acc-demo-work");
    const handoffRead = await acquireDraft<{ body: string; mode: string }>(draftId, "third-window");
    expect(handoffRead.acquired).toBe(false);
    const read = await (await import("../localDraftStore")).readLocalDraft<{ body: string; mode: string }>(draftId);
    expect(read).toMatchObject({ body: "Hand off reply text", mode: "replyAll" });
  });

  it("auto-triggers ghost draft on Reply / Reply All when empty & local, and accepts via Tab without sending", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "acc-local", "thr-ghost-1");
    let resolveFirst!: (value: DraftResponse) => void;
    let resolveSecond!: (value: DraftResponse) => void;
    const generate = vi.fn()
      .mockImplementationOnce(() => new Promise<DraftResponse>((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<DraftResponse>((r) => { resolveSecond = r; }));
    const send = vi.fn(async () => undefined);
    const localBadge: PrivacyBadge = {
      scope: "on_this_mac",
      host: "127.0.0.1",
      label: "Stays on this Mac",
      leaves_device: false,
      is_cloud: false,
    };

    const renderCard = (mode: "reply" | "replyAll", actionSeq: number) => (
      <ReplyDraftCard
        draftId={draftId}
        accountId="acc-local"
        threadId="thr-ghost-1"
        subject="Tuesday Sync"
        to={[{ email: "sam@example.com" }]}
        initialMode={mode}
        actionSeq={actionSeq}
        privacyBadge={localBadge}
        onGenerateDraft={generate}
        onSend={send}
      />
    );

    await act(async () => root.render(renderCard("reply", 1)));
    await waitFor(
      () =>
        generate.mock.calls.length === 1 &&
        container.querySelector(".ghost-editor-loading") !== null,
    );

    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-loading")?.textContent).toContain("Drafting context-aware reply…");
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(isEditorEnabled(editor)).toBe(true);

    await act(async () => resolveFirst({
      ...response,
      body_text: "Tuesday at 10am works for me.",
    }));

    expect(container.querySelector(".ghost-editor-loading")).toBeNull();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Tuesday at 10am works for me.");
    expect(container.querySelector(".ghost-hint-inline")?.textContent).toContain("Tab");
    expect(container.querySelector(".ghost-hint-inline")?.textContent).toContain("accept");
    expect(container.querySelector(".ghost-hint-inline")?.textContent).toContain("Esc");
    expect(container.querySelector(".ghost-hint-inline")?.textContent).toContain("dismiss");
    expect(getEditorText(editor)).toBe("");
    expect(editor.querySelector(".is-editor-empty")).toBeNull();
    expect(send).not.toHaveBeenCalled();

    // Switching via actionSeq to replyAll while still empty triggers once for replyAll
    await act(async () => root.render(renderCard("replyAll", 2)));
    await waitFor(() => generate.mock.calls.length === 2);
    expect(generate).toHaveBeenCalledTimes(2);
    await act(async () => resolveSecond({
      ...response,
      body_text: "Copying everyone — Tuesday at 10am works.",
    }));
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Copying everyone — Tuesday at 10am works.");

    // Tab accepts ghost text into bodyText with caret at end and persists locally without sending
    await focusEditor(editor);
    await dispatchKey(editor, { key: "Tab" });
    await waitFor(
      async () =>
        (await readLocalDraft<{ body: string }>(draftId))?.body ===
        "Copying everyone — Tuesday at 10am works.",
    );

    expect(getEditorText(editor)).toBe("Copying everyone — Tuesday at 10am works.");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-hint-inline")).toBeNull();
    expect(document.activeElement).toBe(editor);
    expect(getEditorSelection(editor).start).toBe("Copying everyone — Tuesday at 10am works.".length);
    expect(send).not.toHaveBeenCalled();
    expect(await readLocalDraft<{ body: string }>(draftId)).toMatchObject({
      body: "Copying everyone — Tuesday at 10am works.",
    });
  });

  it("cancels or clears ghost text when the user types before or after resolution", async () => {
    let resolvePending!: (value: DraftResponse) => void;
    const generatePending = vi.fn(() => new Promise<DraftResponse>((r) => { resolvePending = r; }));
    const localBadge: PrivacyBadge = {
      scope: "on_this_mac",
      host: "127.0.0.1",
      label: "Stays on this Mac",
      leaves_device: false,
      is_cloud: false,
    };

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-race-1"
        subject="Race"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={localBadge}
        onGenerateDraft={generatePending}
      />,
    ));

    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await edit(editor, "My own words");
    await act(async () => resolvePending({ ...response, body_text: "Stale ghost draft" }));

    expect(getEditorText(editor)).toBe("My own words");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Now test typing after ghost draft has arrived
    const generateReady = vi.fn(async () => ({ ...response, body_text: "Suggested ghost" }));
    await act(async () => { root.unmount(); root = createRoot(container); });
    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-race-2"
        subject="After"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={localBadge}
        onGenerateDraft={generateReady}
      />,
    ));
    await waitFor(() => container.querySelector(".ghost-editor-text")?.textContent === "Suggested ghost");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Suggested ghost");

    const editor2 = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await edit(editor2, "User typed");
    expect(getEditorText(editor2)).toBe("User typed");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("dismisses ghost draft on first Esc without collapsing, then collapses on second Esc", async () => {
    const generate = vi.fn(async () => ({ ...response, body_text: "Ghost suggestion" }));
    const onCollapse = vi.fn();
    const localBadge: PrivacyBadge = {
      scope: "on_this_mac",
      host: "127.0.0.1",
      label: "Stays on this Mac",
      leaves_device: false,
      is_cloud: false,
    };

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-esc"
        subject="Esc Test"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={localBadge}
        onGenerateDraft={generate}
        onCollapse={onCollapse}
      />,
    ));
    await waitFor(() => container.querySelector(".ghost-editor-text")?.textContent === "Ghost suggestion");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Ghost suggestion");

    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await dispatchKey(editor, { key: "Escape" });

    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ai-draft-editor")).not.toBeNull();
    expect(onCollapse).not.toHaveBeenCalled();

    await dispatchKey(editor, { key: "Escape" });
    expect(onCollapse).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Resume reply");
  });

  it("auto-drafts on Cloud profiles by default without rendering redundant compose banners and respects autoDraftOnReply={false}", async () => {
    const generate = vi.fn(async (_req: DraftRequest) => ({ ...response, body_text: "Cloud ghost draft", leaves_device: true }));
    const send = vi.fn(async () => undefined);
    const cloudBadge: PrivacyBadge = {
      scope: "external_host",
      host: "api.example.com",
      label: "Sends email text to api.example.com",
      leaves_device: true,
      is_cloud: true,
    };

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-cloud"
        threadId="thr-cloud"
        subject="Confidential"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={cloudBadge}
        onGenerateDraft={generate}
        onSend={send}
      />,
    ));
    await waitFor(() => container.querySelector(".ghost-editor-text")?.textContent === "Cloud ghost draft");

    // Cloud profiles auto-draft by default without the redundant banner row and never auto-send
    expect(generate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(generate.mock.calls[0][0]).toMatchObject({
      suggestion_kind: "initial_ghost",
      prompt: "",
      typed_prefix: null,
    });
    expect(container.querySelector(".ai-draft-banner")).toBeNull();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Cloud ghost draft");

    // Tab accepts the Cloud ghost suggestion without sending
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await focusEditor(editor);
    await dispatchKey(editor, { key: "Tab" });
    expect(getEditorText(editor)).toBe("Cloud ghost draft");
    expect(send).not.toHaveBeenCalled();

    // Respects autoDraftOnReply={false} as the off switch while keeping manual Draft with AI intact
    generate.mockClear();
    generate.mockResolvedValueOnce({ ...response, body_text: "Cloud manual draft", leaves_device: true });
    await act(async () => { root.unmount(); root = createRoot(container); });
    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-cloud"
        threadId="thr-cloud-off"
        subject="Confidential"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={cloudBadge}
        autoDraftOnReply={false}
        onGenerateDraft={generate}
        onSend={send}
      />,
    ));
    await flushAsync();

    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-loading")).toBeNull();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ai-draft-banner")).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    expect(generate).not.toHaveBeenCalled();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await flushAsync();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Cloud manual draft");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    expect(getEditorText(container.querySelector<HTMLElement>(".ai-draft-editor")!)).toBe("Cloud manual draft");
    expect(send).not.toHaveBeenCalled();
  });

  it("auto-triggers ghost draft in Forward mode on untouched quote, but skips when a custom draft body already exists", async () => {
    const generate = vi.fn(async (_req: DraftRequest) => ({ ...response, body_text: "Sharing the quarterly notes below for your review." }));
    const localBadge: PrivacyBadge = {
      scope: "on_this_mac",
      host: "127.0.0.1",
      label: "Stays on this Mac",
      leaves_device: false,
      is_cloud: false,
    };
    const msg: Message = {
      id: "m-fwd",
      thread_id: "thr-fwd",
      account_id: "acc-local",
      provider_message_id: "pm-fwd",
      from_addr: { name: "Sam", email: "sam@example.com" },
      to_addrs: [{ email: "me@example.com" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Quarterly Notes",
      snippet: "Notes",
      body_text: "Original body",
      body_html: null,
      sent_at: "2026-12-14T10:00:00Z",
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      headers_json: null,
      label_ids: [],
      created_at: "2026-12-14T10:00:00Z",
    };

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-fwd"
        subject="Quarterly Notes"
        to={[]}
        initialMode="forward"
        message={msg}
        privacyBadge={localBadge}
        onGenerateDraft={generate}
      />,
    ));
    await waitFor(
      () =>
        container.querySelector(".ghost-editor-text")?.textContent ===
        "Sharing the quarterly notes below for your review.",
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0][0]).toMatchObject({
      reply_mode: "forward",
      to: [],
      cc: [],
      subject: "Fwd: Quarterly Notes",
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Sharing the quarterly notes below for your review.",
    );

    // Non-empty existing draft skips auto-draft
    generate.mockClear();
    await act(async () => { root.unmount(); root = createRoot(container); });
    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-existing"
        subject="Existing"
        to={[{ email: "sam@example.com" }]}
        initialBody="Already started typing"
        privacyBadge={localBadge}
        onGenerateDraft={generate}
      />,
    ));
    await flushAsync();
    expect(generate).not.toHaveBeenCalled();
  });

  it("fails closed while privacyBadge is null and only auto-drafts once a local privacyBadge resolves", async () => {
    const generate = vi.fn(async () => ({ ...response, body_text: "Deferred local ghost" }));
    const localBadge: PrivacyBadge = {
      scope: "on_this_mac",
      host: "127.0.0.1",
      label: "Stays on this Mac",
      leaves_device: false,
      is_cloud: false,
    };

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-fail-closed"
        subject="Fail Closed"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={null}
        onGenerateDraft={generate}
      />,
    ));
    await flushAsync();
    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    await act(async () => root.render(
      <ReplyDraftCard
        accountId="acc-local"
        threadId="thr-fail-closed"
        subject="Fail Closed"
        to={[{ email: "sam@example.com" }]}
        privacyBadge={localBadge}
        onGenerateDraft={generate}
      />,
    ));
    await waitFor(() => container.querySelector(".ghost-editor-text")?.textContent === "Deferred local ghost");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe("Deferred local ghost");
  });

  it("sends on single Cmd+Enter without confirm step and shows always-visible footer privacy destination pill", async () => {
    const send = vi.fn(async () => undefined);
    const lanBadge: PrivacyBadge = {
      scope: "on_your_network",
      host: "10.110.30.99",
      label: "Stays on your network",
      leaves_device: true,
      is_cloud: false,
    };

    await act(async () => root.render(
      <ComposeModal
        isOpen
        accounts={[]}
        initialAccountId="acc-work"
        initialTo="sam@example.com"
        initialSubject="Quarterly review"
        initialBody="Ready to ship."
        privacyBadge={lanBadge}
        onSend={send}
      />,
    ));

    // Footer pill displays compact destination without exposing local server IP inline
    const footerPill = container.querySelector('.ai-draft-footer [data-privacy-scope="on_your_network"]');
    expect(footerPill).not.toBeNull();
    expect(footerPill?.textContent).toContain("Stays on your network");
    expect(footerPill?.textContent).not.toContain("10.110.30.99");
    expect(container.querySelector(".ai-draft-banner")).toBeNull();
    expect(container.querySelector(".ai-draft-confirm")).toBeNull();

    // Single Cmd+Enter sends immediately with no two-press confirmation
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await dispatchKey(editor, { key: "Enter", metaKey: true });
    expect(container.querySelector(".ai-draft-confirm")).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ user_confirmed_send: true, body_html: null }));
  });

  it("sends plain-text only (body_html: null) for unformatted compose and multipart HTML + derived plain text for formatted compose", async () => {
    const sentRequests: SendMessageRequest[] = [];
    const send = vi.fn(async (req: SendMessageRequest) => {
      sentRequests.push(req);
    });

    // 1. Unformatted message -> body_html MUST be null
    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={[]}
          initialAccountId="acc-work"
          initialTo="sam@example.com"
          initialSubject="Plain update"
          initialBody="Just plain text here."
          onSend={send}
        />,
      ),
    );
    expect(container.querySelector("textarea")).toBeNull();
    await click("Send");
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].body_text).toBe("Just plain text here.");
    expect(sentRequests[0].body_html).toBeNull();

    // 2. Formatted message (bold + bullet list + link) -> sanitized body_html + derived body_text
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={[]}
          initialAccountId="acc-work"
          initialTo="sam@example.com"
          initialSubject="Rich update"
          initialBody="Important link"
          onSend={send}
        />,
      ),
    );
    const editor = container.querySelector<HTMLElement>("#compose-body")!;
    await setEditorSelection(editor, 0, "Important".length);
    await act(async () => {
      getToolbarButton(container, "bold").click();
    });
    await setEditorSelection(editor, "Important ".length, "Important link".length);
    await act(async () => {
      getToolbarButton(container, "link").click();
    });
    const urlInput = container.querySelector<HTMLInputElement>('input[aria-label="Link URL"]')!;
    await editField(urlInput, "https://example.com/docs");
    await click("Apply");
    await act(async () => {
      getToolbarButton(container, "bulletList").click();
    });

    await click("Send");
    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[1].body_text).toBe("- Important link <https://example.com/docs>");
    expect(sentRequests[1].body_html).toContain("<strong>Important</strong>");
    expect(sentRequests[1].body_html).toContain('href="https://example.com/docs"');
    expect(sentRequests[1].body_html).toContain('rel="noopener noreferrer"');
    expect(sentRequests[1].body_html).toContain("<ul>");
    expect(sentRequests[1].body_html).not.toContain("style=");
    expect(sentRequests[1].body_html).not.toContain("class=");
  });

  it("preserves sanitized HTML in a non-editable block when forwarding HTML originals, keeps plain-text forwards plain, and keeps replies unquoted", async () => {
    const sentRequests: SendMessageRequest[] = [];
    const send = vi.fn(async (req: SendMessageRequest) => {
      sentRequests.push(req);
    });
    const htmlMessage: Message = {
      id: "m-html-fwd",
      thread_id: "thr-html-fwd",
      account_id: "acc-local",
      provider_message_id: "pm-html-fwd",
      from_addr: { name: "Sam", email: "sam@example.com" },
      to_addrs: [{ email: "alex@example.com" }],
      cc_addrs: [],
      bcc_addrs: [],
      subject: "Quarterly Report",
      snippet: "Report highlights",
      body_text: "Report highlights",
      body_html:
        '<p style="color:red">See <strong>Q4</strong> <a href="https://example.com/q4" onclick="evil()">deck</a></p><script>alert(1)</script><img src="https://tracker.example.com/p.gif" />',
      sent_at: "2026-12-14T10:00:00Z",
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      headers_json: null,
      label_ids: [],
      created_at: "2026-12-14T10:00:00Z",
    };

    // 1. Reply stays UNQUOTED
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-local"
          threadId="thr-html-fwd"
          subject="Quarterly Report"
          to={[{ name: "Sam", email: "sam@example.com" }]}
          initialMode="reply"
          message={htmlMessage}
          autoDraftOnReply={false}
          onSend={send}
        />,
      ),
    );
    expect(container.querySelector("textarea")).toBeNull();
    expect(container.querySelector(".quoted-forward-block")).toBeNull();

    // 2. HTML forward renders non-editable sanitized quoted block under unchanged marker and sends body_html
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-local"
          threadId="thr-html-fwd"
          subject="Quarterly Report"
          to={[{ email: "dana@example.com" }]}
          initialMode="forward"
          message={htmlMessage}
          autoDraftOnReply={false}
          onSend={send}
        />,
      ),
    );
    const quotedBlock = container.querySelector<HTMLElement>(".quoted-forward-block")!;
    expect(quotedBlock).not.toBeNull();
    expect(quotedBlock.getAttribute("contenteditable")).toBe("false");
    expect(quotedBlock.textContent).toContain("---------- Forwarded message ----------");
    expect(quotedBlock.innerHTML).toContain("<strong>Q4</strong>");
    expect(quotedBlock.innerHTML).not.toContain("<script");
    expect(quotedBlock.innerHTML).not.toContain("<img");
    expect(quotedBlock.innerHTML).not.toContain("onclick");

    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await edit(editor, "FYI Dana,");
    await click("Send");
    expect(sentRequests).toHaveLength(1);
    expect(sentRequests[0].body_text).toContain("FYI Dana,");
    expect(sentRequests[0].body_text).toContain("---------- Forwarded message ----------");
    expect(sentRequests[0].body_text).toContain("deck <https://example.com/q4>");
    expect(sentRequests[0].body_html).toContain("FYI Dana,");
    expect(sentRequests[0].body_html).toContain("---------- Forwarded message ----------");
    expect(sentRequests[0].body_html).toContain("<strong>Q4</strong>");
    expect(sentRequests[0].body_html).toContain('rel="noopener noreferrer"');
    expect(sentRequests[0].body_html).not.toContain("<script");
    expect(sentRequests[0].body_html).not.toContain("<img");
    expect(sentRequests[0].body_html).not.toContain("style=");

    // 3. Plain-text forward stays plain text (body_html: null)
    const plainMessage: Message = {
      ...htmlMessage,
      id: "m-plain-fwd",
      body_html: null,
      body_text: "Plain original body",
    };
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-local"
          threadId="thr-plain-fwd"
          subject="Quarterly Report"
          to={[{ email: "dana@example.com" }]}
          initialMode="forward"
          message={plainMessage}
          autoDraftOnReply={false}
          onSend={send}
        />,
      ),
    );
    expect(container.querySelector(".quoted-forward-block")).toBeNull();
    await click("Send");
    expect(sentRequests).toHaveLength(2);
    expect(sentRequests[1].body_text).toContain("---------- Forwarded message ----------");
    expect(sentRequests[1].body_text).toContain("Plain original body");
    expect(sentRequests[1].body_html).toBeNull();
  });

  it("supports AI inline diff accept undoable via Cmd+Z and single Cmd+Enter send in ReplyDraftCard", async () => {
    const generate = vi.fn(async () => ({
      ...response,
      body_text: "Rewritten AI paragraph.",
    }));
    const send = vi.fn(async () => undefined);

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-ai-undo"
          subject="Undo Check"
          to={[{ email: "sam@example.com" }]}
          initialBody="Hello"
          autoDraftOnReply={false}
          onGenerateDraft={generate}
          onSend={send}
        />,
      ),
    );
    const editor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(getEditorText(editor)).toBe("Hello");

    // Ask AI whole-message rewrite -> Accept -> reverses in one Cmd+Z step
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await edit(container.querySelector<HTMLInputElement>('[data-testid="ask-ai-bar"] input')!, "Rewrite");
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await flushAsync();
    expect(container.querySelector('[data-testid="inline-diff-bar"]')).not.toBeNull();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="diff-accept-btn"]')!.click();
    });
    expect(getEditorText(editor)).toBe("Rewritten AI paragraph.");
    await dispatchKey(editor, { key: "z", metaKey: true });
    expect(getEditorText(editor)).toBe("Hello");

    // Single Cmd+Enter sends immediately inside ReplyDraftCard rich text editor
    await dispatchKey(editor, { key: "Enter", metaKey: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ user_confirmed_send: true, body_html: null }));
    expect(getEditorHtml(editor)).toBe("");
  });

});
