import {
  hearthApi,
  type Account,
  type AccountTabSource,
  type Category,
  type EnqueueOpRequest,
  type FetchedThread,
  type OpKind,
  type Operation,
  type SenderRule,
  type Space,
  type SpaceColorPreset,
  type SweepPlan,
  type SweepPlanRequest,
  type SweepRun,
  type CommitSweepRequest,
  type CommitSweepResult,
  type UndoSweepResult,
  type Thread,
  type UpsertSenderRuleRequest,
} from "../../contracts";

export const ALL_CATEGORY_ID = "all";
export const ALL_ACCOUNT_ID = "all";
export const ALL_SPACE_ID = "all";
export const SPACE_COLOR_PRESET_LABELS: Record<SpaceColorPreset, string> = {
  cobalt: "Cobalt",
  emerald: "Emerald",
  amber: "Amber",
  rose: "Rose",
  violet: "Violet",
  teal: "Teal",
};
export const OTHER_CATEGORY_ID = "__other__";
export const SPAM_CATEGORY_ID = "cat-spam";
export const SPAM_CATEGORY_SLUG = "spam";
export const GMAIL_SPAM_LABEL = "SPAM";
export const GMAIL_SENT_LABEL = "SENT";
export const GMAIL_INBOX_LABEL = "INBOX";

export const PRIMARY_CATEGORY_SLUG = "primary";
export const PRIMARY_CATEGORY_ID = "cat-primary";
export const SOCIAL_CATEGORY_SLUG = "social";
export const SOCIAL_CATEGORY_ID = "cat-social";
export const PROMOTIONS_CATEGORY_SLUG = "promotions";
export const PROMOTIONS_CATEGORY_ID = "cat-promotions";
export const UPDATES_CATEGORY_SLUG = "updates";
export const UPDATES_CATEGORY_ID = "cat-updates";
export const FORUMS_CATEGORY_SLUG = "forums";
export const FORUMS_CATEGORY_ID = "cat-forums";
export const NEEDS_REPLY_CATEGORY_SLUG = "needs-reply";
export const NEEDS_REPLY_CATEGORY_ID = "cat-needs-reply";

export const TOP_LEVEL_TAB_SLUGS = [
  PRIMARY_CATEGORY_SLUG,
  SOCIAL_CATEGORY_SLUG,
  PROMOTIONS_CATEGORY_SLUG,
  UPDATES_CATEGORY_SLUG,
  FORUMS_CATEGORY_SLUG,
] as const;

export const UPDATES_SUB_CATEGORY_SLUGS = [
  "receipts",
  "shipping",
  "security",
  "notifications",
] as const;

export type UpdatesSubCategorySlug = (typeof UPDATES_SUB_CATEGORY_SLUGS)[number];

const TOP_LEVEL_TAB_SLUG_SET = new Set<string>(TOP_LEVEL_TAB_SLUGS);
const UPDATES_SUB_CATEGORY_SLUG_SET = new Set<string>(UPDATES_SUB_CATEGORY_SLUGS);

const CANONICAL_TOP_LEVEL_ORDER: Record<string, number> = {
  primary: 1,
  social: 2,
  promotions: 3,
  updates: 4,
  "needs-reply": 5,
  forums: 6,
};

const CANONICAL_SHORTCUT_BY_SLUG: Record<string, string> = {
  primary: "1",
  social: "2",
  promotions: "3",
  updates: "4",
  "needs-reply": "5",
  forums: "6",
};

const CANONICAL_SLUG_BY_SHORTCUT: Record<string, string> = {
  "1": "primary",
  "2": "social",
  "3": "promotions",
  "4": "updates",
  "5": "needs-reply",
  "6": "forums",
};

export function normalizeCategorySlug(ref: string | null | undefined): string {
  if (!ref) return "";
  const trimmed = ref.trim().toLowerCase();
  if (trimmed.startsWith("cat-")) return trimmed.slice(4);
  return trimmed;
}

export function isTopLevelTabRef(ref: string | null | undefined): boolean {
  return TOP_LEVEL_TAB_SLUG_SET.has(normalizeCategorySlug(ref));
}

export function isUpdatesCategory(
  refOrCategory: string | Pick<Category, "id" | "slug"> | null | undefined,
): boolean {
  if (!refOrCategory) return false;
  if (typeof refOrCategory === "string") {
    return normalizeCategorySlug(refOrCategory) === UPDATES_CATEGORY_SLUG;
  }
  return (
    normalizeCategorySlug(refOrCategory.slug) === UPDATES_CATEGORY_SLUG ||
    normalizeCategorySlug(refOrCategory.id) === UPDATES_CATEGORY_SLUG
  );
}

export function isForumsCategory(
  refOrCategory: string | Pick<Category, "id" | "slug"> | null | undefined,
): boolean {
  if (!refOrCategory) return false;
  if (typeof refOrCategory === "string") {
    return normalizeCategorySlug(refOrCategory) === FORUMS_CATEGORY_SLUG;
  }
  return (
    normalizeCategorySlug(refOrCategory.slug) === FORUMS_CATEGORY_SLUG ||
    normalizeCategorySlug(refOrCategory.id) === FORUMS_CATEGORY_SLUG
  );
}

export function isNeedsReplyCategory(
  refOrCategory: string | Pick<Category, "id" | "slug"> | null | undefined,
): boolean {
  if (!refOrCategory) return false;
  if (typeof refOrCategory === "string") {
    return normalizeCategorySlug(refOrCategory) === NEEDS_REPLY_CATEGORY_SLUG;
  }
  return (
    normalizeCategorySlug(refOrCategory.slug) === NEEDS_REPLY_CATEGORY_SLUG ||
    normalizeCategorySlug(refOrCategory.id) === NEEDS_REPLY_CATEGORY_SLUG
  );
}

