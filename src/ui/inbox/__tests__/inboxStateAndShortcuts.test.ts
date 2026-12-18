import { describe, expect, it, vi } from "vitest";
import type { Account, Category, Thread } from "../../../contracts";
import {
  ALL_ACCOUNT_ID,
  ALL_CATEGORY_ID,
  DEFAULT_SPLIT_CATEGORIES,
  computeAccountFolderCounts,
  computeAccountUnreadCounts,
  computeCategoryCounts,
  createInitialInboxState,
  filterInboxThreads,
  getCategoryShortcutDigit,
  inboxReducer,
  resolveCategoryByShortcutDigit,
  resolveVisibleTopLevelCategories,
  type InboxApiAdapter,
} from "../inboxState";
import { setPlatformOverrideForTest } from "../../shared/platform";
import {
  G_CHORD_TIMEOUT_MS,
  resolveInboxShortcut,
  resolveInboxShortcutWithChord,
} from "../useInboxShortcuts";
import { TriageOperations } from "../triageOperations";
import {
  buildCommandPaletteItems,
  filterCommandPaletteItems,
  fuzzyMatchScore,
} from "../commandPaletteModel";

const ACCOUNTS: Account[] = [
  {
    id: "acc-personal",
    provider: "gmail",
    email: "maya@hearthdemo.dev",
    display_name: "Personal Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-work",
    provider: "gmail",
    email: "maya@pinecone.studio",
    display_name: "Work Gmail",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
  {
    id: "acc-outlook",
    provider: "outlook",
    email: "m.lin@oakridge.example",
    display_name: "Outlook",
    created_at: "2026-12-14T09:00:00Z",
    updated_at: "2026-12-14T09:00:00Z",
  },
];

const CATEGORIES: Category[] = DEFAULT_SPLIT_CATEGORIES;

function makeThread(overrides: Partial<Thread> & { id: string }): Thread {
  return {
    account_id: "acc-work",
    provider_thread_id: `prov-${overrides.id}`,
    subject: `Subject ${overrides.id}`,
    snippet: `Snippet ${overrides.id}`,
    participants: [{ name: "Elena Vance", email: "elena@pinecone.studio" }],
    category_id: "needs-reply",
    is_unread: true,
    is_starred: false,
    is_archived: false,
    is_trashed: false,
    snoozed_until: null,
    last_message_at: "2026-12-14T10:42:00Z",
    message_count: 1,
    label_ids: [],
    ai_confidence: 0.94,
    ai_provider_id: "strix",
    created_at: "2026-12-14T10:00:00Z",
    updated_at: "2026-12-14T10:42:00Z",
    ...overrides,
  };
}

const SAMPLE_THREADS: Thread[] = [
  makeThread({ id: "t1", account_id: "acc-work", category_id: "updates", sub_category_id: "security", is_unread: true }),
  makeThread({ id: "t2", account_id: "acc-personal", category_id: "updates", sub_category_id: "security", is_unread: false }),
  makeThread({ id: "t3", account_id: "acc-outlook", category_id: "updates", sub_category_id: "receipts", is_unread: true }),
  makeThread({ id: "t4", account_id: "acc-work", category_id: "primary", needs_reply: true, is_unread: true }),
  makeThread({ id: "t5", account_id: "acc-work", category_id: "updates", sub_category_id: "security", is_archived: true }),
];

describe("Inbox filtering & optimistic archive/undo reducer", () => {
  it("filters by account, top-level tab, Updates sub-label, and cross-category Needs Reply while excluding archived/trashed threads", () => {
    const updatesSecurity = filterInboxThreads(SAMPLE_THREADS, {
      accountId: ALL_ACCOUNT_ID,
      categoryId: "updates",
      subCategoryId: "security",
      categories: CATEGORIES,
    });
    expect(updatesSecurity.map((t) => t.id)).toEqual(["t1", "t2"]);

    const updatesAll = filterInboxThreads(SAMPLE_THREADS, {
      accountId: ALL_ACCOUNT_ID,
      categoryId: "updates",
      categories: CATEGORIES,
    });
    expect(updatesAll.map((t) => t.id)).toEqual(["t1", "t2", "t3"]);

    const workAllCats = filterInboxThreads(SAMPLE_THREADS, {
      accountId: "acc-work",
      categoryId: ALL_CATEGORY_ID,
      categories: CATEGORIES,
    });
    expect(workAllCats.map((t) => t.id)).toEqual(["t1", "t4"]);

    const counts = computeCategoryCounts(SAMPLE_THREADS, CATEGORIES, ALL_ACCOUNT_ID);
    expect(counts.updates).toBe(2);
    expect(counts.primary).toBe(1);
    expect(counts["needs-reply"]).toBe(1);
    expect(counts[ALL_CATEGORY_ID]).toBe(3);

    const unread = computeAccountUnreadCounts(SAMPLE_THREADS, ACCOUNTS);
    expect(unread.totalUnread).toBe(3);
    expect(unread.byAccount["acc-work"]).toBe(2);
    expect(unread.byAccount["acc-outlook"]).toBe(1);
    expect(unread.byAccount["acc-personal"]).toBe(0);
  });

  it("performs optimistic archive, advances selection, and restores cleanly on Z undo", () => {
    let state = createInitialInboxState({
      threads: SAMPLE_THREADS,
      categories: CATEGORIES,
      initialCategoryId: "security",
    });
    expect(state.selectedThreadId).toBe("t1");

    state = inboxReducer(state, {
      type: "OPTIMISTIC_OP",
      localId: "loc-1",
      threadId: "t1",
      kind: "archive",
      categories: CATEGORIES,
    });

    // t1 is archived immediately and selection advances to t2
    expect(state.threads.find((t) => t.id === "t1")?.is_archived).toBe(true);
    expect(state.selectedThreadId).toBe("t2");
    expect(state.toast?.canUndo).toBe(true);
    expect(state.undoStack).toHaveLength(1);

    // Attach backend opId from enqueueOp
    state = inboxReducer(state, {
      type: "ATTACH_OP_ID",
      localId: "loc-1",
      opId: "op-server-123",
    });
    expect(state.undoStack[0].opId).toBe("op-server-123");

    // Undo restores t1 and re-selects it
    state = inboxReducer(state, { type: "APPLY_UNDO", localId: "loc-1" });
    expect(state.threads.find((t) => t.id === "t1")?.is_archived).toBe(false);
    expect(state.selectedThreadId).toBe("t1");
    expect(state.undoStack).toHaveLength(0);
    expect(state.toast?.canUndo).toBe(false);
  });

  it("supports J/K selection movement and optimistic star/unread toggles", () => {
    let state = createInitialInboxState({
      threads: SAMPLE_THREADS,
      categories: CATEGORIES,
      initialCategoryId: "security",
    });
    state = inboxReducer(state, { type: "MOVE_SELECTION", delta: 1, categories: CATEGORIES });
    expect(state.selectedThreadId).toBe("t2");
    state = inboxReducer(state, { type: "MOVE_SELECTION", delta: 1, categories: CATEGORIES });
    expect(state.selectedThreadId).toBe("t2"); // clamped at end
    state = inboxReducer(state, { type: "MOVE_SELECTION", delta: -1, categories: CATEGORIES });
    expect(state.selectedThreadId).toBe("t1");

    state = inboxReducer(state, {
      type: "OPTIMISTIC_OP",
      localId: "loc-star",
      threadId: "t1",
      kind: "star",
      categories: CATEGORIES,
    });
    expect(state.threads.find((t) => t.id === "t1")?.is_starred).toBe(true);

    state = inboxReducer(state, {
      type: "OPTIMISTIC_OP",
      localId: "loc-read",
      threadId: "t1",
      kind: "mark_read",
      categories: CATEGORIES,
    });
    expect(state.threads.find((t) => t.id === "t1")?.is_unread).toBe(false);
  });

  it("protects pending fields through snapshots and releases them independently", () => {
    const original = SAMPLE_THREADS[0];
    let state = createInitialInboxState({ threads: [original], initialCategoryId: ALL_CATEGORY_ID });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "star", threadId: "t1", kind: "star" });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "read", threadId: "t1", kind: "mark_read" });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [{ ...original, subject: "Fresh subject" }] });
    expect(state.threads[0]).toMatchObject({ subject: "Fresh subject", is_starred: true, is_unread: false });
    state = inboxReducer(state, { type: "TRIAGE_SETTLED", localId: "star", phase: "enqueue" });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [{ ...original, subject: "Newer" }] });
    expect(state.threads[0]).toMatchObject({ subject: "Newer", is_starred: false, is_unread: false });
    state = inboxReducer(state, { type: "REVERT_LOCAL_OP", localId: "read" });
    expect(state.threads[0]).toMatchObject({ subject: "Newer", is_unread: true });
  });

  it("preserves a restored missing row until undo settles, including early undo", () => {
    const original = SAMPLE_THREADS[0];
    let state = createInitialInboxState({ threads: [original], initialCategoryId: ALL_CATEGORY_ID });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "archive", threadId: "t1", kind: "archive" });
    state = inboxReducer(state, { type: "APPLY_UNDO", localId: "archive" });
    state = inboxReducer(state, { type: "TRIAGE_SETTLED", localId: "archive", phase: "enqueue" });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [] });
    expect(state.threads[0]).toMatchObject({ id: "t1", is_archived: false });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [{ ...original, is_archived: true, snippet: "Fresh" }] });
    expect(state.threads[0]).toMatchObject({ is_archived: false, snippet: "Fresh" });
    state = inboxReducer(state, { type: "TRIAGE_SETTLED", localId: "archive", phase: "undo" });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [] });
    expect(state.threads).toHaveLength(0);
  });

  it("does not overwrite a later operation when an earlier enqueue fails", () => {
    let state = createInitialInboxState({ threads: [SAMPLE_THREADS[0]], initialCategoryId: ALL_CATEGORY_ID });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "star", threadId: "t1", kind: "star" });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "unstar", threadId: "t1", kind: "unstar" });
    state = inboxReducer(state, { type: "REVERT_LOCAL_OP", localId: "star" });
    expect(state.threads[0].is_starred).toBe(false);
    expect(state.pendingTriage.map((pending) => pending.entry.localId)).toEqual(["unstar"]);
  });

  it("holds early undo through deferred enqueue and undo, then releases it", async () => {
    let resolveEnqueue!: (value: { id: string }) => void;
    let resolveUndo!: (value: { id: string }) => void;
    const enqueue = new Promise<{ id: string }>((resolve) => { resolveEnqueue = resolve; });
    const undo = new Promise<{ id: string }>((resolve) => { resolveUndo = resolve; });
    const ops = new TriageOperations({ enqueueOp: () => enqueue as ReturnType<InboxApiAdapter["enqueueOp"]>, undoOp: () => undo as ReturnType<InboxApiAdapter["undoOp"]> });
    const original = SAMPLE_THREADS[0];
    let state = createInitialInboxState({ threads: [original], initialCategoryId: ALL_CATEGORY_ID });
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", localId: "a", threadId: "t1", kind: "archive" });
    ops.enqueue("a", { account_id: original.account_id, thread_id: original.id, kind: "archive", payload_json: null }, () => {
      state = inboxReducer(state, { type: "REVERT_LOCAL_OP", localId: "a" });
    }, () => { state = inboxReducer(state, { type: "TRIAGE_SETTLED", localId: "a", phase: "enqueue" }); });
    state = inboxReducer(state, { type: "APPLY_UNDO", localId: "a" });
    const settled = ops.undo("a");
    state = inboxReducer(state, { type: "SET_THREADS", threads: [] });
    resolveEnqueue({ id: "server" });
    await Promise.resolve();
    state = inboxReducer(state, { type: "SET_THREADS", threads: [] });
    expect(state.threads[0].is_archived).toBe(false);
    resolveUndo({ id: "undo" });
    expect(await settled).toBe("undone");
    state = inboxReducer(state, { type: "TRIAGE_SETTLED", localId: "a", phase: "undo" });
    state = inboxReducer(state, { type: "SET_THREADS", threads: [] });
    expect(state.threads).toEqual([]);
  });

  it("advances selection to the next remaining neighbor when SET_THREADS removes the selected thread", () => {
    const t0 = { ...SAMPLE_THREADS[0], id: "t-top", is_archived: false, is_trashed: false };
    const t1 = { ...SAMPLE_THREADS[0], id: "t-mid", is_archived: false, is_trashed: false };
    const t2 = { ...SAMPLE_THREADS[0], id: "t-below", is_archived: false, is_trashed: false };
    let state = createInitialInboxState({ threads: [t0, t1, t2], initialCategoryId: ALL_CATEGORY_ID });
    state = inboxReducer(state, { type: "SELECT_THREAD", threadId: "t-mid" });

    // Removing the middle thread advances downward to t-below (never jumping up to t-top).
    state = inboxReducer(state, {
      type: "SET_THREADS",
      threads: [t0, { ...t1, is_archived: true }, t2],
    });
    expect(state.selectedThreadId).toBe("t-below");

    // Removing the last remaining thread below falls back to t-top.
    state = inboxReducer(state, {
      type: "SET_THREADS",
      threads: [t0, { ...t1, is_archived: true }, { ...t2, is_archived: true }],
    });
    expect(state.selectedThreadId).toBe("t-top");
  });
});

