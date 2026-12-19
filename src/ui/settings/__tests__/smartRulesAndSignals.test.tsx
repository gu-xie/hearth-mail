// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartRulesSettings } from "../SmartRulesSettings";
import { AiClassifierSettings } from "../AiClassifierSettings";
import { AiDraftingSettings } from "../AiDraftingSettings";
import { VirtualizedThreadList } from "../../inbox/VirtualizedThreadList";
import { SplitInboxView } from "../../inbox/SplitInboxView";
import { ThreadView } from "../../thread/ThreadView";
import { MailSearch } from "../../inbox/MailSearch";
import type { AppConfig, FetchedThread, SmartRule, Thread } from "../../../contracts";

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;

function unmountActive() {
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
}

function mount(node: React.ReactElement): HTMLDivElement {
  unmountActive();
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
  unmountActive();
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

describe("Decision 2 Smart Rules, Signals & Semantic Search UX", () => {
  it("supports 1-click starter templates, inline editing, Run on Inbox Now, toggle, and delete", async () => {
    const onCreate = vi.fn(async (req) => ({
      ...SAMPLE_SMART_RULE,
      id: "sr-taxes",
      name: req.name,
      description: req.description,
      color: req.color,
      min_confidence: req.min_confidence,
    }));
    let currentLegalRule = { ...SAMPLE_SMART_RULE };
    const onUpdate = vi.fn(async (req) => {
      currentLegalRule = {
        ...currentLegalRule,
        id: req.id,
        name: req.name ?? currentLegalRule.name,
        description: req.description ?? currentLegalRule.description,
        enabled: req.enabled ?? currentLegalRule.enabled,
        min_confidence: req.min_confidence ?? currentLegalRule.min_confidence,
      };
      return currentLegalRule;
    });
    const onDelete = vi.fn(async () => {});
    const onRun = vi.fn(async () => ({
      active_profile: "gemini",
      total_candidates: 24,
      classified: 24,
      categorized: 24,
      left_in_other: 0,
      failed: 0,
      last_error: null,
    }));

    const container = mount(
      <SmartRulesSettings
        config={makeConfig("gemini_decision")}
        initialRules={[SAMPLE_SMART_RULE]}
        onCreateRule={onCreate}
        onUpdateRule={onUpdate}
        onDeleteRule={onDelete}
        onRunOnInbox={onRun}
      />,
    );

    expect(container.querySelector('[data-testid="smart-rule-row-sr-legal"]')).not.toBeNull();

    // 1-click starter template adds Taxes & Finance immediately and prompts to apply to inbox
    await act(async () => {
      (
        container.querySelector('[data-testid="smart-rule-template-taxes"]') as HTMLButtonElement
      ).click();
    });
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="smart-rule-row-sr-taxes"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="smart-rules-apply-prompt"]')).not.toBeNull();

    // Clicking Apply to Inbox triggers batch classify and prints status
    await act(async () => {
      (
        container.querySelector('[data-testid="smart-rules-apply-now-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(onRun).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-testid="smart-rules-run-status"]')?.textContent,
    ).toContain("Updated 24 inbox threads");

    // Inline Edit updates rule name & description
    await act(async () => {
      (
        container.querySelector('[data-testid="smart-rule-edit-sr-legal"]') as HTMLButtonElement
      ).click();
    });
    const nameInput = container.querySelector("#smart-rule-name") as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, "Legal & Compliance");
    });
    await act(async () => {
      (container.querySelector('[data-testid="smart-rule-save-btn"]') as HTMLButtonElement).click();
    });
    expect(onUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ id: "sr-legal", name: "Legal & Compliance" }),
    );

    // Toggle & delete
    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Toggle Smart Rule Legal & Compliance"]',
        ) as HTMLButtonElement
      ).click();
    });
    await act(async () => {
      (
        container.querySelector(
          'button[aria-label="Delete Smart Rule Legal & Compliance"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(onDelete).toHaveBeenCalledWith("sr-legal");
    expect(container.querySelector('[data-testid="smart-rule-row-sr-legal"]')).toBeNull();
  });

  it("filters inbox threads by Urgent and Smart Rule chips in SplitInboxView", async () => {
    const urgentLegal = makeThread({ id: "t-legal", subject: "Urgent NDA review" });
    const casual = makeThread({
      id: "t-casual",
      subject: "Friday coffee",
      decision_signals: {
        urgency_score: 1.0,
        phishing_risk: 0.01,
        has_deadline: false,
        smart_rule_ids: [],
      },
    });

    const container = mount(
      <SplitInboxView
        accounts={[
          {
            id: "acc-1",
            provider: "imap",
            email: "user@example.com",
            created_at: "2026-12-19T00:00:00Z",
            updated_at: "2026-12-19T00:00:00Z",
          },
        ]}
        threads={[urgentLegal, casual]}
        categories={[]}
        initialSmartRules={[SAMPLE_SMART_RULE]}
        enableTauriEvents={false}
      />,
    );

    expect(container.querySelector('[data-testid="smart-filter-strip"]')).not.toBeNull();
    expect(container.textContent).toContain("Urgent NDA review");
    expect(container.textContent).toContain("Friday coffee");

    // Filter by Urgent -> only t-legal remains
    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-urgent"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain("Urgent NDA review");
    expect(container.textContent).not.toContain("Friday coffee");

    // Clear filter -> both return
    await act(async () => {
      (container.querySelector('[data-testid="inbox-filter-clear"]') as HTMLButtonElement).click();
    });
    expect(container.textContent).toContain("Friday coffee");

    // Filter by Smart Rule chip -> only t-legal remains
    await act(async () => {
      (
        container.querySelector(
          '[data-testid="inbox-filter-smart-rule-sr-legal"]',
        ) as HTMLButtonElement
      ).click();
    });
    expect(container.textContent).toContain("Urgent NDA review");
    expect(container.textContent).not.toContain("Friday coffee");
  });

  it("renders urgency, phishing risk, and clickable Smart Rule badges in thread list rows", () => {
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
    const onClickRule = vi.fn();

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
        onClickSmartRule={onClickRule}
        onSelectThread={() => {}}
        onArchiveThread={() => {}}
        onToggleStarThread={() => {}}
      />,
    );

    expect(container.querySelector('[data-testid="urgency-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="phishing-risk-badge"]')).not.toBeNull();
    const rulePill = container.querySelector(
      '[data-testid="smart-rule-pill-sr-legal"]',
    ) as HTMLButtonElement;
    expect(rulePill).not.toBeNull();
    act(() => {
      rulePill.click();
    });
    expect(onClickRule).toHaveBeenCalledWith("sr-legal");
  });

  it("renders actionable Move to Spam button inside ThreadView phishing banner", () => {
    const onMarkSpam = vi.fn();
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

    const container = mount(
      <ThreadView thread={fetched} smartRules={[SAMPLE_SMART_RULE]} onMarkSpam={onMarkSpam} />,
    );
    expect(container.querySelector('[data-testid="thread-phishing-banner"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-urgency-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-deadline-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-smart-rule-sr-legal"]')).not.toBeNull();

    const spamBtn = container.querySelector(
      '[data-testid="thread-phishing-mark-spam-btn"]',
    ) as HTMLButtonElement;
    expect(spamBtn).not.toBeNull();
    act(() => {
      spamBtn.click();
    });
    expect(onMarkSpam).toHaveBeenCalledWith(t);
  });

  it("surfaces zero-keyword semantic matches in MailSearch via AI Search", async () => {
    const tFolio = makeThread({
      id: "t-hyatt",
      subject: "Park Hyatt Folio",
      snippet: "Final stay total $618.40",
    });
    const onRerank = vi.fn(async () => ({
      provider_id: "gemini",
      model: "gemini-decision-2",
      latency_ms: 215,
      leaves_device: true,
      input_tokens: 390,
      ranked: [{ thread_id: "t-hyatt", score: 2.9, confidence: 0.95, thread: tFolio }],
    }));

    const container = mount(
      <MailSearch
        open
        accounts={[]}
        threads={[tFolio]}
        incomplete={false}
        selectedId={null}
        onRerankSearch={onRerank}
        onSelect={() => {}}
        onClose={() => {}}
      />,
    );

    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      // Exact local keyword search finds 0 hits for "hotel bill" in "Park Hyatt Folio"
      setInputValue(searchInput, "hotel bill");
      await new Promise((r) => setTimeout(r, 220));
    });

    const emptyAiBtn = container.querySelector(
      '[data-testid="mail-search-empty-ai-btn"]',
    ) as HTMLButtonElement;
    expect(emptyAiBtn).not.toBeNull();
    await act(async () => {
      searchInput.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });

    expect(onRerank).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Park Hyatt Folio");
  });

  it("hides 'Ask before falling back to cloud' when a cloud provider is active, and shows it for local/LAN", () => {
    const cloudConfig = makeConfig();
    const localConfig: AppConfig = {
      ...cloudConfig,
      classifier: {
        ...cloudConfig.classifier,
        active: "local-lan",
        profiles: {
          ...cloudConfig.classifier.profiles,
          "local-lan": {
            kind: "jev_compatible",
            base_url: "http://127.0.0.1:11434",
            model: "clef-flash",
          },
        },
      },
      drafting: {
        ...cloudConfig.drafting,
        active: "cloud-draft",
        profiles: {
          "cloud-draft": {
            kind: "openai_compatible",
            base_url: "https://api.openai.com/v1",
            model: "gpt-4o-mini",
            keychain_item: "hearth.openai",
          },
          "local-draft": {
            kind: "openai_compatible",
            base_url: "http://127.0.0.1:11434/v1",
            model: "qwen2.5:7b",
          },
        },
      },
    };

    const cloudClassifier = mount(
      <AiClassifierSettings config={cloudConfig} onChange={() => {}} />,
    );
    expect(
      cloudClassifier.querySelector(
        '[aria-label="Ask before falling back to cloud for classification"]',
      ),
    ).toBeNull();

    const localClassifier = mount(
      <AiClassifierSettings config={localConfig} onChange={() => {}} />,
    );
    expect(
      localClassifier.querySelector(
        '[aria-label="Ask before falling back to cloud for classification"]',
      ),
    ).not.toBeNull();

    const cloudDrafting = mount(
      <AiDraftingSettings config={localConfig} onChange={() => {}} />,
    );
    expect(
      cloudDrafting.querySelector(
        '[aria-label="Ask before falling back to cloud for drafting"]',
      ),
    ).toBeNull();

    const localDrafting = mount(
      <AiDraftingSettings
        config={{
          ...localConfig,
          drafting: { ...localConfig.drafting, active: "local-draft" },
        }}
        onChange={() => {}}
      />,
    );
    expect(
      localDrafting.querySelector(
        '[aria-label="Ask before falling back to cloud for drafting"]',
      ),
    ).not.toBeNull();
  });
});
