// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Category, FetchedThread, Message, Thread } from "../../../contracts";
import { buildCommandPaletteItems } from "../../inbox/commandPaletteModel";
import { VirtualizedThreadList } from "../../inbox/VirtualizedThreadList";
import { DEFAULT_APP_CONFIG } from "../../settings/configUtils";
import { NotificationsSettings } from "../../settings/NotificationsSettings";
import { ThreadView } from "../ThreadView";
import {
  extractTextForOtpFromHtml,
  extractVerificationCodeFromMessages,
  extractVerificationCodeFromText,
  extractVerificationCodeFromThread,
} from "../verificationCode";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const NOW = "2026-12-23T12:00:00Z";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "t-otp-1",
    account_id: "acct-1",
    provider_thread_id: "pt-otp-1",
    subject: "Your Acme verification code",
    snippet: "Use verification code 482910 to sign in.",
    participants: [{ name: "Acme Security", email: "no-reply@example.com" }],
    category_id: "cat-updates",
    sub_category_id: "cat-security",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    last_message_at: NOW,
    message_count: 1,
    label_ids: ["INBOX"],
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: "m-otp-1",
    thread_id: "t-otp-1",
    account_id: "acct-1",
    provider_message_id: "pm-otp-1",
    from_addr: { name: "Acme Security", email: "no-reply@example.com" },
    to_addrs: [{ name: "Alex", email: "alex@example.com" }],
    cc_addrs: [],
    bcc_addrs: [],
    subject: "Your Acme verification code",
    snippet: "Use verification code 482910 to sign in.",
    body_text: "Your one-time verification code is 482910. It expires in 10 minutes.",
    body_html: null,
    sent_at: NOW,
    is_unread: true,
    is_draft: false,
    has_attachments: false,
    label_ids: ["INBOX"],
    created_at: NOW,
    ...overrides,
  };
}

const SAMPLE_ACCOUNT: Account = {
  id: "acct-1",
  provider: "gmail",
  email: "alex@example.com",
  display_name: "Alex",
  created_at: NOW,
  updated_at: NOW,
};

const SAMPLE_CATEGORIES: Category[] = [
  { id: "cat-primary", slug: "primary", name: "Primary", sort_order: 1, is_system: true },
  { id: "cat-updates", slug: "updates", name: "Updates", sort_order: 2, is_system: true },
];

