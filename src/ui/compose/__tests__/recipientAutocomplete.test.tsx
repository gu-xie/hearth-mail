// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ComposeModal } from "../ComposeModal";
import { ReplyDraftCard } from "../ReplyDraftCard";
import { parseRecipientList } from "../helpers";
import type {
  Account,
  ContactSearchRequest,
  ContactSuggestion,
  DraftRequest,
  DraftResponse,
  Message,
  PrivacyBadge,
  SendMessageRequest,
} from "../../../contracts/types";

const ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "me.work@example.com",
    display_name: "Work",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "acc-personal",
    provider: "gmail",
    email: "me.personal@example.com",
    display_name: "Personal",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const SAMPLE_SUGGESTIONS: ContactSuggestion[] = [
  {
    email: "alice@example.com",
    display_name: "Alice Example",
    primary_account_id: "acc-work",
    primary_account_email: "me.work@example.com",
    score: 12.5,
    match_tier: "prefix",
    source: "mail",
    last_sent_to_at: 1770000000,
    last_seen_at: 1770000000,
  },
  {
    email: "alex.home@example.com",
    display_name: "Alex Home",
    primary_account_id: "acc-personal",
    primary_account_email: "me.personal@example.com",
    score: 8.2,
    match_tier: "prefix",
    source: "mail",
    last_sent_to_at: 1769000000,
    last_seen_at: 1769000000,
  },
  {
    email: "amara@example.com",
    display_name: null,
    primary_account_id: "acc-work",
    primary_account_email: "me.work@example.com",
    score: 4.1,
    match_tier: "prefix",
    source: "mail",
    last_sent_to_at: null,
    last_seen_at: 1768000000,
  },
];

const LOCAL_BADGE: PrivacyBadge = {
  scope: "on_this_mac",
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function typeText(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    "value",
  )!.set!;
  await act(async () => {
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flushMicrotasks();
}

async function pressKey(
  target: HTMLElement,
  key: string,
  init: KeyboardEventInit = {},
) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  await flushMicrotasks();
  return event;
}

async function pasteText(target: HTMLInputElement, text: string) {
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) => (type === "text/plain" ? text : ""),
    },
  });
  await act(async () => {
    target.focus();
    target.dispatchEvent(event);
  });
  await flushMicrotasks();
  return event;
}

function getButton(label: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll("button")).find((btn) =>
    btn.textContent?.includes(label),
  );
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

