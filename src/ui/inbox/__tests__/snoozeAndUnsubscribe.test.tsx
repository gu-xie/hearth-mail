// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SplitInboxView } from "../SplitInboxView";
import { ThreadView } from "../../thread/ThreadView";
import { parseMessageUnsubscribeInfo } from "../../thread/unsubscribe";
import { buildSnoozePresets } from "../snoozeTime";
import type { FetchedThread, Thread } from "../../../contracts";

const makeThread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
  id,
  account_id: "acc-1",
  provider_thread_id: id,
  subject: `Synthetic ${id}`,
  snippet: "Preview body",
  participants: [{ name: "Sender", email: "sender@example.com" }],
  category_id: "cat-primary",
  is_unread: true,
  is_starred: false,
  is_archived: false,
  is_trashed: false,
  snoozed_until: null,
  last_message_at: "2026-07-01T10:00:00Z",
  message_count: 1,
  label_ids: ["INBOX"],
  created_at: "2026-07-01T10:00:00Z",
  updated_at: "2026-07-01T10:00:00Z",
  ...overrides,
});

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("Snooze and One-Click Unsubscribe", () => {
  it("computes strictly future snooze presets", () => {
    const now = new Date("2026-07-15T10:15:00Z");
    const presets = buildSnoozePresets(now);
    expect(presets).toHaveLength(4);
    for (const preset of presets) {
      expect(preset.date.getTime()).toBeGreaterThan(now.getTime());
    }
  });

  it("snoozes via B shortcut, shows thread in Snoozed via sidebar, and undoes via Z", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);

    let opSeq = 0;
    const api = {
      enqueueOp: vi.fn(async (req) => ({
        id: `op-${++opSeq}`,
        account_id: req.account_id,
        thread_id: req.thread_id,
        kind: req.kind,
        status: "pending" as const,
        attempts: 0,
        max_attempts: 5,
        available_at: "2026-07-01T10:00:00Z",
        created_at: "2026-07-01T10:00:00Z",
        updated_at: "2026-07-01T10:00:00Z",
      })),
      undoOp: vi.fn(async (id: string) => ({
        id,
        account_id: "acc-1",
        thread_id: "t1",
        kind: "snooze" as const,
        status: "undone" as const,
        attempts: 0,
        max_attempts: 5,
        available_at: "2026-07-01T10:00:00Z",
        created_at: "2026-07-01T10:00:00Z",
        updated_at: "2026-07-01T10:00:00Z",
      })),
    };

    const t1 = makeThread("t1", { subject: "Follow up on contract" });
    act(() => {
      root!.render(
        <SplitInboxView threads={[t1]} categories={[]} api={api} />,
      );
    });

    // Press B to open SnoozePicker
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "b", bubbles: true }));
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="Snooze until…"]');
    expect(dialog).not.toBeNull();

    // Press 1 ("Later today") inside SnoozePicker
    act(() => {
      dialog!.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
    });
    expect(api.enqueueOp).toHaveBeenCalledWith(
      expect.objectContaining({
        thread_id: "t1",
        kind: "snooze",
        payload_json: expect.objectContaining({
          snoozed_until: expect.any(String),
        }),
      }),
    );
    expect(document.querySelector('[data-testid="sidebar-snoozed-count"]')?.textContent).toBe("1");

    // Switch to Snoozed view
    const snoozedNav = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-snoozed-nav"]')!;
    act(() => {
      snoozedNav.click();
    });
    expect(document.body.textContent).toContain("Follow up on contract");
    expect(document.querySelector('[data-testid="reader-snooze-banner"]')).not.toBeNull();

    // Press Z to undo snooze
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true }));
      await Promise.resolve();
    });
    expect(api.undoOp).toHaveBeenCalledWith("op-1");
  });

  it("parses RFC 8058 one-click HTTPS, HTTPS links, mailto, and rejects unsafe targets", () => {
    expect(
      parseMessageUnsubscribeInfo({
        "List-Unsubscribe":
          "<mailto:unsub@news.example.com>, <https://unsub.example.com/click?id=1>",
        "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
      }),
    ).toEqual({
      kind: "one_click_https",
      https_url: "https://unsub.example.com/click?id=1",
      host: "unsub.example.com",
      mailto: { to: "unsub@news.example.com", subject: null, body: null },
    });

    expect(
      parseMessageUnsubscribeInfo({
        "List-Unsubscribe": "<https://127.0.0.1/unsub>, <http://example.com/unsub>",
      }),
    ).toBeNull();

    expect(
      parseMessageUnsubscribeInfo({
        "List-Unsubscribe": "<mailto:leave@lists.example.com?subject=Leave>",
      }),
    ).toEqual({
      kind: "mailto",
      https_url: null,
      host: "lists.example.com",
      mailto: { to: "leave@lists.example.com", subject: "Leave", body: null },
    });
  });

  it("requires explicit confirmation before unsubscribing in ThreadView", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);

    const t = makeThread("t-news", { subject: "Weekly Product Digest" });
    const fetched: FetchedThread = {
      thread: t,
      labels: [],
      messages: [
        {
          id: "m1",
          thread_id: t.id,
          account_id: t.account_id,
          provider_message_id: "pm1",
          from_addr: { name: "Digest", email: "news@digest.example.com" },
          to_addrs: [{ email: "owner@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: t.subject,
          snippet: t.snippet,
          body_text: "Hello subscriber",
          body_html: null,
          sent_at: "2026-07-01T10:00:00Z",
          is_unread: true,
          is_draft: false,
          has_attachments: false,
          label_ids: ["INBOX"],
          headers_json: {
            "List-Unsubscribe": "<https://unsub.digest.example.com/oneclick>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          created_at: "2026-07-01T10:00:00Z",
        },
      ],
    };

    const onUnsubscribe = vi.fn(async () => ({
      status: "unsubscribed" as const,
      kind: "one_click_https" as const,
      host: "unsub.digest.example.com",
      http_status: 200,
    }));

    act(() => {
      root!.render(
        <ThreadView thread={fetched} onUnsubscribe={onUnsubscribe} />,
      );
    });

    const trigger = document.querySelector<HTMLButtonElement>('[data-testid="thread-unsubscribe-btn"]')!;
    expect(trigger).not.toBeNull();
    expect(onUnsubscribe).not.toHaveBeenCalled();

    act(() => {
      trigger.click();
    });
    const confirmBox = document.querySelector('[data-testid="thread-unsubscribe-confirm"]')!;
    expect(confirmBox.textContent).toContain("unsub.digest.example.com");

    const confirmBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="thread-unsubscribe-confirm-btn"]',
    )!;
    await act(async () => {
      confirmBtn.click();
      await Promise.resolve();
    });

    expect(onUnsubscribe).toHaveBeenCalledWith(
      t,
      expect.objectContaining({
        kind: "one_click_https",
        host: "unsub.digest.example.com",
      }),
      true,
    );
    expect(trigger.textContent).toBe("Unsubscribed");
  });
});