export function isUpdatesSubCategory(
  refOrCategory:
    | string
    | Pick<Category, "id" | "slug" | "parent_slug" | "kind">
    | null
    | undefined,
): boolean {
  if (!refOrCategory) return false;
  if (typeof refOrCategory === "string") {
    return UPDATES_SUB_CATEGORY_SLUG_SET.has(normalizeCategorySlug(refOrCategory));
  }
  if (refOrCategory.kind === "sub_label") return true;
  if (normalizeCategorySlug(refOrCategory.parent_slug) === UPDATES_CATEGORY_SLUG) {
    return true;
  }
  return (
    UPDATES_SUB_CATEGORY_SLUG_SET.has(normalizeCategorySlug(refOrCategory.slug)) ||
    UPDATES_SUB_CATEGORY_SLUG_SET.has(normalizeCategorySlug(refOrCategory.id))
  );
}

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
  category: Pick<Category, "id" | "slug" | "is_hidden" | "kind">,
): boolean {
  if (category.is_hidden || category.kind === "legacy") return true;
  const id = normalizeCategorySlug(category.id);
  const slug = normalizeCategorySlug(category.slug);
  return (
    id === OTHER_CATEGORY_ID ||
    slug === OTHER_CATEGORY_ID ||
    id === "important" ||
    slug === "important" ||
    id === "newsletters" ||
    slug === "newsletters"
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

export function isSentThread(
  thread: Pick<Thread, "label_ids">,
): boolean {
  return Boolean(
    thread.label_ids?.some((id) => id.toUpperCase() === GMAIL_SENT_LABEL),
  );
}

const SENT_ONLY_ALLOWED_FLAGS = new Set([
  GMAIL_SENT_LABEL,
  "UNREAD",
  "STARRED",
  "IMPORTANT",
]);

/** Returning snoozed mail to the inbox must also clear its wake-up time. */
export function archiveToggleKind(
  thread: Pick<Thread, "is_archived" | "snoozed_until">,
): "archive" | "unarchive" | "unsnooze" {
  if (thread.snoozed_until) return "unsnooze";
  return thread.is_archived ? "unarchive" : "archive";
}

/** Mixed selections archive inbox mail and leave already filed mail alone. */
export function shouldMoveToInbox(targets: readonly Thread[]): boolean {
  return targets.length > 0 && targets.every((t) => archiveToggleKind(t) !== "archive");
}

/**
 * Returns true when a thread is ONLY in Sent (carries SENT, has no INBOX label,
 * and carries no other mailbox/category/user labels). Sent-only threads appear
 * in Sent (and Starred/All Mail), NOT in Archived.
 */
export function isSentOnlyThread(
  thread: Pick<Thread, "label_ids">,
): boolean {
  if (!isSentThread(thread)) return false;
  const labels = (thread.label_ids ?? []).map((id) => id.toUpperCase());
  if (labels.includes(GMAIL_INBOX_LABEL)) return false;
  return labels.every((id) => SENT_ONLY_ALLOWED_FLAGS.has(id));
}

/**
 * Formats the recipient line ("To …") for a thread row in the Sent view by
 * excluding self account email addresses from `thread.participants`.
 */
export function formatSentRecipientsLabel(
  thread: Pick<Thread, "participants">,
  accounts?: readonly Pick<Account, "id" | "email">[],
  selfEmails?: ReadonlySet<string> | readonly string[],
): string {
  const selfSet = new Set<string>();
  if (accounts) {
    for (const acct of accounts) {
      const email = acct.email?.trim().toLowerCase();
      if (email) selfSet.add(email);
    }
  }
  if (selfEmails) {
    for (const email of selfEmails) {
      const norm = email?.trim().toLowerCase();
      if (norm) selfSet.add(norm);
    }
  }
  const recipients: string[] = [];
  const seen = new Set<string>();
  for (const participant of thread.participants ?? []) {
    const email = participant?.email?.trim().toLowerCase() ?? "";
    if (email && selfSet.has(email)) continue;
    const display = participant?.name?.trim() || participant?.email?.trim() || "";
    if (!display) continue;
    const key = email || display.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    recipients.push(display);
  }
  if (recipients.length === 0) {
    return thread.participants?.length ? "To me" : "To (No recipients)";
  }
  if (recipients.length <= 2) {
    return `To ${recipients.join(", ")}`;
  }
  return `To ${recipients.slice(0, 2).join(", ")} +${recipients.length - 2}`;
}

export function isThreadNeedsReply(
  thread: Pick<Thread, "category_id" | "label_ids" | "needs_reply">,
): boolean {
  if (isSpamThread(thread)) return false;
  return (
    Boolean(thread.needs_reply) ||
    normalizeCategorySlug(thread.category_id) === NEEDS_REPLY_CATEGORY_SLUG
  );
}

export function isUpdatesThread(
  thread: Pick<Thread, "category_id" | "label_ids">,
): boolean {
  if (isSpamThread(thread)) return false;
  const slug = normalizeCategorySlug(thread.category_id);
  return slug === UPDATES_CATEGORY_SLUG || UPDATES_SUB_CATEGORY_SLUG_SET.has(slug);
}

export function resolveThreadSubCategorySlug(
  thread: Pick<Thread, "category_id" | "sub_category_id">,
): UpdatesSubCategorySlug | null {
  const fromSub = normalizeCategorySlug(thread.sub_category_id);
  if (UPDATES_SUB_CATEGORY_SLUG_SET.has(fromSub)) {
    return fromSub as UpdatesSubCategorySlug;
  }
  const fromLegacyCat = normalizeCategorySlug(thread.category_id);
  if (UPDATES_SUB_CATEGORY_SLUG_SET.has(fromLegacyCat)) {
    return fromLegacyCat as UpdatesSubCategorySlug;
  }
  return null;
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
  kind: "legacy",
  color: null,
  icon: null,
};

export const SPAM_CATEGORY: Category = {
  id: SPAM_CATEGORY_ID,
  slug: SPAM_CATEGORY_SLUG,
  name: "Spam",
  description: "Spam and junk mail quarantined out of your inbox",
  sort_order: 99,
  is_system: true,
  is_hidden: false,
  kind: "system",
  color: "#ef4444",
  icon: "shield",
};

export const DEFAULT_UPDATES_SUB_CATEGORIES: Category[] = [
  {
    id: "receipts",
    slug: "receipts",
    name: "Receipts",
    description: "Receipts, invoices, refunds, payments, statements, bills, and subscription changes",
    sort_order: 11,
    is_system: true,
    is_hidden: false,
    parent_slug: "updates",
    kind: "sub_label",
    color: "#10b981",
    icon: null,
  },
  {
    id: "shipping",
    slug: "shipping",
    name: "Shipping",
    description: "Package tracking, USPS Informed Delivery, carrier updates, and travel confirmations",
    sort_order: 12,
    is_system: true,
    is_hidden: false,
    parent_slug: "updates",
    kind: "sub_label",
    color: "#0ea5e9",
    icon: null,
  },
  {
    id: "security",
    slug: "security",
    name: "Security",
    description: "Sign-in alerts, verification codes, password changes, access grants, and fraud alerts",
    sort_order: 13,
    is_system: true,
    is_hidden: false,
    parent_slug: "updates",
    kind: "sub_label",
    color: "#f43f5e",
    icon: "lock",
  },
  {
    id: "notifications",
    slug: "notifications",
    name: "Notifications",
    description: "Automated alerts, trading executions, CI/service updates, and general status notices",
    sort_order: 14,
    is_system: true,
    is_hidden: false,
    parent_slug: "updates",
    kind: "sub_label",
    color: "#f59e0b",
    icon: null,
  },
];

export const DEFAULT_SPLIT_CATEGORIES: Category[] = [
  {
    id: "primary",
    slug: "primary",
    name: "Primary",
    description: "Person-to-person conversations and mail Gmail places in your Primary tab",
    sort_order: 1,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "tab",
    color: "#6366f1",
    icon: "inbox",
  },
  {
    id: "social",
    slug: "social",
    name: "Social",
    description: "Social networks, Reddit digests, LinkedIn messages, and community updates",
    sort_order: 2,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "tab",
    color: "#a855f7",
    icon: null,
  },
  {
    id: "promotions",
    slug: "promotions",
    name: "Promotions",
    description: "Deals, marketing campaigns, sales, and newsletters",
    sort_order: 3,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "tab",
    color: "#ec4899",
    icon: null,
  },
  {
    id: "updates",
    slug: "updates",
    name: "Updates",
    description: "Receipts, shipping updates, security alerts, and automated notifications",
    sort_order: 4,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "tab",
    color: "#f59e0b",
    icon: null,
  },
  {
    id: "needs-reply",
    slug: "needs-reply",
    name: "Needs Reply",
    description: "Cross-category view of threads where a person is waiting on your reply",
    sort_order: 5,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "view",
    color: "#f97316",
    icon: "reply",
  },
  {
    id: "forums",
    slug: "forums",
    name: "Forums",
    description: "Mailing lists, discussion groups, and forum threads (hidden when empty)",
    sort_order: 6,
    is_system: true,
    is_hidden: false,
    parent_slug: null,
    kind: "tab",
    color: "#14b8a6",
    icon: null,
  },
  ...DEFAULT_UPDATES_SUB_CATEGORIES,
];

export const SPLIT_CATEGORY_KEY_ORDER = [
  "primary",
  "social",
  "promotions",
  "updates",
  "needs-reply",
  "forums",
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
  planSweep?: (req: SweepPlanRequest) => Promise<SweepPlan>;
  commitSweepRun?: (req: CommitSweepRequest) => Promise<CommitSweepResult>;
  undoSweepRun?: (runId: string) => Promise<UndoSweepResult>;
  listSweepRuns?: (limit?: number) => Promise<SweepRun[]>;
}

export const defaultInboxApi: InboxApiAdapter = {
  enqueueOp: hearthApi.enqueueOp,
  undoOp: hearthApi.undoOp,
  getThread: hearthApi.getThread,
  upsertSenderRule: hearthApi.upsertSenderRule,
  deleteSenderRule: hearthApi.deleteSenderRule,
  revertMoveCategorySenderRule: hearthApi.revertMoveCategorySenderRule,
  planSweep: hearthApi.planSweep,
  commitSweepRun: hearthApi.commitSweepRun,
  undoSweepRun: hearthApi.undoSweepRun,
  listSweepRuns: hearthApi.listSweepRuns,
};

export interface SiblingThreadRestore {
  threadId: string;
  previousCategoryId: string | null | undefined;
  previousClassificationSource: string | null | undefined;
  previousSubCategoryId?: string | null | undefined;
  previousSubClassificationSource?: string | null | undefined;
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
  sweepRunId?: string | null;
}

export type InboxTheme = "dark" | "light";
export type AccountFolder =
  | "inbox"
  | "drafts"
  | "snoozed"
  | "sent"
  | "archived"
  | "starred"
  | "all_mail"
  | "spam";

export interface AccountFolderCounts {
  inbox: number;
  sent: number;
  archived: number;
  starred: number;
  all_mail: number;
  spam: number;
}

export interface InboxState {
  threads: Thread[];
  accountId: string;
  scopedAccountIds: ReadonlySet<string> | null;
  folder: AccountFolder;
  categoryId: string;
  subCategoryId: string | null;
  selectedThreadId: string | null;
  theme: InboxTheme;
  paletteOpen: boolean;
  undoStack: UndoEntry[];
  toast: UndoToastState | null;
  pendingTriage: Array<{ entry: UndoEntry; phase: "enqueue" | "undo" }>;
  landingPending: boolean;
}

function topLevelSortOrder(cat: Category): number {
  const slug = normalizeCategorySlug(cat.slug || cat.id);
  return CANONICAL_TOP_LEVEL_ORDER[slug] ?? (100 + cat.sort_order);
}

const resolvedCategoriesCache = new WeakMap<Category[], Category[]>();
const resolvedUpdatesSubCategoriesCache = new WeakMap<Category[], Category[]>();

/**
 * Resolves visible top-level inbox bar categories (`Primary`, `Social`, `Promotions`,
 * `Updates`, cross-category `Needs Reply`, plus `Forums`).
 * NEVER returns Updates sub-labels (`Receipts`, `Shipping`, `Security`, `Notifications`),
 * `Newsletters`, `Important`, `Other`, or `Spam`.
 */
export function resolveCategories(categories: Category[]): Category[] {
  const cached = resolvedCategoriesCache.get(categories);
  if (cached) return cached;
  const source = categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES;
  const resolved = source
    .filter(
      (c) =>
        !isHiddenCategory(c) &&
        !isSpamCategory(c) &&
        !isUpdatesSubCategory(c),
    )
    .sort((a, b) => topLevelSortOrder(a) - topLevelSortOrder(b));
  resolvedCategoriesCache.set(categories, resolved);
  return resolved;
}

/**
 * Resolves the exact 4 Updates sub-labels (`Receipts`, `Shipping`, `Security`, `Notifications`).
 */
export function resolveUpdatesSubCategories(categories: Category[]): Category[] {
  const cached = resolvedUpdatesSubCategoriesCache.get(categories);
  if (cached) return cached;
  const source = categories.length > 0 ? categories : DEFAULT_SPLIT_CATEGORIES;
  const fromSource = source.filter(
    (c) => !isHiddenCategory(c) && !isSpamCategory(c) && isUpdatesSubCategory(c),
  );
  const bySlug = new Map<string, Category>();
  for (const cat of fromSource) {
    bySlug.set(normalizeCategorySlug(cat.slug || cat.id), cat);
  }
  const resolved = UPDATES_SUB_CATEGORY_SLUGS.map((slug) => {
    const found = bySlug.get(slug);
    if (found) return found;
    return DEFAULT_UPDATES_SUB_CATEGORIES.find((c) => c.slug === slug)!;
  });
  resolvedUpdatesSubCategoriesCache.set(categories, resolved);
  return resolved;
}

export function matchesAccountScope(
  threadAccountId: string,
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): boolean {
  if (accountId && accountId !== ALL_ACCOUNT_ID) {
    return threadAccountId === accountId;
  }
  if (scopedAccountIds != null) {
    return scopedAccountIds.has(threadAccountId);
  }
  return true;
}

/**
 * Returns the accounts assigned to `space` in the canonical `accounts` order.
 */
export function getSpaceAccounts(
  space: Space,
  accounts: readonly Account[],
): Account[] {
  const listedIds = new Set(space.account_ids ?? []);
  return accounts.filter((acc) => {
    if (acc.space_id !== undefined) {
      return acc.space_id === space.id;
    }
    return listedIds.has(acc.id);
  });
}

/**
 * Resolves the active Space's account-ID filter set:
 * - Returns `null` when viewing All (or if the active Space does not exist).
 * - Returns a `Set<string>` (possibly empty!) when viewing a specific Space.
 */
export function resolveScopedAccountIds(
  activeSpaceId: string | null | undefined,
  spaces: readonly Space[],
  accounts: readonly Account[],
): ReadonlySet<string> | null {
  if (!activeSpaceId || activeSpaceId === ALL_SPACE_ID) {
    return null;
  }
  const space = spaces.find((s) => s.id === activeSpaceId);
  if (!space) return null;
  return new Set(getSpaceAccounts(space, accounts).map((a) => a.id));
}

/**
 * Cycles All -> Space 1 -> ... -> Space N -> All.
 * With 1 Space this is a pure toggle; with 0 Spaces it stays on All.
 */
export function getNextSpaceId(
  activeSpaceId: string | null | undefined,
  spaces: readonly Space[],
): string {
  if (spaces.length === 0) return ALL_SPACE_ID;
  const order = [ALL_SPACE_ID, ...spaces.map((s) => s.id)];
  const current = activeSpaceId && order.includes(activeSpaceId) ? activeSpaceId : ALL_SPACE_ID;
  const idx = order.indexOf(current);
  return order[(idx + 1) % order.length];
}

/**
 * Resolves the Space ID that owns `accountId`, or `ALL_SPACE_ID` if unassigned.
 */
export function resolveSpaceForAccount(
  accountId: string,
  spaces: readonly Space[],
  accounts: readonly Account[],
): string {
  const acct = accounts.find((a) => a.id === accountId);
  if (acct?.space_id && spaces.some((s) => s.id === acct.space_id)) {
    return acct.space_id;
  }
  const byList = spaces.find((s) => (s.account_ids ?? []).includes(accountId));
  return byList ? byList.id : ALL_SPACE_ID;
}

export function computeForumsInboxCount(
  threads: Thread[],
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): number {
  let count = 0;
  for (const thread of threads) {
    if (thread.is_archived || thread.is_trashed || isSpamThread(thread)) continue;
    if (!matchesAccountScope(thread.account_id, accountId, scopedAccountIds)) {
      continue;
    }
    if (normalizeCategorySlug(thread.category_id) === FORUMS_CATEGORY_SLUG) {
      count += 1;
    }
  }
  return count;
}

/**
 * Returns visible top-level categories with `Forums` hidden when empty (AC 2).
 */
export function resolveVisibleTopLevelCategories(
  categories: Category[],
  threads: Thread[],
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): Category[] {
  const topLevel = resolveCategories(categories);
  const hasForums = computeForumsInboxCount(threads, accountId, scopedAccountIds) > 0;
  if (hasForums) return topLevel;
  return topLevel.filter((c) => !isForumsCategory(c));
}

export function getCategoryShortcutDigit(
  category: Pick<Category, "id" | "slug">,
  index: number,
): string | null {
  const slug = normalizeCategorySlug(category.slug || category.id);
  if (slug in CANONICAL_SHORTCUT_BY_SLUG) {
    return CANONICAL_SHORTCUT_BY_SLUG[slug];
  }
  return index < 8 ? String(index + 1) : null;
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
  const normalized = normalizeCategorySlug(categoryId);
  if (!normalized || normalized === SPAM_CATEGORY_SLUG) return null;
  const bySlug = visible.find(
    (c) => normalizeCategorySlug(c.slug) === normalized || normalizeCategorySlug(c.id) === normalized,
  );
  if (bySlug) return bySlug;
  if (UPDATES_SUB_CATEGORY_SLUG_SET.has(normalized)) {
    return (
      DEFAULT_UPDATES_SUB_CATEGORIES.find((c) => c.slug === normalized) ?? null
    );
  }
  return null;
}

export function resolveThreadSubCategory(
  thread: Pick<Thread, "category_id" | "sub_category_id"> | null | undefined,
  categories: Category[],
): Category | null {
  if (!thread) return null;
  const subSlug = resolveThreadSubCategorySlug(thread);
  if (!subSlug) return null;
  const subs = resolveUpdatesSubCategories(categories);
  return subs.find((c) => normalizeCategorySlug(c.slug || c.id) === subSlug) ?? null;
}

function categoryMatchesThreadValue(
  threadCategoryId: string | null | undefined,
  cat: Pick<Category, "id" | "slug">,
): boolean {
  if (!threadCategoryId) return false;
  return (
    threadCategoryId === cat.id ||
    threadCategoryId === cat.slug ||
    threadCategoryId === `cat-${cat.slug}` ||
    normalizeCategorySlug(threadCategoryId) === normalizeCategorySlug(cat.slug)
  );
}

export function matchesCategory(
  thread: Thread,
  categoryId: string,
  categories: Category[],
  subCategoryId?: string | null,
): boolean {
  if (isSpamThread(thread)) {
    return categoryId === SPAM_CATEGORY_ID || categoryId === SPAM_CATEGORY_SLUG;
  }
  if (!categoryId || categoryId === ALL_CATEGORY_ID) return true;
  if (isNeedsReplyCategory(categoryId)) {
    return isThreadNeedsReply(thread);
  }
  if (isUpdatesSubCategory(categoryId)) {
    return (
      isUpdatesThread(thread) &&
      resolveThreadSubCategorySlug(thread) === normalizeCategorySlug(categoryId)
    );
  }
  if (isUpdatesCategory(categoryId)) {
    if (!isUpdatesThread(thread)) return false;
    if (!subCategoryId || subCategoryId === ALL_CATEGORY_ID) return true;
    return resolveThreadSubCategorySlug(thread) === normalizeCategorySlug(subCategoryId);
  }
  const visible = resolveCategories(categories);
  if (categoryId === OTHER_CATEGORY_ID) {
    if (isUpdatesThread(thread) || isThreadNeedsReply(thread)) return false;
    return !visible.some((c) => categoryMatchesThreadValue(thread.category_id, c));
  }
  if (thread.category_id === categoryId) {
    const hiddenMatch = categories.find(
      (c) => isHiddenCategory(c) && (c.id === categoryId || c.slug === categoryId),
    );
    if (!hiddenMatch) return true;
  }
  const cat = visible.find(
    (c) =>
      c.id === categoryId ||
      c.slug === categoryId ||
      `cat-${c.slug}` === categoryId ||
      normalizeCategorySlug(c.slug) === normalizeCategorySlug(categoryId),
  );
  if (!cat) return false;
  return categoryMatchesThreadValue(thread.category_id, cat);
}

function buildCategoryMatcher(
  categoryId: string,
  categories: Category[],
  subCategoryId?: string | null,
): (thread: Thread) => boolean {
  if (!categoryId || categoryId === ALL_CATEGORY_ID) {
    return (thread) => !isSpamThread(thread);
  }
  if (categoryId === SPAM_CATEGORY_ID || categoryId === SPAM_CATEGORY_SLUG) {
    return (thread) => isSpamThread(thread);
  }
  if (isNeedsReplyCategory(categoryId)) {
    return (thread) => !isSpamThread(thread) && isThreadNeedsReply(thread);
  }
  if (isUpdatesSubCategory(categoryId)) {
    const targetSubSlug = normalizeCategorySlug(categoryId);
    return (thread) =>
      !isSpamThread(thread) &&
      isUpdatesThread(thread) &&
      resolveThreadSubCategorySlug(thread) === targetSubSlug;
  }
  if (isUpdatesCategory(categoryId)) {
    if (!subCategoryId || subCategoryId === ALL_CATEGORY_ID) {
      return (thread) => !isSpamThread(thread) && isUpdatesThread(thread);
    }
    const targetSubSlug = normalizeCategorySlug(subCategoryId);
    return (thread) =>
      !isSpamThread(thread) &&
      isUpdatesThread(thread) &&
      resolveThreadSubCategorySlug(thread) === targetSubSlug;
  }

  const visible = resolveCategories(categories);
  if (categoryId === OTHER_CATEGORY_ID) {
    const visibleSlugSet = new Set<string>();
    const visibleIdSet = new Set<string>();
    for (const c of visible) {
      visibleIdSet.add(c.id);
      visibleIdSet.add(c.slug);
      visibleIdSet.add(`cat-${c.slug}`);
      visibleSlugSet.add(normalizeCategorySlug(c.slug));
    }
    return (thread) => {
      if (isSpamThread(thread)) return false;
      if (isUpdatesThread(thread) || isThreadNeedsReply(thread)) return false;
      const cid = thread.category_id;
      if (!cid) return true;
      return !visibleIdSet.has(cid) && !visibleSlugSet.has(normalizeCategorySlug(cid));
    };
  }

  const isHiddenTarget = categories.some(
    (c) => isHiddenCategory(c) && (c.id === categoryId || c.slug === categoryId),
  );
  const targetNorm = normalizeCategorySlug(categoryId);
  const cat = visible.find(
    (c) =>
      c.id === categoryId ||
      c.slug === categoryId ||
      `cat-${c.slug}` === categoryId ||
      normalizeCategorySlug(c.slug) === targetNorm,
  );
  if (!cat) {
    if (!isHiddenTarget) {
      return (thread) => !isSpamThread(thread) && thread.category_id === categoryId;
    }
    return () => false;
  }
  const catId = cat.id;
  const catSlug = cat.slug;
  const catPrefixed = `cat-${cat.slug}`;
  const catNorm = normalizeCategorySlug(cat.slug);
  return (thread) => {
    if (isSpamThread(thread)) return false;
    const cid = thread.category_id;
    if (!cid) return false;
    if (!isHiddenTarget && cid === categoryId) return true;
    return (
      cid === catId ||
      cid === catSlug ||
      cid === catPrefixed ||
      normalizeCategorySlug(cid) === catNorm
    );
  };
}

export function filterInboxThreads(
  threads: Thread[],
  options: {
    accountId: string;
    scopedAccountIds?: ReadonlySet<string> | null;
    categoryId: string;
    subCategoryId?: string | null;
    categories?: Category[];
    folder?: AccountFolder;
  },
): Thread[] {
  const cats = options.categories ?? DEFAULT_SPLIT_CATEGORIES;
  const folder = options.folder ?? "inbox";
  if (folder === "drafts") {
    return [];
  }
  const inboxCategoryMatcher =
    folder === "inbox"
      ? buildCategoryMatcher(options.categoryId, cats, options.subCategoryId)
      : null;
  const filtered: Thread[] = [];
  for (let i = 0; i < threads.length; i += 1) {
    const thread = threads[i];
    if (thread.is_trashed) continue;
    if (
      !matchesAccountScope(
        thread.account_id,
        options.accountId,
        options.scopedAccountIds,
      )
    ) {
      continue;
    }
    if (folder === "spam") {
      if (isSpamThread(thread)) filtered.push(thread);
      continue;
    }
    if (isSpamThread(thread)) {
      continue;
    }
    let keep = false;
    switch (folder) {
      case "snoozed":
        keep = Boolean(thread.snoozed_until);
        break;
      case "sent":
        keep = isSentThread(thread);
        break;
      case "archived":
        keep = thread.is_archived && !thread.snoozed_until && !isSentOnlyThread(thread);
        break;
      case "starred":
        keep = thread.is_starred;
        break;
      case "all_mail":
        keep = true;
        break;
      case "inbox":
      default:
        keep =
          !thread.is_archived &&
          !thread.snoozed_until &&
          inboxCategoryMatcher!(thread);
        break;
    }
    if (keep) filtered.push(thread);
  }
  if (folder === "snoozed") {
    return [...filtered].sort((a, b) => {
      const tsA = a.snoozed_until ? Date.parse(a.snoozed_until) : Number.POSITIVE_INFINITY;
      const tsB = b.snoozed_until ? Date.parse(b.snoozed_until) : Number.POSITIVE_INFINITY;
      if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
        return tsA - tsB;
      }
      return (a.snoozed_until ?? "").localeCompare(b.snoozed_until ?? "");
    });
  }
  if (folder === "sent") {
    return [...filtered].sort((a, b) => {
      const tsA = Date.parse(a.last_message_at);
      const tsB = Date.parse(b.last_message_at);
      if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) {
        return tsB - tsA;
      }
      return b.last_message_at.localeCompare(a.last_message_at);
    });
  }
  return filtered;
}

