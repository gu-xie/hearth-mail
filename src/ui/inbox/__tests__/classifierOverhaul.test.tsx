// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, Operation, SenderRule, Thread } from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_SENDER_RULES,
  BROWSER_DEMO_THREADS,
  classifyDemoThread,
} from "../../../demoFallback";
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

  it("skips account self-email on user-initiated threads and omits sender rule on note-to-self threads", async () => {
    const enqueueOp = vi.fn(async (req) => ({
      id: "op-self-1",
      account_id: req.account_id,
      thread_id: req.thread_id,
      kind: req.kind,
      payload_json: req.payload_json ?? null,
      status: "pending" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-15T14:00:00Z",
      created_at: "2026-12-15T14:00:00Z",
      updated_at: "2026-12-15T14:00:00Z",
    }));

    const userInitiated = makeThread({
      id: "t-user-init",
      subject: "Follow-up on contract",
      category_id: "notifications",
      participants: [
        { name: "Alex", email: "alex@hearth-demo.example" },
        { name: "Partner", email: "partner@vendor-demo.example" },
      ],
    });
    const noteToSelf = makeThread({
      id: "t-self-only",
      subject: "Grocery list",
      category_id: "notifications",
      participants: [{ name: "Alex", email: "alex@hearth-demo.example" }],
    });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[userInitiated, noteToSelf]}
          accounts={ACCOUNTS}
          initialCategoryId="all"
          api={{ enqueueOp, undoOp: vi.fn() }}
        />,
      );
    });

    // Move user-initiated thread -> creates rule for counterparty, NEVER self-email
    await press("v");
    let picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("1", picker);

    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-user-init",
        kind: "move_category",
        payload_json: expect.objectContaining({
          category_id: "needs-reply",
          create_sender_rule: true,
          sender_key: "partner@vendor-demo.example",
        }),
      }),
    );

    // Move note-to-self thread -> no sender_key / create_sender_rule
    await press("j");
    await press("v");
    picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("2", picker);

    const selfCall = enqueueOp.mock.calls.find(
      ([req]) => req.thread_id === "t-self-only" && req.kind === "move_category",
    )?.[0];
    expect(selfCall?.payload_json).toEqual({ category_id: "receipts" });
  });

  it("awaits in-flight enqueueOp and calls revertMoveCategorySenderRule when 'Only this thread' or 'This subject only' is clicked immediately", async () => {
    let resolveFirstEnqueue!: (op: Operation) => void;
    let resolveSecondEnqueue!: (op: Operation) => void;
    const revertMoveCategorySenderRule = vi.fn(async () => {});
    const upsertSenderRule = vi.fn(async (req) => ({
      id: "rule-subject-scoped",
      account_id: req.account_id ?? null,
      sender_key: req.sender_key,
      subject_pattern: req.subject_pattern ?? null,
      category_id: req.category_id,
      source: req.source,
      hit_count: 0,
      last_used_at: null,
      created_at: 1700000000,
    }));

    const enqueueOp = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Operation>((resolve) => {
            resolveFirstEnqueue = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<Operation>((resolve) => {
            resolveSecondEnqueue = resolve;
          }),
      );

    const threads = [
      makeThread({
        id: "t-race-1",
        subject: "Buyer comment on listing #101",
        category_id: "notifications",
        participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
      }),
      makeThread({
        id: "t-race-sibling",
        subject: "Promo digest",
        category_id: "notifications",
        participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          initialCategoryId="notifications"
          api={{
            enqueueOp,
            undoOp: vi.fn(),
            upsertSenderRule,
            deleteSenderRule: vi.fn(),
            revertMoveCategorySenderRule,
          }}
        />,
      );
    });

    // 1. Click "Only this thread" BEFORE enqueueOp resolves
    await press("v");
    let picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("1", picker);

    // Sibling optimistically left Notifications
    expect(container.querySelector('[data-thread-id="t-race-sibling"]')).toBeNull();

    const alwaysBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="toast-always-sender-toggle"]',
    )!;
    await act(async () => {
      alwaysBtn.click();
    });
    // Sibling restored immediately in UI while revert awaits opId
    expect(container.querySelector('[data-thread-id="t-race-sibling"]')).not.toBeNull();
    expect(revertMoveCategorySenderRule).not.toHaveBeenCalled();

    // Now resolve the in-flight enqueueOp -> revertMoveCategorySenderRule fires with the resolved opId!
    await act(async () => {
      resolveFirstEnqueue({
        id: "op-race-1",
        account_id: "acc-1",
        thread_id: "t-race-1",
        kind: "move_category",
        payload_json: {
          category_id: "needs-reply",
          created_sender_rule: { id: "rule-race-1", sender_key: "no-reply@swappa.com" },
        },
        status: "pending",
        attempts: 0,
        max_attempts: 3,
        last_error: null,
        available_at: "2026-12-15T14:00:00Z",
        created_at: "2026-12-15T14:00:00Z",
        updated_at: "2026-12-15T14:00:00Z",
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(revertMoveCategorySenderRule).toHaveBeenCalledWith("op-race-1");

    // 2. Now move t-race-sibling and click "This subject only" BEFORE enqueueOp resolves
    await press("v");
    picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("6", picker); // Promotions

    const subjectBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="toast-subject-scope-toggle"]',
    )!;
    await act(async () => {
      subjectBtn.click();
    });

    await act(async () => {
      resolveSecondEnqueue({
        id: "op-race-2",
        account_id: "acc-1",
        thread_id: "t-race-sibling",
        kind: "move_category",
        payload_json: {
          category_id: "promotions",
          created_sender_rule: { id: "rule-race-2", sender_key: "no-reply@swappa.com" },
        },
        status: "pending",
        attempts: 0,
        max_attempts: 3,
        last_error: null,
        available_at: "2026-12-15T14:00:00Z",
        created_at: "2026-12-15T14:00:00Z",
        updated_at: "2026-12-15T14:00:00Z",
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(revertMoveCategorySenderRule).toHaveBeenCalledWith("op-race-2");
    expect(upsertSenderRule).toHaveBeenCalledWith(
      expect.objectContaining({
        sender_key: "no-reply@swappa.com",
        category_id: "promotions",
        source: "correction",
        subject_pattern: expect.any(String),
      }),
    );
  });

  it("demo reclassify preserves Swappa/DocuSign allowlist entries and honors subject_pattern/account_id", () => {
    const selfEmails = BROWSER_DEMO_ACCOUNTS.map((a) => a.email);
    const swappaThread = BROWSER_DEMO_THREADS.find((t) => t.id === "thr-demo-2")!;
    const docusignThread = BROWSER_DEMO_THREADS.find((t) => t.id === "thr-demo-esig")!;
    const completedDocusign: Thread = {
      ...docusignThread,
      id: "thr-docusign-done",
      subject: "Completed: Please DocuSign: Consulting Agreement 2026",
    };
    const promoWithPaymentWord: Thread = {
      ...makeThread({
        id: "thr-promo-card",
        subject: "Limited-time offer: 20% off statement accessories",
        snippet: "Save 20% with code SAVE20.",
        label_ids: ["INBOX", "CATEGORY_PROMOTIONS"],
      }),
    };

    expect(classifyDemoThread(swappaThread, BROWSER_DEMO_SENDER_RULES, selfEmails)).toEqual({
      category_id: "needs-reply",
      classification_source: "allowlist",
    });
    expect(classifyDemoThread(docusignThread, BROWSER_DEMO_SENDER_RULES, selfEmails)).toEqual({
      category_id: "needs-reply",
      classification_source: "allowlist",
    });
    // `!completed` exclusion prevents allowlist match on already-completed DocuSign notices
    expect(
      classifyDemoThread(completedDocusign, BROWSER_DEMO_SENDER_RULES, selfEmails).category_id,
    ).not.toBe("needs-reply");
    // Promotions are evaluated before Receipts
    expect(
      classifyDemoThread(promoWithPaymentWord, BROWSER_DEMO_SENDER_RULES, selfEmails).category_id,
    ).toBe("promotions");
    // Account-scoped correction rule does NOT bleed across accounts
    const wrongAccountThread = makeThread({
      id: "thr-wrong-acc",
      account_id: "acc-demo-work",
      subject: "General update",
      snippet: "Status notice.",
      participants: [{ name: "Local-First Weekly", email: "digest@localfirst-demo.example" }],
    });
    expect(
      classifyDemoThread(wrongAccountThread, BROWSER_DEMO_SENDER_RULES, selfEmails)
        .classification_source,
    ).not.toBe("sender_rule");
  });
});