beforeEach(() => {
  (
    globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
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

describe("recipient autocomplete & chips (GitHub #102)", () => {
  it("opens after 1 typed character, shows nothing when empty, caps at 8 rows, and shows source account only when != From", async () => {
    const twelveSuggestions: ContactSuggestion[] = Array.from(
      { length: 12 },
      (_, idx) => ({
        email: `person${idx + 1}@example.com`,
        display_name: idx === 2 ? null : `Person ${idx + 1}`,
        primary_account_id: idx === 1 ? "acc-personal" : "acc-work",
        primary_account_email:
          idx === 1 ? "me.personal@example.com" : "me.work@example.com",
        score: 20 - idx,
        match_tier: "prefix",
        source: "mail",
      }),
    );
    const searchContacts = vi.fn(
      async (_req: ContactSearchRequest) => twelveSuggestions,
    );

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          onSearchContacts={searchContacts}
        />,
      );
    });

    // Empty input shows nothing and triggers no search
    expect(searchContacts).not.toHaveBeenCalled();
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await typeText(toInput, "p");

    expect(searchContacts).toHaveBeenCalledTimes(1);
    expect(searchContacts).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "p",
        from_account_id: "acc-work",
        limit: 8,
      }),
    );

    const rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows).toHaveLength(8);

    // No row is preselected until ArrowDown
    for (const row of rows) {
      expect(row.getAttribute("aria-selected")).toBe("false");
    }

    // Row 0: same account as From -> no source account label, shows name + full email
    expect(rows[0].textContent).toContain("Person 1");
    expect(rows[0].textContent).toContain("person1@example.com");
    expect(rows[0].querySelector(".recipient-suggestion-account")).toBeNull();

    // Row 1: different account from From -> shows source account label (Personal · me.personal@example.com)
    expect(rows[1].textContent).toContain("Person 2");
    expect(rows[1].textContent).toContain("person2@example.com");
    expect(
      rows[1].querySelector(".recipient-suggestion-account")?.textContent,
    ).toContain("me.personal@example.com");

    // Row 2: no display name -> shows full email directly
    expect(rows[2].textContent).toContain("person3@example.com");

    // Clearing input closes suggestions
    await typeText(toInput, "");
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });

  it("supports keyboard navigation: no preselection until ↓, Enter without highlight keeps typed text (Gu Decision 1), ↑/↓/Enter/Tab/Esc/comma/semicolon", async () => {
    const onClose = vi.fn();
    const searchContacts = vi.fn(async () => SAMPLE_SUGGESTIONS);

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          onSearchContacts={searchContacts}
          onClose={onClose}
        />,
      );
    });

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;

    // 1. Gu's Decision 1: Enter with no row highlighted keeps exact typed text (never picks row 0)
    await typeText(toInput, "custom@example.com");
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(3);
    await pressKey(toInput, "Enter");

    let chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(1);
    expect(chips[0].getAttribute("data-recipient-raw")).toBe(
      "custom@example.com",
    );
    expect(toInput.value).toBe("");

    // 2. ↓ / ↓ / ↑ moves highlight and Enter accepts highlighted row
    await typeText(toInput, "a");
    await pressKey(toInput, "ArrowDown");
    let rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows[0].getAttribute("aria-selected")).toBe("true");
    await pressKey(toInput, "ArrowDown");
    rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows[1].getAttribute("aria-selected")).toBe("true");
    await pressKey(toInput, "ArrowUp");
    rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows[0].getAttribute("aria-selected")).toBe("true");

    await pressKey(toInput, "Enter");
    chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(2);
    expect(chips[1].getAttribute("data-recipient-raw")).toBe(
      "Alice Example <alice@example.com>",
    );
    expect(chips[1].textContent).toContain("Alice Example");
    expect(chips[1].getAttribute("title")).toBe(
      "Alice Example <alice@example.com>",
    );

    // 3. Tab when highlighted accepts the highlighted suggestion and prevents focus jump
    await typeText(toInput, "a");
    await pressKey(toInput, "ArrowDown");
    const tabAccepted = await pressKey(toInput, "Tab");
    expect(tabAccepted.defaultPrevented).toBe(true);
    chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(3);
    expect(chips[2].getAttribute("data-recipient-raw")).toBe(
      "Alex Home <alex.home@example.com>",
    );

    // 4. Tab when list is closed moves focus normally (does not preventDefault)
    const tabClosed = await pressKey(toInput, "Tab");
    expect(tabClosed.defaultPrevented).toBe(false);

    // 5. Tab when list is open with NO row highlighted does NOT pick row 0 and lets focus move normally
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc")!;
    await typeText(ccInput, "typed-cc@example.com");
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    const tabUnselected = await pressKey(ccInput, "Tab");
    expect(tabUnselected.defaultPrevented).toBe(false);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    const ccField = ccInput.closest<HTMLElement>(".recipient-field")!;
    expect(ccField.dataset.recipientValue).toBe("typed-cc@example.com");

    // 6. Esc closes suggestion list, keeps typed text intact, and does NOT close ComposeModal
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-bcc"]')!.click();
    });
    const bccInput = container.querySelector<HTMLInputElement>("#compose-bcc")!;
    await typeText(bccInput, "al");
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    await pressKey(bccInput, "Escape");
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(bccInput.value).toBe("al");
    expect(onClose).not.toHaveBeenCalled();

    // 7. Comma and semicolon accept highlighted row or commit typed text and start next recipient
    await typeText(bccInput, "first.bcc@example.com");
    await pressKey(bccInput, ",");
    expect(bccInput.value).toBe("");
    await typeText(bccInput, "a");
    await pressKey(bccInput, "ArrowDown");
    await pressKey(bccInput, ";");
    const bccChips = Array.from(
      bccInput
        .closest(".recipient-field")!
        .querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(bccChips.map((c) => c.getAttribute("data-recipient-raw"))).toEqual([
      "first.bcc@example.com",
      "Alice Example <alice@example.com>",
    ]);

    // 8. Esc when list is closed closes ComposeModal
    await pressKey(bccInput, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("handles chips: double-Backspace removal, remove button, click-to-edit, invalid chip marking, and exact send parity", async () => {
    const onSend = vi.fn(async (_req: SendMessageRequest) => undefined);
    const searchContacts = vi.fn(async () => SAMPLE_SUGGESTIONS);

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialSubject="Ship status"
          initialBody="All checks green."
          onSearchContacts={searchContacts}
          onSend={onSend}
        />,
      );
    });

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;

    // Add valid chip + invalid chip
    await typeText(toInput, "Alice Example <alice@example.com>");
    await pressKey(toInput, "Enter");
    await typeText(toInput, "not-an-email");
    await pressKey(toInput, "Enter");

    let chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(2);
    expect(chips[0].getAttribute("data-valid")).toBe("true");
    expect(chips[1].getAttribute("data-valid")).toBe("false");
    expect(chips[1].classList.contains("is-invalid")).toBe(true);
    expect(chips[1].getAttribute("aria-invalid")).toBe("true");
    expect(getButton("Send").disabled).toBe(true);

    // First Backspace on empty input selects last chip; second Backspace removes it
    await pressKey(toInput, "Backspace");
    chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(2);
    expect(chips[1].getAttribute("data-selected")).toBe("true");

    await pressKey(toInput, "Backspace");
    chips = Array.from(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(chips).toHaveLength(1);
    expect(getButton("Send").disabled).toBe(false);

    // Click chip turns it back into editable text in the input
    const chipLabel = chips[0].querySelector<HTMLButtonElement>(
      ".recipient-chip-label",
    )!;
    await act(async () => {
      chipLabel.click();
    });
    expect(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    ).toHaveLength(0);
    expect(toInput.value).toBe("Alice Example <alice@example.com>");
    expect(document.activeElement).toBe(toInput);

    // Re-commit Alice, add Bob, remove Bob via ×, leave uncommitted text in To, and hit Send
    await pressKey(toInput, "Enter");
    await typeText(toInput, "bob@example.com");
    await pressKey(toInput, "Enter");
    const removeBob = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove bob@example.com"]',
    )!;
    await act(async () => {
      removeBob.click();
    });
    await typeText(toInput, "uncommitted@example.com");

    await act(async () => {
      getButton("Send").click();
    });

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        account_id: "acc-work",
        to: [
          { name: "Alice Example", email: "alice@example.com" },
          { email: "uncommitted@example.com" },
        ],
        cc: [],
        bcc: [],
        subject: "Ship status",
        body_text: "All checks green.",
        user_confirmed_send: true,
      }),
    );
  });

  it("splits pasted lists on commas, semicolons, newlines, and tabs via parseRecipientList while keeping Name <email> and invalid chips", async () => {
    // Direct helper verification
    expect(
      parseRecipientList("A a@example.com, b@example.com; c@example.com\n"),
    ).toEqual({
      addresses: [
        { name: "A", email: "a@example.com" },
        { email: "b@example.com" },
        { email: "c@example.com" },
      ],
      invalid: [],
    });
    expect(
      parseRecipientList(
        '"Doe, Jane" <jane@example.com>\tbad-entry\r\nbob@example.com',
      ),
    ).toEqual({
      addresses: [
        { name: "Doe, Jane", email: "jane@example.com" },
        { email: "bob@example.com" },
      ],
      invalid: ["bad-entry"],
    });

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          onSearchContacts={vi.fn(async () => [])}
        />,
      );
    });

    // AC 3 literal paste format ("A a@example.com, b@example.com; c@example.com\n") -> 3 valid chips
    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await pasteText(toInput, "A a@example.com, b@example.com; c@example.com\n");
    const toChips = Array.from(
      toInput
        .closest(".recipient-field")!
        .querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(toChips).toHaveLength(3);
    expect(toChips.map((c) => c.getAttribute("data-recipient-raw"))).toEqual([
      "A <a@example.com>",
      "b@example.com",
      "c@example.com",
    ]);
    expect(toChips.every((c) => c.getAttribute("data-valid") === "true")).toBe(
      true,
    );

    // Angle-bracket Name <email> + tabs + newlines + invalid entry -> invalid entry stays marked
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc")!;
    await pasteText(
      ccInput,
      "A <a@example.com>\tinvalid-addr\nb@example.com; c@example.com\n",
    );
    const ccChips = Array.from(
      ccInput
        .closest(".recipient-field")!
        .querySelectorAll('[data-recipient-chip="true"]'),
    );
    expect(ccChips).toHaveLength(4);
    expect(ccChips.map((c) => c.getAttribute("data-recipient-raw"))).toEqual([
      "A <a@example.com>",
      "invalid-addr",
      "b@example.com",
      "c@example.com",
    ]);
    expect(ccChips[1].getAttribute("data-valid")).toBe("false");
    expect(ccChips[1].classList.contains("is-invalid")).toBe(true);
  });

  it("supports forgetting suggestions via both Forget button and Shift+Delete (AC 9)", async () => {
    const searchContacts = vi.fn(async () => SAMPLE_SUGGESTIONS);
    const forgetContact = vi.fn(async (_email: string) => true);

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          onSearchContacts={searchContacts}
          onForgetContact={forgetContact}
        />,
      );
    });

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await typeText(toInput, "a");
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(3);

    // 1. Click visible "Forget" button on Alice
    const forgetAliceBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Forget alice@example.com"]',
    )!;
    await act(async () => {
      forgetAliceBtn.click();
    });
    await flushMicrotasks();

    expect(forgetContact).toHaveBeenCalledWith("alice@example.com");
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(2);
    // Clicking Forget must NOT add Alice as a chip
    expect(
      container.querySelectorAll('[data-recipient-chip="true"]'),
    ).toHaveLength(0);

    // 2. Highlight next row (Alex Home) with ↓ and press Shift+Delete
    await pressKey(toInput, "ArrowDown");
    const rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows[0].textContent).toContain("alex.home@example.com");
    expect(rows[0].getAttribute("aria-selected")).toBe("true");

    await pressKey(toInput, "Delete", { shiftKey: true });
    expect(forgetContact).toHaveBeenCalledWith("alex.home@example.com");
    const remaining = Array.from(container.querySelectorAll('[role="option"]'));
    expect(remaining).toHaveLength(1);
    expect(remaining[0].textContent).toContain("amara@example.com");
    // No row preselected after deletion
    expect(remaining[0].getAttribute("aria-selected")).toBe("false");
  });

  it("wires autocomplete into ReplyDraftCard across Reply, Reply All, and Forward modes", async () => {
    const searchContacts = vi.fn(async () => SAMPLE_SUGGESTIONS);
    const msg: Message = {
      id: "msg-1",
      thread_id: "thr-1",
      account_id: "acc-work",
      provider_message_id: "pm-1",
      from_addr: { name: "Sam Sender", email: "sam@example.com" },
      to_addrs: [{ email: "me.work@example.com" }],
      cc_addrs: [{ email: "team@example.com" }],
      bcc_addrs: [],
      subject: "Roadmap",
      snippet: "Let us review",
      body_text: "Let us review the roadmap.",
      body_html: null,
      sent_at: "2026-12-14T10:00:00Z",
      is_unread: false,
      is_draft: false,
      has_attachments: false,
      headers_json: null,
      label_ids: [],
      created_at: "2026-12-14T10:00:00Z",
    };

    await act(async () => {
      root.render(
        <ReplyDraftCard
          accounts={ACCOUNTS}
          accountId="acc-work"
          accountEmail="me.work@example.com"
          threadId="thr-1"
          subject="Roadmap"
          to={[{ name: "Sam Sender", email: "sam@example.com" }]}
          message={msg}
          selfEmails={ACCOUNTS.map((a) => a.email)}
          autoDraftOnReply={false}
          onSearchContacts={searchContacts}
        />,
      );
    });

    // Reply mode pre-populates Sam as a chip and supports autocomplete in Cc & Bcc
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const replyCc = container.querySelector<HTMLInputElement>("#reply-Cc")!;
    await typeText(replyCc, "a");
    expect(searchContacts).toHaveBeenCalledWith(
      expect.objectContaining({ query: "a", from_account_id: "acc-work" }),
    );
    await pressKey(replyCc, "ArrowDown");
    await pressKey(replyCc, "Enter");
    expect(
      replyCc.closest<HTMLElement>(".recipient-field")!.dataset.recipientValue,
    ).toBe("Alice Example <alice@example.com>");

    // Switch to Forward mode and accept a suggestion in To
    const modeSelect =
      container.querySelector<HTMLSelectElement>("#reply-mode")!;
    await act(async () => {
      modeSelect.value = "forward";
      modeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const replyTo = container.querySelector<HTMLInputElement>("#reply-To")!;
    expect(
      replyTo.closest<HTMLElement>(".recipient-field")!.dataset.recipientValue,
    ).toBe("");
    await typeText(replyTo, "a");
    await pressKey(replyTo, "ArrowDown");
    await pressKey(replyTo, "ArrowDown");
    await pressKey(replyTo, "Enter");
    expect(
      replyTo.closest<HTMLElement>(".recipient-field")!.dataset.recipientValue,
    ).toBe("Alex Home <alex.home@example.com>");
  });

  it("enforces privacy: zero network calls, zero console email logs, and AI draft payloads never contain index or suggestions (AC 10 & AC 11)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const consoleWarnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const secretSuggestion: ContactSuggestion = {
      email: "unpicked-secret@example.com",
      display_name: "Unpicked Secret Contact",
      primary_account_id: "acc-work",
      primary_account_email: "me.work@example.com",
      score: 99,
      match_tier: "prefix",
      source: "mail",
    };

    const searchContacts = vi
      .fn<(_req: ContactSearchRequest) => Promise<ContactSuggestion[]>>()
      .mockResolvedValueOnce([secretSuggestion, ...SAMPLE_SUGGESTIONS])
      .mockRejectedValueOnce(new Error("local lookup error"));

    const forgetContact = vi
      .fn<(_email: string) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("forget failed"));

    const capturedDraftRequests: DraftRequest[] = [];
    const onGenerateDraft = vi.fn(
      async (req: DraftRequest): Promise<DraftResponse> => {
        capturedDraftRequests.push(req);
        return {
          request_id: req.request_id,
          provider_id: "local",
          model: "qwen2.5:7b",
          body_text: "Draft ready.",
          latency_ms: 10,
          leaves_device: false,
        };
      },
    );

    await act(async () => {
      root.render(
        <ComposeModal
          isOpen
          accounts={ACCOUNTS}
          initialAccountId="acc-work"
          initialSubject="Privacy check"
          privacyBadge={LOCAL_BADGE}
          autoDraftOnReply={false}
          onSearchContacts={searchContacts}
          onForgetContact={forgetContact}
          onGenerateDraft={onGenerateDraft}
        />,
      );
    });

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    // Type a prefix, view suggestions including secretSuggestion, but do NOT pick it
    await typeText(toInput, "u");
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain(
      "unpicked-secret@example.com",
    );

    // Trigger Forget error path too — must not log any address
    const forgetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Forget unpicked-secret@example.com"]',
    )!;
    await act(async () => {
      forgetBtn.click();
    });
    await flushMicrotasks();

    // Commit a different typed recipient explicitly (also triggers second search rejection path)
    await typeText(toInput, "chosen@example.com");
    await pressKey(toInput, "Enter");

    // Generate manual AI draft via Ask AI (⌘J)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="editor-ask-ai-btn"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="ask-ai-submit"]')!.click();
    });
    await flushMicrotasks();

    // AC 10: zero network calls and zero console email logs
    expect(fetchSpy).not.toHaveBeenCalled();
    const allConsoleOutput = [
      ...consoleLogSpy.mock.calls,
      ...consoleWarnSpy.mock.calls,
      ...consoleErrorSpy.mock.calls,
    ]
      .flat()
      .map(String)
      .join("\n");
    expect(allConsoleOutput).not.toContain("@example.com");

    // AC 11: AI draft payload contains only the user's chosen recipient, NEVER suggestions or index
    expect(capturedDraftRequests).toHaveLength(1);
    const serializedReq = JSON.stringify(capturedDraftRequests[0]);
    expect(serializedReq).toContain("chosen@example.com");
    expect(serializedReq).not.toContain("unpicked-secret@example.com");
    expect(serializedReq).not.toContain("alice@example.com");
    expect(serializedReq).not.toContain("alex.home@example.com");
    expect(serializedReq).not.toContain("amara@example.com");
  });
});
