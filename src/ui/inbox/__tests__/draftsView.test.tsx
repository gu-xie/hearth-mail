// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account, Thread } from "../../../contracts";
import { hearthApi } from "../../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../../../demoFallback";
import {
  listAllLocalDrafts,
  localDraftId,
  newComposeId,
  savePendingAiReply,
  writeLocalDraft,
  type ComposeLocalDraft,
  type LocalDraftListEntry,
} from "../../compose/localDraftStore";
import { DraftsView, formatDraftEditedTime } from "../DraftsView";
import { DEFAULT_SPLIT_CATEGORIES, SplitInboxView } from "../index";
import { ShortcutsHud } from "../ShortcutsHud";
import { App } from "../../../App";
import {
  editField,
  getEditorText,
  isEditorEnabled,
} from "../../compose/__tests__/editorTestUtils";

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    startDragging: async () => undefined,
    listen: async () => () => {},
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

const TEST_ACCOUNTS: Account[] = [
  {
    id: "acc-personal",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Personal",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-work",
    provider: "outlook",
    email: "alex.work@example.com",
    display_name: "Work",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

const TEST_THREADS: Thread[] = [
  {
    id: "thr-1",
    account_id: "acc-personal",
    provider_thread_id: "pt-1",
    subject: "Onboarding checklist",
    snippet: "Please review the checklist",
    participants: [{ name: "Jordan Reyes", email: "jordan@example.com" }],
    category_id: "primary",
    sub_category_id: null,
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-15T10:00:00Z",
    message_count: 1,
    label_ids: ["INBOX", "UNREAD"],
    ai_confidence: 0.9,
    ai_provider_id: "rules",
    created_at: "2026-12-15T09:00:00Z",
    updated_at: "2026-12-15T10:00:00Z",
  },
];

function makeDraftEntry(
  overrides: Partial<LocalDraftListEntry> & { id: string },
): LocalDraftListEntry {
  return {
    accountId: "acc-personal",
    kind: "compose",
    threadId: null,
    subject: "Quarterly roadmap",
    toRaw: "maya@example.com",
    ccRaw: "",
    bccRaw: "",
    bodyText: "Here are the Q1 priorities we discussed yesterday.",
    snippet: "Here are the Q1 priorities we discussed yesterday.",
    updatedAt: Date.now() - 5 * 60_000,
    origin: "hand-written",
    pendingAiReply: false,
    hasConflict: false,
    ...overrides,
  };
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  expect(check()).toBe(true);
}

describe("DraftsView, Sidebar Drafts Navigation, Conflict Resolution & App Wiring (AC 28-36)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      writable: true,
      configurable: true,
    });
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
    vi.useRealTimers();
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function pressKey(
    key: string,
    opts: KeyboardEventInit = {},
    target: EventTarget = document,
  ) {
    await act(async () => {
      target.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }),
      );
    });
  }

  it("places Drafts sidebar row directly under Inbox categories and above Archived with combined count, opens via G D & Ctrl hint, and lists keys in ShortcutsHud (AC 28)", async () => {
    const entries = [
      makeDraftEntry({
        id: "pending-1",
        kind: "reply",
        threadId: "thr-1",
        subject: "Re: Onboarding checklist",
        toRaw: "jordan@example.com",
        origin: "ai-drafted",
        pendingAiReply: true,
      }),
      makeDraftEntry({
        id: "mine-1",
        subject: "Studio offsite agenda",
        toRaw: "sam@example.com",
        origin: "hand-written",
      }),
    ];

    await act(async () => {
      root.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          threads={TEST_THREADS}
          accounts={TEST_ACCOUNTS}
          drafts={entries}
          draftsCount={entries.length}
        />,
      );
    });

    const sidebar = container.querySelector<HTMLElement>("#inbox-sidebar")!;
    const categoriesList = sidebar.querySelector("#inbox-category-list")!;
    const draftsNav = sidebar.querySelector<HTMLButtonElement>('[data-testid="sidebar-drafts-nav"]')!;
    const archivedNav = sidebar.querySelector<HTMLButtonElement>('[data-testid="sidebar-archived-nav"]')!;

    expect(draftsNav).not.toBeNull();
    expect(
      Boolean(categoriesList.compareDocumentPosition(draftsNav) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      Boolean(draftsNav.compareDocumentPosition(archivedNav) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      draftsNav.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent,
    ).toBe("2");

    // Hold Control -> G D hint appears in place of count
    await pressKey("Control", { ctrlKey: true });
    expect(draftsNav.querySelector("kbd")?.textContent).toBe("G D");
    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Control", ctrlKey: false, bubbles: true }),
      );
    });
    expect(draftsNav.querySelector("kbd")).toBeNull();

    // Press G then D -> opens DraftsView
    await pressKey("g");
    await pressKey("d");
    expect(container.querySelector('[data-testid="drafts-view"]')).not.toBeNull();
    expect(draftsNav.getAttribute("aria-current")).toBe("page");

    // ShortcutsHud lists G D and Drafts keys (J/K/↵/#/Z)
    const hudHtml = renderToStaticMarkup(<ShortcutsHud open onClose={vi.fn()} />);
    expect(hudHtml).toContain("Go to Drafts");
    expect(hudHtml).toContain("G D");
    expect(hudHtml).toContain("Drafts: next / previous draft");
    expect(hudHtml).toContain("Drafts: resume / review draft");
    expect(hudHtml).toContain("Drafts: delete draft");
    expect(hudHtml).toContain("Drafts: undo delete / undo send");
  });

  it("renders separate Pending AI replies and Your drafts groups, single icon+label origin marker per row, empty recipient/subject fallbacks, and Show filter (AC 29, 34)", async () => {
    const now = Date.now();
    const entries: LocalDraftListEntry[] = [
      makeDraftEntry({
        id: "p1",
        kind: "reply",
        threadId: "thr-1",
        toRaw: "jordan@example.com",
        subject: "Re: Onboarding checklist",
        snippet: "Hi Jordan, thanks for sending the checklist.",
        bodyText: "Hi Jordan, thanks for sending the checklist.",
        updatedAt: now - 3 * 60_000,
        origin: "ai-drafted",
        pendingAiReply: true,
      }),
      makeDraftEntry({
        id: "m1",
        toRaw: "maya@example.com",
        subject: "Sync latency notes",
        snippet: "Yes, the 150ms target holds.",
        bodyText: "Yes, the 150ms target holds.",
        updatedAt: now - 2 * 3_600_000,
        origin: "ai-assisted",
        aiLabel: "Ghost accepted · Tab",
      }),
      makeDraftEntry({
        id: "m2",
        toRaw: "",
        subject: "(No subject)",
        snippet: "Ideas for the January newsletter",
        bodyText: "Ideas for the January newsletter",
        updatedAt: now - 26 * 3_600_000,
        origin: "hand-written",
      }),
    ];

    await act(async () => {
      root.render(
        <DraftsView
          drafts={entries}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });

    const pendingGroup = container.querySelector('[data-testid="drafts-group-pending-ai"]')!;
    const mineGroup = container.querySelector('[data-testid="drafts-group-your-drafts"]')!;
    expect(pendingGroup).not.toBeNull();
    expect(mineGroup).not.toBeNull();
    // Pending AI replies appears ABOVE Your drafts
    expect(
      Boolean(pendingGroup.compareDocumentPosition(mineGroup) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(pendingGroup.querySelectorAll('[data-draft-id]')).toHaveLength(1);
    expect(mineGroup.querySelectorAll('[data-draft-id]')).toHaveLength(2);

    // Every row has exactly ONE origin marker with BOTH icon (svg) AND label
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-draft-id]"));
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const originBadges = row.querySelectorAll("[data-draft-origin]");
      expect(originBadges).toHaveLength(1);
      expect(originBadges[0].querySelector("svg.hearth-icon")).not.toBeNull();
      expect(originBadges[0].textContent?.trim()).toMatch(
        /^(AI-drafted|AI-assisted|Hand-written)$/,
      );
    }

    // Empty recipient / subject fallbacks + relative timestamps
    const handRow = container.querySelector<HTMLElement>('[data-testid="draft-row-m2"]')!;
    expect(handRow.textContent).toContain("(No recipients)");
    expect(handRow.textContent).toContain("(No subject)");
    expect(handRow.textContent).toContain("Ideas for the January newsletter");
    expect(handRow.textContent).toContain("Hand-written");
    expect(formatDraftEditedTime(now - 20_000, now)).toBe("Just now");
    expect(formatDraftEditedTime(now - 5 * 60_000, now)).toBe("5m");

    // Show filter: filter to AI-assisted -> only m1 remains
    const select = container.querySelector<HTMLSelectElement>('[data-testid="drafts-filter-select"]')!;
    await act(async () => {
      select.value = "ai-assisted";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelectorAll("[data-draft-id]")).toHaveLength(1);
    expect(container.querySelector('[data-testid="draft-row-m1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="drafts-group-pending-ai"]')).toBeNull();

    // Filter back to All
    await act(async () => {
      select.value = "all";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.querySelectorAll("[data-draft-id]")).toHaveLength(3);
  });

  it("supports keyboard navigation J/K/ArrowDown/ArrowUp, Enter to resume, # to delete, and Z to undo delete (AC 30, 31, 36)", async () => {
    const entries = [
      makeDraftEntry({
        id: "p1",
        kind: "reply",
        threadId: "thr-1",
        subject: "Re: Onboarding checklist",
        origin: "ai-drafted",
        pendingAiReply: true,
      }),
      makeDraftEntry({
        id: "m1",
        subject: "Design review",
        origin: "ai-assisted",
      }),
      makeDraftEntry({
        id: "m2",
        subject: "Offsite notes",
        origin: "hand-written",
      }),
    ];
    const onResumeDraft = vi.fn();
    const onDeleteDraft = vi.fn();
    const onUndoDelete = vi.fn();

    await act(async () => {
      root.render(
        <DraftsView
          drafts={entries}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={onResumeDraft}
          onDeleteDraft={onDeleteDraft}
          onResolveConflict={vi.fn()}
          onUndoDelete={onUndoDelete}
          canUndoDelete={true}
        />,
      );
    });

    // Initially selects p1 -> button reads "Review reply"
    expect(
      container.querySelector('[data-testid="draft-row-p1"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="draft-preview-resume"]')?.textContent,
    ).toContain("Review reply");

    // J moves to m1 -> button reads "Resume"
    await pressKey("j");
    expect(
      container.querySelector('[data-testid="draft-row-m1"]')?.getAttribute("aria-selected"),
    ).toBe("true");
    expect(
      container.querySelector('[data-testid="draft-preview-resume"]')?.textContent,
    ).toContain("Resume");

    // ArrowDown moves to m2
    await pressKey("ArrowDown");
    expect(
      container.querySelector('[data-testid="draft-row-m2"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // K moves back to m1
    await pressKey("k");
    expect(
      container.querySelector('[data-testid="draft-row-m1"]')?.getAttribute("aria-selected"),
    ).toBe("true");

    // Enter resumes selected draft (m1)
    await pressKey("Enter");
    expect(onResumeDraft).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));

    // # deletes selected draft (m1)
    await pressKey("#", { shiftKey: true });
    expect(onDeleteDraft).toHaveBeenCalledWith(expect.objectContaining({ id: "m1" }));

    // Z triggers undo delete when canUndoDelete is true
    await pressKey("z");
    expect(onUndoDelete).toHaveBeenCalledTimes(1);

    // ArrowUp moves back to p1; Enter resumes p1
    await pressKey("ArrowUp");
    await pressKey("Enter");
    expect(onResumeDraft).toHaveBeenLastCalledWith(expect.objectContaining({ id: "p1" }));
  });

  it("renders empty state with No drafts and Compose button, and scrollable long list with labeled groups (AC 32)", async () => {
    const onCompose = vi.fn();

    await act(async () => {
      root.render(
        <DraftsView
          drafts={[]}
          accounts={TEST_ACCOUNTS}
          onCompose={onCompose}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });

    const empty = container.querySelector('[data-testid="drafts-empty-state"]')!;
    expect(empty.textContent).toContain("No drafts");
    const composeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="drafts-empty-compose"]',
    )!;
    expect(composeBtn.textContent).toContain("Compose");
    await act(async () => {
      composeBtn.click();
    });
    expect(onCompose).toHaveBeenCalledTimes(1);

    // Long list with 25+ drafts keeps labeled groups inside scrollable container
    const manyDrafts: LocalDraftListEntry[] = [
      makeDraftEntry({
        id: "p-long-1",
        kind: "reply",
        threadId: "thr-1",
        subject: "Re: Pending AI reply",
        origin: "ai-drafted",
        pendingAiReply: true,
      }),
      ...Array.from({ length: 24 }, (_, idx) =>
        makeDraftEntry({
          id: `draft-long-${idx}`,
          subject: `Long draft ${idx + 1}`,
          updatedAt: Date.now() - (idx + 1) * 60_000,
        }),
      ),
    ];

    await act(async () => {
      root.render(
        <DraftsView
          drafts={manyDrafts}
          accounts={TEST_ACCOUNTS}
          onCompose={onCompose}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="drafts-list-scroll"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="drafts-group-pending-ai"]')?.textContent,
    ).toContain("Pending AI replies");
    expect(
      container.querySelector('[data-testid="drafts-group-your-drafts"]')?.textContent,
    ).toContain("Your drafts");
    expect(container.querySelectorAll("[data-draft-id]")).toHaveLength(25);
  });

  it("shows conflict badge and conflict panel with Keep this version, Keep other version, and Keep both without silent overwrite (AC 33)", async () => {
    const conflictEntry = makeDraftEntry({
      id: "conflict-1",
      subject: "Studio offsite agenda",
      bodyText: "Local version: 1. Q1 goals 2. Team retro",
      snippet: "Local version: 1. Q1 goals 2. Team retro",
      hasConflict: true,
      conflictSnapshot: {
        updatedAt: Date.now() - 2 * 60_000,
        bodyText: "Other window version: 1. Q1 goals 2. Dinner plans",
        sourceLabel: "Another window",
      },
    });
    const onResolveConflict = vi.fn();

    await act(async () => {
      root.render(
        <DraftsView
          drafts={[conflictEntry]}
          accounts={TEST_ACCOUNTS}
          onCompose={vi.fn()}
          onResumeDraft={vi.fn()}
          onDeleteDraft={vi.fn()}
          onResolveConflict={onResolveConflict}
        />,
      );
    });

    expect(
      container.querySelector('[data-testid="draft-conflict-badge-conflict-1"]'),
    ).not.toBeNull();
    const panel = container.querySelector('[data-testid="draft-conflict-panel"]')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).toContain("Local version: 1. Q1 goals 2. Team retro");
    expect(panel.textContent).toContain("Other window version: 1. Q1 goals 2. Dinner plans");

    // Nothing resolved until user picks a choice
    expect(onResolveConflict).not.toHaveBeenCalled();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-this"]')!.click();
    });
    expect(onResolveConflict).toHaveBeenLastCalledWith(conflictEntry, "keep_this");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-other"]')!.click();
    });
    expect(onResolveConflict).toHaveBeenLastCalledWith(conflictEntry, "keep_other");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="conflict-keep-both"]')!.click();
    });
    expect(onResolveConflict).toHaveBeenLastCalledWith(conflictEntry, "keep_both");
  });

  it("integrates App with IndexedDB local drafts: resumes compose & reply drafts, deletes with 8s Undo toast, and resolves conflicts (AC 28-33)", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => {
      return (
        BROWSER_DEMO_FETCHED[id] ?? {
          thread: BROWSER_DEMO_THREADS.find((t) => t.id === id) ?? BROWSER_DEMO_THREADS[0],
          labels: [],
          messages: [],
        }
      );
    });
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    });
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
      configured: true,
      source: "keychain",
      has_client_secret: true,
      hearth_oauth_available: true,
    });
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: {
        configured: true,
        source: "keychain",
        has_client_secret: true,
        hearth_oauth_available: true,
      },
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.11.17",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "not_determined",
        synced_count: 0,
      },
      google_people: [],
      google_contacts_reconnect_prompt: {
        should_show: false,
        dismissed: false,
        accounts: [],
      },
    });

    const accountId = BROWSER_DEMO_ACCOUNTS[0].id;
    const replyThread = BROWSER_DEMO_THREADS[0];

    // Seed a pending AI reply, a compose draft, and a conflict draft in IDB
    await savePendingAiReply({
      demo: false,
      accountId: replyThread.account_id,
      threadId: replyThread.id,
      subject: `Re: ${replyThread.subject}`,
      to: "maya@example.com",
      body: "Hi Maya, confirming I received your note.",
      aiLabel: "Triage draft",
    });

    const composeId = newComposeId(accountId);
    const composeDraft: ComposeLocalDraft = {
      accountId,
      toRaw: "sam@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Q1 Budget Follow-up",
      bodyText: "Sharing the updated numbers for Q1.",
      bodyHtml: "<p>Sharing the <strong>updated</strong> numbers for Q1.</p>",
      tone: "concise",
      instruction: "",
      origin: "ai-assisted",
      updatedAt: Date.now() - 10_000,
    };
    await writeLocalDraft(composeId, composeDraft);

    const conflictId = newComposeId(accountId);
    const conflictDraft: ComposeLocalDraft = {
      accountId,
      toRaw: "lena@example.com",
      ccRaw: "",
      bccRaw: "",
      subject: "Agenda Conflict Draft",
      bodyText: "Version A from this window",
      tone: "concise",
      instruction: "",
      origin: "hand-written",
      updatedAt: Date.now() - 20_000,
      conflictSnapshot: {
        updatedAt: Date.now() - 5_000,
        bodyText: "Version B from another window",
        sourceLabel: "Other window",
      },
    };
    await writeLocalDraft(conflictId, conflictDraft);

    await act(async () => {
      root.render(<App />);
    });

    // Sidebar shows combined count of 3 drafts
    await settleUntil(
      () => container.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent === "3",
    );

    // Open Drafts via sidebar click
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-drafts-nav"]')!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="drafts-view"]')));

    const findDraftRow = (id: string) =>
      Array.from(container.querySelectorAll<HTMLElement>("[data-draft-id]")).find(
        (el) => el.getAttribute("data-draft-id") === id,
      );

    // 1. Delete compose draft -> shows "Draft deleted · Undo" toast -> Undo restores it (AC 31)
    await act(async () => {
      findDraftRow(composeId)!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="draft-preview-delete"]')!
        .click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="draft-undo-toast"]')?.textContent ===
          "Draft deleted · Undo" &&
        container.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent === "2",
    );

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="draft-undo-toast-btn"]')!
        .click();
    });
    await settleUntil(
      () =>
        container.querySelector('[data-testid="draft-undo-toast"]') === null &&
        container.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent === "3",
    );

    // 2. Resolve conflict draft with "Keep both" -> creates a separate copy (count becomes 4) (AC 33)
    await act(async () => {
      findDraftRow(conflictId)!.click();
    });
    await settleUntil(() => Boolean(container.querySelector('[data-testid="draft-conflict-panel"]')));
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="conflict-keep-both"]')!
        .click();
    });
    await settleUntil(
      () => container.querySelector('[data-testid="sidebar-drafts-count"]')?.textContent === "4",
    );

    // 3. Resume compose draft -> opens ComposeModal with restored subject (AC 30)
    await act(async () => {
      findDraftRow(composeId)!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="draft-preview-resume"]')!
        .click();
    });
    await settleUntil(
      () =>
        container.querySelector<HTMLInputElement>("#compose-subject")?.value ===
        "Q1 Budget Follow-up",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click();
    });

    // 4. Resume pending AI reply -> switches out of Drafts to thread and opens ReplyDraftCard (AC 30)
    const replyDraftId = localDraftId(false, replyThread.account_id, replyThread.id);
    await settleUntil(() => Boolean(findDraftRow(replyDraftId)));
    await act(async () => {
      findDraftRow(replyDraftId)!.click();
    });
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="draft-preview-resume"]')!
        .click();
    });
    await settleUntil(() => Boolean(container.querySelector(".ai-draft-card")));
    expect(container.querySelector('[data-testid="drafts-view"]')).toBeNull();

    // Verify stored reply draft is still in IDB
    const allRemaining = await listAllLocalDrafts(
      BROWSER_DEMO_ACCOUNTS.map((a) => a.id),
      { demo: false },
    );
    const storedReply = allRemaining.find((entry) => entry.id === replyDraftId);
    expect(storedReply?.kind).toBe("reply");
  });

  it("resumes a closed local draft from Drafts in Tauri mode without hanging at 'Loading local draft…' (#182)", async () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => {
      return (
        BROWSER_DEMO_FETCHED[id] ?? {
          thread: BROWSER_DEMO_THREADS.find((t) => t.id === id) ?? BROWSER_DEMO_THREADS[0],
          labels: [],
          messages: [],
        }
      );
    });
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
    });
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
      configured: true,
      source: "keychain",
      has_client_secret: true,
      hearth_oauth_available: true,
    });
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: {
        configured: true,
        source: "keychain",
        has_client_secret: true,
        hearth_oauth_available: true,
      },
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.12.0",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
      macos_contacts: {
        supported: true,
        enabled: false,
        permission: "not_determined",
        synced_count: 0,
      },
      google_people: [],
      google_contacts_reconnect_prompt: {
        should_show: false,
        dismissed: false,
        accounts: [],
      },
    });

    await act(async () => {
      root.render(<App />);
    });
    await settleUntil(() => Boolean(container.querySelector(".btn-compose")));

    // 1. Open Compose, type fields, and close with X
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".btn-compose")!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));

    await editField(container.querySelector<HTMLInputElement>("#compose-to")!, "maya@example.com");
    await editField(container.querySelector<HTMLInputElement>("#compose-subject")!, "Sprint notes");
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Draft body one");
    await settleUntil(
      () => container.querySelector('[data-testid="draft-save-status"]')?.textContent === "Saved",
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[aria-label="Close compose modal"]')!.click();
    });
    await settleUntil(() => container.querySelector(".hearth-compose-root.is-open") === null);

    // 2. Navigate to Drafts -> select the saved draft -> click Resume
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="sidebar-drafts-nav"]')!.click();
    });
    await settleUntil(
      () =>
        Boolean(container.querySelector('[data-testid="drafts-view"]')) &&
        Boolean(container.querySelector('[data-testid="draft-preview-resume"]')),
    );

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="draft-preview-resume"]')!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));
    expect(container.textContent).not.toContain("Loading local draft");
    expect(container.querySelector<HTMLInputElement>("#compose-subject")?.value).toBe("Sprint notes");
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Draft body one");

    // 3. Edit and close with Escape, then Resume the same draft again
    await editField(container.querySelector<HTMLElement>("#compose-body")!, "Draft body two");
    await settleUntil(
      () => container.querySelector('[data-testid="draft-save-status"]')?.textContent === "Saved",
    );
    await act(async () => {
      container.querySelector('[role="dialog"]')!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settleUntil(() => container.querySelector(".hearth-compose-root.is-open") === null);

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="draft-preview-resume"]')!.click();
    });
    await settleUntil(() => isEditorEnabled(container.querySelector<HTMLElement>("#compose-body")));
    expect(getEditorText(container.querySelector<HTMLElement>("#compose-body")!)).toBe("Draft body two");

    // 4. Close via backdrop click
    await act(async () => {
      container.querySelector<HTMLElement>(".hearth-compose-root.overlay")!.click();
    });
    await settleUntil(() => container.querySelector(".hearth-compose-root.is-open") === null);
  });
});
