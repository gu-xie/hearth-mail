// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Account,
  AccountTabSource,
  Category,
  Operation,
  SenderRule,
  Thread,
} from "../../../contracts";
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

const GMAIL_TAB_SOURCES: Record<string, AccountTabSource> = {
  "acc-1": "gmail",
};

const HEARTH_TAB_SOURCES: Record<string, AccountTabSource> = {
  "acc-1": "hearth",
};

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-1",
    provider_thread_id: `pt-${overrides.id}`,
    subject: `Subject ${overrides.id}`,
    snippet: `Snippet ${overrides.id}`,
    participants: [{ name: "Billing Bot", email: "billing@vendor-demo.example" }],
    category_id: "updates",
    classification_source: "gmail_category",
    sub_category_id: "notifications",
    sub_classification_source: "rule",
    needs_reply: false,
    needs_reply_source: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-15T14:00:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD", "CATEGORY_UPDATES"],
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    created_at: "2026-12-15T14:00:00Z",
    updated_at: "2026-12-15T14:00:00Z",
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function press(
  key: string,
  target: EventTarget = document,
  init: KeyboardEventInit = {},
) {
  return act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }),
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

describe("Simple labels: top-level tabs, Updates sub-labels, Needs Reply, move rules, and undo", () => {
  it("shows Primary, Social, Promotions, Updates, Needs Reply, Spam; hides Forums when empty and NEVER shows Newsletters or Updates sub-labels as top-level tabs (AC 2)", async () => {
    const dbCategoriesWithLegacy: Category[] = [
      {
        id: "cat-important",
        slug: "important",
        name: "Important",
        description: "Legacy hidden category",
        sort_order: 0,
        is_system: true,
        is_hidden: true,
        kind: "legacy",
        color: "#f43f5e",
        icon: null,
      },
      {
        id: "cat-newsletters",
        slug: "newsletters",
        name: "Newsletters",
        description: "Removed legacy category",
        sort_order: 99,
        is_system: true,
        is_hidden: true,
        kind: "legacy",
        color: "#a78bfa",
        icon: null,
      },
      ...DEFAULT_SPLIT_CATEGORIES,
      SPAM_CATEGORY,
    ];
    const threads = [
      makeThread({
        id: "t-null",
        category_id: null,
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD"],
      }),
      makeThread({
        id: "t-legacy-imp",
        category_id: "important",
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD"],
      }),
      makeThread({
        id: "t-primary-nr",
        category_id: "primary",
        sub_category_id: null,
        needs_reply: true,
        needs_reply_source: "model",
        label_ids: ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={dbCategoriesWithLegacy}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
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

    // Forums is hidden because there are no Forums threads
    expect([...splitLabels, spamLabel]).toEqual([
      "Primary",
      "Social",
      "Promotions",
      "Updates",
      "Needs Reply",
      "Spam",
    ]);
    for (const forbidden of [
      "Forums",
      "Important",
      "Other",
      "Newsletters",
      "Receipts",
      "Shipping",
      "Security",
      "Notifications",
    ]) {
      expect(splitLabels).not.toContain(forbidden);
    }

    // Legacy null / important threads remain safely visible in All Inbox
    expect(container.querySelector('[data-thread-id="t-null"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-legacy-imp"]')).not.toBeNull();

    // Pressing 5 jumps to Needs Reply; pressing 9 jumps straight to Spam
    await press("5");
    expect(container.querySelector(".list-title")?.textContent).toBe("Needs Reply");
    await press("9");
    expect(container.querySelector(".list-title")?.textContent).toBe("Spam");
  });

  it("shows Forums tab ONLY when non-empty below Needs Reply and jumps to it with digit 6 (AC 2, AC 13)", async () => {
    const threads = [
      makeThread({
        id: "t-primary",
        category_id: "primary",
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD"],
      }),
      makeThread({
        id: "t-forums",
        category_id: "forums",
        sub_category_id: null,
        subject: "Rust mailing list digest",
        label_ids: ["INBOX", "UNREAD", "CATEGORY_FORUMS"],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="primary"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });

    const splitLabels = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".nav-category-item .truncate"),
    ).map((el) => el.textContent?.trim());
    expect(splitLabels).toEqual([
      "Primary",
      "Social",
      "Promotions",
      "Updates",
      "Needs Reply",
      "Forums",
    ]);

    await press("5");
    expect(container.querySelector(".list-title")?.textContent).toBe("Needs Reply");

    await press("6");
    expect(container.querySelector(".list-title")?.textContent).toBe("Forums");
    expect(container.querySelector('[data-thread-id="t-forums"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-primary"]')).toBeNull();
  });

  it("renders Updates sub-label bar ONLY on Updates tab and navigates all 4 sub-labels by keyboard (AC 3, AC 13)", async () => {
    const threads = [
      makeThread({
        id: "t-primary-1",
        category_id: "primary",
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD"],
      }),
      makeThread({
        id: "t-upd-receipt",
        category_id: "updates",
        sub_category_id: "receipts",
        subject: "Receipt from Acme Store",
      }),
      makeThread({
        id: "t-upd-ship",
        category_id: "updates",
        sub_category_id: "shipping",
        subject: "Your package is out for delivery",
      }),
      makeThread({
        id: "t-upd-sec",
        category_id: "updates",
        sub_category_id: "security",
        subject: "New sign-in detected",
      }),
      makeThread({
        id: "t-upd-notif",
        category_id: "updates",
        sub_category_id: "notifications",
        subject: "Build passed on main",
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="primary"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      );
    });

    // Primary must NOT have a sub-label bar
    expect(container.querySelector('[data-testid="updates-sublabel-bar"]')).toBeNull();

    // Switch to Updates with digit 4
    await press("4");
    const subBar = container.querySelector('[data-testid="updates-sublabel-bar"]');
    expect(subBar).not.toBeNull();

    const subTabs = Array.from(
      subBar!.querySelectorAll<HTMLButtonElement>(".updates-sublabel-tab"),
    );
    expect(subTabs.map((b) => b.getAttribute("data-testid"))).toEqual([
      "updates-sublabel-all",
      "updates-sublabel-receipts",
      "updates-sublabel-shipping",
      "updates-sublabel-security",
      "updates-sublabel-notifications",
    ]);

    // All 4 Updates threads visible in All Updates
    expect(container.querySelector('[data-thread-id="t-upd-receipt"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-ship"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-sec"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-notif"]')).not.toBeNull();

    // ']' cycles from All -> Receipts
    await press("]");
    expect(container.querySelector('[data-thread-id="t-upd-receipt"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-ship"]')).toBeNull();

    // ']' again -> Shipping
    await press("]");
    expect(container.querySelector('[data-thread-id="t-upd-ship"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-receipt"]')).toBeNull();

    // Alt+3 -> Security (via code Digit3 as on macOS Option+3)
    await press("£", document, { altKey: true, code: "Digit3" });
    expect(container.querySelector('[data-thread-id="t-upd-sec"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-ship"]')).toBeNull();

    // Alt+4 -> Notifications
    await press("4", document, { altKey: true, code: "Digit4" });
    expect(container.querySelector('[data-thread-id="t-upd-notif"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-sec"]')).toBeNull();

    // Alt+0 -> back to All Updates
    await press("0", document, { altKey: true, code: "Digit0" });
    expect(container.querySelector('[data-thread-id="t-upd-receipt"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-notif"]')).not.toBeNull();

    // Switching to Social (2), Promotions (3), or Needs Reply (5) hides sub-label bar
    await press("2");
    expect(container.querySelector('[data-testid="updates-sublabel-bar"]')).toBeNull();
    await press("5");
    expect(container.querySelector('[data-testid="updates-sublabel-bar"]')).toBeNull();
  });

  it("shows Needs Reply cross-category view, keeps flagged threads in their own tab with a badge, and toggles Needs Reply with undo (AC 5, AC 11)", async () => {
    const enqueueOp = vi.fn(async (req) => ({
      id: "op-nr-1",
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
    const undoOp = vi.fn(async (opId: string) => ({
      id: `undo-${opId}`,
      account_id: "acc-1",
      thread_id: "t-upd-normal",
      kind: "set_needs_reply" as const,
      payload_json: null,
      status: "undone" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-15T14:00:00Z",
      created_at: "2026-12-15T14:00:00Z",
      updated_at: "2026-12-15T14:00:00Z",
    }));

    const threads = [
      makeThread({
        id: "t-prim-flagged",
        category_id: "primary",
        sub_category_id: null,
        needs_reply: true,
        needs_reply_source: "rule",
        subject: "Question about Q4 budget",
        label_ids: ["INBOX", "UNREAD", "CATEGORY_PERSONAL"],
      }),
      makeThread({
        id: "t-upd-flagged",
        category_id: "updates",
        sub_category_id: "security",
        needs_reply: true,
        needs_reply_source: "sender_rule",
        subject: "Please sign NDA",
      }),
      makeThread({
        id: "t-upd-normal",
        category_id: "updates",
        sub_category_id: "receipts",
        needs_reply: false,
        subject: "Cloud invoice #9",
      }),
      makeThread({
        id: "t-spam-flagged",
        category_id: "spam",
        sub_category_id: null,
        needs_reply: true,
        label_ids: ["SPAM"],
        subject: "Spam pretending to need reply",
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="primary"
          api={{ enqueueOp, undoOp }}
        />,
      );
    });

    // Primary still contains t-prim-flagged AND renders a visible Needs Reply badge
    const primaryRow = container.querySelector('[data-thread-id="t-prim-flagged"]')!;
    expect(primaryRow).not.toBeNull();
    expect(primaryRow.querySelector('[data-testid="needs-reply-badge"]')).not.toBeNull();

    // Updates still contains t-upd-flagged with Needs Reply badge
    await press("4");
    const updFlaggedRow = container.querySelector('[data-thread-id="t-upd-flagged"]')!;
    expect(updFlaggedRow).not.toBeNull();
    expect(updFlaggedRow.querySelector('[data-testid="needs-reply-badge"]')).not.toBeNull();

    // Needs Reply tab (digit 5) lists BOTH flagged threads from Primary & Updates, excludes spam & unflagged
    await press("5");
    expect(container.querySelector('[data-thread-id="t-prim-flagged"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-flagged"]')).not.toBeNull();
    expect(container.querySelector('[data-thread-id="t-upd-normal"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-spam-flagged"]')).toBeNull();

    // Switch back to Updates, select t-upd-normal, flag it as Needs Reply via v -> n
    await press("4");
    const normalRow = container.querySelector<HTMLElement>('[data-thread-id="t-upd-normal"]')!;
    await act(async () => {
      normalRow.click();
    });
    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    expect(picker).not.toBeNull();
    await press("n", picker);

    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-upd-normal",
        kind: "set_needs_reply",
        payload_json: { needs_reply: true },
      }),
    );

    // Thread stays in Updates AND now shows the Needs Reply badge
    const updatedNormalRow = container.querySelector('[data-thread-id="t-upd-normal"]')!;
    expect(updatedNormalRow).not.toBeNull();
    expect(updatedNormalRow.querySelector('[data-testid="needs-reply-badge"]')).not.toBeNull();

    // Pressing z undoes the Needs Reply flag
    await press("z");
    expect(undoOp).toHaveBeenCalledWith("op-nr-1");
    expect(
      container
        .querySelector('[data-thread-id="t-upd-normal"]')!
        .querySelector('[data-testid="needs-reply-badge"]'),
    ).toBeNull();
  });

  it("v + key inside Updates creates a sender rule, re-files same-sender Updates sibling, shows toast toggle, and z undoes both (AC 11)", async () => {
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
        category_id: "updates",
        sub_category_id: "notifications",
        participants: [{ name: "Acme Billing", email: "billing@acme-demo.example" }],
      }),
      makeThread({
        id: "t-2",
        subject: "Monthly Statement #100",
        category_id: "updates",
        sub_category_id: "notifications",
        participants: [{ name: "Acme Billing", email: "billing@acme-demo.example" }],
      }),
      makeThread({
        id: "t-3",
        subject: "Build passed",
        category_id: "updates",
        sub_category_id: "notifications",
        participants: [{ name: "CI", email: "ci@northstar-demo.example" }],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="updates"
          api={api}
        />,
      );
    });

    // Narrow to Notifications sub-label (Alt+4)
    await press("4", document, { altKey: true, code: "Digit4" });

    // Press v -> MoveCategoryPicker opens (inside Updates, 1 = Receipts) -> press 1
    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    expect(picker).not.toBeNull();
    await press("1", picker);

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

    // Both t-1 and same-sender Updates sibling t-2 moved out of Notifications sub-label
    expect(container.querySelector('[data-thread-id="t-1"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-2"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-3"]')).not.toBeNull();

    // Toast shows move + "Always for this sender" toggle active + Undo (Z)
    const toast = container.querySelector(".toast.visible");
    expect(toast?.textContent).toContain("Moved to Receipts");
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

  it("treats top-level tab moves on Gmail accounts as local overrides only (no sender rule, no sibling refile) (AC 11)", async () => {
    const enqueueOp = vi.fn(async (req) => ({
      id: "op-gmail-local-1",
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
    const undoOp = vi.fn(async (opId: string) => ({
      id: `undo-${opId}`,
      account_id: "acc-1",
      thread_id: "t-promo-1",
      kind: "move_category" as const,
      payload_json: null,
      status: "undone" as const,
      attempts: 0,
      max_attempts: 3,
      last_error: null,
      available_at: "2026-12-15T14:00:00Z",
      created_at: "2026-12-15T14:00:00Z",
      updated_at: "2026-12-15T14:00:00Z",
    }));

    const threads = [
      makeThread({
        id: "t-promo-1",
        subject: "Spring drop",
        category_id: "promotions",
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
        participants: [{ name: "Shop", email: "deals@shop-demo.example" }],
      }),
      makeThread({
        id: "t-promo-sibling",
        subject: "Winter drop",
        category_id: "promotions",
        sub_category_id: null,
        label_ids: ["INBOX", "UNREAD", "CATEGORY_PROMOTIONS"],
        participants: [{ name: "Shop", email: "deals@shop-demo.example" }],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="promotions"
          api={{ enqueueOp, undoOp }}
        />,
      );
    });

    // Open picker -> shows local override note on Tabs group -> press 1 (Primary)
    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    expect(picker.textContent).toContain("Local override only · Gmail decides this tab");
    await press("1", picker);

    expect(enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t-promo-1",
        kind: "move_category",
        payload_json: {
          category_id: "primary",
          create_sender_rule: false,
          refile_siblings: false,
        },
      }),
    );

    // Only t-promo-1 moved; sibling stays in Promotions
    expect(container.querySelector('[data-thread-id="t-promo-1"]')).toBeNull();
    expect(container.querySelector('[data-thread-id="t-promo-sibling"]')).not.toBeNull();

    // Toast notes local override only and does NOT offer Always-for-sender toggle
    const toast = container.querySelector(".toast.visible");
    expect(toast?.textContent).toContain("Local override only");
    expect(toast?.textContent).not.toContain("teaches Gmail");
    expect(container.querySelector('[data-testid="toast-always-sender-toggle"]')).toBeNull();

    // Undo restores t-promo-1
    await press("z");
    expect(undoOp).toHaveBeenCalledWith("op-gmail-local-1");
    expect(container.querySelector('[data-thread-id="t-promo-1"]')).not.toBeNull();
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
      category_id: "updates",
      sub_category_id: "notifications",
      participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
    });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[swappaThread]}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="updates"
          api={api}
        />,
      );
    });

    await press("v");
    const picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("1", picker); // Receipts (Updates sub-label)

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
        category_id: "receipts",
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
      category_id: "updates",
      sub_category_id: "notifications",
      participants: [
        { name: "Alex", email: "alex@hearth-demo.example" },
        { name: "Partner", email: "partner@vendor-demo.example" },
      ],
    });
    const noteToSelf = makeThread({
      id: "t-self-only",
      subject: "Grocery list",
      category_id: "updates",
      sub_category_id: "notifications",
      participants: [{ name: "Alex", email: "alex@hearth-demo.example" }],
    });

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={[userInitiated, noteToSelf]}
          accounts={ACCOUNTS}
          accountTabSources={GMAIL_TAB_SOURCES}
          initialCategoryId="updates"
          api={{ enqueueOp, undoOp: vi.fn() }}
        />,
      );
    });

    // Move user-initiated thread to Receipts (1 inside Updates) -> rule for counterparty, NEVER self-email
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
          category_id: "receipts",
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
    await press("2", picker); // Shipping

    const selfCall = enqueueOp.mock.calls.find(
      ([req]) => req.thread_id === "t-self-only" && req.kind === "move_category",
    )?.[0];
    expect(selfCall?.payload_json).toEqual({ category_id: "shipping" });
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
        category_id: "updates",
        sub_category_id: "notifications",
        participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
      }),
      makeThread({
        id: "t-race-sibling",
        subject: "Promo digest",
        category_id: "updates",
        sub_category_id: "notifications",
        participants: [{ name: "Swappa", email: "no-reply@swappa.com" }],
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={threads}
          accounts={ACCOUNTS}
          accountTabSources={HEARTH_TAB_SOURCES}
          initialCategoryId="updates"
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

    // Narrow to Notifications sub-label so sibling departure/restoration is observable
    await press("4", document, { altKey: true, code: "Digit4" });

    // 1. Click "Only this thread" BEFORE enqueueOp resolves
    await press("v");
    let picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("1", picker); // Receipts

    // Sibling optimistically left Notifications sub-label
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
          category_id: "receipts",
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

    // 2. Now move t-race-sibling to Shipping (2) and click "This subject only" BEFORE enqueueOp resolves
    await press("v");
    picker = container.querySelector<HTMLElement>(
      '[role="dialog"][aria-label="Move to Category"]',
    )!;
    await press("2", picker); // Shipping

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
          category_id: "shipping",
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
        category_id: "shipping",
        source: "correction",
        subject_pattern: expect.any(String),
      }),
    );
  });

  it("demo reclassify blocks automated Swappa/DocuSign mail from needs_reply, applies learned corrections, splits Updates locally, and honors account_id", () => {
    const selfEmails = BROWSER_DEMO_ACCOUNTS.map((a) => a.email);
    const humanThread = BROWSER_DEMO_THREADS.find((t) => t.id === "thr-demo-1")!;
    const swappaThread = BROWSER_DEMO_THREADS.find((t) => t.id === "thr-demo-2")!;
    const docusignThread = BROWSER_DEMO_THREADS.find((t) => t.id === "thr-demo-esig")!;
    const promoWithPaymentWord: Thread = makeThread({
      id: "thr-promo-card",
      subject: "Limited-time offer: 20% off statement accessories",
      snippet: "Save 20% with code SAVE20.",
      label_ids: ["INBOX", "CATEGORY_PROMOTIONS"],
    });
    const receiptUpdate: Thread = makeThread({
      id: "thr-upd-rec",
      subject: "Your invoice #512 is ready",
      snippet: "Payment processed for $49.00",
      label_ids: ["INBOX", "CATEGORY_UPDATES"],
    });

    const swappaDecision = classifyDemoThread(
      swappaThread,
      BROWSER_DEMO_SENDER_RULES,
      selfEmails,
    );
    expect(swappaDecision.needs_reply).toBe(false);
    expect(swappaDecision.needs_reply_source).toBeNull();

    const docusignDecision = classifyDemoThread(
      docusignThread,
      BROWSER_DEMO_SENDER_RULES,
      selfEmails,
    );
    expect(docusignDecision.needs_reply).toBe(false);
    expect(docusignDecision.needs_reply_source).toBeNull();

    // Non-bulk human question still gets needs_reply = true
    const humanDecision = classifyDemoThread(
      humanThread,
      BROWSER_DEMO_SENDER_RULES,
      selfEmails,
    );
    expect(humanDecision.needs_reply).toBe(true);
    expect(humanDecision.needs_reply_source).toBe("model");

    // Learned correction targeting needs-reply still flags matching threads
    const learnedNeedsReplyDecision = classifyDemoThread(
      docusignThread,
      [
        ...BROWSER_DEMO_SENDER_RULES,
        {
          id: "rule-demo-corr-nr",
          account_id: docusignThread.account_id,
          sender_key: "dse@docusign.net",
          subject_pattern: null,
          category_id: "needs-reply",
          source: "correction",
          hit_count: 1,
          last_used_at: null,
          created_at: 1734100000,
        },
      ],
      selfEmails,
    );
    expect(learnedNeedsReplyDecision.needs_reply).toBe(true);
    expect(learnedNeedsReplyDecision.needs_reply_source).toBe("sender_rule");

    // Gmail CATEGORY_PROMOTIONS maps to promotions with no sub-label
    const promoDecision = classifyDemoThread(
      promoWithPaymentWord,
      BROWSER_DEMO_SENDER_RULES,
      selfEmails,
    );
    expect(promoDecision.category_id).toBe("promotions");
    expect(promoDecision.sub_category_id).toBeNull();

    // Gmail CATEGORY_UPDATES splits locally into one of the 4 Updates sub-labels
    const receiptDecision = classifyDemoThread(
      receiptUpdate,
      BROWSER_DEMO_SENDER_RULES,
      selfEmails,
    );
    expect(receiptDecision.category_id).toBe("updates");
    expect(receiptDecision.sub_category_id).toBe("receipts");

    // Account-scoped correction rule does NOT bleed across accounts
    const wrongAccountThread = makeThread({
      id: "thr-wrong-acc",
      account_id: "acc-demo-work",
      subject: "General update",
      snippet: "Status notice.",
      participants: [{ name: "Northstar", email: "billing@northstar-demo.example" }],
    });
    expect(
      classifyDemoThread(wrongAccountThread, BROWSER_DEMO_SENDER_RULES, selfEmails)
        .sub_classification_source,
    ).not.toBe("sender_rule");
  });
});
