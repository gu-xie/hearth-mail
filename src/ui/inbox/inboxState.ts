import {
  hearthApi,
  type Account,
  type Category,
  type EnqueueOpRequest,
  type FetchedThread,
  type OpKind,
  type Operation,
  type Thread,
} from "../../contracts";

export const ALL_CATEGORY_ID = "all";
export const ALL_ACCOUNT_ID = "all";

export const DEFAULT_SPLIT_CATEGORIES: Category[] = [
  {
    id: "important",
    slug: "important",
    name: "Important",
    description: "High-priority messages needing your attention",
    sort_order: 1,
    is_system: true,
    color: "#f43f5e",
    icon: null,
  },
  {
    id: "needs-reply",
    slug: "needs-reply",
    name: "Needs Reply",
    description: "Conversations waiting for a response",
    sort_order: 2,
    is_system: true,
    color: "#6366f1",
    icon: null,
  },
  {
    id: "newsletters",
    slug: "newsletters",
    name: "Newsletters",
    description: "Subscriptions and recurring digests",
    sort_order: 3,
    is_system: true,
    color: "#38bdf8",
    icon: null,
  },
  {
    id: "receipts",
    slug: "receipts",
    name: "Receipts",
    description: "Invoices, orders, and billing notices",
    sort_order: 4,
    is_system: true,
    color: "#10b981",
    icon: null,
  },
  {
    id: "notifications",
    slug: "notifications",
    name: "Notifications",
    description: "Automated alerts and CI/service updates",
    sort_order: 5,
    is_system: true,
    color: "#f59e0b",
    icon: null,
  },
];

export const SPLIT_CATEGORY_KEY_ORDER = [
  "important",
  "needs-reply",
  "newsletters",
  "receipts",
  "notifications",
] as const;

export interface InboxApiAdapter {
  enqueueOp: (req: EnqueueOpRequest) => Promise<Operation>;
  undoOp: (opId: string) => Promise<Operation>;
  getThread?: (threadId: string) => Promise<FetchedThread>;
}

export const defaultInboxApi: InboxApiAdapter = {
  enqueueOp: hearthApi.enqueueOp,
  undoOp: hearthApi.undoOp,
  getThread: hearthApi.getThread,
};

export interface UndoEntry {
  localId: string;
  opId: string | null;
  threadId: string;
  accountId: string;
  kind: OpKind;
  previousThread: Thread;
  label: string;
}

export interface UndoToastState {
  localId: string;
  message: string;
  canUndo: boolean;
}

export type InboxTheme = "dark" | "light";

export interface InboxState {
  threads: Thread[];
  accountId: string;
  categoryId: string;
  selectedThreadId: string | null;
  theme: InboxTheme;
  paletteOpen: boolean;
  undoStack: UndoEntry[];
  toast: UndoToastState | null;
}

export function resolveCategories(categories: Category[]): Category[] {
  const source = categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES;
  return [...source].sort((a, b) => a.sort_order - b.sort_order);
}

export function matchesCategory(
  thread: Thread,
  categoryId: string,
  categories: Category[],
): boolean {
  if (!categoryId || categoryId === ALL_CATEGORY_ID) return true;
  if (thread.category_id === categoryId) return true;
  const cat = categories.find(
    (c) => c.id === categoryId || c.slug === categoryId,
  );
  if (!cat) return false;
  return thread.category_id === cat.id || thread.category_id === cat.slug;
}

export function filterInboxThreads(
  threads: Thread[],
  options: {
    accountId: string;
    categoryId: string;
    categories?: Category[];
  },
): Thread[] {
  const cats = options.categories ?? DEFAULT_SPLIT_CATEGORIES;
  return threads.filter((thread) => {
    if (thread.is_archived || thread.is_trashed) return false;
    if (
      options.accountId &&
      options.accountId !== ALL_ACCOUNT_ID &&
      thread.account_id !== options.accountId
    ) {
      return false;
    }
    return matchesCategory(thread, options.categoryId, cats);
  });
}