describe("verificationCode extraction", () => {
  it("extracts Google G-XXXXXX codes and normalizes away the G- prefix", () => {
    const res = extractVerificationCodeFromText({
      subject: "Google verification code",
      text: "G-482910 is your Google verification code.",
    });
    expect(res).toEqual({ code: "482910", raw: "G-482910", source: "body" });
  });

  it("extracts code-before-label from subject lines", () => {
    const res = extractVerificationCodeFromText({
      subject: "849201 is your Acme login code",
      text: "Enter this code to finish signing in.",
    });
    expect(res).toEqual({ code: "849201", raw: "849201", source: "subject" });
  });

  it("extracts label-before-code with intermediate service phrase", () => {
    const res = extractVerificationCodeFromText({
      subject: "Sign-in request",
      text: "Your verification code for GitHub is 739104. It expires in 15 minutes.",
    });
    expect(res?.code).toBe("739104");
  });

  it("supports 4-digit, 7-digit, and 8-digit numeric codes", () => {
    expect(
      extractVerificationCodeFromText({
        subject: "Your PIN",
        text: "Your one-time passcode is 5920.",
      })?.code,
    ).toBe("5920");

    expect(
      extractVerificationCodeFromText({
        subject: "Microsoft account security code",
        text: "Security code: 4829101",
      })?.code,
    ).toBe("4829101");

    expect(
      extractVerificationCodeFromText({
        subject: "Authentication code",
        text: "Your 2FA code is 12345678.",
      })?.code,
    ).toBe("12345678");
  });

  it("normalizes space-grouped and hyphen-grouped numeric codes", () => {
    expect(
      extractVerificationCodeFromText({
        subject: "Apple Account Code",
        text: "Your Apple Account Code is: 391 847. Do not share it.",
      })?.code,
    ).toBe("391847");

    expect(
      extractVerificationCodeFromText({
        subject: "Login verification",
        text: "Use verification code 482-910 to sign in.",
      })?.code,
    ).toBe("482910");

    expect(
      extractVerificationCodeFromText({
        subject: "One-time passcode",
        text: "Your one-time passcode is 12 34 56.",
      })?.code,
    ).toBe("123456");
  });

  it("extracts uppercase alphanumeric OTP codes including Slack and Steam formats", () => {
    expect(
      extractVerificationCodeFromText({
        subject: "Slack confirmation code: X7K-9M2",
        text: "Enter this code to sign in to your workspace.",
      })?.code,
    ).toBe("X7K-9M2");

    expect(
      extractVerificationCodeFromText({
        subject: "Steam Guard",
        text: "Here is the Steam Guard code you need to login to account alex: K7M9P",
      })?.code,
    ).toBe("K7M9P");

    expect(
      extractVerificationCodeFromText({
        subject: "Verify your account",
        text: "Your authentication code is A7K9M2.",
      })?.code,
    ).toBe("A7K9M2");
  });

  it("extracts standalone-line OTP codes separated from the prompt text", () => {
    const res = extractVerificationCodeFromText({
      subject: "Your Amazon verification code",
      text: [
        "To authenticate, please use the following One Time Password (OTP):",
        "",
        "592041",
        "",
        "Don't share this OTP with anyone.",
      ].join("\n"),
    });
    expect(res?.code).toBe("592041");
  });

  it("extracts codes from HTML tables including per-digit cells", () => {
    const tableHtml = `
      <html><head><style>.code{color:#123456;}</style></head>
      <body>
        <p>Enter this verification code to sign in:</p>
        <table><tr><td>4</td><td>8</td><td>2</td><td>9</td><td>1</td><td>0</td></tr></table>
      </body></html>
    `;
    expect(extractTextForOtpFromHtml(tableHtml)).toContain("4 8 2 9 1 0");
    expect(
      extractVerificationCodeFromText({
        subject: "Sign-in verification",
        html: tableHtml,
      })?.code,
    ).toBe("482910");

    const labelCellHtml = `
      <table><tr><td>Verification code:</td><td><strong>619402</strong></td></tr></table>
    `;
    expect(
      extractVerificationCodeFromText({
        subject: "Security alert",
        html: labelCellHtml,
      })?.code,
    ).toBe("619402");
  });

  it("extracts imperative verb-before-code phrasing", () => {
    expect(
      extractVerificationCodeFromText({
        subject: "Verify your email",
        text: "Use 482910 to verify your email address.",
      })?.code,
    ).toBe("482910");
  });

  it("extracts from Hearth Mail's synthetic security alert fixture", () => {
    const res = extractVerificationCodeFromText({
      subject: "Security alert: New sign-in on MacBook Pro — verification code 482910",
      snippet: "Use verification code 482910 to confirm your new sign-in.",
      text: "We noticed a new sign-in on MacBook Pro. Your one-time verification code is 482910. If this wasn't you, reset your password.",
    });
    expect(res?.code).toBe("482910");
  });

  it("prefers the newest non-draft message in a multi-message thread", () => {
    const older = makeMessage({
      id: "m-1",
      body_text: "Your verification code is 111222.",
      sent_at: "2026-12-23T11:55:00Z",
    });
    const newer = makeMessage({
      id: "m-2",
      body_text: "Your verification code is 999444.",
      sent_at: "2026-12-23T12:00:00Z",
    });
    const draft = makeMessage({
      id: "m-3",
      is_draft: true,
      body_text: "Draft reply without code",
      sent_at: "2026-12-23T12:01:00Z",
    });
    const res = extractVerificationCodeFromMessages([older, newer, draft], makeThread());
    expect(res?.code).toBe("999444");
  });

  it("rejects common false positives (orders, flights, promos, years, phones, ZIPs, URLs)", () => {
    // Order & currency
    expect(
      extractVerificationCodeFromText({
        subject: "Order confirmation #482910",
        text: "Thank you for your order confirmation #482910. Order total: $1299.00.",
      }),
    ).toBeNull();

    // Travel / flight confirmation code
    expect(
      extractVerificationCodeFromText({
        subject: "Your flight confirmation code: K7M9P2",
        text: "Check-in opens 24 hours before departure. Airline itinerary for passenger Alex.",
      }),
    ).toBeNull();

    // Promo / coupon code
    expect(
      extractVerificationCodeFromText({
        subject: "Save 25% today!",
        text: "Use promo code SAVE2026 at checkout to confirm your discount.",
      }),
    ).toBeNull();

    // Security alert with only a date/year and copyright
    expect(
      extractVerificationCodeFromText({
        subject: "Security alert: Password changed",
        text: "Your password was updated on Dec 23, 2026.\n\n© 2026 Acme Corp, San Francisco, CA 94105",
      }),
    ).toBeNull();

    // Phone number
    expect(
      extractVerificationCodeFromText({
        subject: "Verify your account",
        text: "Call 800-555-0199 to verify your account security settings.",
      }),
    ).toBeNull();

    // URL query parameter only
    expect(
      extractVerificationCodeFromText({
        subject: "Verify your email",
        text: "Click https://example.com/verify?code=482910 to verify your email address.",
      }),
    ).toBeNull();

    // Email address with digits
    expect(
      extractVerificationCodeFromText({
        subject: "Verify your account",
        text: "Reply to user482910@example.com if you did not request this verification code.",
      }),
    ).toBeNull();
  });

  it("suppresses extraction on spam and high phishing risk threads", () => {
    const spamThread = makeThread({
      id: "t-spam",
      category_id: "cat-spam",
      label_ids: ["SPAM"],
    });
    expect(extractVerificationCodeFromThread(spamThread)).toBeNull();
    expect(extractVerificationCodeFromMessages([makeMessage()], spamThread)).toBeNull();

    const phishingThread = makeThread({
      id: "t-phish",
      decision_signals: { phishing_risk: 0.88 },
    });
    expect(extractVerificationCodeFromThread(phishingThread)).toBeNull();
    expect(extractVerificationCodeFromMessages([makeMessage()], phishingThread)).toBeNull();
  });
});

