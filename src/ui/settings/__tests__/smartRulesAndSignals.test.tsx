// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartRulesSettings } from "../SmartRulesSettings";
import { VirtualizedThreadList } from "../../inbox/VirtualizedThreadList";
import { ThreadView } from "../../thread/ThreadView";
import { MailSearch } from "../../inbox/MailSearch";
import type { AppConfig, FetchedThread, SmartRule, Thread } from "../../../contracts";

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  activeRoot = root;
  activeContainer = container;
  return container;
}

afterEach(() => {
  if (activeRoot) {
    act(() => {
      activeRoot?.unmount();
    });
    activeRoot = null;
  }
  if (activeContainer) {
    activeContainer.remove();
    activeContainer = null;
  }
});

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function makeConfig(kind: "gemini_decision" | "off" = "gemini_decision"): AppConfig {
  return {
    classifier: {
      active: kind === "gemini_decision" ? "gemini" : "off",
      fallback: [],
      timeout_ms: 4000,
      min_confidence: 0.6,
      ask_before_cloud_fallback: true,
      profiles: {
        gemini: {
          kind: "gemini_decision",
          base_url: "https://generativelanguage.googleapis.com",
          model: "gemini-decision-2",
          keychain_item: "hearth.gemini",
        },
        off: { kind: "off" },
      },
    },
    drafting: {
      active: "off",
      fallback: [],
      timeout_ms: 8000,
      ask_before_cloud_fallback: true,
      auto_draft_on_reply: false,
      profiles: { off: { kind: "off" } },
    },
    notifications: {
      enabled: true,
      accounts: [],
      categories: ["primary"],
      quiet_hours: { enabled: false, start: "22:00", end: "08:00" },
    },
    layout: {
      split_inbox: true,
      shortcut_map: "hearth",
      density: "comfortable",
      theme: "dark",
      palette: "indigo",
    },
    privacy: {
      local_only_mode: false,
      ask_before_cloud_fallback: true,
      load_remote_images_by_default: true,
    },
    updates: { auto_check: true },
    onboarding: { completed: true },
  };
}

const SAMPLE_SMART_RULE: SmartRule = {
  id: "sr-legal",
  account_id: null,
  name: "Legal & NDAs",
  description: "NDAs, vendor contracts, or legal redlines",
  color: "#059669",
  enabled: true,
  min_confidence: 0.7,
  sort_order: 0,
  created_at: "2026-12-19T00:00:00Z",
  updated_at: "2026-12-19T00:00:00Z",
};

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t-1",
    account_id: "acc-1",
    provider_thread_id: "pt-1",
    subject: "Mutual NDA redlines",
    snippet: "Please confirm section 4 by Friday.",
    participants: [{ name: "Avery Santos", email: "avery@legal.example" }],
    category_id: "cat-primary",
    sub_category_id: null,
    needs_reply: true,
    needs_reply_source: "model",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-19T12:00:00Z",
    message_count: 1,
    label_ids: ["INBOX"],
    ai_confidence: 0.96,
    ai_provider_id: "gemini",
    decision_signals: {
      urgency_score: 3.4,
      urgency_confidence: 0.88,
      phishing_risk: 0.02,
      has_deadline: true,
      smart_rule_ids: ["sr-legal"],
    },
    created_at: "2026-12-19T12:00:00Z",
    updated_at: "2026-12-19T12:00:00Z",
    ...overrides,
  };
}