export function computeAccountFolderCounts(
  threads: Thread[],
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): AccountFolderCounts {
  let inbox = 0;
  let sent = 0;
  let archived = 0;
  let starred = 0;
  let all_mail = 0;
  let spam = 0;
  for (const thread of threads) {
    if (thread.is_trashed) continue;
    if (!matchesAccountScope(thread.account_id, accountId, scopedAccountIds)) {
      continue;
    }
    if (isSpamThread(thread)) {
      spam += 1;
      continue;
    }
    all_mail += 1;
    if (isSentThread(thread)) sent += 1;
    if (thread.snoozed_until) {
      // Snoozed threads live in their own Snoozed folder, not Inbox or Archived.
    } else if (thread.is_archived) {
      if (!isSentOnlyThread(thread)) archived += 1;
    } else {
      inbox += 1;
    }
    if (thread.is_starred) starred += 1;
  }
  return { inbox, sent, archived, starred, all_mail, spam };
}

export function computeCategoryCounts(
  threads: Thread[],
  categories: Category[],
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): Record<string, number> {
  const visible = resolveCategories(categories);
  const counts: Record<string, number> = { [ALL_CATEGORY_ID]: 0 };
  const byExact = new Map<string, string>();
  const byNormSlug = new Map<string, string>();
  let updatesCatId: string | null = null;
  let needsReplyCatId: string | null = null;
  for (const cat of visible) {
    counts[cat.id] = 0;
    if (isUpdatesCategory(cat) && !updatesCatId) updatesCatId = cat.id;
    if (isNeedsReplyCategory(cat)) {
      if (!needsReplyCatId) needsReplyCatId = cat.id;
      continue;
    }
    if (!byExact.has(cat.id)) byExact.set(cat.id, cat.id);
    if (!byExact.has(cat.slug)) byExact.set(cat.slug, cat.id);
    const prefixed = `cat-${cat.slug}`;
    if (!byExact.has(prefixed)) byExact.set(prefixed, cat.id);
    const norm = normalizeCategorySlug(cat.slug);
    if (norm && !byNormSlug.has(norm)) byNormSlug.set(norm, cat.id);
  }
  counts[OTHER_CATEGORY_ID] = 0;

  for (let i = 0; i < threads.length; i += 1) {
    const thread = threads[i];
    if (
      thread.is_archived ||
      thread.snoozed_until ||
      thread.is_trashed ||
      !thread.is_unread ||
      isSpamThread(thread)
    ) {
      continue;
    }
    if (!matchesAccountScope(thread.account_id, accountId, scopedAccountIds)) {
      continue;
    }
    counts[ALL_CATEGORY_ID] += 1;

    const needsReply = isThreadNeedsReply(thread);
    if (needsReplyCatId && needsReply) {
      counts[needsReplyCatId] = (counts[needsReplyCatId] ?? 0) + 1;
    }

    if (updatesCatId && isUpdatesThread(thread)) {
      counts[updatesCatId] = (counts[updatesCatId] ?? 0) + 1;
      continue;
    }

    const cid = thread.category_id;
    const matchedId = cid
      ? byExact.get(cid) ?? byNormSlug.get(normalizeCategorySlug(cid))
      : undefined;
    if (matchedId) {
      counts[matchedId] = (counts[matchedId] ?? 0) + 1;
    } else if (!needsReply) {
      counts[OTHER_CATEGORY_ID] = (counts[OTHER_CATEGORY_ID] ?? 0) + 1;
    }
  }

  return counts;
}