describe("VerificationCodeCard in ThreadView", () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders 1-click verification code banner and copies code on click", async () => {
    const thread = makeThread();
    const fetched: FetchedThread = {
      thread,
      messages: [makeMessage()],
      labels: [],
    };
    const onCopyVerificationCode = vi.fn();

    await act(async () => {
      root.render(
        <ThreadView
          thread={fetched}
          account={SAMPLE_ACCOUNT}
          onCopyVerificationCode={onCopyVerificationCode}
        />,
      );
    });

    const banner = container.querySelector('[data-testid="thread-otp-banner"]');
    expect(banner).not.toBeNull();
    expect(container.querySelector('[data-testid="thread-otp-code"]')?.textContent).toBe(
      "482910",
    );

    const copyBtn = container.querySelector(
      '[data-testid="thread-otp-copy-btn"]',
    ) as HTMLButtonElement;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.textContent).toContain("Copy code");

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("482910");
    expect(onCopyVerificationCode).toHaveBeenCalledWith(thread, "482910");
    expect(copyBtn.textContent).toContain("Copied");

    await act(async () => {
      vi.advanceTimersByTime(2100);
    });
    expect(copyBtn.textContent).toContain("Copy code");
  });

  it("hides verification code banner on spam and non-OTP threads", async () => {
    const nonOtpThread = makeThread({
      id: "t-regular",
      subject: "Q4 planning notes",
      snippet: "Let's meet Tuesday at 10am.",
    });
    const nonOtpFetched: FetchedThread = {
      thread: nonOtpThread,
      messages: [
        makeMessage({
          subject: "Q4 planning notes",
          body_text: "Let's meet Tuesday at 10am.",
          snippet: "Let's meet Tuesday at 10am.",
        }),
      ],
      labels: [],
    };

    await act(async () => {
      root.render(<ThreadView thread={nonOtpFetched} account={SAMPLE_ACCOUNT} />);
    });
    expect(container.querySelector('[data-testid="thread-otp-banner"]')).toBeNull();

    const spamFetched: FetchedThread = {
      thread: makeThread({ id: "t-spam-2", label_ids: ["SPAM"], category_id: "cat-spam" }),
      messages: [makeMessage()],
      labels: [],
    };
    await act(async () => {
      root.render(<ThreadView thread={spamFetched} account={SAMPLE_ACCOUNT} isSpam />);
    });
    expect(container.querySelector('[data-testid="thread-otp-banner"]')).toBeNull();
  });
});

