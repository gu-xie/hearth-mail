// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import type { Message, QueueSendResult, QueuedSendRequest, SendMessageRequest, UndoQueuedSendResult } from "../../../contracts/types";
import { prepareOutgoingBody } from "../composeHtml";
import { formatForwardedBody } from "../helpers";
import { acquireDraft, localDraftId, restoreQueuedSendToLocalDraft } from "../localDraftStore";
import { ReplyDraftCard } from "../ReplyDraftCard";
import {
  RichTextEditor,
  parseForwardedSummary,
  type RichTextEditorHandle,
} from "../RichTextEditor";
import {
  dispatchKey,
  editField,
  getEditorHandle,
  getEditorHtml,
  getEditorSelection,
  getEditorText,
  setEditorSelection,
} from "./editorTestUtils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const HTML_ORIGINAL_MSG: Message = {
  id: "msg-html-fwd-1",
  thread_id: "thr-html-fwd-1",
  account_id: "acc-demo",
  provider_message_id: "pm-html-fwd-1",
  from_addr: { name: "Sam Lee", email: "sam@example.com" },
  to_addrs: [{ name: "Alex Kim", email: "alex@example.com" }],
  cc_addrs: [],
  bcc_addrs: [],
  subject: "Weekly Engineering Digest",
  snippet: "Highlights from this week",
  body_text: "Highlights from this week\n\nSecond paragraph of the newsletter.",
  body_html:
    "<div><h2>Weekly Engineering Digest</h2><p><strong>Highlights</strong> from this week.</p><p>Second paragraph of the newsletter.</p></div>",
  sent_at: "2026-12-14T15:00:00Z",
  is_unread: false,
  is_draft: false,
  has_attachments: false,
  headers_json: null,
  label_ids: [],
  created_at: "2026-12-14T15:00:00Z",
};

const PLAIN_ORIGINAL_MSG: Message = {
  ...HTML_ORIGINAL_MSG,
  id: "msg-plain-fwd-1",
  thread_id: "thr-plain-fwd-1",
  provider_message_id: "pm-plain-fwd-1",
  from_addr: { name: "Jordan Patel", email: "jordan@example.com" },
  subject: "Release Checklist",
  body_html: null,
  body_text: "1. Run full checks\n2. Cut release notes\n\nThanks,\nJordan",
};

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
  throw new Error("Timed out waiting for condition");
}

async function clickSendButton(container: HTMLElement): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>("button.btn-send-explicit");
  if (!btn) {
    throw new Error("Send button (.btn-send-explicit) not found");
  }
  await act(async () => {
    btn.click();
  });
}

describe("parseForwardedSummary", () => {
  it("uses display name when available, falls back to address, and shows (No subject) when empty", () => {
    expect(
      parseForwardedSummary(
        "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Q4 Update",
      ),
    ).toEqual({
      sender: "Sam Lee",
      subject: "Q4 Update",
      label: "Forwarded message · Sam Lee · Q4 Update",
    });

    expect(
      parseForwardedSummary(
        "---------- Forwarded message ----------\nFrom: sam@example.com\nSubject: Status Report",
      ),
    ).toEqual({
      sender: "sam@example.com",
      subject: "Status Report",
      label: "Forwarded message · sam@example.com · Status Report",
    });

    expect(
      parseForwardedSummary(
        '---------- Forwarded message ----------\nFrom: "Patel, Jordan" <jordan@example.com>\nSubject:   ',
      ),
    ).toEqual({
      sender: "Patel, Jordan",
      subject: "(No subject)",
      label: "Forwarded message · Patel, Jordan · (No subject)",
    });

    expect(
      parseForwardedSummary(
        "---------- Forwarded message ----------\nFrom: <noreply@example.com>",
      ),
    ).toEqual({
      sender: "noreply@example.com",
      subject: "(No subject)",
      label: "Forwarded message · noreply@example.com · (No subject)",
    });
  });
});