export function computeCategoryCounts(
  threads: Thread[],
  categories: Category[],
  accountId: string,
): Record<string, number> {
  const counts: Record<string, number> = { [ALL_CATEGORY_ID]: 0 };
  for (const cat of categories) {
    counts[cat.id] = 0;
  }

  for (const thread of threads) {
    if (thread.is_archived || thread.is_trashed) continue;
    if (
      accountId &&
      accountId !== ALL_ACCOUNT_ID &&
      thread.account_id !== accountId
    ) {
      continue;
    }
    counts[ALL_CATEGORY_ID] += 1;
    for (const cat of categories) {
      if (thread.category_id === cat.id || thread.category_id === cat.slug) {
        counts[cat.id] = (counts[cat.id] ?? 0) + 1;
        break;
      }
    }
  }

  return counts;
}

export function computeAccountUnreadCounts(
  threads: Thread[],
  accounts: Account[],
): { totalUnread: number; byAccount: Record<string, number> } {
  const byAccount: Record<string, number> = {};
  for (const acc of accounts) {
    byAccount[acc.id] = 0;
  }

  let totalUnread = 0;
  for (const thread of threads) {
    if (thread.is_archived || thread.is_trashed || !thread.is_unread) continue;
    totalUnread += 1;
    byAccount[thread.account_id] = (byAccount[thread.account_id] ?? 0) + 1;
  }

  return { totalUnread, byAccount };
}

export function resolveCategoryByShortcutDigit(
  digit: string,
  categories: Category[],
): string | null {
  if (digit === "0") return ALL_CATEGORY_ID;
  const idx = Number.parseInt(digit, 10) - 1;
  if (idx < 0 || idx > 4) return null;

  const resolved = resolveCategories(categories);
  const slugTarget = SPLIT_CATEGORY_KEY_ORDER[idx];
  const bySlug = resolved.find((c) => c.slug === slugTarget || c.id === slugTarget);
  if (bySlug) return bySlug.id;
  return resolved[idx]?.id ?? null;
}

/**
 * Superhuman-style `Ctrl+0`..`Ctrl+9` account switching:
 * - "0" -> ALL_ACCOUNT_ID ("all")
 * - "1".."9" -> 1st..9th account ID, or null if out of range.
 */
export function resolveAccountByShortcutDigit(
  digit: string,
  accounts: Account[],
): string | null {
  if (digit === "0") return ALL_ACCOUNT_ID;
  const idx = Number.parseInt(digit, 10) - 1;
  if (!Number.isFinite(idx) || idx < 0 || idx > 8) return null;
  return accounts[idx]?.id ?? null;
}

export function applyOptimisticOpToThread(
  thread: Thread,
  kind: OpKind,
  payload?: Record<string, unknown> | null,
): Thread {
  switch (kind) {
    case "archive":
      return { ...thread, is_archived: true };
    case "unarchive":
      return { ...thread, is_archived: false };
    case "mark_read":
      return { ...thread, is_unread: false };
    case "mark_unread":
      return { ...thread, is_unread: true };
    case "star":
      return { ...thread, is_starred: true };
    case "unstar":
      return { ...thread, is_starred: false };
    case "trash":
      return { ...thread, is_trashed: true };
    case "untrash":
      return { ...thread, is_trashed: false };
    case "move_category": {
      const nextCat =
        typeof payload?.category_id === "string"
          ? payload.category_id
          : thread.category_id;
      return { ...thread, category_id: nextCat };
    }
    case "snooze": {
      const until =
        typeof payload?.snoozed_until === "string"
          ? payload.snoozed_until
          : thread.snoozed_until;
      return { ...thread, snoozed_until: until };
    }
    case "unsnooze":
      return { ...thread, snoozed_until: null };
    case "apply_label": {
      const labelId =
        typeof payload?.label_id === "string" ? payload.label_id : null;
      if (!labelId || thread.label_ids.includes(labelId)) return thread;
      return { ...thread, label_ids: [...thread.label_ids, labelId] };
    }
    case "remove_label": {
      const labelId =
        typeof payload?.label_id === "string" ? payload.label_id : null;
      if (!labelId) return thread;
      return {
        ...thread,
        label_ids: thread.label_ids.filter((id) => id !== labelId),
      };
    }
  }
}