describe("VirtualizedThreadList & Command Palette OTP integration", () => {
  let container: HTMLDivElement;
  let root: Root;
  let writeText: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("renders 1-click copy pill in thread list row without selecting the row on click", async () => {
    const otpThread = makeThread({
      id: "t-list-otp",
      subject: "Your Acme verification code",
      snippet: "Use verification code 482910 to sign in.",
    });
    const normalThread = makeThread({
      id: "t-list-normal",
      subject: "Lunch tomorrow?",
      snippet: "Want to grab tacos at noon?",
    });

    const onSelectThread = vi.fn();
    const onCopyVerificationCode = vi.fn();

    await act(async () => {
      root.render(
        <VirtualizedThreadList
          threads={[otpThread, normalThread]}
          categories={SAMPLE_CATEGORIES}
          accounts={[SAMPLE_ACCOUNT]}
          selectedThreadId={null}
          activeCategoryName="Inbox"
          onSelectThread={onSelectThread}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
          onCopyVerificationCode={onCopyVerificationCode}
        />,
      );
    });

    const chip = container.querySelector(
      '[data-testid="otp-copy-chip-t-list-otp"]',
    ) as HTMLButtonElement | null;
    expect(chip).not.toBeNull();
    expect(chip?.textContent).toContain("482910");
    expect(container.querySelector('[data-testid="otp-copy-chip-t-list-normal"]')).toBeNull();

    await act(async () => {
      chip?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("482910");
    expect(onCopyVerificationCode).toHaveBeenCalledWith(otpThread, "482910");
    expect(onSelectThread).not.toHaveBeenCalled();
    expect(chip?.textContent).toContain("Copied");
  });

  it("exposes Copy code in right-click context menu for OTP threads", async () => {
    const otpThread = makeThread({
      id: "t-ctx-otp",
      subject: "Your verification code is 739104",
      snippet: "Expires in 10 minutes.",
    });
    const onCopyVerificationCode = vi.fn();

    await act(async () => {
      root.render(
        <VirtualizedThreadList
          threads={[otpThread]}
          categories={SAMPLE_CATEGORIES}
          accounts={[SAMPLE_ACCOUNT]}
          selectedThreadId={otpThread.id}
          activeCategoryName="Inbox"
          onSelectThread={vi.fn()}
          onArchiveThread={vi.fn()}
          onToggleStarThread={vi.fn()}
          onCopyVerificationCode={onCopyVerificationCode}
        />,
      );
    });

    const row = container.querySelector('[data-thread-id="t-ctx-otp"]') as HTMLElement;
    expect(row).not.toBeNull();

    await act(async () => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 }),
      );
    });

    const menuItem = document.body.querySelector(
      '[data-testid="context-copy-otp-item"]',
    ) as HTMLButtonElement | null;
    expect(menuItem).not.toBeNull();
    expect(menuItem?.textContent).toContain("Copy code 739104");

    await act(async () => {
      menuItem?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("739104");
    expect(onCopyVerificationCode).toHaveBeenCalledWith(otpThread, "739104");
  });

  it("includes Copy Verification Code in Command Palette when selected thread has a code", () => {
    const otpThread = makeThread({ id: "t-cmd-otp" });
    const onCopyVerificationCode = vi.fn();

    const items = buildCommandPaletteItems({
      selectedThread: otpThread,
      categories: SAMPLE_CATEGORIES,
      accounts: [SAMPLE_ACCOUNT],
      canUndo: false,
      verificationCode: "482910",
      onCopyVerificationCode,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });

    const copyItem = items.find((item) => item.id === "copy-verification-code");
    expect(copyItem).toBeDefined();
    expect(copyItem?.label).toBe("Copy Verification Code (482910)");
    copyItem?.run();
    expect(onCopyVerificationCode).toHaveBeenCalledWith(otpThread, "482910");
  });

  it("exposes Verification code alerts toggle in NotificationsSettings", async () => {
    const onChange = vi.fn();
    await act(async () => {
      root.render(
        <NotificationsSettings
          config={DEFAULT_APP_CONFIG}
          accounts={[SAMPLE_ACCOUNT]}
          categories={SAMPLE_CATEGORIES}
          onChange={onChange}
        />,
      );
    });

    const toggle = container.querySelector(
      '[data-testid="notifications-verification-codes-toggle"]',
    ) as HTMLButtonElement | null;
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle?.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].notifications.verification_codes).toBe(false);
  });
});
