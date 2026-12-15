import {
  hearthApi,
  type Account,
  type Category,
  type EnqueueOpRequest,
  type FetchedThread,
  type OpKind,
  type Operation,
  type SenderRule,
  type Thread,
  type UpsertSenderRuleRequest,
} from "../../contracts";

export const ALL_CATEGORY_ID = "all";
export const ALL_ACCOUNT_ID = "all";
export const OTHER_CATEGORY_ID = "__other__";
export const SPAM_CATEGORY_ID = "cat-spam";
export const SPAM_CATEGORY_SLUG = "spam";
export const GMAIL_SPAM_LABEL = "SPAM";

export function isSpamCategory(
  category: Pick<Category, "id" | "slug">,
): boolean {
  return (
    category.id === SPAM_CATEGORY_ID ||
    category.id === SPAM_CATEGORY_SLUG ||
    category.slug === SPAM_CATEGORY_SLUG
  );
}

export function isHiddenCategory(
  category: Pick<Category, "id" | "slug" | "is_hidden">,
): boolean {
  if (category.is_hidden) return true;
  const id = category.id.trim().toLowerCase();
  const slug = category.slug.trim().toLowerCase();
  return (
    id === OTHER_CATEGORY_ID ||
    slug === OTHER_CATEGORY_ID ||
    id === "important" ||
    id === "cat-important" ||
    slug === "important"
  );
}

export function isSpamThread(
  thread: Pick<Thread, "category_id" | "label_ids">,
): boolean {
  return (
    thread.category_id === SPAM_CATEGORY_ID ||
    thread.category_id === SPAM_CATEGORY_SLUG ||
    Boolean(thread.label_ids?.includes(GMAIL_SPAM_LABEL))
  );
}

export function isUnclassifiedInboxThread(thread: Thread): boolean {
  return (
    !thread.is_archived &&
    !thread.is_trashed &&
    !isSpamThread(thread) &&
    !thread.category_id &&
    !thread.ai_provider_id
  );
}

export const OTHER_CATEGORY: Category = {
  id: OTHER_CATEGORY_ID,
  slug: OTHER_CATEGORY_ID,
  name: "Other",
  description: "Uncategorized conversations",
  sort_order: Number.MAX_SAFE_INTEGER,
  is_system: true,
  is_hidden: true,
  color: null,
  icon: null,
};

export const SPAM_CATEGORY: Category = {
  id: SPAM_CATEGORY_ID,
  slug: SPAM_CATEGORY_SLUG,
  name: "Spam",
  description: "Spam and junk mail quarantined out of your inbox",
  sort_order: 9,
  is_system: true,
  is_hidden: false,
  color: "#ef4444",
  icon: "shield",
};

export const DEFAULT_SPLIT_CATEGORIES: Category[] = [
  {
    id: "needs-reply",
    slug: "needs-reply",
    name: "Needs Reply",
    description: "A person, or an allowlisted marketplace/e-signature relay, is waiting on your reply",
    sort_order: 1,
    is_system: true,
    is_hidden: false,
    color: "#6366f1",
    icon: "reply",
  },
  {
    id: "receipts",
    slug: "receipts",
    name: "Receipts & Purchases",
    description: "Receipts, invoices, refunds, payments, statements, bills, and subscription changes",
    sort_order: 2,
    is_system: true,
    is_hidden: false,
    color: "#10b981",
    icon: null,
  },
  {
    id: "shipping",
    slug: "shipping",
    name: "Shipping & Deliveries",
    description: "Package tracking, USPS Informed Delivery, carrier updates, and travel confirmations",
    sort_order: 3,
    is_system: true,
    is_hidden: false,
    color: "#0ea5e9",
    icon: null,
  },
  {
    id: "security",
    slug: "security",
    name: "Security & Account",
    description: "Sign-in alerts, verification codes, password changes, access grants, and fraud alerts",
    sort_order: 4,
    is_system: true,
    is_hidden: false,
    color: "#f43f5e",
    icon: "lock",
  },
  {
    id: "newsletters",
    slug: "newsletters",
    name: "Newsletters",
    description: "Editorial digests and publications you subscribed to and read (not promotional sales)",
    sort_order: 5,
    is_system: true,
    is_hidden: false,
    color: "#38bdf8",
    icon: null,
  },
  {
    id: "promotions",
    slug: "promotions",
    name: "Promotions",
    description: "Marketing campaigns, sales, card offers, surveys, and promotional deals",
    sort_order: 6,
    is_system: true,
    is_hidden: false,
    color: "#ec4899",
    icon: null,
  },
  {
    id: "social",
    slug: "social",
    name: "Social",
    description: "Reddit digests, LinkedIn messages and network updates, and social activity",
    sort_order: 7,
    is_system: true,
    is_hidden: false,
    color: "#a855f7",
    icon: null,
  },
  {
    id: "notifications",
    slug: "notifications",
    name: "Notifications",
    description: "Automated alerts, trading executions, CI/service updates, and general status notices",
    sort_order: 8,
    is_system: true,
    is_hidden: false,
    color: "#f59e0b",
    icon: null,
  },
];