export function formatOpToastLabel(kind: OpKind, thread: Thread): string {
  const shortSubject =
    thread.subject.length > 36
      ? `${thread.subject.slice(0, 35)}…`
      : thread.subject || "(No subject)";
  switch (kind) {
    case "archive":
      return `Archived "${shortSubject}"`;
    case "unarchive":
      return `Restored "${shortSubject}"`;
    case "star":
      return `Starred "${shortSubject}"`;
    case "unstar":
      return `Unstarred "${shortSubject}"`;
    case "mark_read":
      return `Marked "${shortSubject}" read`;
    case "mark_unread":
      return `Marked "${shortSubject}" unread`;
    case "trash":
      return `Trashed "${shortSubject}"`;
    default:
      return `Updated "${shortSubject}"`;
  }
}

export type InboxAction =
  | { type: "SET_THREADS"; threads: Thread[]; categories?: Category[] }
  | { type: "SELECT_THREAD"; threadId: string | null }
  | { type: "MOVE_SELECTION"; delta: 1 | -1; categories?: Category[] }
  | { type: "SET_ACCOUNT"; accountId: string; categories?: Category[] }
  | { type: "SET_CATEGORY"; categoryId: string; categories?: Category[] }
  | { type: "TOGGLE_THEME" }
  | { type: "SET_THEME"; theme: InboxTheme }
  | { type: "SET_PALETTE_OPEN"; open: boolean }
  | {
      type: "OPTIMISTIC_OP";
      localId: string;
      threadId: string;
      kind: OpKind;
      payload?: Record<string, unknown> | null;
      categories?: Category[];
    }
  | { type: "ATTACH_OP_ID"; localId: string; opId: string }
  | { type: "REVERT_LOCAL_OP"; localId: string; errorMessage?: string }
  | { type: "APPLY_UNDO"; localId?: string }
  | { type: "DISMISS_TOAST" };

function pickNextSelectionAfterRemoval(
  visibleBefore: Thread[],
  removedThreadId: string,
): string | null {
  const idx = visibleBefore.findIndex((t) => t.id === removedThreadId);
  if (idx === -1) return visibleBefore[0]?.id ?? null;
  if (idx + 1 < visibleBefore.length) return visibleBefore[idx + 1].id;
  if (idx - 1 >= 0) return visibleBefore[idx - 1].id;
  return null;
}

export function createInitialInboxState(options: {
  threads: Thread[];
  categories?: Category[];
  initialAccountId?: string;
  initialCategoryId?: string;
  initialTheme?: InboxTheme;
}): InboxState {
  const categories = resolveCategories(options.categories ?? []);
  const accountId = options.initialAccountId ?? ALL_ACCOUNT_ID;
  const categoryId =
    options.initialCategoryId ?? categories[0]?.id ?? ALL_CATEGORY_ID;
  const visible = filterInboxThreads(options.threads, {
    accountId,
    categoryId,
    categories,
  });

  return {
    threads: options.threads,
    accountId,
    categoryId,
    selectedThreadId: visible[0]?.id ?? null,
    theme: options.initialTheme ?? "dark",
    paletteOpen: false,
    undoStack: [],
    toast: null,
  };
}