export function computeUpdatesSubCategoryCounts(
  threads: Thread[],
  categories: Category[],
  accountId: string,
  scopedAccountIds?: ReadonlySet<string> | null,
): { all: number; bySlug: Record<UpdatesSubCategorySlug, number>; byId: Record<string, number> } {
  const subCategories = resolveUpdatesSubCategories(categories);
  const bySlug: Record<UpdatesSubCategorySlug, number> = {
    receipts: 0,
    shipping: 0,
    security: 0,
    notifications: 0,
  };
  const byId: Record<string, number> = {};
  const subIdBySlug = new Map<string, string>();
  for (const sub of subCategories) {
    byId[sub.id] = 0;
    const norm = normalizeCategorySlug(sub.slug || sub.id);
    if (norm && !subIdBySlug.has(norm)) subIdBySlug.set(norm, sub.id);
  }

  let all = 0;
  for (let i = 0; i < threads.length; i += 1) {
    const thread = threads[i];
    if (
      thread.is_archived ||
      thread.snoozed_until ||
      thread.is_trashed ||
      isSpamThread(thread)
    ) {
      continue;
    }
    if (!matchesAccountScope(thread.account_id, accountId, scopedAccountIds)) {
      continue;
    }
    if (!isUpdatesThread(thread)) continue;
    all += 1;
    const slug = resolveThreadSubCategorySlug(thread);
    if (slug) {
      bySlug[slug] += 1;
      const subId = subIdBySlug.get(slug);
      if (subId) {
        byId[subId] = (byId[subId] ?? 0) + 1;
      }
    }
  }

  return { all, bySlug, byId };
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
    if (
      thread.is_archived ||
      thread.snoozed_until ||
      thread.is_trashed ||
      !thread.is_unread ||
      isSpamThread(thread)
    )
      continue;
    totalUnread += 1;
    byAccount[thread.account_id] = (byAccount[thread.account_id] ?? 0) + 1;
  }

  return { totalUnread, byAccount };
}