describe("useInboxShortcuts resolver", () => {
  const ctx = {
    paletteOpen: false,
    categories: CATEGORIES,
    accounts: ACCOUNTS,
  };

  it("dispatches core navigation and triage keys", () => {
    expect(resolveInboxShortcut({ key: "j" }, ctx)).toEqual({
      type: "move_selection",
      delta: 1,
    });
    expect(resolveInboxShortcut({ key: "ArrowDown" }, ctx)).toEqual({
      type: "move_selection",
      delta: 1,
    });
    expect(resolveInboxShortcut({ key: "k" }, ctx)).toEqual({
      type: "move_selection",
      delta: -1,
    });
    expect(resolveInboxShortcut({ key: "ArrowUp" }, ctx)).toEqual({
      type: "move_selection",
      delta: -1,
    });
    expect(resolveInboxShortcut({ key: "ArrowLeft" }, ctx)).toEqual({
      type: "prev_category",
    });
    expect(resolveInboxShortcut({ key: "ArrowRight" }, ctx)).toEqual({
      type: "next_category",
    });
    expect(resolveInboxShortcut({ key: "ArrowLeft", metaKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowLeft", ctrlKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowLeft", altKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowLeft", shiftKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowRight", metaKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowRight", ctrlKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowRight", altKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowRight", shiftKey: true }, ctx)).toBeNull();
    const dialogTarget = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "dialog" : null),
    } as unknown as EventTarget;
    expect(resolveInboxShortcut({ key: "ArrowLeft", target: dialogTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "ArrowRight", target: dialogTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "Enter" }, ctx)).toEqual({ type: "open_thread" });
    expect(resolveInboxShortcut({ key: "e" }, ctx)).toEqual({ type: "archive" });
    expect(resolveInboxShortcut({ key: "z" }, ctx)).toEqual({ type: "undo" });
    expect(resolveInboxShortcut({ key: "r" }, ctx)).toEqual({ type: "reply" });
    expect(resolveInboxShortcut({ key: "c" }, ctx)).toEqual({ type: "compose" });
    expect(resolveInboxShortcut({ key: "s" }, ctx)).toEqual({ type: "toggle_star" });
    expect(resolveInboxShortcut({ key: "u" }, ctx)).toEqual({ type: "toggle_unread" });
    expect(resolveInboxShortcut({ key: "l" }, ctx)).toEqual({ type: "toggle_theme" });
    expect(resolveInboxShortcut({ key: "/" }, ctx)).toEqual({ type: "open_search" });
    expect(resolveInboxShortcut({ key: "x" }, ctx)).toEqual({ type: "toggle_select" });
    expect(resolveInboxShortcut({ key: "J", shiftKey: true }, ctx)).toEqual({
      type: "extend_selection",
      delta: 1,
    });
    expect(resolveInboxShortcut({ key: "K", shiftKey: true }, ctx)).toEqual({
      type: "extend_selection",
      delta: -1,
    });
    expect(resolveInboxShortcut({ key: "a" }, ctx)).toEqual({ type: "reply_all" });
    expect(resolveInboxShortcut({ key: "a", metaKey: true }, ctx)).toEqual({
      type: "select_all",
    });
    expect(resolveInboxShortcut({ key: "a", ctrlKey: true }, ctx)).toEqual({
      type: "select_all",
    });
    expect(resolveInboxShortcut({ key: "A", metaKey: true, shiftKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "a", metaKey: true, altKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "a", ctrlKey: true, altKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "f" }, ctx)).toEqual({ type: "forward" });
    expect(resolveInboxShortcut({ key: "v" }, ctx)).toEqual({ type: "open_move_picker" });
    expect(resolveInboxShortcut({ key: "Delete" }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcut({ key: "Backspace" }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcut({ key: "d" }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcut({ key: "D", shiftKey: false }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcut({ key: "#", shiftKey: true }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcut({ key: "D", shiftKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "d", metaKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "d", ctrlKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "Backspace", metaKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "Delete", shiftKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "?", shiftKey: true }, ctx)).toEqual({
      type: "toggle_shortcuts_hud",
    });
    expect(resolveInboxShortcut({ key: " " }, ctx)).toEqual({
      type: "scroll_reader",
      direction: 1,
    });
    expect(resolveInboxShortcut({ key: " ", shiftKey: true }, ctx)).toEqual({
      type: "scroll_reader",
      direction: -1,
    });
    const buttonTarget = { tagName: "BUTTON" } as unknown as EventTarget;
    const linkTarget = { tagName: "A" } as unknown as EventTarget;
    const roleButtonTarget = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "button" : null),
    } as unknown as EventTarget;
    expect(resolveInboxShortcut({ key: " ", target: buttonTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: " ", target: linkTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: " ", target: roleButtonTarget }, ctx)).toBeNull();
  });

  it("maps bare 1-4 to tabs, 5 to Needs Reply, 6 to Forums, 9 to Spam, 0 to All, and supports Updates sub-label shortcuts (AC 13)", () => {
    expect(resolveInboxShortcut({ key: "1" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "primary",
    });
    expect(resolveInboxShortcut({ key: "2" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "social",
    });
    expect(resolveInboxShortcut({ key: "3" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "promotions",
    });
    expect(resolveInboxShortcut({ key: "4" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "updates",
    });
    expect(resolveInboxShortcut({ key: "5" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "needs-reply",
    });
    expect(resolveInboxShortcut({ key: "6" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "forums",
    });
    expect(resolveInboxShortcut({ key: "9" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "cat-spam",
    });
    expect(resolveInboxShortcut({ key: "`", code: "Backquote" }, ctx)).toEqual({
      type: "switch_category",
      categoryId: "all",
    });
    expect(resolveInboxShortcut({ key: "0" }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "~", code: "Backquote", shiftKey: true }, ctx)).toBeNull();

    // When Forums is omitted (hidden because empty), 1-5 have no gap (5 opens Needs Reply) and 6 is a no-op
    const withoutForums = {
      ...ctx,
      categories: CATEGORIES.filter((c) => c.slug !== "forums"),
    };
    expect(resolveInboxShortcut({ key: "5" }, withoutForums)).toEqual({
      type: "switch_category",
      categoryId: "needs-reply",
    });
    expect(resolveInboxShortcut({ key: "6" }, withoutForums)).toBeNull();

    // Updates sub-label keyboard navigation ([ / ] and Alt/Option+0..4) works only when Updates is active
    expect(resolveInboxShortcut({ key: "[" }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "]" }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "1", altKey: true }, ctx)).toBeNull();

    const updatesCtx = { ...ctx, updatesSubCategoriesActive: true };
    expect(resolveInboxShortcut({ key: "[" }, updatesCtx)).toEqual({
      type: "prev_updates_sub_category",
    });
    expect(resolveInboxShortcut({ key: "]" }, updatesCtx)).toEqual({
      type: "next_updates_sub_category",
    });
    expect(resolveInboxShortcut({ key: "0", altKey: true }, updatesCtx)).toEqual({
      type: "switch_updates_sub_category",
      subCategoryId: "all",
    });
    expect(resolveInboxShortcut({ key: "¡", code: "Digit1", altKey: true }, updatesCtx)).toEqual({
      type: "switch_updates_sub_category",
      subCategoryId: "receipts",
    });
    expect(resolveInboxShortcut({ key: "™", code: "Digit2", altKey: true }, updatesCtx)).toEqual({
      type: "switch_updates_sub_category",
      subCategoryId: "shipping",
    });
    expect(resolveInboxShortcut({ key: "£", code: "Digit3", altKey: true }, updatesCtx)).toEqual({
      type: "switch_updates_sub_category",
      subCategoryId: "security",
    });
    expect(resolveInboxShortcut({ key: "¢", code: "Digit4", altKey: true }, updatesCtx)).toEqual({
      type: "switch_updates_sub_category",
      subCategoryId: "notifications",
    });
  });

  it("keeps category order and shortcuts gap-free without Forums (1-5) and appends Forums as 6 when present (#183)", () => {
    const primaryThread = makeThread({
      id: "t-primary-only",
      category_id: "primary",
      needs_reply: true,
      participants: [{ name: "Alex Example", email: "alex@example.com" }],
    });
    const forumsThread = makeThread({
      id: "t-forums-item",
      category_id: "forums",
      participants: [{ name: "List Digest", email: "list@example.com" }],
    });

    // Case 1: no Forums mail -> sidebar order is Primary..Needs Reply, chips read 1-5 with no gap
    const visibleWithoutForums = resolveVisibleTopLevelCategories(
      DEFAULT_SPLIT_CATEGORIES,
      [primaryThread],
      ALL_ACCOUNT_ID,
    );
    expect(visibleWithoutForums.map((c) => c.slug)).toEqual([
      "primary",
      "social",
      "promotions",
      "updates",
      "needs-reply",
    ]);
    expect(
      visibleWithoutForums.map((c, idx) => getCategoryShortcutDigit(c, idx)),
    ).toEqual(["1", "2", "3", "4", "5"]);
    expect(resolveCategoryByShortcutDigit("5", visibleWithoutForums)).toBe("needs-reply");
    expect(resolveCategoryByShortcutDigit("6", visibleWithoutForums)).toBeNull();

    // Case 2: with Forums mail -> Forums appears below Needs Reply as 6, and 1-5 are unchanged
    const visibleWithForums = resolveVisibleTopLevelCategories(
      DEFAULT_SPLIT_CATEGORIES,
      [primaryThread, forumsThread],
      ALL_ACCOUNT_ID,
    );
    expect(visibleWithForums.map((c) => c.slug)).toEqual([
      "primary",
      "social",
      "promotions",
      "updates",
      "needs-reply",
      "forums",
    ]);
    expect(
      visibleWithForums.map((c, idx) => getCategoryShortcutDigit(c, idx)),
    ).toEqual(["1", "2", "3", "4", "5", "6"]);
    expect(resolveCategoryByShortcutDigit("5", visibleWithForums)).toBe("needs-reply");
    expect(resolveCategoryByShortcutDigit("6", visibleWithForums)).toBe("forums");

    // Verify 5 opens Needs Reply and command palette hints match on both macOS and Windows
    for (const platform of ["macos", "windows"] as const) {
      setPlatformOverrideForTest(platform);
      try {
        expect(
          resolveInboxShortcut({ key: "5" }, { ...ctx, categories: visibleWithoutForums }),
        ).toEqual({
          type: "switch_category",
          categoryId: "needs-reply",
        });
        expect(
          resolveInboxShortcut({ key: "6" }, { ...ctx, categories: visibleWithoutForums }),
        ).toBeNull();
        expect(
          resolveInboxShortcut({ key: "5" }, { ...ctx, categories: visibleWithForums }),
        ).toEqual({
          type: "switch_category",
          categoryId: "needs-reply",
        });
        expect(
          resolveInboxShortcut({ key: "6" }, { ...ctx, categories: visibleWithForums }),
        ).toEqual({
          type: "switch_category",
          categoryId: "forums",
        });

        const paletteWithoutForums = buildCommandPaletteItems({
          selectedThread: null,
          categories: visibleWithoutForums,
          accounts: ACCOUNTS,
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
        });
        expect(
          paletteWithoutForums
            .filter((i) => i.id.startsWith("cat-") && i.id !== "cat-all")
            .map((i) => [i.id, i.hint]),
        ).toEqual([
          ["cat-primary", "1"],
          ["cat-social", "2"],
          ["cat-promotions", "3"],
          ["cat-updates", "4"],
          ["cat-needs-reply", "5"],
        ]);

        const paletteWithForums = buildCommandPaletteItems({
          selectedThread: null,
          categories: visibleWithForums,
          accounts: ACCOUNTS,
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
        });
        expect(
          paletteWithForums
            .filter((i) => i.id.startsWith("cat-") && i.id !== "cat-all")
            .map((i) => [i.id, i.hint]),
        ).toEqual([
          ["cat-primary", "1"],
          ["cat-social", "2"],
          ["cat-promotions", "3"],
          ["cat-updates", "4"],
          ["cat-needs-reply", "5"],
          ["cat-forums", "6"],
        ]);
      } finally {
        setPlatformOverrideForTest(null);
      }
    }
  });

  it("supports Ctrl+` and Ctrl+1..Ctrl+9 account switching", () => {
    expect(resolveInboxShortcut({ key: "`", code: "Backquote", ctrlKey: true }, ctx)).toEqual({
      type: "switch_account",
      accountId: "all",
    });
    expect(resolveInboxShortcut({ key: "0", ctrlKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "1", ctrlKey: true }, ctx)).toEqual({
      type: "switch_account",
      accountId: "acc-personal",
    });
    expect(resolveInboxShortcut({ key: "2", ctrlKey: true }, ctx)).toEqual({
      type: "switch_account",
      accountId: "acc-work",
    });
    expect(resolveInboxShortcut({ key: "3", ctrlKey: true }, ctx)).toEqual({
      type: "switch_account",
      accountId: "acc-outlook",
    });
    // Out-of-range account index is a clean no-op
    expect(resolveInboxShortcut({ key: "4", ctrlKey: true }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "9", ctrlKey: true }, ctx)).toBeNull();
    // Cmd+1 does NOT trigger Ctrl+1 account switch
    expect(resolveInboxShortcut({ key: "1", metaKey: true }, ctx)).toBeNull();
  });

  it("handles Cmd+K, Ctrl+K, Cmd+,, and Escape globally, and ignores typing in inputs/contenteditable", () => {
    const inputTarget = { tagName: "INPUT" } as unknown as EventTarget;
    const textareaTarget = { tagName: "TEXTAREA" } as unknown as EventTarget;
    const contentEditableTarget = {
      tagName: "DIV",
      isContentEditable: true,
    } as unknown as EventTarget;

    expect(resolveInboxShortcut({ key: "e", target: inputTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "j", target: textareaTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "1", target: contentEditableTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "1", ctrlKey: true, target: inputTarget }, ctx)).toBeNull();

    // Trash keys (Delete, Backspace, D, #) and Cmd/Ctrl+A must never fire in text fields or contenteditable
    for (const target of [inputTarget, textareaTarget, contentEditableTarget]) {
      expect(resolveInboxShortcut({ key: "Delete", target }, ctx)).toBeNull();
      expect(resolveInboxShortcut({ key: "Backspace", target }, ctx)).toBeNull();
      expect(resolveInboxShortcut({ key: "d", target }, ctx)).toBeNull();
      expect(resolveInboxShortcut({ key: "#", shiftKey: true, target }, ctx)).toBeNull();
      expect(resolveInboxShortcut({ key: "a", metaKey: true, target }, ctx)).toBeNull();
      expect(resolveInboxShortcut({ key: "a", ctrlKey: true, target }, ctx)).toBeNull();
    }

    // Cmd/Ctrl+A must not fire inside modals, menus, or when the Command Palette is open
    const modalTarget = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "dialog" : null),
    } as unknown as EventTarget;
    const menuTarget = {
      tagName: "BUTTON",
      getAttribute: (name: string) => (name === "role" ? "menu" : null),
    } as unknown as EventTarget;
    expect(resolveInboxShortcut({ key: "a", metaKey: true, target: modalTarget }, ctx)).toBeNull();
    expect(resolveInboxShortcut({ key: "a", ctrlKey: true, target: menuTarget }, ctx)).toBeNull();
    expect(
      resolveInboxShortcut({ key: "a", metaKey: true }, { ...ctx, paletteOpen: true }),
    ).toBeNull();
    expect(
      resolveInboxShortcut({ key: "a", ctrlKey: true }, { ...ctx, paletteOpen: true }),
    ).toBeNull();

    // Global shortcuts still work
    expect(resolveInboxShortcut({ key: "k", metaKey: true, target: inputTarget }, ctx)).toEqual({
      type: "toggle_palette",
    });
    expect(resolveInboxShortcut({ key: "k", ctrlKey: true, target: textareaTarget }, ctx)).toEqual({
      type: "toggle_palette",
    });
    expect(resolveInboxShortcut({ key: ",", metaKey: true, target: inputTarget }, ctx)).toEqual({
      type: "open_settings",
    });
    expect(resolveInboxShortcut({ key: "r", metaKey: true, target: inputTarget }, ctx)).toEqual({
      type: "sync_now",
    });
    expect(
      resolveInboxShortcut({ key: "Escape", target: inputTarget }, { ...ctx, paletteOpen: true }),
    ).toEqual({ type: "close_palette" });
  });

  it("supports G-chord navigation jumps (G I, G A, G S, reserved G T) without altering standalone A/S/I (AC 10)", () => {
    // Bare `g` starts pending G-chord
    const start = resolveInboxShortcutWithChord({ key: "g" }, ctx, null);
    expect(start).toEqual({
      action: null,
      nextPendingChord: "g",
      consumed: true,
    });
    expect(G_CHORD_TIMEOUT_MS).toBeGreaterThan(0);

    // G I -> Inbox, G A -> Archived (not reply_all), G S -> Starred (not toggle_star)
    expect(resolveInboxShortcutWithChord({ key: "i" }, ctx, "g")).toEqual({
      action: { type: "go_inbox" },
      nextPendingChord: null,
      consumed: true,
    });
    expect(resolveInboxShortcutWithChord({ key: "a" }, ctx, "g")).toEqual({
      action: { type: "go_archived" },
      nextPendingChord: null,
      consumed: true,
    });
    expect(resolveInboxShortcutWithChord({ key: "s" }, ctx, "g")).toEqual({
      action: { type: "go_starred" },
      nextPendingChord: null,
      consumed: true,
    });

    // resolveInboxShortcut also respects ctx.pendingChord
    expect(resolveInboxShortcut({ key: "i" }, { ...ctx, pendingChord: "g" })).toEqual({
      type: "go_inbox",
    });
    expect(resolveInboxShortcut({ key: "a" }, { ...ctx, pendingChord: "g" })).toEqual({
      type: "go_archived",
    });
    expect(resolveInboxShortcut({ key: "s" }, { ...ctx, pendingChord: "g" })).toEqual({
      type: "go_starred",
    });

    // G T is reserved for Trash: clears pending G, consumes event, dispatches nothing
    expect(resolveInboxShortcutWithChord({ key: "t" }, ctx, "g")).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: true,
    });

    // Spam has NO G jump
    expect(resolveInboxShortcutWithChord({ key: "p" }, ctx, "g")).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "m" }, ctx, "g")).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });

    // Any other key after G cancels G and runs normally
    expect(resolveInboxShortcutWithChord({ key: "j" }, ctx, "g")).toEqual({
      action: { type: "move_selection", delta: 1 },
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "e" }, ctx, "g")).toEqual({
      action: { type: "archive" },
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "1" }, ctx, "g")).toEqual({
      action: { type: "switch_category", categoryId: "primary" },
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "1", ctrlKey: true }, ctx, "g")).toEqual({
      action: { type: "switch_account", accountId: "acc-personal" },
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "ArrowRight" }, ctx, "g")).toEqual({
      action: { type: "next_category" },
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "Escape" }, ctx, "g")).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: true,
    });

    // Standalone A, S, I keep their existing behavior
    expect(resolveInboxShortcutWithChord({ key: "a" }, ctx, null).action).toEqual({
      type: "reply_all",
    });
    expect(resolveInboxShortcutWithChord({ key: "s" }, ctx, null).action).toEqual({
      type: "toggle_star",
    });
    expect(resolveInboxShortcutWithChord({ key: "i" }, ctx, null).action).toBeNull();

    // Modified G never starts a chord
    expect(resolveInboxShortcutWithChord({ key: "g", metaKey: true }, ctx, null)).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "g", ctrlKey: true }, ctx, null)).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "g", altKey: true }, ctx, null)).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
    expect(resolveInboxShortcutWithChord({ key: "G", shiftKey: true }, ctx, null)).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });

    // Blocked in editable fields, modal dialogs, and Command Palette
    const inputTarget = { tagName: "INPUT" } as unknown as EventTarget;
    const textareaTarget = { tagName: "TEXTAREA" } as unknown as EventTarget;
    const contentEditableTarget = {
      tagName: "DIV",
      isContentEditable: true,
    } as unknown as EventTarget;
    const dialogTarget = {
      tagName: "DIV",
      getAttribute: (name: string) => (name === "role" ? "dialog" : null),
    } as unknown as EventTarget;

    for (const target of [inputTarget, textareaTarget, contentEditableTarget, dialogTarget]) {
      expect(resolveInboxShortcutWithChord({ key: "g", target }, ctx, null)).toEqual({
        action: null,
        nextPendingChord: null,
        consumed: false,
      });
      expect(resolveInboxShortcutWithChord({ key: "a", target }, ctx, "g")).toEqual({
        action: null,
        nextPendingChord: null,
        consumed: false,
      });
      expect(resolveInboxShortcutWithChord({ key: "i", target }, ctx, "g")).toEqual({
        action: null,
        nextPendingChord: null,
        consumed: false,
      });
    }
    expect(
      resolveInboxShortcutWithChord({ key: "g" }, { ...ctx, paletteOpen: true }, null),
    ).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
    expect(
      resolveInboxShortcutWithChord({ key: "i" }, { ...ctx, paletteOpen: true }, "g"),
    ).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: false,
    });
  });
});