export function inboxReducer(state: InboxState, action: InboxAction): InboxState {
  switch (action.type) {
    case "SET_THREADS": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(action.threads, {
        accountId: state.accountId,
        categoryId: state.categoryId,
        categories: cats,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        threads: action.threads,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "SELECT_THREAD":
      return {
        ...state,
        selectedThreadId: action.threadId,
      };

    case "MOVE_SELECTION": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        categoryId: state.categoryId,
        categories: cats,
      });
      if (visible.length === 0) return { ...state, selectedThreadId: null };
      const currentIdx = visible.findIndex((t) => t.id === state.selectedThreadId);
      const nextIdx =
        currentIdx === -1
          ? 0
          : Math.max(0, Math.min(visible.length - 1, currentIdx + action.delta));
      return {
        ...state,
        selectedThreadId: visible[nextIdx].id,
      };
    }

    case "SET_ACCOUNT": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(state.threads, {
        accountId: action.accountId,
        categoryId: state.categoryId,
        categories: cats,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        accountId: action.accountId,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "SET_CATEGORY": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        categoryId: action.categoryId,
        categories: cats,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        categoryId: action.categoryId,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "TOGGLE_THEME":
      return {
        ...state,
        theme: state.theme === "dark" ? "light" : "dark",
      };

    case "SET_THEME":
      return {
        ...state,
        theme: action.theme,
      };

    case "SET_PALETTE_OPEN":
      return {
        ...state,
        paletteOpen: action.open,
      };

    case "OPTIMISTIC_OP": {
      const target = state.threads.find((t) => t.id === action.threadId);
      if (!target) return state;

      const cats = resolveCategories(action.categories ?? []);
      const visibleBefore = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        categoryId: state.categoryId,
        categories: cats,
      });

      const updatedThread = applyOptimisticOpToThread(
        target,
        action.kind,
        action.payload,
      );
      const nextThreads = state.threads.map((t) =>
        t.id === action.threadId ? updatedThread : t,
      );

      const hidesThread =
        action.kind === "archive" ||
        action.kind === "trash" ||
        (action.kind === "move_category" &&
          state.categoryId !== ALL_CATEGORY_ID &&
          !matchesCategory(updatedThread, state.categoryId, cats));

      let nextSelected = state.selectedThreadId;
      if (hidesThread && state.selectedThreadId === action.threadId) {
        nextSelected = pickNextSelectionAfterRemoval(
          visibleBefore,
          action.threadId,
        );
      }

      const label = formatOpToastLabel(action.kind, target);
      const undoEntry: UndoEntry = {
        localId: action.localId,
        opId: null,
        threadId: target.id,
        accountId: target.account_id,
        kind: action.kind,
        previousThread: target,
        label,
      };

      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: nextSelected,
        undoStack: [undoEntry, ...state.undoStack].slice(0, 25),
        toast: {
          localId: action.localId,
          message: label,
          canUndo: true,
        },
      };
    }

    case "ATTACH_OP_ID":
      return {
        ...state,
        undoStack: state.undoStack.map((entry) =>
          entry.localId === action.localId
            ? { ...entry, opId: action.opId }
            : entry,
        ),
      };

    case "REVERT_LOCAL_OP": {
      const entry = state.undoStack.find((u) => u.localId === action.localId);
      if (!entry) return state;
      const nextThreads = state.threads.map((t) =>
        t.id === entry.threadId ? entry.previousThread : t,
      );
      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: entry.threadId,
        undoStack: state.undoStack.filter((u) => u.localId !== action.localId),
        toast: action.errorMessage
          ? {
              localId: action.localId,
              message: action.errorMessage,
              canUndo: false,
            }
          : null,
      };
    }

    case "APPLY_UNDO": {
      const entry = action.localId
        ? state.undoStack.find((u) => u.localId === action.localId)
        : state.undoStack[0];
      if (!entry) return state;

      const nextThreads = state.threads.map((t) =>
        t.id === entry.threadId ? entry.previousThread : t,
      );

      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: entry.threadId,
        undoStack: state.undoStack.filter((u) => u.localId !== entry.localId),
        toast: {
          localId: `undone-${entry.localId}`,
          message: `Undid: ${entry.label}`,
          canUndo: false,
        },
      };
    }

    case "DISMISS_TOAST":
      return {
        ...state,
        toast: null,
      };
  }
}
