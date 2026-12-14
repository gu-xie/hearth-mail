// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { localDraftId, readLocalDraft } from "../localDraftStore";
import { loadOrCreateIdempotencyKey } from "../sendSafety";
import type { DraftResponse, SendResult } from "../../../contracts/types";

const response: DraftResponse = { request_id: "r", provider_id: "local", model: "model", body_text: "AI text", latency_ms: 1, leaves_device: false };
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}
async function click(label: string) { await act(async () => button(label).click()); }
async function edit(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")!.set!;
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); localStorage.clear(); vi.unstubAllGlobals(); });

describe("compose interactions", () => {
  it("previews the request and preserves edits until a suggestion is applied", async () => {
    let resolve!: (value: DraftResponse) => void;
    const generate = vi.fn(() => new Promise<DraftResponse>((r) => { resolve = r; }));
    const send = vi.fn(async () => undefined);
    await act(async () => root.render(<ComposeModal isOpen accounts={[]} initialAccountId="account" initialTo="sam@example.com" initialSubject="Hello" initialBody="Original" onGenerateDraft={generate} onSend={send} />));
    const editor = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    expect(document.activeElement).toBe(editor);
    await click("Draft with AI");
    expect(container.textContent).toContain("Recipients: sam@example.com");
    expect(container.textContent).toContain("Original");
    expect(container.textContent).toContain("Configured destination: Unknown");
    expect(generate).not.toHaveBeenCalled();
    await click("Generate draft");
    expect(container.textContent).toContain("Generating draft");
    await edit(editor, "Edited during request");
    await act(async () => resolve(response));
    expect(editor.value).toBe("Edited during request");
    expect(container.textContent).toContain("AI text");
    expect(send).not.toHaveBeenCalled();
    await click("Replace");
    expect(editor.value).toBe("AI text");
    await click("Send");
    expect(send).toHaveBeenCalledTimes(1);
    expect(editor.value).toBe("");
    expect(container.textContent).toContain("Sent");
  });

  it("ignores a response after discard and reopen and retains text after failure", async () => {
    let resolve!: (value: DraftResponse) => void;
    const generate = vi.fn().mockImplementationOnce(() => new Promise<DraftResponse>((r) => { resolve = r; })).mockRejectedValueOnce(new Error("Offline"));
    const view = (open: boolean) => <ComposeModal isOpen={open} accounts={[]} initialBody="Keep me" onGenerateDraft={generate} />;
    await act(async () => root.render(view(true)));
    await click("Draft with AI"); await click("Generate draft"); await click("Discard");
    await act(async () => root.render(view(false)));
    await act(async () => root.render(view(true)));
    await act(async () => resolve(response));
    expect(container.textContent).not.toContain("AI text");
    const editor = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await edit(editor, "New text");
    await click("Draft with AI"); await click("Generate draft");
    expect(container.textContent).toContain("Offline");
    expect(editor.value).toBe("New text");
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
    expect(container.querySelector<HTMLTextAreaElement>("#compose-body")!.value).toBe("Keep");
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
    const editor = container.querySelector("textarea")!;
    expect(document.activeElement).toBe(editor);
    expect(editor.selectionStart).toBe(5);
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true})));
    await click("Resume reply");
    expect(container.querySelector("textarea")!.value).toBe("Draft");
    expect(send).not.toHaveBeenCalled();
  });
  it("uses the active account and sends the edited envelope", async () => {
    const send = vi.fn(async () => undefined);
    const accounts = ["one", "two"].map((id) => ({ id, provider: "gmail" as const, email: `${id}@example.com`, created_at: "", updated_at: "" }));
    await act(async () => root.render(<ComposeModal isOpen accounts={accounts} initialAccountId="two" initialTo="b@example.com" initialSubject="Topic" initialBody="Hello" onSend={send} />));
    expect(container.querySelector<HTMLSelectElement>("#compose-from")!.value).toBe("two");
    await edit(container.querySelector<HTMLInputElement>("#compose-cc")!, "c@example.com");
    await click("Send");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ account_id: "two", to: [{email: "b@example.com"}], cc: [{email: "c@example.com"}], user_confirmed_send: true }));
  });

  it("sends edited reply recipients and restores the envelope on collapse", async () => {
    const send = vi.fn(async () => undefined);
    let saved: import("../ReplyDraftCard").ReplyDraftState | undefined;
    const view = (draft?: import("../ReplyDraftCard").ReplyDraftState) => <ReplyDraftCard accountId="a" threadId="t" subject="Topic" to={[{email:"b@example.com"}]} initialBody="Hello" initialDraft={draft} onCollapse={(value) => { saved = value; }} onSend={send} />;
    await act(async () => root.render(view()));
    await edit(container.querySelector<HTMLInputElement>("#reply-To")!, "new@example.com");
    await edit(container.querySelector<HTMLInputElement>("#reply-Cc")!, "copy@example.com");
    await act(async () => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true})));
    await act(async () => { root.unmount(); root = createRoot(container); root.render(view(saved)); });
    expect(container.querySelector<HTMLInputElement>("#reply-To")!.value).toBe("new@example.com");
    await click("Send");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({to: [{email:"new@example.com"}], cc: [{email:"copy@example.com"}], user_confirmed_send: true}));
  });

async function settle() { await act(async () => { await new Promise((r) => setTimeout(r, 40)); }); }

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
    await settle();

    const initialKey = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(initialKey);
    expect(container.textContent).toContain("HTTP 400: Invalid recipient");
    expect(container.querySelector<HTMLTextAreaElement>("#compose-body")!.value).toBe("Body text");
    expect(await readLocalDraft(draftId)).toBeDefined();
    expect(onSent).not.toHaveBeenCalled();

    await click("Retry send");
    await settle();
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
    await settle();

    const key = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Check Sent before retrying");
    expect(container.querySelector<HTMLTextAreaElement>("#compose-body")!.value).toBe("Important message");
    // Send button stays disabled while send outcome is unknown.
    expect(button("Send").disabled).toBe(true);

    await click("Check Sent");
    await settle();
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
    await settle();

    const key = loadOrCreateIdempotencyKey(draftId);
    await click("Send");
    await settle();
    expect(container.querySelector("fieldset")!.disabled).toBe(true);

    // Keep editing unlocks the editor while keeping duplicate Send blocked until Check Sent.
    await click("Keep editing");
    await settle();
    expect(container.querySelector("fieldset")!.disabled).toBe(false);
    expect(button("Send").disabled).toBe(true);

    await click("Check Sent");
    await settle();
    expect(checkSent).toHaveBeenCalledWith(key);
    expect(container.textContent).toContain("Not found in Sent. Safe to retry.");

    await click("Retry send");
    await settle();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toBe(key);
  });

});