describe("CommandPalette fuzzy filtering", () => {
  it("scores exact and fuzzy matches and filters actions cleanly", () => {
    const items = buildCommandPaletteItems({
      selectedThread: SAMPLE_THREADS[0],
      categories: CATEGORIES,
      accounts: ACCOUNTS,
      canUndo: true,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onSelectAll: vi.fn(),
      onUndo: vi.fn(),
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
      onSyncNow: vi.fn(),
    });

    expect(fuzzyMatchScore("set", "Open Settings")).not.toBeNull();
    expect(fuzzyMatchScore("xyz99", "Open Settings")).toBeNull();

    const archiveMatches = filterCommandPaletteItems(items, "arch");
    expect(archiveMatches[0]?.id).toBe("archive");

    const settingsMatches = filterCommandPaletteItems(items, "what left my mac");
    expect(settingsMatches.some((i) => i.id === "open-settings")).toBe(true);

    const accountMatches = filterCommandPaletteItems(items, "outlook");
    expect(accountMatches.some((i) => i.id === "acct-acc-outlook")).toBe(true);

    const syncMatches = filterCommandPaletteItems(items, "sync now");
    expect(syncMatches[0]?.id).toBe("sync-now");
    expect(syncMatches[0]?.hint).toBe("⌘R");

    expect(items.find((i) => i.id === "trash")?.hint).toBe("Delete");
    expect(items.find((i) => i.id === "move-category")?.hint).toBe("V");
    expect(items.find((i) => i.id === "reply-all")?.hint).toBe("A");
    expect(items.find((i) => i.id === "forward")?.hint).toBe("F");
    expect(items.find((i) => i.id === "search-mail")?.hint).toBe("/");
    expect(items.find((i) => i.id === "prev-category")?.hint).toBe("←");
    expect(items.find((i) => i.id === "next-category")?.hint).toBe("→");
    expect(items.find((i) => i.id === "shortcuts-hud")?.hint).toBe("?");
    expect(items.find((i) => i.id === "select-all")).toMatchObject({
      label: "Select all in view",
      group: "Triage",
      hint: "⌘A",
    });
    expect(filterCommandPaletteItems(items, "select all")[0]?.id).toBe("select-all");
  });

  it("includes Inbox, Archived, Starred, All Mail, Spam, and dynamic categories in Command Palette (AC 12)", () => {
    const onOpenInbox = vi.fn();
    const onOpenArchived = vi.fn();
    const onOpenStarred = vi.fn();
    const onOpenAllMail = vi.fn();
    const onOpenSpamFolder = vi.fn();
    const onSwitchCategory = vi.fn();

    const customCategories: Category[] = [
      {
        id: "cat-custom-focus",
        slug: "custom-focus",
        name: "Focus Queue",
        description: "Custom category",
        sort_order: 1,
        is_system: false,
        color: null,
        icon: null,
      },
      {
        id: "cat-custom-vip",
        slug: "custom-vip",
        name: "VIP Senders",
        description: "Custom VIP category",
        sort_order: 2,
        is_system: false,
        color: null,
        icon: null,
      },
    ];

    const items = buildCommandPaletteItems({
      selectedThread: SAMPLE_THREADS[0],
      categories: customCategories,
      accounts: ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onSelectAll: vi.fn(),
      onUndo: vi.fn(),
      onOpenInbox,
      onOpenArchived,
      onOpenStarred,
      onOpenAllMail,
      onOpenSpamFolder,
      onSwitchCategory,
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });

    const inboxItem = items.find((i) => i.id === "folder-inbox");
    const archivedItem = items.find((i) => i.id === "folder-archived");
    const starredItem = items.find((i) => i.id === "folder-starred");
    const allMailItem = items.find((i) => i.id === "folder-all-mail");
    const spamItem = items.find((i) => i.id === "folder-spam");

    expect(inboxItem).toMatchObject({ group: "Navigation", hint: "G I" });
    expect(archivedItem).toMatchObject({ group: "Navigation", hint: "G A" });
    expect(starredItem).toMatchObject({ group: "Navigation", hint: "G S" });
    expect(allMailItem).toMatchObject({ group: "Navigation" });
    expect(allMailItem?.hint).toBeUndefined();
    expect(spamItem).toMatchObject({ group: "Navigation" });
    expect(spamItem?.hint).not.toMatch(/^G\b/i);

    inboxItem?.run();
    archivedItem?.run();
    starredItem?.run();
    allMailItem?.run();
    spamItem?.run();
    expect(onOpenInbox).toHaveBeenCalledOnce();
    expect(onOpenArchived).toHaveBeenCalledOnce();
    expect(onOpenStarred).toHaveBeenCalledOnce();
    expect(onOpenAllMail).toHaveBeenCalledOnce();
    expect(onOpenSpamFolder).toHaveBeenCalledOnce();

    // Fuzzy search finds mailbox commands cleanly
    expect(filterCommandPaletteItems(items, "archived")[0]?.id).toBe("folder-archived");
    expect(filterCommandPaletteItems(items, "starred")[0]?.id).toBe("folder-starred");
    expect(filterCommandPaletteItems(items, "all mail")[0]?.id).toBe("folder-all-mail");
    expect(filterCommandPaletteItems(items, "inbox")[0]?.id).toBe("folder-inbox");
    expect(filterCommandPaletteItems(items, "spam").some((i) => i.id === "folder-spam")).toBe(true);

    // Dynamic categories are reflected without hardcoded names
    const focusItem = items.find((i) => i.id === "cat-cat-custom-focus");
    const vipItem = items.find((i) => i.id === "cat-cat-custom-vip");
    expect(focusItem?.label).toBe("Switch Category: Focus Queue");
    expect(vipItem?.label).toBe("Switch Category: VIP Senders");
    focusItem?.run();
    expect(onSwitchCategory).toHaveBeenCalledWith("cat-custom-focus");
  });
});