describe("Decision 2 Smart Rules, Signals & Semantic Search Rerank UI", () => {
  it("creates, toggles, and deletes natural-language Smart Rules in Settings", async () => {
    const onCreate = vi.fn(async (req) => ({
      ...SAMPLE_SMART_RULE,
      id: "sr-tax",
      name: req.name,
      description: req.description,
      color: req.color,
    }));
    const onUpdate = vi.fn(async (req) => ({
      ...SAMPLE_SMART_RULE,
      id: req.id,
      enabled: Boolean(req.enabled),
    }));
    const onDelete = vi.fn(async () => {});

    const container = mount(
      <SmartRulesSettings
        config={makeConfig("gemini_decision")}
        initialRules={[SAMPLE_SMART_RULE]}
        onCreateRule={onCreate}
        onUpdateRule={onUpdate}
        onDeleteRule={onDelete}
      />,
    );

    expect(container.querySelector('[data-testid="smart-rule-row-sr-legal"]')).not.toBeNull();

    await act(async () => {
      (container.querySelector('[data-testid="smart-rule-add-btn"]') as HTMLButtonElement).click();
    });

    const nameInput = container.querySelector("#smart-rule-name") as HTMLInputElement;
    const descInput = container.querySelector("#smart-rule-description") as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, "Taxes 2026");
      setInputValue(descInput, "W-2, 1099, K-1, or CPA tax filings");
    });

    await act(async () => {
      (container.querySelector('[data-testid="smart-rule-save-btn"]') as HTMLButtonElement).click();
    });

    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="smart-rule-row-sr-tax"]')).not.toBeNull();

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Toggle Smart Rule Legal & NDAs"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onUpdate).toHaveBeenCalledWith({ id: "sr-legal", enabled: false });

    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Delete Smart Rule Legal & NDAs"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onDelete).toHaveBeenCalledWith("sr-legal");
    expect(container.querySelector('[data-testid="smart-rule-row-sr-legal"]')).toBeNull();
  });

  it("renders urgency, phishing risk, and Smart Rule badges in thread list rows", () => {
    const urgentThread = makeThread({ id: "t-urgent" });
    const phishThread = makeThread({
      id: "t-phish",
      subject: "Verify account now",
      decision_signals: {
        urgency_score: 0.5,
        phishing_risk: 0.94,
        has_deadline: false,
        smart_rule_ids: [],
      },
    });

    const container = mount(
      <VirtualizedThreadList
        threads={[urgentThread, phishThread]}
        categories={[]}
        accounts={[
          {
            id: "acc-1",
            provider: "imap",
            email: "user@example.com",
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]}
        selectedThreadId={null}
        activeCategoryName="Primary"
        smartRules={[SAMPLE_SMART_RULE]}
        onSelectThread={() => {}}
        onArchiveThread={() => {}}
        onToggleStarThread={() => {}}
      />,
    );

    expect(container.querySelector('[data-testid="urgency-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="smart-rule-pill-sr-legal"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="phishing-risk-badge"]')).not.toBeNull();
  });

  it("renders phishing caution banner and signal chips inside ThreadView", () => {
    const t = makeThread({
      decision_signals: {
        urgency_score: 3.5,
        urgency_confidence: 0.9,
        phishing_risk: 0.88,
        has_deadline: true,
        smart_rule_ids: ["sr-legal"],
      },
    });
    const fetched: FetchedThread = {
      thread: t,
      messages: [
        {
          id: "m-1",
          thread_id: t.id,
          account_id: t.account_id,
          provider_message_id: "pm-1",
          from_addr: { name: "Avery", email: "avery@legal.example" },
          to_addrs: [{ email: "user@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: t.subject,
          snippet: t.snippet,
          body_text: "Please review section 4.",
          body_html: null,
          sent_at: "2026-12-19T12:00:00Z",
          is_unread: true,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: ["INBOX"],
          created_at: "2026-12-19T12:00:00Z",
        },
      ],
      labels: [],
    };

    const container = mount(<ThreadView thread={fetched} smartRules={[SAMPLE_SMART_RULE]} />);
    expect(container.querySelector('[data-testid="thread-phishing-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-urgency-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-deadline-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-smart-rule-sr-legal"]')).not.toBeNull();
  });

  it("reorders MailSearch results via single-pass AI Rerank", async () => {
    const tA = makeThread({
      id: "t-a",
      subject: "Chicago coffee catch-up",
      snippet: "Let's meet in Chicago",
    });
    const tB = makeThread({
      id: "t-b",
      subject: "Park Hyatt Folio",
      snippet: "Chicago hotel stay $618",
    });
    const onRerank = vi.fn(async () => ({
      provider_id: "gemini",
      model: "gemini-decision-2",
      latency_ms: 215,
      leaves_device: true,
      input_tokens: 390,
      ranked: [
        { thread_id: "t-b", score: 2.9, confidence: 0.95 },
        { thread_id: "t-a", score: 0.4, confidence: 0.92 },
      ],
    }));

    const container = mount(
      <MailSearch
        open
        accounts={[]}
        threads={[tA, tB]}
        incomplete={false}
        selectedId={null}
        onRerankSearch={onRerank}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      setInputValue(searchInput, "chicago");
    });

    const btn = container.querySelector('[data-testid="mail-search-rerank-btn"]') as HTMLButtonElement;
    expect(btn).not.toBeNull();
    await act(async () => {
      btn.click();
    });

    expect(onRerank).toHaveBeenCalledTimes(1);
    expect(btn.textContent).toContain("AI ranked (215ms)");
  });
});