/**
 * Single counting function for Accounts and Spaces:
 * each Space's unread count is strictly the sum of its currently-connected accounts' counts,
 * and `totalUnread` equals the All total.
 */
export function computeSpaceUnreadCounts(
  threads: Thread[],
  accounts: Account[],
  spaces: readonly Space[],
): {
  totalUnread: number;
  byAccount: Record<string, number>;
  bySpace: Record<string, number>;
} {
  const { totalUnread, byAccount } = computeAccountUnreadCounts(threads, accounts);
  const bySpace: Record<string, number> = {};
  for (const space of spaces) {
    let sum = 0;
    for (const acc of getSpaceAccounts(space, accounts)) {
      sum += byAccount[acc.id] ?? 0;
    }
    bySpace[space.id] = sum;
  }
  return { totalUnread, byAccount, bySpace };
}

export function resolveCategoryByShortcutDigit(
  digit: string,
  categories: Category[],
): string | null {
  if (digit === "0") return ALL_CATEGORY_ID;
  if (digit === "9") return SPAM_CATEGORY_ID;
  const idx = Number.parseInt(digit, 10) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx > 7) return null;
  const resolved = resolveCategories(categories);
  const usesCanonical = resolved.some((c) => {
    const slug = normalizeCategorySlug(c.slug || c.id);
    return slug in CANONICAL_SHORTCUT_BY_SLUG;
  });
  if (usesCanonical) {
    const targetSlug = CANONICAL_SLUG_BY_SHORTCUT[digit];
    if (!targetSlug) return null;
    const match = resolved.find(
      (c) => normalizeCategorySlug(c.slug || c.id) === targetSlug,
    );
    return match?.id ?? null;
  }
  if (idx < resolved.length) {
    return resolved[idx].id;
  }
  return null;
}