describe("Collapsible forwarded original in compose", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("opens HTML forward collapsed by default and toggles via click, Enter, Space, and Hide with aria-expanded", async () => {
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-demo"
          threadId={HTML_ORIGINAL_MSG.thread_id}
          subject={HTML_ORIGINAL_MSG.subject}
          to={[{ email: "dana@example.com" }]}
          initialMode="forward"
          message={HTML_ORIGINAL_MSG}
          autoDraftOnReply={false}
        />,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    const content = container.querySelector<HTMLElement>(".quoted-forward-content")!;
    const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;

    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe(
      "Forwarded message from Sam Lee, Weekly Engineering Digest, Show",
    );
    expect(toggle.textContent).toContain(
      "Forwarded message · Sam Lee · Weekly Engineering Digest",
    );
    expect(toggle.textContent).toContain("Show");
    expect(content.hidden).toBe(true);
    expect(container.querySelector(".rich-text-editor-root.has-collapsed-forward")).not.toBeNull();

    // Caret starts in the note on open.
    expect(document.activeElement).toBe(editorEl);
    expect(getEditorSelection(editorEl)).toEqual({ start: 0, end: 0 });

    // Click expands and flips aria-expanded + Hide label.
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe(
      "Forwarded message from Sam Lee, Weekly Engineering Digest, Hide",
    );
    expect(toggle.textContent).toContain("Hide");
    expect(content.hidden).toBe(false);
    expect(container.querySelector(".rich-text-editor-root.has-collapsed-forward")).toBeNull();

    // Hide via click collapses again.
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(content.hidden).toBe(true);

    // Toggle via Enter while focused (without inserting a newline in the note).
    await act(async () => {
      toggle.focus();
    });
    const enterEvent = await dispatchKey(toggle, { key: "Enter" });
    expect(enterEvent.defaultPrevented).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(content.hidden).toBe(false);
    expect(getEditorText(editorEl)).toBe("");

    // Toggle via Space while focused collapses again (without inserting a space in the note).
    const spaceEvent = await dispatchKey(toggle, { key: " " });
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(content.hidden).toBe(true);
    expect(getEditorText(editorEl)).toBe("");

    // Esc while focused on the toggle row still collapses the whole ReplyDraftCard.
    await dispatchKey(toggle, { key: "Escape" });
    const resumeBtn = container.querySelector<HTMLButtonElement>(".reply-resume-btn");
    expect(resumeBtn).not.toBeNull();
    expect(resumeBtn?.textContent).toContain("Resume reply");
  });

  it("opens plain-text forward collapsed by default and toggles via click, Enter, Space, and Hide without altering the document", async () => {
    const expectedTail = formatForwardedBody(PLAIN_ORIGINAL_MSG);

    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-demo"
          threadId={PLAIN_ORIGINAL_MSG.thread_id}
          subject={PLAIN_ORIGINAL_MSG.subject}
          to={[{ email: "dana@example.com" }]}
          initialMode="forward"
          message={PLAIN_ORIGINAL_MSG}
          autoDraftOnReply={false}
        />,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;

    expect(toggle).not.toBeNull();
    expect(container.querySelector(".quoted-forward-block")).toBeNull();
    expect(container.querySelector(".plain-forward-block")).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe(
      "Forwarded message from Jordan Patel, Release Checklist, Show",
    );
    expect(toggle.textContent).toContain(
      "Forwarded message · Jordan Patel · Release Checklist",
    );
    expect(toggle.textContent).toContain("Show");

    // Tail blocks are hidden via display decoration while document text is intact.
    const hiddenBlocks = editorEl.querySelectorAll(".plain-forward-hidden-block");
    expect(hiddenBlocks.length).toBeGreaterThanOrEqual(2);
    expect(hiddenBlocks[0].getAttribute("aria-hidden")).toBe("true");
    expect(getEditorText(editorEl)).toBe(expectedTail);

    // Caret starts at offset 0 in the note.
    expect(document.activeElement).toBe(editorEl);
    expect(getEditorSelection(editorEl)).toEqual({ start: 0, end: 0 });

    // Expand via Enter.
    await act(async () => {
      toggle.focus();
    });
    await dispatchKey(toggle, { key: "Enter" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Hide");
    expect(editorEl.querySelectorAll(".plain-forward-hidden-block")).toHaveLength(0);
    expect(editorEl.querySelector(".plain-forward-marker-expanded")).not.toBeNull();
    expect(getEditorText(editorEl)).toBe(expectedTail);

    // Collapse via Space.
    await dispatchKey(toggle, { key: " " });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(editorEl.querySelectorAll(".plain-forward-hidden-block").length).toBeGreaterThanOrEqual(2);
    expect(getEditorText(editorEl)).toBe(expectedTail);

    // Expand via click, move caret into the editable tail, then Hide clamps caret back into the note.
    await act(async () => {
      toggle.click();
    });
    await setEditorSelection(editorEl, expectedTail.length, expectedTail.length);
    expect(getEditorSelection(editorEl)).toEqual({
      start: expectedTail.length,
      end: expectedTail.length,
    });
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(getEditorSelection(editorEl)).toEqual({ start: 0, end: 0 });
  });

  it("produces deep-equal send requests and prepareOutgoingBody output whether collapsed or expanded for both HTML and plain-text forwards", async () => {
    const htmlSent: SendMessageRequest[] = [];
    const htmlOutgoing: Array<ReturnType<typeof prepareOutgoingBody>> = [];

    for (const expandBeforeSend of [false, true]) {
      const sendSpy = vi.fn(async (req: SendMessageRequest) => {
        htmlSent.push(req);
      });
      await act(async () => {
        root.render(
          <ReplyDraftCard
            accountId="acc-demo"
            threadId={HTML_ORIGINAL_MSG.thread_id}
            subject={HTML_ORIGINAL_MSG.subject}
            to={[{ email: "dana@example.com" }]}
            initialMode="forward"
            message={HTML_ORIGINAL_MSG}
            autoDraftOnReply={false}
            onSend={sendSpy}
          />,
        );
      });

      const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
      await editField(editorEl, "FYI Dana — please review section 2.");
      if (expandBeforeSend) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>("button.forwarded-original-toggle")!
            .click();
        });
      }
      htmlOutgoing.push(
        prepareOutgoingBody({
          editorHtml: getEditorHtml(editorEl),
          plainTextFallback: getEditorText(editorEl),
          quotedForward: {
            headerText:
              "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Weekly Engineering Digest",
            bodyHtml: HTML_ORIGINAL_MSG.body_html!,
          },
        }),
      );
      await clickSendButton(container);

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
    }

    expect(htmlSent).toHaveLength(2);
    expect(htmlSent[0]).toEqual(htmlSent[1]);
    expect(htmlOutgoing[0]).toEqual(htmlOutgoing[1]);
    expect(htmlSent[0].body_text).toContain("FYI Dana — please review section 2.");
    expect(htmlSent[0].body_text).toContain("---------- Forwarded message ----------");
    expect(htmlSent[0].body_html).toContain("<strong>Highlights</strong>");

    const plainSent: SendMessageRequest[] = [];
    const plainOutgoing: Array<ReturnType<typeof prepareOutgoingBody>> = [];

    for (const expandBeforeSend of [false, true]) {
      const sendSpy = vi.fn(async (req: SendMessageRequest) => {
        plainSent.push(req);
      });
      await act(async () => {
        root.render(
          <ReplyDraftCard
            accountId="acc-demo"
            threadId={PLAIN_ORIGINAL_MSG.thread_id}
            subject={PLAIN_ORIGINAL_MSG.subject}
            to={[{ email: "dana@example.com" }]}
            initialMode="forward"
            message={PLAIN_ORIGINAL_MSG}
            autoDraftOnReply={false}
            onSend={sendSpy}
          />,
        );
      });

      const editorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
      const handle = getEditorHandle(editorEl);
      await act(async () => {
        handle.focus(0);
        handle.insertPlainText("Sharing the checklist.");
      });
      if (expandBeforeSend) {
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>("button.forwarded-original-toggle")!
            .click();
        });
      }
      plainOutgoing.push(
        prepareOutgoingBody({
          editorHtml: getEditorHtml(editorEl),
          plainTextFallback: getEditorText(editorEl),
        }),
      );
      await clickSendButton(container);

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
    }

    expect(plainSent).toHaveLength(2);
    expect(plainSent[0]).toEqual(plainSent[1]);
    expect(plainOutgoing[0]).toEqual(plainOutgoing[1]);
    expect(plainSent[0].body_html).toBeNull();
    expect(plainSent[0].body_text).toBe(
      `Sharing the checklist.${formatForwardedBody(PLAIN_ORIGINAL_MSG)}`,
    );
  });

  it("keeps hidden plain-text tail and HTML quoted block intact during Backspace, Delete, and Cmd+A + typing while collapsed", async () => {
    // 1. Plain-text forward protection
    const plainRef = createRef<RichTextEditorHandle>();
    const tail = formatForwardedBody(PLAIN_ORIGINAL_MSG);
    const initialNote = "First note";

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={plainRef}
          ariaLabel="Reply draft body"
          initialText={`${initialNote}${tail}`}
        />,
      );
    });

    const plainEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    expect(
      container
        .querySelector<HTMLButtonElement>("button.forwarded-original-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // Backspace at the end of the note only deletes within the note, leaving the tail intact.
    await act(async () => {
      plainRef.current!.setSelectionRange(initialNote.length - 1, initialNote.length);
    });
    await dispatchKey(plainEl, { key: "Backspace" });
    expect(plainRef.current!.getPlainText()).toBe(`First not${tail}`);

    // Delete at the very end of the note is blocked and cannot merge with the hidden marker.
    await act(async () => {
      plainRef.current!.focus("end");
    });
    expect(plainRef.current!.getSelection()).toEqual({ start: 9, end: 9 });
    const delEvent = await dispatchKey(plainEl, { key: "Delete" });
    expect(delEvent.defaultPrevented).toBe(true);
    expect(plainRef.current!.getPlainText()).toBe(`First not${tail}`);

    // WebKit beforeinput deleteContentForward at end of note is also blocked.
    await act(async () => {
      const ev = new Event("beforeinput", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "inputType", { value: "deleteContentForward" });
      plainEl.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
    });
    expect(plainRef.current!.getPlainText()).toBe(`First not${tail}`);

    // Cmd+A selects ONLY the note, and typing replaces ONLY the note while keeping the tail byte-for-byte intact.
    const selectAllEvent = await dispatchKey(plainEl, { key: "a", metaKey: true });
    expect(selectAllEvent.defaultPrevented).toBe(true);
    expect(plainRef.current!.getSelection()).toEqual({ start: 0, end: 9 });
    await act(async () => {
      plainRef.current!.insertPlainText("Brand new note");
    });
    expect(plainRef.current!.getPlainText()).toBe(`Brand new note${tail}`);

    // 2. HTML forward protection
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });

    const htmlRef = createRef<RichTextEditorHandle>();
    const quotedForward = {
      headerText:
        "---------- Forwarded message ----------\nFrom: Sam Lee <sam@example.com>\nSubject: Weekly Engineering Digest",
      bodyHtml: HTML_ORIGINAL_MSG.body_html!,
    };

    await act(async () => {
      root.render(
        <RichTextEditor
          ref={htmlRef}
          ariaLabel="Reply draft body"
          initialText="Initial note"
          quotedForward={quotedForward}
        />,
      );
    });

    const htmlEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    await act(async () => {
      htmlRef.current!.setSelectionRange(11, 12);
    });
    await dispatchKey(htmlEl, { key: "Backspace" });
    expect(htmlRef.current!.getPlainText()).toBe("Initial not");
    expect(container.querySelector('[data-quoted-forward="true"]')).not.toBeNull();

    await dispatchKey(htmlEl, { key: "a", metaKey: true });
    expect(htmlRef.current!.getSelection()).toEqual({ start: 0, end: 11 });
    await act(async () => {
      htmlRef.current!.insertPlainText("Updated HTML note");
    });
    expect(htmlRef.current!.getPlainText()).toBe("Updated HTML note");
    expect(container.querySelector('[data-quoted-forward="true"]')).not.toBeNull();
    expect(
      container
        .querySelector<HTMLButtonElement>("button.forwarded-original-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("opens restored draft, Reply-to-Forward switch, and pop-out handoff collapsed with the original present", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());

    // 1. Switch from Reply -> Forward (HTML original): no row in Reply, opens collapsed in Forward.
    const sentFromSwitch: SendMessageRequest[] = [];
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-demo"
          threadId={HTML_ORIGINAL_MSG.thread_id}
          subject={HTML_ORIGINAL_MSG.subject}
          to={[{ name: "Sam Lee", email: "sam@example.com" }]}
          initialMode="reply"
          message={HTML_ORIGINAL_MSG}
          autoDraftOnReply={false}
          onSend={async (req) => {
            sentFromSwitch.push(req);
          }}
        />,
      );
    });
    expect(container.querySelector("button.forwarded-original-toggle")).toBeNull();

    const modeSelect = container.querySelector<HTMLSelectElement>("#reply-mode")!;
    await act(async () => {
      modeSelect.value = "forward";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const switchToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    expect(switchToggle).not.toBeNull();
    expect(switchToggle.getAttribute("aria-expanded")).toBe("false");

    // Expand, switch back to Reply, then Forward again -> starts collapsed again.
    await act(async () => {
      switchToggle.click();
    });
    expect(switchToggle.getAttribute("aria-expanded")).toBe("true");
    await act(async () => {
      modeSelect.value = "reply";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelector("button.forwarded-original-toggle")).toBeNull();
    await act(async () => {
      modeSelect.value = "forward";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(
      container
        .querySelector<HTMLButtonElement>("button.forwarded-original-toggle")
        ?.getAttribute("aria-expanded"),
    ).toBe("false");

    // 2. Restored local draft and pop-out handoff open collapsed with original intact.
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });

    const draftId = localDraftId(false, "acc-demo", "thr-collapse-handoff");
    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-demo"
          threadId={HTML_ORIGINAL_MSG.thread_id}
          subject={HTML_ORIGINAL_MSG.subject}
          to={[{ email: "dana@example.com" }]}
          initialMode="forward"
          message={HTML_ORIGINAL_MSG}
          autoDraftOnReply={false}
        />,
      );
    });
    await waitFor(() => container.querySelector(".ai-draft-editor") !== null);

    // Expand in first mount and edit the note (collapse state must NOT be persisted).
    const firstToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    await act(async () => {
      firstToggle.click();
    });
    expect(firstToggle.getAttribute("aria-expanded")).toBe("true");
    await editField(
      container.querySelector<HTMLElement>(".ai-draft-editor")!,
      "Saved note before reopen",
    );

    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });

    // Reopen restored draft -> must start collapsed with original present.
    let handoffRecord: unknown;
    const restoredSent: SendMessageRequest[] = [];
    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-demo"
          threadId={HTML_ORIGINAL_MSG.thread_id}
          subject={HTML_ORIGINAL_MSG.subject}
          to={[{ email: "dana@example.com" }]}
          message={HTML_ORIGINAL_MSG}
          autoDraftOnReply={false}
          onPopout={async (key) => {
            handoffRecord = await acquireDraft(key, "popout-reply");
          }}
          onSend={async (req) => {
            restoredSent.push(req);
          }}
        />,
      );
    });
    await waitFor(() => container.querySelector("button.forwarded-original-toggle") !== null);

    const restoredToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    expect(restoredToggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector<HTMLElement>(".quoted-forward-content")?.hidden).toBe(true);
    expect(getEditorText(container.querySelector<HTMLElement>(".ai-draft-editor")!)).toBe(
      "Saved note before reopen",
    );

    // Pop-out handoff carries quotedForwardHeader + quotedForwardHtml.
    const popoutBtn = container.querySelector<HTMLButtonElement>("button.btn-popout")!;
    await act(async () => {
      popoutBtn.click();
    });
    await waitFor(() => handoffRecord !== undefined);
    expect(handoffRecord).toMatchObject({
      acquired: true,
      value: {
        mode: "forward",
        body: "Saved note before reopen",
        quotedForwardHeader: expect.stringContaining(
          "---------- Forwarded message ----------",
        ),
        quotedForwardHtml: expect.stringContaining("<strong>Highlights</strong>"),
      },
    });

    // Mount a fresh pop-out ReplyDraftCard from the handed-off draft -> starts collapsed and sends full original.
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    const handedOffValue = (
      handoffRecord as {
        value: {
          body: string;
          quotedForwardHeader: string;
          quotedForwardHtml: string;
          to: string;
          cc: string;
          bcc: string;
          mode: "forward";
        };
      }
    ).value;
    await act(async () => {
      root.render(
        <ReplyDraftCard
          accountId="acc-demo"
          threadId={HTML_ORIGINAL_MSG.thread_id}
          subject={HTML_ORIGINAL_MSG.subject}
          to={[]}
          initialDraft={handedOffValue}
          message={HTML_ORIGINAL_MSG}
          autoDraftOnReply={false}
          onSend={async (req) => {
            restoredSent.push(req);
          }}
        />,
      );
    });
    const popoutToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    expect(popoutToggle.getAttribute("aria-expanded")).toBe("false");
    await clickSendButton(container);
    expect(restoredSent).toHaveLength(1);
    expect(restoredSent[0].body_text).toContain("Saved note before reopen");
    expect(restoredSent[0].body_text).toContain(
      "---------- Forwarded message ----------",
    );
    expect(restoredSent[0].body_html).toContain("<strong>Highlights</strong>");

    // 3. Plain-text Reply -> Forward switch and restored draft also open collapsed with full original.
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    const plainDraftId = localDraftId(false, "acc-demo", "thr-plain-collapse-handoff");
    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={plainDraftId}
          accountId="acc-demo"
          threadId={PLAIN_ORIGINAL_MSG.thread_id}
          subject={PLAIN_ORIGINAL_MSG.subject}
          to={[{ name: "Jordan Patel", email: "jordan@example.com" }]}
          initialMode="reply"
          message={PLAIN_ORIGINAL_MSG}
          autoDraftOnReply={false}
        />,
      );
    });
    await waitFor(() => container.querySelector("#reply-mode") !== null);
    expect(container.querySelector("button.forwarded-original-toggle")).toBeNull();

    const plainModeSelect = container.querySelector<HTMLSelectElement>("#reply-mode")!;
    await act(async () => {
      plainModeSelect.value = "forward";
      plainModeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const plainSwitchToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    expect(plainSwitchToggle).not.toBeNull();
    expect(plainSwitchToggle.getAttribute("aria-expanded")).toBe("false");

    // Expand plain-text forward and verify tail is editable when expanded.
    await act(async () => {
      plainSwitchToggle.click();
    });
    expect(plainSwitchToggle.getAttribute("aria-expanded")).toBe("true");
    const plainEditorEl = container.querySelector<HTMLElement>(".ai-draft-editor")!;
    const plainHandle = getEditorHandle(plainEditorEl);
    await act(async () => {
      plainHandle.focus(0);
      plainHandle.insertPlainText("Plain note saved");
    });

    // Unmount and restore -> opens collapsed again with full plain-text original intact.
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    const plainRestoredSent: SendMessageRequest[] = [];
    await act(async () => {
      root.render(
        <ReplyDraftCard
          draftId={plainDraftId}
          accountId="acc-demo"
          threadId={PLAIN_ORIGINAL_MSG.thread_id}
          subject={PLAIN_ORIGINAL_MSG.subject}
          to={[{ email: "dana@example.com" }]}
          message={PLAIN_ORIGINAL_MSG}
          autoDraftOnReply={false}
          onSend={async (req) => {
            plainRestoredSent.push(req);
            return {
              provider_message_id: "pm-sent-plain-1",
              provider_thread_id: "pt-sent-plain-1",
              sent_at: "2026-12-15T12:00:00Z",
            };
          }}
        />,
      );
    });
    await waitFor(() => container.querySelector("button.forwarded-original-toggle") !== null);
    const plainRestoredToggle = container.querySelector<HTMLButtonElement>(
      "button.forwarded-original-toggle",
    )!;
    expect(plainRestoredToggle.getAttribute("aria-expanded")).toBe("false");

    // Set a To recipient (forward mode clears To on switch), commit chip, and send -> full plain-text original preserved.
    const toInput = container.querySelector<HTMLInputElement>("#reply-To")!;
    await editField(toInput, "dana@example.com");
    await dispatchKey(toInput, { key: "Enter" });
    await clickSendButton(container);
    await waitFor(() => plainRestoredSent.length === 1);
    expect(plainRestoredSent[0].body_html).toBeNull();
    expect(plainRestoredSent[0].body_text).toBe(
      `Plain note saved${formatForwardedBody(PLAIN_ORIGINAL_MSG)}`,
    );
  });

  it("renders no collapse row in Reply and Reply All modes", async () => {
    for (const mode of ["reply", "replyAll"] as const) {
      await act(async () => {
        root.render(
          <ReplyDraftCard
            accountId="acc-demo"
            threadId={HTML_ORIGINAL_MSG.thread_id}
            subject={HTML_ORIGINAL_MSG.subject}
            to={[{ name: "Sam Lee", email: "sam@example.com" }]}
            initialMode={mode}
            message={HTML_ORIGINAL_MSG}
            autoDraftOnReply={false}
          />,
        );
      });
      expect(container.querySelector("button.forwarded-original-toggle")).toBeNull();
      expect(container.querySelector(".quoted-forward-block")).toBeNull();
      expect(container.querySelector(".plain-forward-block")).toBeNull();

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
    }
  });

  it("preserves collapsed quotedForward block and HTML content across Outbox send-delay queue -> Undo / Edit restore", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());

    for (const note of ["", "FYI Dana — please review section 2."]) {
      const draftId = localDraftId(false, "acc-demo", `thr-outbox-fwd-${note ? "note" : "empty"}`);
      const queuedReqs: QueuedSendRequest[] = [];
      const onQueued = vi.fn();
      const onQueueSend = vi.fn(async (req: QueuedSendRequest): Promise<QueueSendResult> => {
        queuedReqs.push(req);
        return {
          id: "q-fwd-html-1",
          idempotency_key: req.idempotency_key ?? "k-fwd-1",
          status: "queued",
          delay_seconds: 10,
          send_at: "2026-12-15T12:00:10Z",
          send_result: null,
        };
      });

      await act(async () => {
        root.render(
          <ReplyDraftCard
            draftId={draftId}
            accountId="acc-demo"
            threadId={HTML_ORIGINAL_MSG.thread_id}
            subject={HTML_ORIGINAL_MSG.subject}
            to={[{ email: "dana@example.com" }]}
            initialMode="forward"
            message={HTML_ORIGINAL_MSG}
            sendDelaySeconds={10}
            onQueueSend={onQueueSend}
            onQueued={onQueued}
            autoDraftOnReply={false}
          />,
        );
      });
      await waitFor(() => container.querySelector(".ai-draft-editor") !== null);

      if (note) {
        await editField(container.querySelector<HTMLElement>(".ai-draft-editor")!, note);
      }
      await clickSendButton(container);
      await waitFor(() => onQueued.mock.calls.length === 1);

      expect(queuedReqs).toHaveLength(1);
      const firstQueued = queuedReqs[0];
      expect(firstQueued.kind).toBe("forward");
      expect(firstQueued.body_html).toContain("<strong>Highlights</strong>");

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });

      const undone: UndoQueuedSendResult = {
        id: "q-fwd-html-1",
        account_id: "acc-demo",
        draft_id: draftId,
        kind: "forward",
        request: {
          account_id: firstQueued.account_id,
          to: firstQueued.to,
          cc: firstQueued.cc,
          bcc: firstQueued.bcc,
          subject: firstQueued.subject,
          body_text: firstQueued.body_text,
          body_html: firstQueued.body_html ?? null,
          in_reply_to_message_id: firstQueued.in_reply_to_message_id ?? null,
          thread_id: firstQueued.thread_id ?? null,
          user_confirmed_send: true,
        },
      };
      const restored = await restoreQueuedSendToLocalDraft(undone, {
        previousIdempotencyKey: firstQueued.idempotency_key,
      });

      // 1. Outbox Edit path: mounts ReplyDraftCard with initialDraft={restored.replyDraft}
      await act(async () => {
        root.render(
          <ReplyDraftCard
            draftId={restored.draftId}
            accountId="acc-demo"
            threadId={HTML_ORIGINAL_MSG.thread_id}
            subject={HTML_ORIGINAL_MSG.subject}
            to={[]}
            initialMode={restored.mode}
            initialDraft={restored.replyDraft}
            message={HTML_ORIGINAL_MSG}
            autoDraftOnReply={false}
          />,
        );
      });
      await waitFor(() => container.querySelector(".ai-draft-editor") !== null);

      const editQuoted = container.querySelector<HTMLElement>('[data-quoted-forward="true"]');
      const editToggle = container.querySelector<HTMLButtonElement>("button.forwarded-original-toggle");
      const editContent = container.querySelector<HTMLElement>(".quoted-forward-content");
      const editEditor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
      expect(editQuoted).not.toBeNull();
      expect(editToggle).not.toBeNull();
      expect(editToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(editToggle?.textContent).toContain("Forwarded message · Sam Lee · Weekly Engineering Digest");
      expect(editContent?.hidden).toBe(true);
      expect(editContent?.innerHTML).toContain("<strong>Highlights</strong>");
      expect(getEditorText(editEditor)).toBe(note);
      expect(getEditorHtml(editEditor)).not.toContain("---------- Forwarded message ----------");

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });

      // 2. Outbox Undo -> Resume reply path: mounts ReplyDraftCard from localDraftStore without initialDraft
      const resentReqs: QueuedSendRequest[] = [];
      const onRequeued = vi.fn();
      await act(async () => {
        root.render(
          <ReplyDraftCard
            draftId={restored.draftId}
            accountId="acc-demo"
            threadId={HTML_ORIGINAL_MSG.thread_id}
            subject={HTML_ORIGINAL_MSG.subject}
            to={[{ name: "Sam Lee", email: "sam@example.com" }]}
            initialMode="reply"
            message={HTML_ORIGINAL_MSG}
            sendDelaySeconds={10}
            onQueueSend={async (req) => {
              resentReqs.push(req);
              return {
                id: "q-fwd-html-2",
                idempotency_key: req.idempotency_key ?? "k-fwd-2",
                status: "queued",
                delay_seconds: 10,
                send_at: "2026-12-15T12:00:20Z",
                send_result: null,
              };
            }}
            onQueued={onRequeued}
            autoDraftOnReply={false}
          />,
        );
      });
      await waitFor(() => container.querySelector(".ai-draft-editor") !== null);

      const undoQuoted = container.querySelector<HTMLElement>('[data-quoted-forward="true"]');
      const undoToggle = container.querySelector<HTMLButtonElement>("button.forwarded-original-toggle");
      const undoContent = container.querySelector<HTMLElement>(".quoted-forward-content");
      const undoEditor = container.querySelector<HTMLElement>(".ai-draft-editor")!;
      expect(undoQuoted).not.toBeNull();
      expect(undoToggle?.getAttribute("aria-expanded")).toBe("false");
      expect(undoContent?.hidden).toBe(true);
      expect(undoContent?.innerHTML).toContain("<strong>Highlights</strong>");
      expect(getEditorText(undoEditor)).toBe(note);

      // Re-sending after Undo/Edit produces identical body_text and body_html (no flattening or double-wrapping)
      await clickSendButton(container);
      await waitFor(() => onRequeued.mock.calls.length === 1);
      expect(resentReqs).toHaveLength(1);
      expect(resentReqs[0].body_text).toBe(firstQueued.body_text);
      expect(resentReqs[0].body_html).toBe(firstQueued.body_html);

      await act(async () => {
        root.unmount();
        root = createRoot(container);
      });
    }
  });
});
