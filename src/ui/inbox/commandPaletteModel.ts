import type { Account, Category, PaneLayoutMode, Space, Thread } from "../../contracts";
import {
  DEFAULT_TWO_PANE_EMAIL_ZOOM,
  MAX_TWO_PANE_EMAIL_ZOOM,
  MIN_TWO_PANE_EMAIL_ZOOM,
  TWO_PANE_EMAIL_ZOOM_STEP,
  clampTwoPaneEmailZoom,
} from "../settings/configUtils";
import type { SettingsTabId } from "../settings/SettingsPanel";
import {
  formatAccountShortcut,
  formatShortcut,
  formatUpdatesSubShortcut,
  isWindows,
  whatLeftMyDeviceTitle,
} from "../shared/platform";
import {
  ALL_ACCOUNT_ID,
  ALL_CATEGORY_ID,
  ALL_SPACE_ID,
  getCategoryShortcutDigit,
  shouldMoveToInbox,
  isSpamThread,
  isThreadNeedsReply,
  resolveCategories,
  resolveUpdatesSubCategories,
} from "./inboxState";

export interface CommandPaletteItem {
  id: string;
  label: string;
  group: "Triage" | "Navigation" | "Spaces" | "Accounts" | "App";
  hint?: string;
  keywords?: string;
  disabled?: boolean;
  run: () => void;
}

/**
 * Computes a fuzzy match score (>= 0) or null if `query` is not a fuzzy match
 * of `candidate`. Higher score = better match.
 */
export function fuzzyMatchScore(query: string, candidate: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;

  const text = candidate.toLowerCase();
  const exactIdx = text.indexOf(q);
  if (exactIdx !== -1) {
    // Prefix or exact substring match gets top priority
    return 1000 - exactIdx * 4 - (text.length - q.length) * 0.1;
  }

  let qi = 0;
  let score = 0;
  let consecutive = 0;
  let lastMatchIdx = -2;

  for (let ti = 0; ti < text.length && qi < q.length; ti++) {
    if (text[ti] === q[qi]) {
      if (ti === lastMatchIdx + 1) {
        consecutive += 1;
        score += 12 + consecutive * 6;
      } else {
        consecutive = 0;
        score += 4;
      }
      // Bonus for start of word
      if (ti === 0 || /[\s:/_-]/.test(text[ti - 1])) {
        score += 14;
      }
      lastMatchIdx = ti;
      qi += 1;
    }
  }

  if (qi < q.length) return null;
  return score - text.length * 0.05;
}