it("groups visible archive feedback per account without combining undo requests", () => {
  let state = createInitialInboxState({
    threads: [makeThread({ id: "one" }), makeThread({ id: "two" }),
      makeThread({ id: "three", account_id: "acc-personal" }), makeThread({ id: "four" })],
    categories: CATEGORIES,
  });
  const archive = (id: string) => {
    state = inboxReducer(state, { type: "OPTIMISTIC_OP", kind: "archive", threadId: id, localId: id });
  };
  archive("one");
  archive("two");
  expect(state.toast?.message).toBe("Archived 2 conversations");
  state = inboxReducer(state, { type: "APPLY_UNDO" });
  expect(state.threads.find(t => t.id === "one")?.is_archived).toBe(true);
  expect(state.threads.find(t => t.id === "two")?.is_archived).toBe(false);
  archive("two");
  archive("three");
  expect(state.toast?.archiveCount).toBe(1);
  state = inboxReducer(state, { type: "DISMISS_TOAST" });
  archive("four");
  expect(state.toast?.archiveCount).toBe(1);
});

describe("Account folders and unarchive switching", () => {
  it("filters inbox, archived, starred, and all_mail folders and computes folder counts", () => {
    const threads: Thread[] = [
      makeThread({ id: "i1", account_id: "acc-work", is_archived: false, is_starred: true }),
      makeThread({ id: "a1", account_id: "acc-work", is_archived: true, is_starred: false }),
      makeThread({ id: "a2", account_id: "acc-personal", is_archived: true, is_starred: true }),
      makeThread({ id: "tr1", account_id: "acc-work", is_archived: true, is_trashed: true }),
    ];

    expect(
      filterInboxThreads(threads, {
        accountId: ALL_ACCOUNT_ID,
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "inbox",
      }).map((t) => t.id),
    ).toEqual(["i1"]);

    expect(
      filterInboxThreads(threads, {
        accountId: ALL_ACCOUNT_ID,
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "archived",
      }).map((t) => t.id),
    ).toEqual(["a1", "a2"]);

    expect(
      filterInboxThreads(threads, {
        accountId: "acc-work",
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "archived",
      }).map((t) => t.id),
    ).toEqual(["a1"]);

    expect(
      filterInboxThreads(threads, {
        accountId: ALL_ACCOUNT_ID,
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "starred",
      }).map((t) => t.id),
    ).toEqual(["i1", "a2"]);

    expect(
      filterInboxThreads(threads, {
        accountId: ALL_ACCOUNT_ID,
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "all_mail",
      }).map((t) => t.id),
    ).toEqual(["i1", "a1", "a2"]);

    expect(computeAccountFolderCounts(threads, ALL_ACCOUNT_ID)).toEqual({
      inbox: 1,
      sent: 0,
      archived: 2,
      starred: 2,
      all_mail: 3,
      spam: 0,
    });
    expect(computeAccountFolderCounts(threads, "acc-work")).toEqual({
      inbox: 1,
      sent: 0,
      archived: 1,
      starred: 1,
      all_mail: 2,
      spam: 0,
    });
  });

  it("handles SET_ACCOUNT_FOLDER, resets folder on SET_CATEGORY, and handles unarchive hiding in archived folder", () => {
    const threads: Thread[] = [
      makeThread({ id: "i1", account_id: "acc-work", is_archived: false }),
      makeThread({ id: "a1", account_id: "acc-work", is_archived: true }),
      makeThread({ id: "a2", account_id: "acc-work", is_archived: true }),
    ];
    let state = createInitialInboxState({
      threads,
      categories: CATEGORIES,
      initialCategoryId: ALL_CATEGORY_ID,
    });
    expect(state.folder).toBe("inbox");

    state = inboxReducer(state, {
      type: "SET_ACCOUNT_FOLDER",
      accountId: "acc-work",
      folder: "archived",
      categories: CATEGORIES,
    });
    expect(state.folder).toBe("archived");
    expect(state.accountId).toBe("acc-work");
    expect(state.selectedThreadId).toBe("a1");

    // Unarchive in archived folder hides a1 and advances selection to a2
    state = inboxReducer(state, {
      type: "OPTIMISTIC_OP",
      localId: "unarch-1",
      threadId: "a1",
      kind: "unarchive",
      categories: CATEGORIES,
    });
    expect(state.threads.find((t) => t.id === "a1")?.is_archived).toBe(false);
    expect(state.selectedThreadId).toBe("a2");
    expect(state.toast?.canUndo).toBe(true);

    // Undo restores a1 to archived and selects it
    state = inboxReducer(state, { type: "APPLY_UNDO", localId: "unarch-1" });
    expect(state.threads.find((t) => t.id === "a1")?.is_archived).toBe(true);
    expect(state.selectedThreadId).toBe("a1");

    // SET_CATEGORY resets folder back to inbox
    state = inboxReducer(state, {
      type: "SET_CATEGORY",
      categoryId: "needs-reply",
      categories: CATEGORIES,
    });
    expect(state.folder).toBe("inbox");
    expect(state.selectedThreadId).toBe("i1");
  });

  it("supports drafts folder in AccountFolder without altering AccountFolderCounts, plus G D chord and Go to Drafts command (AC 28)", () => {
    const threads: Thread[] = [
      makeThread({ id: "i1", account_id: "acc-work", is_archived: false }),
      makeThread({ id: "a1", account_id: "acc-work", is_archived: true }),
    ];

    expect(
      filterInboxThreads(threads, {
        accountId: ALL_ACCOUNT_ID,
        categoryId: ALL_CATEGORY_ID,
        categories: CATEGORIES,
        folder: "drafts",
      }),
    ).toEqual([]);

    expect(computeAccountFolderCounts(threads, ALL_ACCOUNT_ID)).toEqual({
      inbox: 1,
      sent: 0,
      archived: 1,
      starred: 0,
      all_mail: 2,
      spam: 0,
    });

    let state = createInitialInboxState({
      threads,
      categories: CATEGORIES,
      initialCategoryId: ALL_CATEGORY_ID,
    });
    state = inboxReducer(state, {
      type: "SET_ACCOUNT_FOLDER",
      accountId: ALL_ACCOUNT_ID,
      folder: "drafts",
      categories: CATEGORIES,
    });
    expect(state.folder).toBe("drafts");
    expect(state.selectedThreadId).toBeNull();

    const ctx = {
      paletteOpen: false,
      categories: CATEGORIES,
      accounts: ACCOUNTS,
    };

    const started = resolveInboxShortcutWithChord({ key: "g" }, ctx, null);
    expect(started).toEqual({ action: null, nextPendingChord: "g", consumed: true });

    const goDrafts = resolveInboxShortcutWithChord({ key: "d" }, ctx, "g");
    expect(goDrafts).toEqual({
      action: { type: "go_drafts" },
      nextPendingChord: null,
      consumed: true,
    });

    // Standalone D remains trash; G I / G A / G S / G T remain intact
    expect(resolveInboxShortcut({ key: "d" }, ctx)).toEqual({ type: "trash" });
    expect(resolveInboxShortcutWithChord({ key: "i" }, ctx, "g").action).toEqual({
      type: "go_inbox",
    });
    expect(resolveInboxShortcutWithChord({ key: "a" }, ctx, "g").action).toEqual({
      type: "go_archived",
    });
    expect(resolveInboxShortcutWithChord({ key: "s" }, ctx, "g").action).toEqual({
      type: "go_starred",
    });
    expect(resolveInboxShortcutWithChord({ key: "t" }, ctx, "g")).toEqual({
      action: null,
      nextPendingChord: null,
      consumed: true,
    });

    const onOpenDrafts = vi.fn();
    const paletteItems = buildCommandPaletteItems({
      selectedThread: null,
      categories: CATEGORIES,
      accounts: ACCOUNTS,
      canUndo: false,
      onArchive: vi.fn(),
      onReply: vi.fn(),
      onCompose: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleUnread: vi.fn(),
      onUndo: vi.fn(),
      onOpenInbox: vi.fn(),
      onOpenDrafts,
      onSwitchCategory: vi.fn(),
      onSwitchAccount: vi.fn(),
      onOpenSettings: vi.fn(),
      onToggleTheme: vi.fn(),
    });
    const draftsCmd = paletteItems.find((item) => item.id === "folder-drafts");
    expect(draftsCmd?.label).toBe("Go to Drafts");
    expect(draftsCmd?.hint).toBe("G D");
    draftsCmd?.run();
    expect(onOpenDrafts).toHaveBeenCalledTimes(1);
  });
});
