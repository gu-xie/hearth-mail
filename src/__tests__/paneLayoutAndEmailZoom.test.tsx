// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, AppConfig, FetchedThread, Thread } from "../contracts";
import { SplitInboxView } from "../ui/inbox/SplitInboxView";
import { buildCommandPaletteItems } from "../ui/inbox/commandPaletteModel";
import {
  DEFAULT_APP_CONFIG,
  resolvePaneLayout,
  resolveTwoPaneAfterTriage,
  resolveTwoPaneEmailZoom,
} from "../ui/settings/configUtils";
import { LayoutSettings } from "../ui/settings/LayoutSettings";
import { measureEmailDocumentHeight } from "../ui/thread/HtmlEmailBody";
import {
  applyLayoutChoice,
  describeConfiguredLayout,
} from "../ui/onboarding/firstRun";

const ACCOUNT: Account = {
  id: "acct-1",
  provider: "gmail",
  email: "alex@example.com",
  display_name: "Alex",
  avatar_url: null,
  last_sync_at: "2026-12-19T12:00:00Z",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-19T12:00:00Z",
};

function makeThread(id: string, subject: string, isUnread: boolean): Thread {
  return {
    id,
    account_id: ACCOUNT.id,
    provider_thread_id: `pt-${id}`,
    subject,
    snippet: `Preview for ${subject}`,
    participants: [
      { name: "Morgan", email: "morgan@example.com" },
      { name: "Alex", email: "alex@example.com" },
    ],
    category_id: "primary",
    label_ids: ["INBOX", ...(isUnread ? ["UNREAD"] : [])],
    is_unread: isUnread,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    last_message_at: "2026-12-19T12:00:00Z",
    created_at: "2026-12-19T12:00:00Z",
    updated_at: "2026-12-19T12:00:00Z",
    message_count: 1,
    ai_provider_id: "local",
    ai_confidence: 0.92,
    needs_reply: false,
  };
}

function makeFetched(thread: Thread): FetchedThread {
  return {
    thread,
    labels: [],
    messages: [
      {
        id: `msg-${thread.id}`,
        thread_id: thread.id,
        account_id: thread.account_id,
        provider_message_id: `pm-${thread.id}`,
        from_addr: { name: "Morgan", email: "morgan@example.com" },
        to_addrs: [{ name: "Alex", email: "alex@example.com" }],
        cc_addrs: [],
        bcc_addrs: [],
        subject: thread.subject,
        snippet: thread.snippet,
        body_text: `Body for ${thread.subject}`,
        body_html: null,
        sent_at: thread.last_message_at,
        is_unread: thread.is_unread,
        is_draft: false,
        has_attachments: false,
        label_ids: thread.label_ids,
        created_at: thread.last_message_at,
      },
    ],
  };
}