export function filterCommandPaletteItems(
  items: CommandPaletteItem[],
  query: string,
): CommandPaletteItem[] {
  const trimmed = query.trim();
  if (!trimmed) return items;

  const scored: Array<{ item: CommandPaletteItem; score: number }> = [];
  for (const item of items) {
    const searchable = `${item.label} ${item.hint ?? ""} ${item.keywords ?? ""} ${item.group}`;
    const score = fuzzyMatchScore(trimmed, searchable);
    if (score !== null) {
      scored.push({ item, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.map((entry) => entry.item);
}

export interface BuildPaletteItemsOptions {
  selectedThread: Thread | null;
  bulkThreads?: readonly Thread[];
  categories: Category[];
  accounts: Account[];
  spaces?: readonly Space[];
  canUndo: boolean;
  onArchive: (thread: Thread) => void;
  onTrash?: (thread: Thread) => void;
  onMarkSpam?: (thread: Thread) => void;
  onUnmarkSpam?: (thread: Thread) => void;
  onToggleNeedsReply?: (thread: Thread) => void;
  onOpenInbox?: () => void;
  onOpenDrafts?: () => void;
  onOpenSent?: () => void;
  onOpenArchived?: () => void;
  onOpenStarred?: () => void;
  onOpenAllMail?: () => void;
  onOpenSpamFolder?: () => void;
  onOpenMovePicker?: () => void;
  onOpenSnoozePicker?: () => void;
  onOpenSweep?: () => void;
  onOpenSweepHistory?: () => void;
  onUnsnooze?: (thread: Thread) => void;
  onOpenSnoozed?: () => void;
  onReply: (thread: Thread) => void;
  onReplyAll?: (thread: Thread) => void;
  onForward?: (thread: Thread) => void;
  onCompose: () => void;
  onToggleStar: (thread: Thread) => void;
  onToggleUnread: (thread: Thread) => void;
  onSelectAll?: () => void;
  onUndo: () => void;
  onOpenSearch?: () => void;
  onSwitchCategory: (categoryId: string) => void;
  onSwitchUpdatesSubCategory?: (subCategoryId: string) => void;
  updatesSubCategories?: Category[];
  onPrevCategory?: () => void;
  onNextCategory?: () => void;
  onSwitchAccount: (accountId: string) => void;
  onSwitchSpace?: (spaceId: string) => void;
  onCycleSpace?: () => void;
  onOpenSettings: () => void;
  onOpenSettingsTab?: (tab: SettingsTabId) => void;
  onToggleTheme: () => void;
  onToggleOriginalColors?: () => void;
  canToggleOriginalColors?: boolean;
  showingOriginalColors?: boolean;
  verificationCode?: string | null;
  onCopyVerificationCode?: (thread: Thread, code: string) => void;
  onSummarizeThread?: () => void;
  onToggleShortcutsHud?: () => void;
  onSyncNow?: () => void;
  onResetZoom?: () => void;
  paneLayout?: PaneLayoutMode;
  onChangePaneLayout?: (mode: PaneLayoutMode) => void;
  twoPaneEmailZoom?: number;
  onChangeTwoPaneEmailZoom?: (zoom: number) => void;
}

export function buildCommandPaletteItems(
  opts: BuildPaletteItemsOptions,
): CommandPaletteItem[] {
  const { selectedThread } = opts;
  const targets = opts.bulkThreads?.length ? opts.bulkThreads : selectedThread ? [selectedThread] : [];
  const target = targets[0];
  const moveToInbox = shouldMoveToInbox(targets);
  const allSpam = targets.every(isSpamThread);
  const targetLabel = targets.length > 1 ? `${targets.length} Selected Threads` : "Selected Thread";
  const resolvedCategories = resolveCategories(opts.categories);
  const updatesSubCategories =
    opts.updatesSubCategories ?? resolveUpdatesSubCategories(opts.categories);

  const items: CommandPaletteItem[] = [
    ...(selectedThread && opts.verificationCode && opts.onCopyVerificationCode
      ? [
          {
            id: "copy-verification-code",
            label: `Copy Verification Code (${opts.verificationCode})`,
            group: "Triage" as const,
            keywords:
              "otp 2fa auth authentication security passcode login sign in verification code copy",
            run: () => {
              opts.onCopyVerificationCode?.(selectedThread, opts.verificationCode!);
            },
          },
        ]
      : []),
    {
      id: "compose",
      label: "Compose New Email",
      group: "Triage",
      hint: "C",
      keywords: "new message write draft",
      run: opts.onCompose,
    },
    {
      id: "reply",
      label: "Reply to Selected Thread",
      group: "Triage",
      hint: "R",
      keywords: "ai draft respond",
      disabled: !selectedThread,
      run: () => {
        if (selectedThread) opts.onReply(selectedThread);
      },
    },
    {
      id: "reply-all",
      label: "Reply All to Selected Thread",
      group: "Triage",
      hint: "A",
      keywords: "respond everyone cc all",
      disabled: !selectedThread,
      run: () => {
        if (selectedThread) opts.onReplyAll?.(selectedThread);
      },
    },
    {
      id: "forward",
      label: "Forward Selected Thread",
      group: "Triage",
      hint: "F",
      keywords: "forward share send",
      disabled: !selectedThread,
      run: () => {
        if (selectedThread) opts.onForward?.(selectedThread);
      },
    },
    {
      id: "archive",
      label: moveToInbox ? `Move ${targetLabel} to Inbox` : `Archive ${targetLabel}`,
      group: "Triage",
      hint: "E",
      keywords: moveToInbox ? "unarchive unsnooze restore" : "done triage remove",
      disabled: !target,
      run: () => {
        if (target) opts.onArchive(target);
      },
    },
    ...(opts.onOpenSweep
      ? [
          {
            id: "sweep-inbox",
            label: "Sweep Inbox…",
            group: "Triage" as const,
            hint: formatShortcut({ shift: true, key: "E" }),
            keywords: "clean clear bulk archive inbox zero tidy sweep",
            disabled: false,
            run: () => opts.onOpenSweep?.(),
          },
        ]
      : []),
    ...(opts.onOpenSweepHistory
      ? [
          {
            id: "sweep-history",
            label: "Sweep History…",
            group: "Triage" as const,
            keywords: "sweep undo log history archive batch",
            disabled: false,
            run: () => opts.onOpenSweepHistory?.(),
          },
        ]
      : []),
    {
      id: "trash",
      label: `Trash ${targetLabel}`,
      group: "Triage",
      hint: "Delete",
      keywords: "delete remove bin trash backspace d #",
      disabled: !target,
      run: () => {
        if (target) opts.onTrash?.(target);
      },
    },
    ...(target && allSpam && opts.onUnmarkSpam
      ? [
          {
            id: "unmark-spam",
            label: "Not Spam (Move to Inbox)",
            group: "Triage" as const,
            keywords: "not spam ham restore inbox unspam",
            run: () => opts.onUnmarkSpam?.(target),
          },
        ]
      : target && !allSpam && opts.onMarkSpam
        ? [
            {
              id: "mark-spam",
              label: "Report Spam",
              group: "Triage" as const,
              keywords: "spam junk phishing report block",
              run: () => opts.onMarkSpam?.(target),
            },
          ]
        : []),
    {
      id: "move-category",
      label: "Move to Category…",
      group: "Triage",
      hint: "V",
      keywords: "move categorize folder label split tab sub-label",
      disabled: !target,
      run: () => opts.onOpenMovePicker?.(),
    },
    ...(opts.onOpenSnoozePicker
      ? [
          {
            id: "snooze-thread",
            label: targets.length > 1 ? `Snooze ${targetLabel}…`
              : target?.snoozed_until ? "Change Snooze…" : "Snooze Thread…",
            group: "Triage" as const,
            hint: "B",
            keywords: "snooze later remind defer sleep",
            disabled: !target,
            run: () => opts.onOpenSnoozePicker?.(),
          },
        ]
      : []),
    ...(!opts.bulkThreads?.length && selectedThread?.snoozed_until && opts.onUnsnooze
      ? [
          {
            id: "unsnooze-thread",
            label: "Unsnooze Thread (Return to Inbox)",
            group: "Triage" as const,
            keywords: "unsnooze wake inbox",
            run: () => opts.onUnsnooze?.(selectedThread),
          },
        ]
      : []),
    ...(target && !allSpam && opts.onToggleNeedsReply
      ? [
          {
            id: "toggle-needs-reply",
            label: targets.every(isThreadNeedsReply)
              ? "Remove Needs Reply Flag"
              : "Flag as Needs Reply",
            group: "Triage" as const,
            keywords: "needs reply flag waiting follow up",
            run: () => opts.onToggleNeedsReply?.(target),
          },
        ]
      : []),
    ...(opts.onSummarizeThread
      ? [
          {
            id: "summarize-thread",
            label: "Summarize Selected Thread (TL;DR & Action Items)",
            group: "Triage" as const,
            keywords: "ai summary tldr recap action items quick reply",
            disabled: !selectedThread,
            run: () => opts.onSummarizeThread?.(),
          },
        ]
      : []),
    {
      id: "star",
      label: targets.every((t) => t.is_starred) ? `Unstar ${targetLabel}` : `Star ${targetLabel}`,
      group: "Triage",
      hint: "S",
      keywords: "favorite flag",
      disabled: !target,
      run: () => {
        if (target) opts.onToggleStar(target);
      },
    },
    {
      id: "unread",
      label: targets.some((t) => t.is_unread) ? `Mark ${targetLabel} Read` : `Mark ${targetLabel} Unread`,
      group: "Triage",
      hint: "U",
      keywords: "read unread status",
      disabled: !target,
      run: () => {
        if (target) opts.onToggleUnread(target);
      },
    },
    {
      id: "select-all",
      label: "Select all in view",
      group: "Triage",
      hint: formatShortcut({ mod: true, key: "A" }),
      keywords: "select all threads bulk multi selection view",
      disabled: !selectedThread || !opts.onSelectAll,
      run: () => opts.onSelectAll?.(),
    },
    {
      id: "undo",
      label: "Undo Last Action",
      group: "Triage",
      hint: "Z",
      keywords: "revert restore archive trash",
      disabled: !opts.canUndo,
      run: opts.onUndo,
    },
    {
      id: "search-mail",
      label: "Search Local Mail",
      group: "Navigation",
      hint: "/",
      keywords: "search find filter query mail",
      run: () => opts.onOpenSearch?.(),
    },
    {
      id: "prev-category",
      label: "Previous Category",
      group: "Navigation",
      hint: "←",
      keywords: "previous left arrow category label split",
      run: () => opts.onPrevCategory?.(),
    },
    {
      id: "next-category",
      label: "Next Category",
      group: "Navigation",
      hint: "→",
      keywords: "next right arrow category label split",
      run: () => opts.onNextCategory?.(),
    },
    ...resolvedCategories.map((cat, idx) => {
      const hint = getCategoryShortcutDigit(cat, idx) ?? undefined;
      return {
        id: `cat-${cat.id}`,
        label: `Switch Category: ${cat.name}`,
        group: "Navigation" as const,
        hint,
        keywords: `split inbox tab ${cat.slug}`,
        run: () => opts.onSwitchCategory(cat.id),
      };
    }),
    ...(opts.onSwitchUpdatesSubCategory
      ? updatesSubCategories.map((sub, idx) => ({
          id: `subcat-${sub.id}`,
          label: `Updates › ${sub.name}`,
          group: "Navigation" as const,
          hint: formatUpdatesSubShortcut(idx + 1),
          keywords: `updates sub-label ${sub.slug} ${sub.name}`,
          run: () => opts.onSwitchUpdatesSubCategory?.(sub.id),
        }))
      : []),
    {
      id: "folder-inbox",
      label: "Go to Inbox",
      group: "Navigation",
      hint: "G I",
      keywords: "inbox all mailbox folder unified",
      run: () => {
        if (opts.onOpenInbox) opts.onOpenInbox();
        else opts.onSwitchCategory(ALL_CATEGORY_ID);
      },
    },
    ...(opts.onOpenDrafts
      ? [
          {
            id: "folder-drafts",
            label: "Go to Drafts",
            group: "Navigation" as const,
            hint: "G D",
            keywords: "drafts unsent local pending ai replies mailbox folder",
            run: opts.onOpenDrafts,
          },
        ]
      : []),
    ...(opts.onOpenSnoozed
      ? [
          {
            id: "folder-snoozed",
            label: "Go to Snoozed",
            group: "Navigation" as const,
            hint: "G B",
            keywords: "snoozed later deferred reminders mailbox folder",
            run: opts.onOpenSnoozed,
          },
        ]
      : []),
    ...(opts.onOpenSent
      ? [
          {
            id: "folder-sent",
            label: "Go to Sent",
            group: "Navigation" as const,
            keywords: "sent outbox outgoing mailbox folder",
            run: opts.onOpenSent,
          },
        ]
      : []),
    ...(opts.onOpenArchived
      ? [
          {
            id: "folder-archived",
            label: "Go to Archived",
            group: "Navigation" as const,
            hint: "G A",
            keywords: "archive archived done mailbox folder",
            run: opts.onOpenArchived,
          },
        ]
      : []),
    ...(opts.onOpenStarred
      ? [
          {
            id: "folder-starred",
            label: "Go to Starred",
            group: "Navigation" as const,
            hint: "G S",
            keywords: "star starred favorites mailbox folder",
            run: opts.onOpenStarred,
          },
        ]
      : []),
    ...(opts.onOpenAllMail
      ? [
          {
            id: "folder-all-mail",
            label: "Go to All Mail",
            group: "Navigation" as const,
            keywords: "all mail mailbox folder everything",
            run: opts.onOpenAllMail,
          },
        ]
      : []),
    {
      id: "cat-all",
      label: "Switch Category: All Split Categories",
      group: "Navigation",
      hint: "`",
      keywords: "all inbox unified",
      run: () => opts.onSwitchCategory(ALL_CATEGORY_ID),
    },
    ...(opts.onOpenSpamFolder
      ? [
          {
            id: "folder-spam",
            label: "Switch Folder: Spam",
            group: "Navigation" as const,
            hint: "9",
            keywords: "spam junk quarantine folder mailbox",
            run: opts.onOpenSpamFolder,
          },
        ]
      : []),
    ...(opts.spaces && opts.spaces.length > 0 && opts.onSwitchSpace
      ? [
          ...(opts.onCycleSpace
            ? [
                {
                  id: "space-cycle",
                  label: "Cycle Space",
                  group: "Spaces" as const,
                  hint: formatShortcut({ ctrl: true, key: "Tab" }),
                  keywords: "switch space next toggle group",
                  run: () => opts.onCycleSpace?.(),
                },
              ]
            : []),
          {
            id: "space-all",
            label: "Switch Space: All",
            group: "Spaces" as const,
            keywords: "space all accounts unified",
            run: () => opts.onSwitchSpace?.(ALL_SPACE_ID),
          },
          ...opts.spaces.map((space) => ({
            id: `space-${space.id}`,
            label: `Switch Space: ${space.name}`,
            group: "Spaces" as const,
            keywords: `space group ${space.name} ${space.color_preset}`,
            run: () => opts.onSwitchSpace?.(space.id),
          })),
        ]
      : []),
    {
      id: "acct-all",
      label: "Switch Account: All Accounts (Unified)",
      group: "Accounts",
      hint: formatAccountShortcut("`"),
      keywords: "unified accounts all",
      run: () => opts.onSwitchAccount(ALL_ACCOUNT_ID),
    },
    ...opts.accounts.map((acct, idx) => ({
      id: `acct-${acct.id}`,
      label: `Switch Account: ${acct.display_name ?? acct.email}`,
      group: "Accounts" as const,
      hint: idx < 9 ? formatAccountShortcut(idx + 1) : undefined,
      keywords: `${acct.email} ${acct.provider}`,
      run: () => opts.onSwitchAccount(acct.id),
    })),
    {
      id: "sync-now",
      label: `Sync now (${formatShortcut({ mod: true, key: "R" })})`,
      group: "App",
      hint: formatShortcut({ mod: true, key: "R" }),
      keywords: "refresh sync fetch mail f5",
      run: () => opts.onSyncNow?.(),
    },
    ...(opts.onChangePaneLayout
      ? [
          {
            id: "layout-toggle-pane-mode",
            label:
              opts.paneLayout === "two_pane"
                ? "Switch to 3-Panel Split Layout"
                : "Switch to 2-Panel Focus Layout",
            group: "App" as const,
            hint: opts.paneLayout === "two_pane" ? "3-Panel" : "2-Panel",
            keywords:
              "layout panes panels 2 panel 3 panel split view focus wide reader",
            run: () =>
              opts.onChangePaneLayout?.(
                opts.paneLayout === "two_pane" ? "three_pane" : "two_pane",
              ),
          },
        ]
      : []),
    ...(opts.paneLayout === "two_pane" && opts.onChangeTwoPaneEmailZoom
      ? [
          {
            id: "email-zoom-in",
            label: "Zoom In Email (2-Panel Reader)",
            group: "App" as const,
            hint: `${clampTwoPaneEmailZoom((opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) + TWO_PANE_EMAIL_ZOOM_STEP)}%`,
            keywords: "email zoom larger text scale 2 panel reader focus",
            disabled:
              (opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) >=
              MAX_TWO_PANE_EMAIL_ZOOM,
            run: () =>
              opts.onChangeTwoPaneEmailZoom?.(
                clampTwoPaneEmailZoom(
                  (opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) +
                    TWO_PANE_EMAIL_ZOOM_STEP,
                ),
              ),
          },
          {
            id: "email-zoom-out",
            label: "Zoom Out Email (2-Panel Reader)",
            group: "App" as const,
            hint: `${clampTwoPaneEmailZoom((opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) - TWO_PANE_EMAIL_ZOOM_STEP)}%`,
            keywords: "email zoom smaller text scale 2 panel reader focus",
            disabled:
              (opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) <=
              MIN_TWO_PANE_EMAIL_ZOOM,
            run: () =>
              opts.onChangeTwoPaneEmailZoom?.(
                clampTwoPaneEmailZoom(
                  (opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) -
                    TWO_PANE_EMAIL_ZOOM_STEP,
                ),
              ),
          },
          {
            id: "email-zoom-reset",
            label: `Reset Email Zoom (${DEFAULT_TWO_PANE_EMAIL_ZOOM}%)`,
            group: "App" as const,
            hint: `${DEFAULT_TWO_PANE_EMAIL_ZOOM}%`,
            keywords: "email zoom reset default 2 panel reader",
            disabled:
              (opts.twoPaneEmailZoom ?? DEFAULT_TWO_PANE_EMAIL_ZOOM) ===
              DEFAULT_TWO_PANE_EMAIL_ZOOM,
            run: () =>
              opts.onChangeTwoPaneEmailZoom?.(DEFAULT_TWO_PANE_EMAIL_ZOOM),
          },
        ]
      : []),
    ...(opts.onResetZoom
      ? [
          {
            id: "zoom-reset",
            label: "Actual Size (Reset Zoom)",
            group: "App" as const,
            hint: isWindows() ? "Ctrl+Numpad0" : "⌘0",
            keywords: "actual size reset zoom 100% default scale",
            run: opts.onResetZoom,
          },
        ]
      : []),
    {
      id: "open-settings",
      label: "Open Settings (AI, Privacy & Network Log)",
      group: "App",
      hint: formatShortcut({ mod: true, key: "," }),
      keywords: "preferences config privacy what left my mac what left my pc",
      run: opts.onOpenSettings,
    },
    ...(opts.onOpenSettingsTab
      ? [
          {
            id: "settings-accounts",
            label: "Settings: Accounts & Connections",
            group: "App" as const,
            keywords:
              "accounts connections gmail imap oauth aliases default mail app diagnostics",
            run: () => opts.onOpenSettingsTab?.("accounts"),
          },
          {
            id: "settings-spaces",
            label: "Settings: Spaces",
            group: "App" as const,
            keywords: "spaces account groupings workspaces color dot",
            run: () => opts.onOpenSettingsTab?.("spaces"),
          },
          {
            id: "settings-contacts",
            label: "Settings: Contacts",
            group: "App" as const,
            keywords: "contacts autocomplete forgotten addresses google people",
            run: () => opts.onOpenSettingsTab?.("contacts"),
          },
          {
            id: "settings-sending",
            label: "Settings: Sending & Signatures",
            group: "App" as const,
            keywords: "sending delay undo send background helper signature",
            run: () => opts.onOpenSettingsTab?.("sending"),
          },
          {
            id: "settings-ai-classifier",
            label: "Settings: AI Sorter & Test Area",
            group: "App" as const,
            keywords:
              "ai classifier sorting categories rules fallback test area compare",
            run: () => opts.onOpenSettingsTab?.("classification"),
          },
          {
            id: "settings-ai-drafting",
            label: "Settings: AI Drafting",
            group: "App" as const,
            keywords: "ai drafting general intelligence ghost replies summary rewrite fallback",
            run: () => opts.onOpenSettingsTab?.("drafting"),
          },
          {
            id: "settings-notifications",
            label: "Settings: Notifications & Quiet Hours",
            group: "App" as const,
            keywords: "notifications quiet hours alerts desktop push",
            run: () => opts.onOpenSettingsTab?.("notifications"),
          },
          {
            id: "settings-layout",
            label: "Settings: Appearance & Shortcuts",
            group: "App" as const,
            keywords:
              "appearance theme light dark email density shortcuts keymap tray",
            run: () => opts.onOpenSettingsTab?.("layout"),
          },
          {
            id: "settings-privacy",
            label: "Settings: Privacy & Profile Portability",
            group: "App" as const,
            keywords:
              "privacy local-only remote images export import profile toml",
            run: () => opts.onOpenSettingsTab?.("privacy_controls"),
          },
          {
            id: "settings-network-log",
            label: `Settings: ${whatLeftMyDeviceTitle()}`,
            group: "App" as const,
            keywords:
              "network log audit telemetry transparency outbound what left my mac what left my pc",
            run: () => opts.onOpenSettingsTab?.("network_log"),
          },
          {
            id: "settings-updates",
            label: "Settings: Updates",
            group: "App" as const,
            keywords: "updates version check release notes download restart",
            run: () => opts.onOpenSettingsTab?.("updates"),
          },
        ]
      : []),
    {
      id: "toggle-theme",
      label: "Toggle Dark / Light Theme",
      group: "App",
      hint: "L",
      keywords: "smoked glass stone light dark appearance",
      run: opts.onToggleTheme,
    },
    {
      id: "toggle-original-colors",
      label: opts.showingOriginalColors
        ? "Show dark colors"
        : "Show original colors",
      group: "App",
      hint: "H",
      keywords: "original dark email colors background light invert",
      disabled: !selectedThread || opts.canToggleOriginalColors === false,
      run: () => opts.onToggleOriginalColors?.(),
    },
    {
      id: "shortcuts-hud",
      label: "Keyboard Shortcuts",
      group: "App",
      hint: "?",
      keywords: "help keys hotkeys cheatsheet hud shortcuts",
      run: () => opts.onToggleShortcutsHud?.(),
    },
  ];

  return items.filter((item) => !item.disabled);
}
