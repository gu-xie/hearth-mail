export {
  SplitInboxView,
  SplitInboxView as InboxWorkspace,
  SplitInboxView as InboxView,
  type SplitInboxViewProps,
  type SplitInboxViewProps as InboxWorkspaceProps,
  type SplitInboxViewProps as InboxViewProps,
} from "./SplitInboxView";

export {
  ACCOUNT_PALETTE,
  VirtualizedThreadList,
  buildAccountColorMap,
  getAccountColor,
  type VirtualizedThreadListProps,
} from "./VirtualizedThreadList";

export { CommandPalette, type CommandPaletteProps } from "./CommandPalette";
export { MoveCategoryPicker, type MoveCategoryPickerProps } from "./MoveCategoryPicker";
export { ShortcutsHud, type ShortcutsHudProps } from "./ShortcutsHud";
export {
  buildCommandPaletteItems,
  filterCommandPaletteItems,
  fuzzyMatchScore,
  type BuildPaletteItemsOptions,
  type CommandPaletteItem,
} from "./commandPaletteModel";

export { UndoToast, type UndoToastProps } from "./UndoToast";

export {
  isEditableEventTarget,
  isInteractiveSpaceTarget,
  resolveInboxShortcut,
  useInboxShortcuts,
  type InboxShortcutAction,
  type ResolveShortcutContext,
  type ShortcutEventLike,
  type UseInboxShortcutsOptions,
} from "./useInboxShortcuts";

export {
  ALL_ACCOUNT_ID,
  ALL_CATEGORY_BAR_SLUGS,
  ALL_CATEGORY_ID,
  DEFAULT_SPLIT_CATEGORIES,
  GMAIL_SPAM_LABEL,
  SPAM_CATEGORY,
  SPAM_CATEGORY_ID,
  SPAM_CATEGORY_SLUG,
  SPLIT_CATEGORY_KEY_ORDER,
  applyOptimisticOpToThread,
  computeAccountUnreadCounts,
  computeCategoryCounts,
  createInitialInboxState,
  defaultInboxApi,
  deriveSubjectPattern,
  extractPrimarySenderEmail,
  extractSenderDomain,
  filterInboxThreads,
  formatMoveRuleToastMessage,
  formatOpToastLabel,
  inboxReducer,
  isHiddenCategory,
  isMixedTypeSender,
  isSpamCategory,
  isSpamThread,
  isUnclassifiedInboxThread,
  matchesCategory,
  resolveAccountByShortcutDigit,
  resolveCategories,
  resolveCategoryByShortcutDigit,
  resolveThreadCategory,
  type AccountFolder,
  type InboxAction,
  type InboxApiAdapter,
  type InboxState,
  type InboxTheme,
  type MoveRuleToastMeta,
  type SiblingThreadRestore,
  type UndoEntry,
  type UndoToastState,
} from "./inboxState";

export {
  DEFAULT_SENDER_BUNDLE_PREFS,
  MAX_VISIBLE_BUNDLE_TICKERS,
  buildNotificationListRows,
  canonicalBundleSenderKey,
  extractTickersFromText,
  extractTickersFromThread,
  formatBundleSummary,
  localCalendarDayKey,
  matchSenderBundlePref,
  utcCalendarDayKey,
  type BuildNotificationRowsOptions,
  type NotificationBundle,
  type ThreadListItem,
} from "./notificationBundles";

export {
  classifySyncError,
  computeRemainingRetrySecs,
  computeRetryAtMs,
  formatAccountSyncStatus,
  formatFailedOpsSummary,
  formatOpKindLabel,
  formatRetryingOpsSummary,
  isSyncErrorKind,
  normalizeSyncIssue,
  type AccountSyncIssue,
  type ClassifiedSyncError,
  type SyncFailureValue,
} from "./syncErrorUtils";

export {
  COMPACT_ROW_HEIGHT,
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  computeScrollTopForIndex,
  computeVirtualWindow,
  type ScrollIntoViewInput,
  type VirtualWindowInput,
  type VirtualWindowResult,
} from "./virtualization";