export function resolveUpdatesSubCategoryByShortcutDigit(
  digit: string,
  categories: Category[],
): string | null {
  if (digit === "0") return ALL_CATEGORY_ID;
  const idx = Number.parseInt(digit, 10) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= UPDATES_SUB_CATEGORY_SLUGS.length) {
    return null;
  }
  const subs = resolveUpdatesSubCategories(categories);
  return subs[idx]?.id ?? null;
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
      if (!nextCat) return thread;
      if (isNeedsReplyCategory(nextCat)) {
        return {
          ...thread,
          needs_reply: true,
          needs_reply_source: "manual",
        };
      }
      if (isUpdatesSubCategory(nextCat)) {
        const alreadyInUpdates = isUpdatesThread(thread);
        const updatesCatId = alreadyInUpdates
          ? (normalizeCategorySlug(thread.category_id) === UPDATES_CATEGORY_SLUG
              ? thread.category_id
              : nextCat.startsWith("cat-")
                ? UPDATES_CATEGORY_ID
                : UPDATES_CATEGORY_SLUG)
          : nextCat.startsWith("cat-")
            ? UPDATES_CATEGORY_ID
            : UPDATES_CATEGORY_SLUG;
        return {
          ...thread,
          category_id: updatesCatId,
          classification_source: alreadyInUpdates
            ? thread.classification_source
            : "manual",
          sub_category_id: nextCat,
          sub_classification_source: "manual",
        };
      }
      return {
        ...thread,
        category_id: nextCat,
        classification_source: "manual",
      };
    }
    case "set_needs_reply": {
      const nextVal = Boolean(payload?.needs_reply);
      return {
        ...thread,
        needs_reply: nextVal,
        needs_reply_source: "manual",
      };
    }
    case "snooze": {
      const until =
        typeof payload?.snoozed_until === "string"
          ? payload.snoozed_until
          : thread.snoozed_until;
      return { ...thread, snoozed_until: until, is_archived: true };
    }
    case "unsnooze":
      return { ...thread, snoozed_until: null, is_archived: false };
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
    case "set_needs_reply":
      return categoryName || `Updated "${shortSubject}"`;
    case "snooze":
      return `Snoozed "${shortSubject}"`;
    case "unsnooze":
      return `Unsnoozed "${shortSubject}"`;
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
      type: "SET_SPACE_SCOPE";
      scopedAccountIds: ReadonlySet<string> | null;
      accountId?: string;
      categories?: Category[];
    }
  | {
      type: "SET_ACCOUNT_FOLDER";
      accountId: string;
      folder: AccountFolder;
      categories?: Category[];
    }
  | {
      type: "SET_CATEGORY";
      categoryId: string;
      subCategoryId?: string | null;
      categories?: Category[];
    }
  | {
      type: "SET_SUB_CATEGORY";
      subCategoryId: string | null;
      categories?: Category[];
    }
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
      accountTabSources?: Record<string, AccountTabSource>;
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
  | { type: "SHOW_TOAST"; toast: UndoToastState }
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

function pickNextSelectionAfterListChange(
  visibleBefore: Thread[],
  visibleAfter: Thread[],
  previousSelectedId: string | null,
): string | null {
  if (visibleAfter.length === 0) return null;
  if (!previousSelectedId) return visibleAfter[0].id;
  const afterIds = new Set(visibleAfter.map((t) => t.id));
  if (afterIds.has(previousSelectedId)) return previousSelectedId;
  const prevIdx = visibleBefore.findIndex((t) => t.id === previousSelectedId);
  if (prevIdx !== -1) {
    for (let i = prevIdx + 1; i < visibleBefore.length; i += 1) {
      if (afterIds.has(visibleBefore[i].id)) return visibleBefore[i].id;
    }
    for (let i = prevIdx - 1; i >= 0; i -= 1) {
      if (afterIds.has(visibleBefore[i].id)) return visibleBefore[i].id;
    }
  }
  return visibleAfter[0].id;
}

