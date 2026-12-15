// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, SenderRule, Thread } from "../../../contracts";
import { SplitInboxView } from "../SplitInboxView";
import {
  DEFAULT_SPLIT_CATEGORIES,
  SPAM_CATEGORY,
  type InboxApiAdapter,
} from "../inboxState";

const ACCOUNTS: Account[] = [
  {
    id: "acc-1",
    provider: "gmail",
    email: "alex@hearth-demo.example",
    display_name: "Personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-1",
    provider_thread_id: `pt-${overrides.id}`,
    subject: `Subject ${overrides.id}`,
    snippet: `Snippet ${overrides.id}`,
    participants: [{ name: "Billing Bot", email: "billing@vendor-demo.example" }],
    category_id: "notifications",
    classification_source: "rule",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-15T14:00:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    created_at: "2026-12-15T14:00:00Z",
    updated_at: "2026-12-15T14:00:00Z",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function press(key: string, target: EventTarget = document) {
  return act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  });
  Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Classifier overhaul: 9-category bar, sender correction learning, and undo", () => {
  it("displays EXACTLY the 9 categories in order and NEVER shows Important or Other (AC #1)", async () => {
    const dbCategoriesWithHiddenImportant: Category[] = [
      {
        id: "cat-important",
        slug: "important",
        name: "Important",
        description: "Legacy hidden category",
        sort_order: 0,
        is_system: true,
        is_hidden: true,
        color: "#f43f5e",
        icon: null,
      },
      ...DEFAULT_SPLIT_CATEGORIES,
      SPAM_CATEGORY,
    ];
    const threads = [
      makeThread({ id: "t-null", category_id: null }),
      makeThread({ id: "t-legacy-imp", category_id: "important" }),
      makeThread({ id: "t-nr", category_id: "needs-reply" }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={dbCategoriesWithHiddenImportant}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });

    const splitLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".nav-category-item .truncate"),
    ).map((el) => el.textContent?.trim());
    const spamLabel = container
      .querySelector<HTMLElement>('[data-testid="sidebar-spam-nav"] .truncate')
      ?.textContent?.trim();

    expect([...splitLabels, spamLabel]).toEqual([
      "Needs Reply",
      "Receipts & Purchases",
      "Shipping & Deliveries",
      "Security & Account",
      "Newsletters",
      "Promotions",
      "Social",
      "Notifications",
      "Spam",
    ]);
    expect(splitLabels).not.toContain("Important");
    expect(splitLabels).not.toContain("Other");

    // Legacy null / important threads remain safely visible in All Inbox
    expect(container.querySelector('[data-thread-id="t-null"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-legacy-imp"]')).not.toBeNull();

    // Pressing 9 jumps straight to Spam
    await press("9");
    expect(container.querySelector(".list-title")?.textContent).toBe("Spam");
  });

  it("v + key creates a sender rule, re-files same-sender sibling, shows toast rule toggle, and z undoes both (AC #9)", async () => {
    const createdRules: SenderRule[] = [];
    const deletedRuleIds: string[] = [];
    let opSeq = 0;
    let ruleSeq = 0;

    const api: InboxApiAdapter = {
      enqueueOp: vi.fn(async (req) => {
        const id = `op-${++opSeq}`;
        let payloadJson = req.payload_json ? { ...req.payload_json } : null;
        if (
          req.kind === "move_category" &&
          payloadJson &&
          payloadJson.create_sender_rule !== false
        ) {
          const rule: SenderRule = {
            id: `rule-${++ruleSeq}`,
            account_id: req.account_id,
            sender_key: String(payloadJson.sender_key),
            subject_pattern: null,
            category_id: String(payloadJson.category_id),
            source: "correction",
            hit_count: 0,
            last_used_at: null,
            created_at: 1700000000,
          };
          createdRules.push(rule);
          payloadJson = { ...payloadJson, created_sender_rule: rule };
        }
        return {
          id,
          account_id: req.account_id,
          thread_id: req.thread_id,
          kind: req.kind,
          payload_json: payloadJson,
          status: "pending" as const,
          attempts: 0,
          max_attempts: 3,
          last_error: null,
          available_at: "2026-12-15T14:00:00Z",
          created_at: "2026-12-15T14:00:00Z",
          updated_at: "2026-12-15T14:00:00Z",
        };
      }),
      undoOp: vi.fn(async (opId) => ({
        id: `undo-${opId}`,
        account_id: "acc-1",
        thread_id: "t-1",
        kind: "move_category" as const,
        payload_json: null,
        status: "undone" as const,
        attempts: 0,
        max_attempts: 3,
        last_error: null,
        available_at: "2026-12-15T14:00:00Z",
        created_at: "2026-12-15T14:00:00Z",
        updated_at: "2026-12-15T14:00:00Z",
      })),
      upsertSenderRule: vi.fn(async (req) => {
        const rule: SenderRule = {
          id: `rule-${++ruleSeq}`,
          account_id: req.account_id ?? null,
          sender_key: req.sender_key,
          subject_pattern: req.subject_pattern ?? null,
          category_id: req.category_id,
          source: req.source,
          hit_count: 0,
          last_used_at: null,
          created_at: 1700000000,
        };
        createdRules.push(rule);
        return rule;
      }),
      deleteSenderRule: vi.fn(async (ruleId) => {
        deletedRuleIds.push(ruleId);
      }),
    };

    const threads = [
      makeThread({
        id: "t-1",
        subject: "Monthly Statement #101",
        category_id: "notifications",
        participants: [{ name: "Acme Billing", email: "billing@acme-demo.example" }],
      }),
      makeThread({
        id: "t-2",
        subject: "Monthly Statement #100",
        category_id: "notifications",
        participants: [{ name: "Acme Billing", email: "billing@acme-demo.example" }],
      }),
      makeThread({
        id: "t-3",
        subject: "Build passed",
        category_id: "notifications",
        participants: [{ name: "CI", email: "ci@northstar-demo.example" }],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="notifications"
          api={api}
        />,
      );
    });

    // Press v -> MoveCategoryPicker opens -> press 2 (Receipts & Purchases)
    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    expect(picker).not.toBeNull();
    await press("2", picker);

    // Enqueued move_category with create_sender_rule: true
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-1",
        kind: "move_category",
        payload_json: expect.objectContaining({
          category_id: "receipts",
          create_sender_rule: true,
          sender_key: "billing@acme-demo.example",
          refile_siblings: true,
        }),
      }),
    );
    expect(createdRules).toHaveLength(1);

    // Both t-1 and same-sender sibling t-2 moved out of Notifications
    expect(container.querySelector('[data-thread-id="t-1"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-2"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-3"]')).not.toBeNull();

    // Toast shows move + "Always for this sender" toggle active + Undo (Z)
    const toast = container.querySelector(".toast.visible");
    expect(toast?.textContent).toContain("Moved to Receipts & Purchases");
    expect(toast?.textContent).toContain("Always for billing@acme-demo.example");
    const alwaysBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="toast-always-sender-toggle"]',
    )!;
    expect(alwaysBtn).not.toBeNull();
    expect(alwaysBtn.getAttribute("aria-pressed")).toBe("true");

    // Pressing z undoes BOTH the move AND the sender rule (restoring t-1 and sibling t-2!)
    await press("z");
    expect(api.undoOp).toHaveBeenCalledWith("op-1");
    expect(deletedRuleIds).toContain("rule-1");
    expect(container.querySelector('[data-thread-id="t-1"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-2"]')).not.toBeNull();
  });

  it("offers 'Only this thread' and subject-pattern scope controls in UndoToast for mixed-type senders", async () => {
    const deleteSenderRule = vi.fn(async () => {});
    const upsertSenderRule = vi.fn(async (req) => ({
      id: "rule-scoped-2",
      account_id: req.account_id ?? null,
      sender_key: req.sender_key,
      subject_pattern: req.subject_pattern ?? null,
      category_id: req.category_id,
      source: req.source,
      hit_count: 0,
      last_used_at: null,
      created_at: 1700000000,
    }));
    const api: InboxApiAdapter = {
      enqueueOp: vi.fn(async (req) => ({
        id: "op-mixed-1",
        account_id: req.account_id,
        thread_id: req.thread_id,
        kind: req.kind,
        payload_json: {
          ...(req.payload_json ?? {}),
          created_sender_rule: { id: "rule-initial-1" },
        },
        status: "pending" as const,
        attempts: 0,
        max_attempts: 3,
        last_error: null,
        available_at: "2026-12-15T14:00:00Z",
        created_at: "2026-12-15T14:00:00Z",
        updated_at: "2026-12-15T14:00:00Z",
      })),
      undoOp: vi.fn(),
      upsertSenderRule,
      deleteSenderRule,
    };

    const swappaThread = makeThread({
      id: "t-swappa",
      subject: "Buyer comment on listing #55123",
      category_id: "notifications",
      participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
    });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[swappaThread]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={api}
        />,
      );
    });

    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("1", picker); // Needs Reply

    // Mixed sender offers "This subject only" toggle
    const subjectScopeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="toast-subject-scope-toggle"]',
    )!;
    expect(subjectScopeBtn).not.toBeNull();
    await act(async () => {
      subjectScopeBtn.click();
    });
    expect(deleteSenderRule).toHaveBeenCalledWith("rule-initial-1");
    expect(upsertSenderRule).toHaveBeenCalledWith(
      expect.objectContaining({
        sender_key: "no-reply@swappa.com",
        category_id: "needs-reply",
        source: "correction",
        subject_pattern: expect.any(String),
      }),
    );

    // Toggling "Always for this sender" off switches to "Only this thread" and deletes the rule
    const alwaysBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="toast-always-sender-toggle"]',
    )!;
    await act(async () => {
      alwaysBtn.click();
    });
    expect(alwaysBtn.getAttribute("aria-pressed")).toBe("false");
    expect(alwaysBtn.textContent).toContain("Only this thread");
    expect(deleteSenderRule).toHaveBeenCalledWith("rule-scoped-2");
  });
});