let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: 1440,
  });
  window.localStorage.clear();
  document.body.innerHTML = '<div id="app"></div>';
});

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount();
    });
    root = null;
  }
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("3-Panel Split vs 2-Panel Focus layout and 2-Panel email zoom", () => {
  it("keeps list full-width in 2-Panel mode, avoids marking unread threads read on J/K, and zooms reader when opened", async () => {
    const t1 = makeThread("t-1", "First thread", true);
    const t2 = makeThread("t-2", "Second thread", true);
    const enqueueOp = vi.fn().mockResolvedValue({
      id: "op-1",
      account_id: ACCOUNT.id,
      thread_id: t1.id,
      kind: "mark_read",
      payload_json: null,
      status: "queued",
      attempts: 0,
      last_error: null,
      created_at: "2026-12-19T12:00:00Z",
    });
    const onChangeZoom = vi.fn();

    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <SplitInboxView
          accounts={[ACCOUNT]}
          categories={[]}
          threads={[t1, t2]}
          fetchedThreadsById={{
            [t1.id]: makeFetched(t1),
            [t2.id]: makeFetched(t2),
          }}
          paneLayout="two_pane"
          twoPaneEmailZoom={120}
          onChangeTwoPaneEmailZoom={onChangeZoom}
          api={{ enqueueOp, undoOp: vi.fn() }}
        />,
      );
    });

    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    expect(shell.dataset.layoutMode).toBe("two-pane");
    expect(shell.dataset.singleStage).toBe("true");
    expect(shell.dataset.reading).toBeUndefined();

    const listPane = document.querySelector<HTMLElement>("#inbox-list")!;
    const readerWrap = document.querySelector<HTMLElement>(".reader-wrapper")!;
    expect(listPane.hidden).toBe(false);
    expect(readerWrap.hidden).toBe(true);

    // Scanning with J in 2-Panel list moves highlight without marking t2 read.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(enqueueOp).not.toHaveBeenCalledWith(
      expect.objectContaining({ thread_id: t2.id, kind: "mark_read" }),
    );
    expect(shell.dataset.reading).toBeUndefined();

    // Pressing Enter opens the selected thread in the zoomed full-width reader.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(shell.dataset.reading).toBe("true");
    expect(listPane.hidden).toBe(true);
    expect(readerWrap.hidden).toBe(false);

    const readerPane = document.querySelector<HTMLElement>(".reader-pane")!;
    expect(readerPane.dataset.emailZoomed).toBe("true");
    expect(readerPane.style.getPropertyValue("--reader-zoom")).toBe("1.2");

    // Inline email zoom toolbar controls adjust zoom cleanly.
    const zoomInBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="reader-email-zoom-in"]',
    )!;
    expect(zoomInBtn).not.toBeNull();
    await act(async () => {
      zoomInBtn.click();
    });
    expect(onChangeZoom).toHaveBeenCalledWith(125);

    // Pressing Escape returns to the wide inbox list.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(shell.dataset.reading).toBeUndefined();
    expect(listPane.hidden).toBe(false);
    expect(readerWrap.hidden).toBe(true);
  });

  it("returns to list after archiving when twoPaneAfterTriage is return_to_list", async () => {
    const t1 = makeThread("t-1", "First thread", false);
    const t2 = makeThread("t-2", "Second thread", false);
    const enqueueOp = vi.fn().mockResolvedValue({
      id: "op-archive",
      account_id: ACCOUNT.id,
      thread_id: t1.id,
      kind: "archive",
      payload_json: null,
      status: "queued",
      attempts: 0,
      last_error: null,
      created_at: "2026-12-19T12:00:00Z",
    });

    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <SplitInboxView
          accounts={[ACCOUNT]}
          categories={[]}
          threads={[t1, t2]}
          fetchedThreadsById={{
            [t1.id]: makeFetched(t1),
            [t2.id]: makeFetched(t2),
          }}
          paneLayout="two_pane"
          twoPaneAfterTriage="return_to_list"
          api={{ enqueueOp, undoOp: vi.fn() }}
        />,
      );
    });

    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(shell.dataset.reading).toBe("true");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "e", bubbles: true }));
    });
    expect(shell.dataset.reading).toBeUndefined();
  });

  it("renders condensed 3-Panel layout without inline 2-panel zoom controls", async () => {
    const t1 = makeThread("t-1", "Condensed thread", false);
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <SplitInboxView
          accounts={[ACCOUNT]}
          categories={[]}
          threads={[t1]}
          fetchedThreadsById={{ [t1.id]: makeFetched(t1) }}
          paneLayout="three_pane"
          twoPaneEmailZoom={130}
        />,
      );
    });

    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    expect(shell.dataset.layoutMode).toBe("three-pane");
    expect(shell.dataset.singleStage).toBeUndefined();
    expect(document.querySelector('[data-testid="reader-email-zoom-controls"]')).toBeNull();
    const readerPane = document.querySelector<HTMLElement>(".reader-pane")!;
    expect(readerPane.dataset.emailZoomed).toBeUndefined();
  });

  it("exposes layout toggle and 2-panel zoom controls in LayoutSettings and Command Palette", async () => {
    let current: AppConfig = structuredClone(DEFAULT_APP_CONFIG);
    const onChange = vi.fn((next: AppConfig) => {
      current = next;
    });

    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(<LayoutSettings config={current} onChange={onChange} />);
    });

    const twoPaneRadio = document.querySelector<HTMLInputElement>(
      '[data-testid="layout-pane-two_pane"] input[type="radio"]',
    )!;
    await act(async () => {
      twoPaneRadio.click();
    });
    expect(resolvePaneLayout(current)).toBe("two_pane");

    await act(async () => {
      root!.render(<LayoutSettings config={current} onChange={onChange} />);
    });

    const zoom125 = document.querySelector<HTMLButtonElement>(
      '[data-testid="layout-email-zoom-125"]',
    )!;
    await act(async () => {
      zoom125.click();
    });
    expect(resolveTwoPaneEmailZoom(current)).toBe(125);

    const returnToList = document.querySelector<HTMLButtonElement>(
      '[data-testid="layout-after-triage-return_to_list"]',
    )!;
    await act(async () => {
      returnToList.click();
    });
    expect(resolveTwoPaneAfterTriage(current)).toBe("return_to_list");

    const toggleLayout = vi.fn();
    const setZoom = vi.fn();
    const paletteItems = buildCommandPaletteItems({
      selectedThread: null,
      categories: [],
      accounts: [ACCOUNT],
      canUndo: false,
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
      paneLayout: "two_pane",
      onChangePaneLayout: toggleLayout,
      twoPaneEmailZoom: 125,
      onChangeTwoPaneEmailZoom: setZoom,
    });

    const switchItem = paletteItems.find((item) => item.id === "layout-toggle-pane-mode")!;
    expect(switchItem.label).toContain("3-Panel Split");
    switchItem.run();
    expect(toggleLayout).toHaveBeenCalledWith("three_pane");

    const zoomInItem = paletteItems.find((item) => item.id === "email-zoom-in")!;
    zoomInItem.run();
    expect(setZoom).toHaveBeenCalledWith(130);
  });

  it("exits reading mode cleanly when opening search (/) or cycling categories in 2-Panel Focus", async () => {
    const t1 = makeThread("t-1", "Searchable thread", false);
    root = createRoot(document.getElementById("app")!);
    await act(async () => {
      root!.render(
        <SplitInboxView
          accounts={[ACCOUNT]}
          categories={[]}
          threads={[t1]}
          fetchedThreadsById={{ [t1.id]: makeFetched(t1) }}
          paneLayout="two_pane"
          twoPaneEmailZoom={115}
        />,
      );
    });

    const shell = document.querySelector<HTMLElement>(".app-shell")!;
    const listPane = document.querySelector<HTMLElement>("#inbox-list")!;

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(shell.dataset.reading).toBe("true");
    expect(listPane.hidden).toBe(true);

    // Pressing "/" while reading exits reader so MailSearch is visible inside #inbox-list.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "/", bubbles: true }));
    });
    expect(shell.dataset.reading).toBeUndefined();
    expect(listPane.hidden).toBe(false);
    expect(document.querySelector(".mail-search")).not.toBeNull();

    // Escape closes search, re-enter reader, then ArrowRight cycles category back to list.
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(shell.dataset.reading).toBe("true");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(shell.dataset.reading).toBeUndefined();
    expect(listPane.hidden).toBe(false);
  });

  it("scales HTML email measured height cleanly without runaway growth and formats onboarding layout helpers", () => {
    const jsdomDoc = {
      body: {
        scrollHeight: 400,
        offsetHeight: 400,
        children: [],
        getBoundingClientRect: () => ({ top: 0, bottom: 400, width: 600, height: 400 }),
      },
      documentElement: { scrollHeight: 400, clientHeight: 0 },
    } as unknown as Document;

    expect(measureEmailDocumentHeight(jsdomDoc, 0, 1)).toBe(400);
    expect(measureEmailDocumentHeight(jsdomDoc, 0, 1.25)).toBe(500);

    // Steady-state zoomed iframe where engine reports viewport-scaled root metrics (500px):
    // must stay at 500px instead of growing to 625px -> 782px.
    const scaledMetricsDoc = {
      body: {
        scrollHeight: 400,
        offsetHeight: 400,
        children: [],
        getBoundingClientRect: () => ({ top: 0, bottom: 500, width: 600, height: 500 }),
      },
      documentElement: { scrollHeight: 500, clientHeight: 500 },
    } as unknown as Document;
    expect(measureEmailDocumentHeight(scaledMetricsDoc, 500, 1.25)).toBe(500);

    // Steady-state zoomed iframe where engine reports unzoomed root clientHeight (400px):
    const unscaledRootDoc = {
      body: {
        scrollHeight: 400,
        offsetHeight: 400,
        children: [],
        getBoundingClientRect: () => ({ top: 0, bottom: 500, width: 600, height: 500 }),
      },
      documentElement: { scrollHeight: 400, clientHeight: 400 },
    } as unknown as Document;
    expect(measureEmailDocumentHeight(unscaledRootDoc, 500, 1.25)).toBe(500);

    const updated = applyLayoutChoice(DEFAULT_APP_CONFIG, {
      paneLayout: "two_pane",
      twoPaneEmailZoom: 140,
    });
    expect(describeConfiguredLayout(updated)).toEqual({
      title: "2-Panel Focus",
      detail: "Full-width inbox & reader · 140% email zoom",
    });
  });
});