export function createInitialInboxState(options: {
  threads: Thread[];
  categories?: Category[];
  initialAccountId?: string;
  initialScopedAccountIds?: ReadonlySet<string> | null;
  initialFolder?: AccountFolder;
  initialCategoryId?: string;
  initialSubCategoryId?: string | null;
  initialTheme?: InboxTheme;
}): InboxState {
  const rawCategories = options.categories ?? [];
  const categories = resolveCategories(rawCategories);
  const accountId = options.initialAccountId ?? ALL_ACCOUNT_ID;
  const scopedAccountIds = options.initialScopedAccountIds ?? null;
  const folder: AccountFolder = options.initialFolder ?? "inbox";
  let categoryId =
    options.initialCategoryId ??
    pickLandingCategory(options.threads, accountId, categories, scopedAccountIds);
  let subCategoryId: string | null = options.initialSubCategoryId ?? null;
  if (isUpdatesSubCategory(categoryId)) {
    const updatesCat = categories.find((c) => isUpdatesCategory(c));
    subCategoryId = categoryId;
    categoryId = updatesCat?.id ?? UPDATES_CATEGORY_SLUG;
  }
  const visible = filterInboxThreads(options.threads, {
    accountId,
    scopedAccountIds,
    categoryId,
    subCategoryId,
    categories,
    folder,
  });

  return {
    threads: options.threads,
    accountId,
    scopedAccountIds,
    folder,
    categoryId,
    subCategoryId,
    selectedThreadId: visible[0]?.id ?? null,
    theme: options.initialTheme ?? "dark",
    paletteOpen: false,
    undoStack: [],
    toast: null,
    pendingTriage: [],
    landingPending: options.initialCategoryId == null && options.threads.length === 0,
  };
}

