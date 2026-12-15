// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { ComposeModal } from "../ComposeModal";
import { localDraftId, readLocalDraft, acquireDraft } from "../localDraftStore";
import {
  BoundedGhostCache,
  CONTINUATION_DEBOUNCE_MS,
  CONTINUATION_RATE_CAP_MAX,
  CONTINUATION_RATE_CAP_WINDOW_MS,
  CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS,
  SlidingWindowRateLimiter,
  getContinuationDebounceMs,
  isCaretAtEndOfNote,
  matchGhostPrefix,
  sliceTypedPrefix,
  splitForwardBody,
} from "../ghostAutocomplete";
import { formatForwardedBody } from "../helpers";
import {
  browserFallbackCancelDraftRequest,
  browserFallbackGenerateDraft,
} from "../../../demoFallback";
import type {
  Account,
  DraftRequest,
  DraftResponse,
  Message,
  PrivacyBadge,
  SendMessageRequest,
} from "../../../contracts/types";

const LOCAL_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

const CLOUD_BADGE: PrivacyBadge = {
  scope: "external_host",
  host: "api.openai.com",
  label: "Sends email text to api.openai.com",
  leaves_device: true,
  is_cloud: true,
};

const DEMO_ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-14T10:00:00Z",
    updated_at: "2026-12-14T10:00:00Z",
  },
];

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "msg-1",
    thread_id: "thr-1",
    account_id: "acc-work",
    provider_message_id: "pm-1",
    from_addr: { name: "Sam Lee", email: "sam@example.com" },
    to_addrs: [{ name: "Alex Example", email: "alex@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Q4 Launch Plan",
    snippet: "Can we review tomorrow?",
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

function makeResponse(
  bodyText: string,
  requestId = "req-ghost",
  leavesDevice = false,
): DraftResponse {
  return {
    request_id: requestId,
    provider_id: leavesDevice ? "openai" : "local",
    model: leavesDevice ? "gpt-4o-mini" : "qwen2.5:7b",
    body_text: bodyText,
    latency_ms: 15,
    leaves_device: leavesDevice,
  };
}

async function flushMicrotasks(count = 4) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function typeInto(
  element: HTMLInputElement | HTMLTextAreaElement,
  value: string,
  caretPos?: number,
) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(element),
    "value",
  )!.set!;
  await act(async () => {
    element.focus();
    setter.call(element, value);
    const pos = caretPos ?? value.length;
    element.setSelectionRange(pos, pos);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("ghostAutocomplete pure helpers", () => {
  it("splits forward bodies cleanly above the forwarded separator", () => {
    const msg = makeMessage();
    const defaultFwd = formatForwardedBody(msg);

    expect(splitForwardBody("Hello", defaultFwd, "reply")).toEqual({
      note: "Hello",
      tail: "",
    });
    expect(splitForwardBody(defaultFwd, defaultFwd, "forward")).toEqual({
      note: "",
      tail: defaultFwd,
    });
    expect(
      splitForwardBody(`Hi Dana,${defaultFwd}`, defaultFwd, "forward"),
    ).toEqual({
      note: "Hi Dana,",
      tail: defaultFwd,
    });
    // Fallback marker match when forwarded content was edited
    const editedFwd = `Note here\n\n---------- Forwarded message ----------\nEdited body`;
    expect(splitForwardBody(editedFwd, defaultFwd, "forward")).toEqual({
      note: "Note here",
      tail: "\n\n---------- Forwarded message ----------\nEdited body",
    });
  });

  it("checks caret-at-end and word-boundary debounce durations", () => {
    expect(
      isCaretAtEndOfNote({
        isFocused: true,
        selectionStart: 5,
        selectionEnd: 5,
        noteLength: 5,
      }),
    ).toBe(true);
    expect(
      isCaretAtEndOfNote({
        isFocused: false,
        selectionStart: 5,
        selectionEnd: 5,
        noteLength: 5,
      }),
    ).toBe(false);
    expect(
      isCaretAtEndOfNote({
        isFocused: true,
        selectionStart: 3,
        selectionEnd: 5,
        noteLength: 5,
      }),
    ).toBe(false);
    expect(
      isCaretAtEndOfNote({
        isFocused: true,
        selectionStart: 2,
        selectionEnd: 2,
        noteLength: 5,
      }),
    ).toBe(false);

    expect(getContinuationDebounceMs("Thanks ")).toBe(
      CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS,
    );
    expect(getContinuationDebounceMs("Sounds great.")).toBe(
      CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS,
    );
    expect(getContinuationDebounceMs("Hi Sam,")).toBe(
      CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS,
    );
    expect(getContinuationDebounceMs("Thank")).toBe(CONTINUATION_DEBOUNCE_MS);
    expect(getContinuationDebounceMs("")).toBe(CONTINUATION_DEBOUNCE_MS);
  });

  it("matches typed ghost prefixes incrementally and detects mismatches", () => {
    expect(matchGhostPrefix("Thanks", "Thanks ", " for sending this.")).toEqual({
      matched: true,
      remainingGhost: "for sending this.",
    });
    expect(
      matchGhostPrefix("Thanks ", "Thanks for", "for sending this."),
    ).toEqual({
      matched: true,
      remainingGhost: " sending this.",
    });
    expect(matchGhostPrefix("Hi", "Hi!", "!")).toEqual({
      matched: true,
      remainingGhost: null,
    });
    expect(matchGhostPrefix("Thanks ", "Thanks x", "for sending")).toEqual({
      matched: false,
      remainingGhost: null,
    });
    expect(matchGhostPrefix("Thanks ", "Thanks", "for sending")).toEqual({
      matched: false,
      remainingGhost: null,
    });
  });

  it("slices typed prefix safely by Unicode code points while preserving trailing whitespace", () => {
    const emojiTail = "a".repeat(998) + "🚀 ";
    const longInput = "prefix-dropped-" + emojiTail;
    expect(sliceTypedPrefix(longInput, 1000)).toBe(emojiTail);
  });

  it("bounds cache size with LRU eviction and enforces sliding-window rate cap", () => {
    const cache = new BoundedGhostCache(3);
    cache.set("k1", "v1");
    cache.set("k2", "v2");
    cache.set("k3", "v3");
    expect(cache.get("k1")).toBe("v1"); // refresh k1
    cache.set("k4", "v4"); // evicts k2
    expect(cache.size).toBe(3);
    expect(cache.get("k2")).toBeUndefined();
    expect(cache.get("k1")).toBe("v1");

    const limiter = new SlidingWindowRateLimiter(
      CONTINUATION_RATE_CAP_MAX,
      CONTINUATION_RATE_CAP_WINDOW_MS,
    );
    for (let i = 0; i < 12; i++) {
      expect(limiter.canConsume(1000 + i * 100)).toBe(true);
      limiter.record(1000 + i * 100);
    }
    expect(limiter.canConsume(5000)).toBe(false);
    // After 60s from first timestamp (1000 + 60000 = 61000), slot opens
    expect(limiter.canConsume(61000)).toBe(true);
  });

  it("supports continuation responses and cancel no-op in browser demo fallback", async () => {
    const spaceRes = await browserFallbackGenerateDraft({
      request_id: "demo-1",
      account_id: "acc-demo",
      prompt: "",
      suggestion_kind: "continuation_ghost",
      typed_prefix: "Thanks for ",
    });
    expect(spaceRes.body_text.startsWith(" ")).toBe(false);

    const noSpaceRes = await browserFallbackGenerateDraft({
      request_id: "demo-2",
      account_id: "acc-demo",
      prompt: "",
      suggestion_kind: "continuation_ghost",
      typed_prefix: "Sounds good",
    });
    expect(noSpaceRes.body_text.startsWith(" ")).toBe(true);

    await expect(
      browserFallbackCancelDraftRequest("demo-1"),
    ).resolves.toBeUndefined();
  });
});

describe("Smart Compose inline ghost autocomplete (HEA-65)", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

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

  it("provides inline continuations with 400ms mid-word and 200ms word-boundary debounce, inline mirror, and Tab-only accept (no Cmd+Right/ArrowRight)", async () => {
    vi.useFakeTimers();
    const calls: DraftRequest[] = [];
    const generate = vi.fn(async (req: DraftRequest) => {
      calls.push(req);
      if (req.suggestion_kind === "initial_ghost") {
        return makeResponse("Initial reply suggestion.", req.request_id);
      }
      if (req.typed_prefix === "Sounds") {
        return makeResponse(" good to me.", req.request_id);
      }
      if (req.typed_prefix === "Thanks ") {
        return makeResponse("for sending this over!", req.request_id);
      }
      return makeResponse(" — happy to help.", req.request_id);
    });

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          accountEmail="alex@example.com"
          threadId="thr-inline-1"
          subject="Checklist"
          to={[{ email: "sam@example.com" }]}
          threadContext="Can we finalize today?"
          privacyBadge={CLOUD_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    expect(calls).toHaveLength(1);
    expect(calls[0].suggestion_kind).toBe("initial_ghost");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Initial reply suggestion.",
    );

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;

    // Type mid-word ("Sounds"): mismatch clears initial ghost, waits full 400ms
    await typeInto(editor, "Sounds");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(399);
    });
    expect(calls).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      suggestion_kind: "continuation_ghost",
      typed_prefix: "Sounds",
      prompt: "",
      reply_mode: "reply",
    });
    expect(container.querySelector(".ghost-mirror-prefix")?.textContent).toBe(
      "Sounds",
    );
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " good to me.",
    );

    // Cmd+ArrowRight and ArrowRight MUST NOT accept ghost text (Tab ONLY)
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
          cancelable: true,
        }),
      );
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(editor.value).toBe("Sounds");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " good to me.",
    );

    // Tab accepts the full inline continuation and places caret at end
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(editor.value).toBe("Sounds good to me.");
    expect(editor.selectionStart).toBe("Sounds good to me.".length);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Word boundary ("Thanks ") fires after 200ms (not 400ms)
    await typeInto(editor, "Thanks ");
    await act(async () => {
      vi.advanceTimersByTime(199);
    });
    expect(calls).toHaveLength(2);
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(3);
    expect(calls[2].typed_prefix).toBe("Thanks ");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "for sending this over!",
    );
  });

  it("preserves remaining ghost via prefix matching with 0 requests, and clears/re-requests on mismatch", async () => {
    vi.useFakeTimers();
    const cancelSpy = vi.fn(async () => undefined);
    const generate = vi.fn(async (req: DraftRequest) => {
      if (req.suggestion_kind === "initial_ghost") {
        return makeResponse("Sounds great, see you then!", req.request_id);
      }
      return makeResponse("tomorrow afternoon.", req.request_id);
    });

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-prefix"
          subject="Sync"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onCancelDraftRequest={cancelSpy}
        />,
      ),
    );
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Sounds great, see you then!",
    );

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;

    // Printable keydown must NOT wipe ghost before onChange!
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", { key: "S", bubbles: true }),
      );
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Sounds great, see you then!",
    );

    // Typing matching prefix updates remaining ghost with ZERO extra requests
    await typeInto(editor, "S");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "ounds great, see you then!",
    );
    await typeInto(editor, "Sounds ");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "great, see you then!",
    );
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(generate).toHaveBeenCalledTimes(1);

    // Typing a mismatching character clears ghost and schedules a fresh continuation
    await typeInto(editor, "Sounds x");
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1][0].typed_prefix).toBe("Sounds x");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "tomorrow afternoon.",
    );
  });

  it("suppresses continuations when caret moves to middle and cancels in-flight request on supersede or blur", async () => {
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
    const cancelSpy = vi.fn(async (_id: string) => undefined);

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-caret"
          subject="Caret test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onCancelDraftRequest={cancelSpy}
        />,
      ),
    );
    expect(pending).toHaveLength(1);
    const initialReqId = pending[0].req.request_id;

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;

    // Typing supersedes in-flight initial request and cancels it on backend
    await typeInto(editor, "Hello ");
    expect(cancelSpy).toHaveBeenCalledWith(initialReqId);

    // Wait 200ms -> continuation #1 fires
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(pending).toHaveLength(2);
    const cont1Id = pending[1].req.request_id;

    // Resolve continuation #1
    await act(async () => {
      pending[1].resolve(makeResponse("world!", cont1Id));
    });
    await flushMicrotasks();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "world!",
    );

    // Move caret to middle (pos 2) via ArrowLeft -> hides ghost immediately
    await act(async () => {
      editor.setSelectionRange(2, 2);
      editor.dispatchEvent(
        new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }),
      );
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Typing in the middle (pos 3 of 7) must NOT trigger a continuation
    await typeInto(editor, "HeXllo ", 3);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(pending).toHaveLength(2);

    // Type at end -> fires continuation #2 -> blur cancels it on backend & stale response never renders
    await typeInto(editor, "HeXllo there ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(pending).toHaveLength(3);
    const cont2Id = pending[2].req.request_id;

    await act(async () => {
      editor.blur();
    });
    expect(cancelSpy).toHaveBeenCalledWith(cont2Id);

    // Stale response arrives late -> must NOT render
    await act(async () => {
      pending[2].resolve(makeResponse("STALE CONTINUATION", cont2Id));
    });
    await flushMicrotasks();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("places Forward caret at position 0 and restricts continuations to the note above the forwarded separator", async () => {
    vi.useFakeTimers();
    const msg = makeMessage();
    const defaultFwd = formatForwardedBody(msg);
    const calls: DraftRequest[] = [];
    const generate = vi.fn(async (req: DraftRequest) => {
      calls.push(req);
      if (req.suggestion_kind === "initial_ghost") {
        return makeResponse("Sharing below.", req.request_id);
      }
      return makeResponse("Dana, please take a look.", req.request_id);
    });

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-fwd-inline"
          subject="Q4 Launch Plan"
          to={[]}
          initialMode="forward"
          message={msg}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    // Caret starts at 0 (above forwarded separator), NOT at the bottom of the forwarded email
    expect(editor.selectionStart).toBe(0);
    expect(editor.selectionEnd).toBe(0);
    expect(
      container.querySelector(".ghost-editor-text.is-inline-block")?.textContent,
    ).toBe("Sharing below.");

    // User types "Hi " at position 0 above forwarded block
    await typeInto(editor, `Hi ${defaultFwd}`, 3);
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({
      reply_mode: "forward",
      suggestion_kind: "continuation_ghost",
      typed_prefix: "Hi ",
    });
    expect(container.querySelector(".ghost-mirror-prefix")?.textContent).toBe(
      "Hi ",
    );
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Dana, please take a look.",
    );

    // Tab accepts continuation into note above forwarded separator and places caret at end of note
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const expectedNote = "Hi Dana, please take a look.";
    expect(editor.value).toBe(`${expectedNote}${defaultFwd}`);
    expect(editor.selectionStart).toBe(expectedNote.length);
  });

  it("supports ComposeModal inline continuations with no initial ghost, privacy badge visible, Tab accept, and 2-step Esc", async () => {
    vi.useFakeTimers();
    const calls: DraftRequest[] = [];
    const generate = vi.fn(async (req: DraftRequest) => {
      calls.push(req);
      if (req.typed_prefix === "") {
        return makeResponse(
          "Hi team, sharing a quick Q4 update below.",
          req.request_id,
          true,
        );
      }
      return makeResponse("the timeline looks solid.", req.request_id, true);
    });
    const cancelSpy = vi.fn(async () => undefined);
    const onClose = vi.fn();

    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={DEMO_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={CLOUD_BADGE}
          onGenerateDraft={generate}
          onCancelDraftRequest={cancelSpy}
          onClose={onClose}
        />,
      ),
    );
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });

    // NO initial suggestion on open in ComposeModal
    expect(calls).toHaveLength(0);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    // PrivacyBadgePill is visible in ComposeModal
    expect(
      container.querySelector('[data-privacy-scope="external_host"]'),
    ).not.toBeNull();

    // Edit subject, then focus empty body -> triggers continuation with reply_mode: "compose"
    const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
    const bodyEditor = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await typeInto(subjectInput, "Q4 Launch Update");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // Still 0 requests while body is unfocused
    expect(calls).toHaveLength(0);

    await act(async () => {
      bodyEditor.focus();
      bodyEditor.setSelectionRange(0, 0);
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await flushMicrotasks();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      reply_mode: "compose",
      thread_id: null,
      thread_context: null,
      subject: "Q4 Launch Update",
      suggestion_kind: "continuation_ghost",
      typed_prefix: "",
    });
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Hi team, sharing a quick Q4 update below.",
    );

    // First Esc dismisses ghost while keeping ComposeModal open
    await act(async () => {
      bodyEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Type body text -> word boundary 200ms -> continuation -> Tab accept
    await typeInto(bodyEditor, "Quick check: ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(calls).toHaveLength(2);
    expect(calls[1].typed_prefix).toBe("Quick check: ");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "the timeline looks solid.",
    );

    await act(async () => {
      bodyEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(bodyEditor.value).toBe("Quick check: the timeline looks solid.");

    // Second Esc (with no ghost visible) closes ComposeModal
    await act(async () => {
      bodyEditor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays completely silent when draftingEnabled={false}, autoDraftOnReply={false}, or provider rejects/times out", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async () => {
      throw new Error("Provider timed out");
    });

    // 1. Off profile (draftingEnabled={false}) makes zero calls (initial + continuation)
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-off"
          subject="Off test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          draftingEnabled={false}
          onGenerateDraft={generate}
        />,
      ),
    );
    const editorOff = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await typeInto(editorOff, "Hello ");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ai-draft-error")).toBeNull();

    // 2. autoDraftOnReply={false} suppresses BOTH initial ghost and typed continuations in ReplyDraftCard
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-toggle-off"
          subject="Toggle off reply"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={CLOUD_BADGE}
          autoDraftOnReply={false}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    expect(generate).not.toHaveBeenCalled();
    const editorToggleOff = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await typeInto(editorToggleOff, "Sounds good ");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await typeInto(editorToggleOff, "Sounds good tomorrow");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-editor-loading")).toBeNull();

    // 3. autoDraftOnReply={false} suppresses continuations in ComposeModal (both subject+focus and body typing)
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={DEMO_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={CLOUD_BADGE}
          autoDraftOnReply={false}
          onGenerateDraft={generate}
        />,
      ),
    );
    const subjectOff = container.querySelector<HTMLInputElement>("#compose-subject")!;
    const composeBodyOff = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await typeInto(subjectOff, "Status update");
    await act(async () => {
      composeBodyOff.focus();
      composeBodyOff.setSelectionRange(0, 0);
      vi.advanceTimersByTime(600);
    });
    await typeInto(composeBodyOff, "Hi team, ");
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // 4. Provider error/timeout is strictly silent (no error UI, no modal) for initial & continuation
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-err"
          subject="Error test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ghost-editor-loading")).toBeNull();
    expect(container.querySelector(".ai-draft-error")).toBeNull();

    const editorErr = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await typeInto(editorErr, "Checking ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
    expect(container.querySelector(".ai-draft-error")).toBeNull();
  });

  it("reuses per-editor cache with 0 repeat requests and enforces 12/min continuation rate cap (initial & cache hits exempt)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost"
          ? "Initial."
          : `cont-${req.typed_prefix}`,
        req.request_id,
      ),
    );

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-rate"
          subject="Rate test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    // Call #1 is initial_ghost (exempt from 12/min continuation cap!)
    expect(generate).toHaveBeenCalledTimes(1);

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;

    // Trigger 12 distinct continuations within 60s
    for (let i = 1; i <= 12; i++) {
      await typeInto(editor, `msg${i} `);
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      await flushMicrotasks();
    }
    // 1 initial + 12 continuations = 13 total calls
    expect(generate).toHaveBeenCalledTimes(13);

    // 13th distinct continuation within 60s MUST be silently rate-capped!
    await typeInto(editor, "msg13 ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(13);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Cache hit for an already-seen prefix ("msg1 ") works EVEN while rate-capped with 0 new requests!
    await typeInto(editor, "msg1 ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(13);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "cont-msg1 ",
    );

    // After 60s window expires, continuation #14 is allowed again
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await typeInto(editor, "msg14 ");
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(14);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "cont-msg14 ",
    );
  });

  it("never persists unaccepted ghost text to localDraftStore or sends it in sendMessage, and cancels on lease loss", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "acc-work", "thr-persist");
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost"
          ? "UNACCEPTED INITIAL"
          : " UNACCEPTED CONTINUATION",
        req.request_id,
      ),
    );
    const sendSpy = vi.fn(async (_req: SendMessageRequest) => ({
      provider_message_id: "pm-sent",
      provider_thread_id: "thr-persist",
      sent_at: "2026-12-15T12:00:00Z",
    }));

    await act(async () =>
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-work"
          threadId="thr-persist"
          subject="Persist check"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onSend={sendSpy}
        />,
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    // Type "Hello" and wait for inline continuation ghost to appear
    await typeInto(editor, "Hello");
    await act(async () => {
      await new Promise((r) => setTimeout(r, 460));
    });

    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      " UNACCEPTED CONTINUATION",
    );

    // localDraftStore must contain ONLY "Hello", NEVER the unaccepted ghost text
    const stored = await readLocalDraft<{ body: string }>(draftId);
    expect(stored?.body).toBe("Hello");

    // Clicking Send while ghost is visible sends ONLY "Hello", NEVER the ghost text
    const sendBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Send"),
    )!;
    await act(async () => {
      sendBtn.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0]).toMatchObject({
      body_text: "Hello",
      user_confirmed_send: true,
    });
  });

  it("blocks ghost generation when another window owns the draft lease", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const draftId = localDraftId(false, "acc-work", "thr-lease");
    await acquireDraft(draftId, "other-window-owner");

    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse("Should never generate", req.request_id),
    );

    await act(async () =>
      root.render(
        <ReplyDraftCard
          draftId={draftId}
          accountId="acc-work"
          threadId="thr-lease"
          subject="Lease check"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });

    expect(generate).not.toHaveBeenCalled();
    expect(container.querySelector(".ghost-editor-text")).toBeNull();
  });

  it("syncs inline mirror overlay scroll offsets with textarea scrolling", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost" ? "Initial." : " continued.",
        req.request_id,
      ),
    );

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-scroll"
          subject="Scroll test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await typeInto(editor, "Line 1\nLine 2\nLine 3");
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await flushMicrotasks();

    const mirror = container.querySelector<HTMLDivElement>(".ghost-editor-mirror")!;
    expect(mirror).not.toBeNull();

    await act(async () => {
      editor.scrollTop = 48;
      editor.scrollLeft = 12;
      editor.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(mirror.scrollTop).toBe(48);
    expect(mirror.scrollLeft).toBe(12);
  });

  it("handles IME composition safely without intercepting Tab/Escape or scheduling preedit continuations", async () => {
    vi.useFakeTimers();
    const onCollapse = vi.fn();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost"
          ? "Initial suggestion"
          : "，明天见。",
        req.request_id,
      ),
    );

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-ime"
          subject="IME test"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onCollapse={onCollapse}
        />,
      ),
    );
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Initial suggestion",
    );

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    editor.focus();

    // Tab with isComposing=true on keydown must NOT accept ghost
    const composingTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    await act(async () => {
      editor.dispatchEvent(composingTab);
    });
    expect(composingTab.defaultPrevented).toBe(false);
    expect(editor.value).toBe("");

    // Start IME composition -> clears ghost, ignores preedit onChange, ignores Escape during composition
    await act(async () => {
      editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    });
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    await typeInto(editor, "ni");
    const composingEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    await act(async () => {
      editor.dispatchEvent(composingEsc);
    });
    expect(composingEsc.defaultPrevented).toBe(false);
    expect(onCollapse).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    // Zero continuation requests during composition
    expect(generate).toHaveBeenCalledTimes(1);

    // Commit IME text via compositionend -> resumes continuation after debounce
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(editor),
      "value",
    )!.set!;
    await act(async () => {
      setter.call(editor, "你好");
      editor.setSelectionRange(2, 2);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      editor.dispatchEvent(
        new CompositionEvent("compositionend", { bubbles: true, data: "你好" }),
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1][0].typed_prefix).toBe("你好");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "，明天见。",
    );
  });

  it("keeps in-flight initial_ghost alive across textarea blur and allows retry after transient initial failure", async () => {
    let resolveInitial!: (resp: DraftResponse) => void;
    const cancelSpy = vi.fn(async (_id: string) => undefined);
    const generate = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<DraftResponse>((r) => {
            resolveInitial = r;
          }),
      )
      .mockRejectedValueOnce(new Error("Transient network blip"))
      .mockResolvedValueOnce(makeResponse("Recovered initial ghost", "req-3"));

    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-blur-initial"
          subject="Blur initial"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
          onCancelDraftRequest={cancelSpy}
        />,
      ),
    );
    expect(generate).toHaveBeenCalledTimes(1);

    // Blur while initial_ghost is in-flight (e.g. scrolling thread above) must NOT cancel it
    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    await act(async () => {
      editor.blur();
    });
    expect(cancelSpy).not.toHaveBeenCalled();

    await act(async () => {
      resolveInitial(makeResponse("Initial ghost survived blur"));
    });
    await flushMicrotasks();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Initial ghost survived blur",
    );

    // Transient failure on initial_ghost must not permanently lock out retry when preview is toggled
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-retry-initial"
          subject="Retry initial"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".ghost-editor-text")).toBeNull();

    // Opening and closing DraftRequestPreview re-evaluates effect and retries cleanly
    const genBtn = Array.from(container.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Generate AI Draft"),
    )!;
    await act(async () => {
      genBtn.click();
    });
    const cancelPreviewBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Cancel",
    )!;
    await act(async () => {
      cancelPreviewBtn.click();
    });
    await flushMicrotasks();
    expect(generate).toHaveBeenCalledTimes(3);
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Recovered initial ghost",
    );
  });

  it("ignores whitespace-only body edits in ComposeModal when subject is empty", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse("Should not fire", req.request_id),
    );

    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={DEMO_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );

    const bodyEditor = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await typeInto(bodyEditor, "   ");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(generate).not.toHaveBeenCalled();
  });

  it("renders multi-line Forward continuations in is-inline-block and keeps caret stable across repeated Forward actions", async () => {
    vi.useFakeTimers();
    const msg = makeMessage();
    const defaultFwd = formatForwardedBody(msg);
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse(
        req.suggestion_kind === "initial_ghost"
          ? "Initial forward note."
          : "Dana,\n\nSharing the latest checklist below.",
        req.request_id,
      ),
    );

    const renderFwd = (actionSeq: number) => (
      <ReplyDraftCard
        accountId="acc-work"
        threadId="thr-fwd-multi"
        subject="Q4 Launch Plan"
        to={[]}
        initialMode="forward"
        actionSeq={actionSeq}
        message={msg}
        privacyBadge={LOCAL_BADGE}
        onGenerateDraft={generate}
      />
    );

    await act(async () => root.render(renderFwd(1)));
    await flushMicrotasks();

    // Repeated Forward actionSeq when already in untouched Forward must NOT leave dangling caret=0
    await act(async () => root.render(renderFwd(2)));
    await flushMicrotasks();

    const editor = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    expect(editor.selectionStart).toBe(0);

    // First keystroke "H" at position 0 must keep caret at 1 (NOT jump back to 0!)
    await typeInto(editor, `H${defaultFwd}`, 1);
    expect(editor.selectionStart).toBe(1);

    await typeInto(editor, `Hi ${defaultFwd}`, 3);
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    await flushMicrotasks();

    // Multi-line continuation in Forward mode renders via is-inline-block (never colliding over separator)
    expect(container.querySelector(".ghost-editor-mirror")).toBeNull();
    expect(
      container.querySelector(".ghost-editor-text.is-inline-block")?.textContent,
    ).toBe("Dana,\n\nSharing the latest checklist below.");

    // Tab accepts multi-line continuation cleanly above forwarded separator
    await act(async () => {
      editor.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Tab",
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    const expectedNote = "Hi Dana,\n\nSharing the latest checklist below.";
    expect(editor.value).toBe(`${expectedNote}${defaultFwd}`);
    expect(editor.selectionStart).toBe(expectedNote.length);
  });

  it("does not hijack Tab when To or Subject input is focused while a ghost suggestion is visible", async () => {
    vi.useFakeTimers();
    const generate = vi.fn(async (req: DraftRequest) =>
      makeResponse("Suggested text", req.request_id),
    );

    // 1. ReplyDraftCard: focus To input with visible initial ghost -> Tab must NOT accept or preventDefault
    await act(async () =>
      root.render(
        <ReplyDraftCard
          accountId="acc-work"
          threadId="thr-tab-nonhijack"
          subject="Tab check"
          to={[{ email: "sam@example.com" }]}
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    await flushMicrotasks();
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Suggested text",
    );

    const toInput = container.querySelector<HTMLInputElement>("#reply-To")!;
    const replyBody = container.querySelector<HTMLTextAreaElement>(".ai-draft-editor")!;
    toInput.focus();
    const toTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      toInput.dispatchEvent(toTabEvent);
    });
    expect(toTabEvent.defaultPrevented).toBe(false);
    expect(replyBody.value).toBe("");
    expect(container.querySelector(".ghost-editor-text")?.textContent).toBe(
      "Suggested text",
    );

    // 2. ComposeModal: focus Subject input -> Tab must NOT preventDefault or modify body
    await act(async () => {
      root.unmount();
      root = createRoot(container);
    });
    await act(async () =>
      root.render(
        <ComposeModal
          isOpen
          accounts={DEMO_ACCOUNTS}
          initialAccountId="acc-work"
          privacyBadge={LOCAL_BADGE}
          onGenerateDraft={generate}
        />,
      ),
    );
    const subjectInput = container.querySelector<HTMLInputElement>("#compose-subject")!;
    const composeBody = container.querySelector<HTMLTextAreaElement>("#compose-body")!;
    await typeInto(subjectInput, "Hello");
    const subjectTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      subjectInput.dispatchEvent(subjectTabEvent);
    });
    expect(subjectTabEvent.defaultPrevented).toBe(false);
    expect(composeBody.value).toBe("");
  });
});