export const SPLIT_CATEGORY_KEY_ORDER = [
  "needs-reply",
  "receipts",
  "shipping",
  "security",
  "newsletters",
  "promotions",
  "social",
  "notifications",
] as const;

export const ALL_CATEGORY_BAR_SLUGS = [
  ...SPLIT_CATEGORY_KEY_ORDER,
  SPAM_CATEGORY_SLUG,
] as const;

const MIXED_TYPE_SENDER_DOMAINS = new Set([
  "swappa.com",
  "linkedin.com",
  "amazon.com",
  "ebay.com",
  "robinhood.com",
  "paypal.com",
  "stripe.com",
  "docusign.net",
  "docusign.com",
  "hellosign.com",
  "dropboxsign.com",
  "adobesign.com",
  "echosign.com",
  "pandadoc.com",
  "signnow.com",
  "github.com",
]);

export function extractPrimarySenderEmail(
  thread: Pick<Thread, "participants">,
  selfEmails?: ReadonlySet<string> | readonly string[],
): string | null {
  const selfSet =
    selfEmails instanceof Set
      ? new Set(Array.from(selfEmails, (e) => e.trim().toLowerCase()))
      : Array.isArray(selfEmails)
        ? new Set(selfEmails.map((e) => e.trim().toLowerCase()))
        : null;
  for (const participant of thread.participants) {
    const email = participant?.email?.trim().toLowerCase();
    if (!email || !email.includes("@")) continue;
    if (selfSet && selfSet.has(email)) continue;
    return email;
  }
  return null;
}

export function extractSenderDomain(senderKey: string): string | null {
  const normalized = senderKey.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  const domain = at >= 0 ? normalized.slice(at + 1) : normalized;
  return domain && domain.includes(".") ? domain : null;
}

export function isMixedTypeSender(senderKey: string): boolean {
  const domain = extractSenderDomain(senderKey);
  if (!domain) return false;
  if (MIXED_TYPE_SENDER_DOMAINS.has(domain)) return true;
  for (const mixed of MIXED_TYPE_SENDER_DOMAINS) {
    if (domain.endsWith(`.${mixed}`)) return true;
  }
  return false;
}