function pickLandingCategory(
  threads: Thread[],
  accountId: string,
  categories: Category[],
  scopedAccountIds?: ReadonlySet<string> | null,
): string {
  const visibleTop = resolveVisibleTopLevelCategories(
    categories,
    threads,
    accountId,
    scopedAccountIds,
  );
  const inbox = filterInboxThreads(threads, {
    accountId,
    scopedAccountIds,
    categoryId: ALL_CATEGORY_ID,
    categories: visibleTop,
  });
  if (inbox.some((thread) => thread.is_unread && matchesCategory(thread, OTHER_CATEGORY_ID, visibleTop))) return ALL_CATEGORY_ID;
  for (const category of visibleTop) {
    if (category.id !== OTHER_CATEGORY_ID && inbox.some((thread) => thread.is_unread && matchesCategory(thread, category.id, visibleTop))) return category.id;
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
    case "move_category":
      return [
        "category_id",
        "classification_source",
        "sub_category_id",
        "sub_classification_source",
        "needs_reply",
        "needs_reply_source",
      ];
    case "set_needs_reply":
      return ["needs_reply", "needs_reply_source"];
    case "snooze": case "unsnooze": return ["snoozed_until", "is_archived"];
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

function restoreSiblings(
  threads: Thread[],
  siblingRestores: SiblingThreadRestore[] | undefined,
): Thread[] {
  if (!siblingRestores || siblingRestores.length === 0) return threads;
  const restoreById = new Map(siblingRestores.map((r) => [r.threadId, r]));
  return threads.map((t) => {
    const restore = restoreById.get(t.id);
    if (!restore) return t;
    return {
      ...t,
      category_id: restore.previousCategoryId ?? null,
      classification_source: restore.previousClassificationSource ?? null,
      ...(restore.previousSubCategoryId !== undefined
        ? { sub_category_id: restore.previousSubCategoryId }
        : {}),
      ...(restore.previousSubClassificationSource !== undefined
        ? { sub_classification_source: restore.previousSubClassificationSource }
        : {}),
    };
  });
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
        ? pickLandingCategory(threads, state.accountId, cats, state.scopedAccountIds)
        : categoryStillExists ? state.categoryId : ALL_CATEGORY_ID;
      const subCategoryId = isUpdatesCategory(categoryId) ? state.subCategoryId : null;
      const visible = filterInboxThreads(threads, {
        accountId: state.accountId,
        scopedAccountIds: state.scopedAccountIds,
        categoryId,
        subCategoryId,
        categories: cats,
        folder: state.folder,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      // A classification update may move the open message out of its split.
      // Keep it in the reader until the user navigates, without adding a false list row.
      const moved = state.folder === "inbox" && !stillVisible && categoryId === state.categoryId &&
        threads.some((t) => t.id === state.selectedThreadId && !t.is_archived && !t.is_trashed && !isSpamThread(t) &&
          matchesAccountScope(t.account_id, state.accountId, state.scopedAccountIds) &&
          !matchesCategory(t, categoryId, cats, subCategoryId));
      const sameView =
        !state.landingPending &&
        categoryId === state.categoryId &&
        subCategoryId === state.subCategoryId;
      const nextSelectedId = stillVisible || moved
        ? state.selectedThreadId
        : sameView && state.selectedThreadId
          ? pickNextSelectionAfterListChange(
              filterInboxThreads(state.threads, {
                accountId: state.accountId,
                scopedAccountIds: state.scopedAccountIds,
                categoryId: state.categoryId,
                subCategoryId: state.subCategoryId,
                categories: cats,
                folder: state.folder,
              }),
              visible,
              state.selectedThreadId,
            )
          : (visible[0]?.id ?? null);
      return {
        ...state,
        threads,
        categoryId,
        subCategoryId,
        landingPending: state.landingPending && threads.length === 0,
        selectedThreadId: nextSelectedId,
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
        scopedAccountIds: state.scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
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
        scopedAccountIds: state.scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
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

    case "SET_SPACE_SCOPE": {
      const cats = resolveCategories(action.categories ?? []);
      const nextAccountId =
        action.accountId !== undefined
          ? action.accountId
          : state.accountId !== ALL_ACCOUNT_ID &&
              action.scopedAccountIds !== null &&
              !action.scopedAccountIds.has(state.accountId)
            ? ALL_ACCOUNT_ID
            : state.accountId;
      const visible = filterInboxThreads(state.threads, {
        accountId: nextAccountId,
        scopedAccountIds: action.scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
        categories: cats,
        folder: state.folder,
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        scopedAccountIds: action.scopedAccountIds,
        accountId: nextAccountId,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "SET_ACCOUNT_FOLDER": {
      const cats = resolveCategories(action.categories ?? []);
      const visible = filterInboxThreads(state.threads, {
        accountId: action.accountId,
        scopedAccountIds: state.scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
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
      let nextCategoryId = action.categoryId;
      let nextSubCategoryId: string | null =
        action.subCategoryId !== undefined
          ? action.subCategoryId === ALL_CATEGORY_ID
            ? null
            : action.subCategoryId
          : null;
      if (isUpdatesSubCategory(nextCategoryId)) {
        const updatesCat = cats.find((c) => isUpdatesCategory(c));
        nextSubCategoryId = nextCategoryId;
        nextCategoryId = updatesCat?.id ?? UPDATES_CATEGORY_SLUG;
      } else if (!isUpdatesCategory(nextCategoryId)) {
        nextSubCategoryId = null;
      }
      const visible = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        scopedAccountIds: state.scopedAccountIds,
        categoryId: nextCategoryId,
        subCategoryId: nextSubCategoryId,
        categories: cats,
        folder: "inbox",
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        folder: "inbox",
        categoryId: nextCategoryId,
        subCategoryId: nextSubCategoryId,
        selectedThreadId: stillVisible
          ? state.selectedThreadId
          : (visible[0]?.id ?? null),
      };
    }

    case "SET_SUB_CATEGORY": {
      const cats = resolveCategories(action.categories ?? []);
      const nextSub =
        action.subCategoryId && action.subCategoryId !== ALL_CATEGORY_ID
          ? action.subCategoryId
          : null;
      const updatesCat = cats.find((c) => isUpdatesCategory(c));
      const nextCategoryId = isUpdatesCategory(state.categoryId)
        ? state.categoryId
        : (updatesCat?.id ?? UPDATES_CATEGORY_SLUG);
      const visible = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        scopedAccountIds: state.scopedAccountIds,
        categoryId: nextCategoryId,
        subCategoryId: nextSub,
        categories: cats,
        folder: "inbox",
      });
      const stillVisible = visible.some((t) => t.id === state.selectedThreadId);
      return {
        ...state,
        landingPending: false,
        folder: "inbox",
        categoryId: nextCategoryId,
        subCategoryId: nextSub,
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

      // Guard against duplicate/stale rapid inputs targeting an already-transitioned thread.
      if (action.kind === "archive" && target.is_archived) return state;
      if (action.kind === "unarchive" && !target.is_archived) return state;
      if (action.kind === "trash" && target.is_trashed) return state;

      const rawCats = action.categories ?? [];
      const cats = resolveCategories(rawCats);
      const subCats = resolveUpdatesSubCategories(rawCats);
      const visibleBefore = filterInboxThreads(state.threads, {
        accountId: state.accountId,
        scopedAccountIds: state.scopedAccountIds,
        categoryId: state.categoryId,
        subCategoryId: state.subCategoryId,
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
      const moveIsSubLabel = Boolean(moveCategoryId && isUpdatesSubCategory(moveCategoryId));
      const moveIsTopLevelTab = Boolean(moveCategoryId && isTopLevelTabRef(moveCategoryId));
      const accountTabSource = action.accountTabSources?.[target.account_id] ?? "hearth";
      const isGmailLocalOnlyMove = moveIsTopLevelTab && accountTabSource === "gmail";
      const moveCategoryObj = moveCategoryId
        ? [...cats, ...subCats].find(
            (c) =>
              c.id === moveCategoryId ||
              c.slug === moveCategoryId ||
              `cat-${c.slug}` === moveCategoryId ||
              normalizeCategorySlug(c.slug) === normalizeCategorySlug(moveCategoryId),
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
        !isGmailLocalOnlyMove &&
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
            isSpamThread(t)
          ) {
            return t;
          }
          const siblingSender = extractPrimarySenderEmail(t, action.selfEmails);
          if (!siblingSender || siblingSender !== moveSenderKey) return t;

          if (moveIsSubLabel) {
            if (!isUpdatesThread(t) || t.sub_classification_source === "manual") {
              return t;
            }
            if (resolveThreadSubCategorySlug(t) === normalizeCategorySlug(moveCategoryId)) {
              return t;
            }
            restores.push({
              threadId: t.id,
              previousCategoryId: t.category_id,
              previousClassificationSource: t.classification_source,
              previousSubCategoryId: t.sub_category_id ?? null,
              previousSubClassificationSource: t.sub_classification_source ?? null,
            });
            return {
              ...t,
              sub_category_id: moveCategoryId,
              sub_classification_source: "sender_rule",
            };
          }

          if (t.classification_source === "manual") return t;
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
        (action.kind === "snooze" && state.folder !== "snoozed") ||
        (action.kind === "unsnooze" && state.folder === "snoozed") ||
        action.kind === "trash" ||
        (action.kind === "mark_spam" && state.folder !== "spam") ||
        (action.kind === "unmark_spam" && state.folder === "spam") ||
        (action.kind === "unstar" && state.folder === "starred") ||
        (action.kind === "set_needs_reply" &&
          state.folder === "inbox" &&
          isNeedsReplyCategory(state.categoryId) &&
          !updatedThread.needs_reply) ||
        (action.kind === "move_category" &&
          state.folder === "inbox" &&
          state.categoryId !== ALL_CATEGORY_ID &&
          !matchesCategory(updatedThread, state.categoryId, cats, state.subCategoryId));

      let nextSelected = state.selectedThreadId;
      if (hidesThread && state.selectedThreadId === action.threadId) {
        if (siblingRestores && siblingRestores.length > 0) {
          const visibleAfter = filterInboxThreads(nextThreads, {
            accountId: state.accountId,
            scopedAccountIds: state.scopedAccountIds,
            categoryId: state.categoryId,
            subCategoryId: state.subCategoryId,
            categories: cats,
            folder: state.folder,
          });
          nextSelected = pickNextSelectionAfterListChange(
            visibleBefore,
            visibleAfter,
            action.threadId,
          );
        } else {
          nextSelected = pickNextSelectionAfterRemoval(
            visibleBefore,
            action.threadId,
          );
        }
      }

      const needsReplyLabel =
        action.kind === "set_needs_reply"
          ? updatedThread.needs_reply
            ? "Flagged as Needs Reply"
            : "Removed from Needs Reply"
          : null;
      const baseLabel =
        action.kind === "set_needs_reply"
          ? needsReplyLabel!
          : isGmailLocalOnlyMove && moveCategoryObj
            ? `Moved to ${moveCategoryObj.name} · Local override only`
            : formatOpToastLabel(action.kind, target, moveCategoryObj?.name);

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
        label: baseLabel,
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
          : baseLabel;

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
        nextThreads = restoreSiblings(nextThreads, entry?.siblingRestores);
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
      nextThreads = restoreSiblings(nextThreads, entry.siblingRestores);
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
      nextThreads = restoreSiblings(nextThreads, entry.siblingRestores);
      const nextUndoStack = state.undoStack.filter((u) => u.localId !== entry.localId);

      let nextToast: UndoToastState = {
        localId: `undone-${entry.localId}`,
        message: `Undid: ${entry.label}`,
        canUndo: false,
      };

      const currentArchiveCount = state.toast?.archiveCount ?? 0;
      if (
        entry.kind === "archive" &&
        state.toast?.localId === entry.localId &&
        currentArchiveCount > 1
      ) {
        const remainingTop = nextUndoStack[0];
        if (
          remainingTop &&
          remainingTop.kind === "archive" &&
          remainingTop.accountId === entry.accountId
        ) {
          const nextCount = currentArchiveCount - 1;
          nextToast = {
            localId: remainingTop.localId,
            archiveCount: nextCount,
            message:
              nextCount > 1
                ? `Archived ${nextCount} conversations`
                : remainingTop.label,
            canUndo: true,
          };
        }
      }

      return {
        ...state,
        threads: nextThreads,
        selectedThreadId: entry.threadId,
        undoStack: nextUndoStack,
        pendingTriage: [
          ...state.pendingTriage.filter((p) => p.entry.localId !== entry.localId),
          { entry, phase: "undo" },
        ],
        toast: nextToast,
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

    case "SHOW_TOAST":
      return {
        ...state,
        toast: action.toast,
      };

    case "DISMISS_TOAST":
      return {
        ...state,
        toast: null,
      };
  }
}