export function deriveSubjectPattern(subject: string): string | null {
  const cleaned = subject
    .replace(/^(?:(?:re|fwd|fw)\s*:\s*)+/i, "")
    .replace(/#\w+/g, "")
    .replace(/\b\d{4,}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  const colonIdx = cleaned.indexOf(":");
  const candidate =
    colonIdx >= 4 && colonIdx <= 36
      ? cleaned.slice(0, colonIdx).trim()
      : cleaned.split(/\s+/).slice(0, 4).join(" ").trim();
  return candidate.length >= 3 ? candidate : null;
}

export interface InboxApiAdapter {
  enqueueOp: (req: EnqueueOpRequest) => Promise<Operation>;
  undoOp: (opId: string) => Promise<Operation>;
  getThread?: (threadId: string) => Promise<FetchedThread>;
  upsertSenderRule?: (req: UpsertSenderRuleRequest) => Promise<SenderRule>;
  deleteSenderRule?: (ruleId: string) => Promise<void>;
  revertMoveCategorySenderRule?: (opId: string) => Promise<void>;
}

export const defaultInboxApi: InboxApiAdapter = {
  enqueueOp: hearthApi.enqueueOp,
  undoOp: hearthApi.undoOp,
  getThread: hearthApi.getThread,
  upsertSenderRule: hearthApi.upsertSenderRule,
  deleteSenderRule: hearthApi.deleteSenderRule,
  revertMoveCategorySenderRule: hearthApi.revertMoveCategorySenderRule,
};

export interface SiblingThreadRestore {
  threadId: string;
  previousCategoryId: string | null | undefined;
  previousClassificationSource: string | null | undefined;
}

export interface MoveRuleToastMeta {
  opLocalId: string;
  threadId: string;
  accountId: string;
  categoryId: string;
  categoryName: string;
  senderKey: string;
  subjectPattern: string | null;
  suggestedSubjectPattern: string | null;
  ruleActive: boolean;
  ruleId: string | null;
  ruleFromInitialMove: boolean;
  refiledCount: number;
}

export interface UndoEntry {
  localId: string;
  opId: string | null;
  threadId: string;
  accountId: string;
  kind: OpKind;
  previousThread: Thread;
  label: string;
  payload?: Record<string, unknown> | null;
  siblingRestores?: SiblingThreadRestore[];
  createdRuleId?: string | null;
  ruleReplacedViaToast?: boolean;
}

export interface UndoToastState {
  archiveCount?: number;
  localId: string;
  message: string;
  canUndo: boolean;
  moveRule?: MoveRuleToastMeta | null;
}

export type InboxTheme = "dark" | "light";
export type AccountFolder = "inbox" | "archived" | "starred" | "all_mail" | "spam";

export interface AccountFolderCounts {
  inbox: number;
  archived: number;
  starred: number;
  all_mail: number;
  spam: number;
}

export interface InboxState {
  threads: Thread[];
  accountId: string;
  folder: AccountFolder;
  categoryId: string;
  selectedThreadId: string | null;
  theme: InboxTheme;
  paletteOpen: boolean;
  undoStack: UndoEntry[];
  toast: UndoToastState | null;
  pendingTriage: Array<{ entry: UndoEntry; phase: "enqueue" | "undo" }>;
  landingPending: boolean;
}

export function resolveCategories(categories: Category[]): Category[] {
  const source = categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES;
  return source
    .filter((c) => !isHiddenCategory(c) && !isSpamCategory(c))
    .sort((a, b) => a.sort_order - b.sort_order);
}

/**
 * Resolves a thread's `category_id` (real `cat-*` ID, bare slug, or legacy ID)
 * to a visible Category entry from `categories`, returning null for uncategorized/hidden/spam.
 */
export function resolveThreadCategory(
  categoryId: string | null | undefined,
  categories: Category[],
): Category | null {
  if (!categoryId) return null;
  const source = categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES;
  const visible = source.filter(
    (c) => !isHiddenCategory(c) && !isSpamCategory(c),
  );
  const exact = visible.find(
    (c) => c.id === categoryId || c.slug === categoryId,
  );
  if (exact) return exact;
  if (categoryId.startsWith("cat-")) {
    const slug = categoryId.slice(4);
    if (!slug || slug === SPAM_CATEGORY_SLUG) return null;
    const bySlug = visible.find((c) => c.slug === slug);
    if (bySlug) return bySlug;
  }
  return null;
}

function categoryMatchesThreadValue(
  threadCategoryId: string | null | undefined,
  cat: Pick<Category, "id" | "slug">,
): boolean {
  if (!threadCategoryId) return false;
  return (
    threadCategoryId === cat.id ||
    threadCategoryId === cat.slug ||
    threadCategoryId === `cat-${cat.slug}`
  );
}

export function matchesCategory(
  thread: Thread,
  categoryId: string,
  categories: Category[],
): boolean {
  if (isSpamThread(thread)) {
    return categoryId === SPAM_CATEGORY_ID || categoryId === SPAM_CATEGORY_SLUG;
  }
  if (!categoryId || categoryId === ALL_CATEGORY_ID) return true;
  const visible = categories.filter(
    (c) => !isHiddenCategory(c) && !isSpamCategory(c),
  );
  if (categoryId === OTHER_CATEGORY_ID) {
    return !visible.some((c) => categoryMatchesThreadValue(thread.category_id, c));
  }
  if (thread.category_id === categoryId) {
    const hiddenMatch = categories.find(
      (c) => isHiddenCategory(c) && (c.id === categoryId || c.slug === categoryId),
    );
    if (!hiddenMatch) return true;
  }
  const cat = visible.find(
    (c) => c.id === categoryId || c.slug === categoryId || `cat-${c.slug}` === categoryId,
  );
  if (!cat) return false;
  return categoryMatchesThreadValue(thread.category_id, cat);
}

export function filterInboxThreads(
  threads: Thread[],
  options: {
    accountId: string;
    categoryId: string;
    categories?: Category[];
    folder?: AccountFolder;
  },
): Thread[] {
  const cats = options.categories ?? DEFAULT_SPLIT_CATEGORIES;
  const folder = options.folder ?? "inbox";
  return threads.filter((thread) => {
    if (thread.is_trashed) return false;
    if (
      options.accountId &&
      options.accountId !== ALL_ACCOUNT_ID &&
      thread.account_id !== options.accountId
    ) {
      return false;
    }
    if (folder === "spam") {
      return isSpamThread(thread);
    }
    if (isSpamThread(thread)) {
      return false;
    }
    switch (folder) {
      case "archived":
        return thread.is_archived;
      case "starred":
        return thread.is_starred;
      case "all_mail":
        return true;
      case "inbox":
      default:
        if (thread.is_archived) return false;
        return matchesCategory(thread, options.categoryId, cats);
    }
  });
}

export function computeAccountFolderCounts(
  threads: Thread[],
  accountId: string,
): AccountFolderCounts {
  let inbox = 0;
  let archived = 0;
  let starred = 0;
  let all_mail = 0;
  let spam = 0;
  for (const thread of threads) {
    if (thread.is_trashed) continue;
    if (
      accountId &&
      accountId !== ALL_ACCOUNT_ID &&
      thread.account_id !== accountId
    ) {
      continue;
    }
    if (isSpamThread(thread)) {
      spam += 1;
      continue;
    }
    all_mail += 1;
    if (thread.is_archived) archived += 1;
    else inbox += 1;
    if (thread.is_starred) starred += 1;
  }
  return { inbox, archived, starred, all_mail, spam };
}

export function computeCategoryCounts(
  threads: Thread[],
  categories: Category[],
  accountId: string,
): Record<string, number> {
  const visible = resolveCategories(categories);
  const counts: Record<string, number> = { [ALL_CATEGORY_ID]: 0 };
  for (const cat of visible) {
    counts[cat.id] = 0;
  }
  counts[OTHER_CATEGORY_ID] = 0;

  for (const thread of threads) {
    if (thread.is_archived || thread.is_trashed || !thread.is_unread || isSpamThread(thread)) continue;
    if (
      accountId &&
      accountId !== ALL_ACCOUNT_ID &&
      thread.account_id !== accountId
    ) {
      continue;
    }
    counts[ALL_CATEGORY_ID] += 1;
    const category = visible.find((cat) =>
      categoryMatchesThreadValue(thread.category_id, cat),
    );
    const id = category?.id ?? OTHER_CATEGORY_ID;
    counts[id] = (counts[id] ?? 0) + 1;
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
    if (thread.is_archived || thread.is_trashed || !thread.is_unread || isSpamThread(thread)) continue;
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
  if (!Number.isInteger(idx) || idx < 0 || idx > 8) return null;
  const resolved = resolveCategories(categories);
  if (idx < resolved.length) {
    return resolved[idx].id;
  }
  if (idx === resolved.length && idx === 8) {
    return SPAM_CATEGORY_ID;
  }
  return null;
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
    case "mark_spam":
      return {
        ...thread,
        category_id: SPAM_CATEGORY_ID,
        is_archived: false,
        label_ids: [
          ...thread.label_ids.filter((id) => id !== "INBOX" && id !== GMAIL_SPAM_LABEL),
          GMAIL_SPAM_LABEL,
        ],
      };
    case "unmark_spam":
      return {
        ...thread,
        category_id: isSpamThread(thread) ? null : thread.category_id,
        is_archived: false,
        label_ids: [
          ...thread.label_ids.filter((id) => id !== GMAIL_SPAM_LABEL && id !== "INBOX"),
          "INBOX",
        ],
      };
    case "move_category": {
      const nextCat =
        typeof payload?.category_id === "string"
          ? payload.category_id
          : thread.category_id;
      return {
        ...thread,
        category_id: nextCat,
        classification_source: "manual",
      };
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

export function formatOpToastLabel(
  kind: OpKind,
  thread: Thread,
  categoryName?: string | null,
): string {
  const shortSubject =
    thread.subject.length > 36
      ? `${thread.subject.slice(0, 35)}…`
      : thread.subject || "(No subject)";
  switch (kind) {
    case "archive":
      return `Archived "${shortSubject}"`;
    case "unarchive":
      return `Moved "${shortSubject}" to Inbox`;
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
    case "mark_spam":
      return `Reported "${shortSubject}" as Spam`;
    case "unmark_spam":
      return `Moved "${shortSubject}" out of Spam`;
    case "move_category":
      return categoryName
        ? `Moved to ${categoryName}`
        : `Moved "${shortSubject}"`;
    default:
      return `Updated "${shortSubject}"`;
  }
}

export function formatMoveRuleToastMessage(meta: MoveRuleToastMeta): string {
  const base = `Moved to ${meta.categoryName}`;
  if (!meta.ruleActive) {
    return `${base} · Only this thread`;
  }
  const scope = meta.subjectPattern
    ? `${meta.senderKey} (${meta.subjectPattern})`
    : meta.senderKey;
  const extra = meta.refiledCount > 0 ? ` (+${meta.refiledCount} more)` : "";
  return `${base} · Always for ${scope}${extra}`;
}

export type InboxAction =
  | { type: "SET_THREADS"; threads: Thread[]; categories?: Category[] }
  | { type: "SELECT_THREAD"; threadId: string | null }
  | { type: "MOVE_SELECTION"; delta: 1 | -1; categories?: Category[] }
  | { type: "SET_ACCOUNT"; accountId: string; categories?: Category[] }
  | {
      type: "SET_ACCOUNT_FOLDER";
      accountId: string;
      folder: AccountFolder;
      categories?: Category[];
    }
  | { type: "SET_CATEGORY"; categoryId: string; categories?: Category[] }
  | { type: "TOGGLE_THEME" }
  | { type: "SET_THEME"; theme: InboxTheme }
  | { type: "SET_PALETTE_OPEN"; open: boolean }
  | {
      type: "OPTIMISTIC_OP";
      localId: string;
      threadId: string;
      thread?: Thread;
      kind: OpKind;
      payload?: Record<string, unknown> | null;
      categories?: Category[];
      selfEmails?: string[];
      /** When true, applies optimistically and protects via pendingTriage without pushing undo/toast. */
      silent?: boolean;
    }
  | { type: "ATTACH_OP_ID"; localId: string; opId: string }
  | {
      type: "ATTACH_CREATED_RULE_ID";
      localId: string;
      ruleId: string;
      senderKey?: string;
    }
  | {
      type: "UPDATE_MOVE_RULE_TOAST";
      localId: string;
      ruleActive: boolean;
      subjectPattern?: string | null;
      ruleId?: string | null;
      ruleFromInitialMove?: boolean;
    }
  | {
      type: "REVERT_LOCAL_OP";
      localId: string;
      errorMessage?: string;
      preserveSelection?: boolean;
    }
  | { type: "APPLY_UNDO"; localId?: string }
  | { type: "UNDO_FAILED"; entry: UndoEntry }
  | { type: "TRIAGE_SETTLED"; localId: string; phase: "enqueue" | "undo" }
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
  initialFolder?: AccountFolder;
  initialCategoryId?: string;
  initialTheme?: InboxTheme;
}): InboxState {
  const categories = resolveCategories(options.categories ?? []);
  const accountId = options.initialAccountId ?? ALL_ACCOUNT_ID;
  const folder: AccountFolder = options.initialFolder ?? "inbox";
  const categoryId = options.initialCategoryId ?? pickLandingCategory(options.threads, accountId, categories);
  const visible = filterInboxThreads(options.threads, {
    accountId,
    categoryId,
    categories,
    folder,
  });

  return {
    threads: options.threads,
    accountId,
    folder,
    categoryId,
    selectedThreadId: visible[0]?.id ?? null,
    theme: options.initialTheme ?? "dark",
    paletteOpen: false,
    undoStack: [],
    toast: null,
    pendingTriage: [],
    landingPending: options.initialCategoryId == null && options.threads.length === 0,
  };
}

function pickLandingCategory(threads: Thread[], accountId: string, categories: Category[]): string {
  const inbox = filterInboxThreads(threads, { accountId, categoryId: ALL_CATEGORY_ID, categories });
  if (inbox.some((thread) => thread.is_unread && matchesCategory(thread, OTHER_CATEGORY_ID, categories))) return ALL_CATEGORY_ID;
  for (const category of categories) {
    if (category.id !== OTHER_CATEGORY_ID && inbox.some((thread) => thread.is_unread && matchesCategory(thread, category.id, categories))) return category.id;
  }
  return ALL_CATEGORY_ID;
}

function fieldsForKind(kind: OpKind): Array<keyof Thread> {
  switch (kind) {
    case "archive": case "unarchive": return ["is_archived"];
    case "star": case "unstar": return ["is_starred"];
    case "mark_read": case "mark_unread": return ["is_unread"];
    case "trash": case "untrash": return ["is_trashed"];
    case "mark_spam": case "unmark_spam": return ["category_id", "is_archived", "label_ids"];
    case "move_category": return ["category_id", "classification_source"];
    case "snooze": case "unsnooze": return ["snoozed_until"];
    case "apply_label": case "remove_label": return ["label_ids"];
  }
}

function copyOpFields(target: Thread, source: Thread, kind: OpKind): Thread {
  const next: Thread = { ...target };
  for (const field of fieldsForKind(kind)) {
    (next as unknown as Record<string, unknown>)[field] = source[field];
  }
  return next;
}

function restoreThread(threads: Thread[], previous: Thread, kind: OpKind): Thread[] {
  if (threads.some((thread) => thread.id === previous.id)) {
    return threads.map((thread) => thread.id === previous.id ? copyOpFields(thread, previous, kind) : thread);
  }
  const index = threads.findIndex((thread) => thread.last_message_at < previous.last_message_at);
  const next = [...threads];
  next.splice(index < 0 ? next.length : index, 0, previous);
  return next;
}

export function inboxReducer(state: InboxState, action: InboxAction): InboxState {
  switch (action.type) {
    case "SET_THREADS": {
      const cats = resolveCategories(action.categories ?? []);
      let threads = action.threads;
      for (const { entry } of state.pendingTriage) {
        const current = state.threads.find((thread) => thread.id === entry.threadId);
        if (!current) continue;
        const incoming = threads.find((thread) => thread.id === entry.threadId);
        threads = incoming
          ? threads.map((thread) => thread.id === entry.threadId ? copyOpFields(thread, current, entry.kind) : thread)
          : restoreThread(threads, current, entry.kind);
      }
      const categoryStillExists = state.categoryId === ALL_CATEGORY_ID || cats.some((cat) => cat.id === state.categoryId || cat.slug === state.categoryId);
      const categoryId = state.landingPending && threads.length > 0
        ? pickLandingCategory(threads, state.accountId, cats)
        : categoryStillExists ? state.categoryId : ALL_CATEGORY_ID;
      const visible = filterInboxThreads(threads, {
        accountId: state.accountId,
        categoryId,
        categories: cats,
        folder: state.folder,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      // A classification update may move the open message out of its split.
      // Keep it in the reader until the user navigates, without adding a false list row.
      const moved = state.folder === "inbox" && !stillVisible && categoryId === state.categoryId &&
        threads.some((t) => t.id === state.selectedThreadId && !t.is_archived && !t.is_trashed && !isSpamThread(t) &&
          (state.accountId === ALL_ACCOUNT_ID || state.accountId === t.account_id) &&
          !matchesCategory(t, categoryId, cats));
      return {
        ...state,
        threads,
        categoryId,
        landingPending: state.landingPending && threads.length === 0,
        selectedThreadId: stillVisible || moved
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
        folder: state.folder,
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
        folder: state.folder,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        accountId: action.accountId,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "SET_ACCOUNT_FOLDER": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(state.threads, {
        accountId: action.accountId,
        categoryId: state.categoryId,
        categories: cats,
        folder: action.folder,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        accountId: action.accountId,
        folder: action.folder,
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
        folder: "inbox",
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        folder: "inbox",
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
      const target = state.threads.find((t) => t.id === action.threadId) ?? action.thread;
      if (!target) return state;

      const cats = resolveCategories(action.categories ?? []);
      const visibleBefore = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        categoryId: state.categoryId,
        categories: cats,
        folder: state.folder,
      });

      const updatedThread = applyOptimisticOpToThread(
        target,
        action.kind,
        action.payload,
      );

      let siblingRestores: SiblingThreadRestore[] | undefined;
      let moveRuleMeta: MoveRuleToastMeta | null = null;
      const moveCategoryId =
        action.kind === "move_category" && typeof action.payload?.category_id === "string"
          ? action.payload.category_id
          : null;
      const moveCategoryObj = moveCategoryId
        ? cats.find(
            (c) =>
              c.id === moveCategoryId ||
              c.slug === moveCategoryId ||
              `cat-${c.slug}` === moveCategoryId,
          ) ?? null
        : null;
      const moveSenderKey =
        action.kind === "move_category"
          ? (typeof action.payload?.sender_key === "string" && action.payload.sender_key.trim()
              ? action.payload.sender_key.trim().toLowerCase()
              : extractPrimarySenderEmail(target, action.selfEmails))
          : null;
      const shouldCreateRule =
        action.kind === "move_category" &&
        Boolean(moveCategoryId) &&
        Boolean(moveSenderKey) &&
        action.payload?.create_sender_rule !== false &&
        !isSpamCategory({ id: moveCategoryId ?? "", slug: moveCategoryId ?? "" });

      let nextThreads = state.threads.map((t) =>
        t.id === action.threadId ? updatedThread : t,
      );

      if (shouldCreateRule && moveCategoryId && moveSenderKey && action.payload?.refile_siblings !== false) {
        const restores: SiblingThreadRestore[] = [];
        nextThreads = nextThreads.map((t) => {
          if (
            t.id === action.threadId ||
            t.account_id !== target.account_id ||
            t.is_archived ||
            t.is_trashed ||
            isSpamThread(t) ||
            t.classification_source === "manual"
          ) {
            return t;
          }
          const siblingSender = extractPrimarySenderEmail(t, action.selfEmails);
          if (!siblingSender || siblingSender !== moveSenderKey) return t;
          if (
            t.category_id === moveCategoryId ||
            (moveCategoryObj && categoryMatchesThreadValue(t.category_id, moveCategoryObj))
          ) {
            return t;
          }
          restores.push({
            threadId: t.id,
            previousCategoryId: t.category_id,
            previousClassificationSource: t.classification_source,
          });
          return {
            ...t,
            category_id: moveCategoryId,
            classification_source: "sender_rule",
          };
        });
        if (restores.length > 0) {
          siblingRestores = restores;
        }
      }

      if (shouldCreateRule && moveCategoryId && moveSenderKey) {
        const subjectPattern =
          typeof action.payload?.subject_pattern === "string" && action.payload.subject_pattern.trim()
            ? action.payload.subject_pattern.trim()
            : null;
        moveRuleMeta = {
          opLocalId: action.localId,
          threadId: target.id,
          accountId: target.account_id,
          categoryId: moveCategoryId,
          categoryName: moveCategoryObj?.name ?? moveCategoryId,
          senderKey: moveSenderKey,
          subjectPattern,
          suggestedSubjectPattern: isMixedTypeSender(moveSenderKey)
            ? deriveSubjectPattern(target.subject)
            : null,
          ruleActive: true,
          ruleId: null,
          ruleFromInitialMove: true,
          refiledCount: siblingRestores?.length ?? 0,
        };
      }

      const hidesThread =
        (action.kind === "archive" && state.folder === "inbox") ||
        (action.kind === "unarchive" && state.folder === "archived") ||
        action.kind === "trash" ||
        (action.kind === "mark_spam" && state.folder !== "spam") ||
        (action.kind === "unmark_spam" && state.folder === "spam") ||
        (action.kind === "unstar" && state.folder === "starred") ||
        (action.kind === "move_category" &&
          state.folder === "inbox" &&
          state.categoryId !== ALL_CATEGORY_ID &&
          !matchesCategory(updatedThread, state.categoryId, cats));

      let nextSelected = state.selectedThreadId;
      if (hidesThread && state.selectedThreadId === action.threadId) {
        nextSelected = pickNextSelectionAfterRemoval(
          visibleBefore,
          action.threadId,
        );
      }

      const label = formatOpToastLabel(action.kind, target, moveCategoryObj?.name);
      // Group only consecutive archives while the previous notification is visible.
      // Each operation retains its own Undo entry and provider acknowledgement.
      const previous = state.undoStack[0];
      const archiveCount = action.kind === "archive"
        ? (previous?.accountId === target.account_id && state.toast?.localId === previous.localId
          ? state.toast.archiveCount ?? 0 : 0) + 1
        : undefined;
      const undoEntry: UndoEntry = {
        localId: action.localId,
        opId: null,
        threadId: target.id,
        accountId: target.account_id,
        kind: action.kind,
        previousThread: target,
        label,
        payload: action.payload,
        siblingRestores,
        createdRuleId: null,
      };

      if (action.silent) {
        return {
          ...state,
          threads: nextThreads,
          selectedThreadId: nextSelected,
          pendingTriage: [...state.pendingTriage, { entry: undoEntry, phase: "enqueue" }],
        };
      }

      const toastMessage = moveRuleMeta
        ? formatMoveRuleToastMessage(moveRuleMeta)
        : archiveCount && archiveCount > 1
          ? `Archived ${archiveCount} conversations`
          : label;

      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: nextSelected,
        undoStack: [undoEntry, ...state.undoStack].slice(0, 25),
        pendingTriage: [...state.pendingTriage, { entry: undoEntry, phase: "enqueue" }],
        toast: {
          localId: action.localId,
          archiveCount,
          message: toastMessage,
          canUndo: true,
          moveRule: moveRuleMeta,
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

    case "ATTACH_CREATED_RULE_ID": {
      const nextToast =
        state.toast &&
        state.toast.localId === action.localId &&
        state.toast.moveRule
          ? (() => {
              const nextSenderKey = action.senderKey?.trim().toLowerCase() || state.toast.moveRule.senderKey;
              const nextMeta: MoveRuleToastMeta = {
                ...state.toast.moveRule,
                ruleId: action.ruleId,
                senderKey: nextSenderKey,
                suggestedSubjectPattern: isMixedTypeSender(nextSenderKey)
                  ? state.toast.moveRule.suggestedSubjectPattern ??
                    deriveSubjectPattern(
                      state.threads.find((t) => t.id === state.toast!.moveRule!.threadId)?.subject ?? "",
                    )
                  : null,
              };
              return {
                ...state.toast,
                message: formatMoveRuleToastMessage(nextMeta),
                moveRule: nextMeta,
              };
            })()
          : state.toast;
      return {
        ...state,
        undoStack: state.undoStack.map((entry) =>
          entry.localId === action.localId
            ? { ...entry, createdRuleId: action.ruleId }
            : entry,
        ),
        toast: nextToast,
      };
    }

    case "UPDATE_MOVE_RULE_TOAST": {
      if (!state.toast || state.toast.localId !== action.localId || !state.toast.moveRule) {
        return state;
      }
      const shouldRestoreSiblings =
        !action.ruleActive || action.subjectPattern !== undefined;
      const nextMeta: MoveRuleToastMeta = {
        ...state.toast.moveRule,
        ruleActive: action.ruleActive,
        subjectPattern:
          action.subjectPattern !== undefined
            ? action.subjectPattern
            : state.toast.moveRule.subjectPattern,
        ruleId:
          action.ruleId !== undefined
            ? action.ruleId
            : state.toast.moveRule.ruleId,
        ruleFromInitialMove:
          action.ruleFromInitialMove !== undefined
            ? action.ruleFromInitialMove
            : state.toast.moveRule.ruleFromInitialMove,
        refiledCount: shouldRestoreSiblings ? 0 : state.toast.moveRule.refiledCount,
      };
      let nextThreads = state.threads;
      if (shouldRestoreSiblings) {
        const entry = state.undoStack.find((u) => u.localId === action.localId);
        if (entry?.siblingRestores && entry.siblingRestores.length > 0) {
          const restoreById = new Map(
            entry.siblingRestores.map((r) => [r.threadId, r]),
          );
          nextThreads = nextThreads.map((t) => {
            const restore = restoreById.get(t.id);
            if (!restore) return t;
            return {
              ...t,
              category_id: restore.previousCategoryId ?? null,
              classification_source: restore.previousClassificationSource ?? null,
            };
          });
        }
      }
      return {
        ...state,
        threads: nextThreads,
        undoStack: state.undoStack.map((entry) =>
          entry.localId === action.localId
            ? {
                ...entry,
                createdRuleId:
                  action.ruleId !== undefined ? action.ruleId : entry.createdRuleId,
              }
            : entry,
        ),
        toast: {
          ...state.toast,
          message: formatMoveRuleToastMessage(nextMeta),
          moveRule: nextMeta,
        },
      };
    }

    case "REVERT_LOCAL_OP": {
      const entry = state.undoStack.find((u) => u.localId === action.localId)
        ?? state.pendingTriage.find((p) => p.entry.localId === action.localId && p.phase === "enqueue")?.entry;
      if (!entry) return { ...state, pendingTriage: state.pendingTriage.filter((p) => p.entry.localId !== action.localId || p.phase === "undo") };
      let nextThreads = restoreThread(state.threads, entry.previousThread, entry.kind);
      if (entry.siblingRestores && entry.siblingRestores.length > 0) {
        const restoreById = new Map(entry.siblingRestores.map((r) => [r.threadId, r]));
        nextThreads = nextThreads.map((t) => {
          const restore = restoreById.get(t.id);
          if (!restore) return t;
          return {
            ...t,
            category_id: restore.previousCategoryId ?? null,
            classification_source: restore.previousClassificationSource ?? null,
          };
        });
      }
      const index = state.undoStack.findIndex((item) => item.localId === entry.localId);
      const newer = state.undoStack.slice(0, index < 0 ? undefined : index).reverse();
      for (const later of newer) {
        if (later.threadId === entry.threadId) nextThreads = nextThreads.map((thread) => thread.id === later.threadId ? applyOptimisticOpToThread(thread, later.kind, later.payload) : thread);
      }
      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: action.preserveSelection ? state.selectedThreadId : entry.threadId,
        undoStack: state.undoStack.filter((u) => u.localId !== action.localId),
        pendingTriage: state.pendingTriage.filter((p) => p.entry.localId !== action.localId),
        toast: action.errorMessage
          ? {
              localId: action.localId,
              message: action.errorMessage,
              canUndo: false,
            }
          : action.preserveSelection
            ? state.toast
            : null,
      };
    }

    case "APPLY_UNDO": {
      const entry = action.localId
        ? state.undoStack.find((u) => u.localId === action.localId)
        : state.undoStack[0];
      if (!entry) return state;

      let nextThreads = restoreThread(state.threads, entry.previousThread, entry.kind);
      if (entry.siblingRestores && entry.siblingRestores.length > 0) {
        const restoreById = new Map(entry.siblingRestores.map((r) => [r.threadId, r]));
        nextThreads = nextThreads.map((t) => {
          const restore = restoreById.get(t.id);
          if (!restore) return t;
          return {
            ...t,
            category_id: restore.previousCategoryId ?? null,
            classification_source: restore.previousClassificationSource ?? null,
          };
        });
      }

      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: entry.threadId,
        undoStack: state.undoStack.filter((u) => u.localId !== entry.localId),
        pendingTriage: [...state.pendingTriage.filter((p) => p.entry.localId !== entry.localId), { entry, phase: "undo" }],
        toast: {
          localId: `undone-${entry.localId}`,
          message: `Undid: ${entry.label}`,
          canUndo: false,
        },
      };
    }

    case "UNDO_FAILED": {
      const { entry } = action;
      return {
        ...state,
        threads: state.threads.map((thread) => thread.id === entry.threadId
          ? applyOptimisticOpToThread(thread, entry.kind, entry.payload) : thread),
        undoStack: [entry, ...state.undoStack.filter((item) => item.localId !== entry.localId)].slice(0, 25),
        pendingTriage: state.pendingTriage.filter((p) => p.entry.localId !== entry.localId),
        toast: { localId: entry.localId, message: "Undo failed. Try again.", canUndo: true },
      };
    }

    case "TRIAGE_SETTLED":
      return { ...state, pendingTriage: state.pendingTriage.filter((p) => p.entry.localId !== action.localId || p.phase !== action.phase) };

    case "DISMISS_TOAST":
      return {
        ...state,
        toast: null,
      };
  }
}
