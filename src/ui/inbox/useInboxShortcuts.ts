import { useEffect, useRef } from "react";
import type { Account, Category, Thread } from "../../contracts";
import { isWindows } from "../shared/platform";
import { noteNavigation } from "./navigationMotion";
import {
  isSpamThread,
  resolveAccountByShortcutDigit,
  resolveCategoryByShortcutDigit,
  resolveUpdatesSubCategoryByShortcutDigit,
} from "./inboxState";

export interface ShortcutEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}

export type PendingShortcutChord = "g" | null;

export const G_CHORD_TIMEOUT_MS = 1200;

export type InboxShortcutAction =
  | { type: "toggle_palette" }
  | { type: "close_palette" }
  | { type: "open_settings" }
  | { type: "open_search" }
  | { type: "escape" }
  | { type: "move_selection"; delta: 1 | -1 }
  | { type: "extend_selection"; delta: 1 | -1 }
  | { type: "toggle_select" }
  | { type: "select_all" }
  | { type: "open_thread" }
  | { type: "archive" }
  | { type: "open_sweep" }
  | { type: "trash" }
  | { type: "open_move_picker" }
  | { type: "open_snooze_picker" }
  | { type: "undo" }
  | { type: "reply" }
  | { type: "reply_all" }
  | { type: "forward" }
  | { type: "compose" }
  | { type: "toggle_star" }
  | { type: "toggle_unread" }
  | { type: "scroll_reader"; direction: 1 | -1 }
  | { type: "toggle_theme" }
  | { type: "toggle_shortcuts_hud" }
  | { type: "toggle_calendar_peek" }
  | { type: "timeblock_thread" }
  | { type: "sync_now" }
  | { type: "go_inbox" }
  | { type: "go_calendar" }
  | { type: "go_drafts" }
  | { type: "go_snoozed" }
  | { type: "go_archived" }
  | { type: "go_starred" }
  | { type: "switch_category"; categoryId: string }
  | { type: "switch_updates_sub_category"; subCategoryId: string }
  | { type: "prev_updates_sub_category" }
  | { type: "next_updates_sub_category" }
  | { type: "prev_category" }
  | { type: "next_category" }
  | { type: "switch_account"; accountId: string }
  | { type: "cycle_space" };

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

function isInertOrExitingTarget(el: ElementLike): boolean {
  if (typeof el.closest !== "function") return false;
  try {
    return Boolean(el.closest("[inert], .is-exiting"));
  } catch {
    // Ignore invalid selector in non-DOM mocks
    return false;
  }
}

/**
 * Returns true when focus/target is an editable field where inbox
 * triage keystrokes must be ignored.
 */
export function isEditableEventTarget(
  target: EventTarget | null | undefined,
): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as ElementLike;
  if (isInertOrExitingTarget(el)) return false;
  const tag = (el.tagName ?? "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return true;
  }
  if (el.isContentEditable) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce !== null && ce !== undefined && ce !== "false") {
    return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (el.closest('[contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], input, textarea, select')) {
        return true;
      }
    } catch {
      // Ignore invalid selector in non-DOM mocks
    }
  }
  return false;
}

/**
 * Returns true when focus/target is inside a modal dialog, popover, or menu
 * where inbox single-key navigation (including ArrowLeft/ArrowRight) must be ignored.
 */
export function isModalOrPopoverTarget(
  target: EventTarget | null | undefined,
): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as ElementLike;
  if (isInertOrExitingTarget(el)) return false;
  const role = (el.getAttribute?.("role") ?? "").toLowerCase();
  if (role === "dialog" || role === "alertdialog" || role === "menu") {
    return true;
  }
  if (el.getAttribute?.("aria-modal") === "true") {
    return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (
        el.closest(
          '[role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore invalid selector in non-DOM mocks
    }
  }
  return false;
}

/**
 * Returns true when Space should activate a focused interactive control
 * instead of scrolling the thread reader.
 */
export function isInteractiveSpaceTarget(
  target: EventTarget | null | undefined,
): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as ElementLike;
  if (isInertOrExitingTarget(el)) return false;
  const tag = (el.tagName ?? "").toLowerCase();
  if (tag === "button" || tag === "a" || tag === "summary") {
    return true;
  }
  const role = (el.getAttribute?.("role") ?? "").toLowerCase();
  if (
    role === "button" ||
    role === "link" ||
    role === "menuitem" ||
    role === "checkbox" ||
    role === "switch" ||
    role === "tab" ||
    role === "radio"
  ) {
    return true;
  }
  if (typeof el.closest === "function") {
    try {
      if (
        el.closest(
          'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="switch"], [role="tab"], [role="radio"]',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore invalid selector in non-DOM mocks
    }
  }
  return false;
}

export interface ResolveShortcutContext {
  paletteOpen: boolean;
  categories: Category[];
  accounts: Account[];
  hasSpaces?: boolean;
  updatesSubCategoriesActive?: boolean;
  activeElement?: EventTarget | null;
  pendingChord?: PendingShortcutChord;
}

export interface ResolveShortcutChordResult {
  action: InboxShortcutAction | null;
  nextPendingChord: PendingShortcutChord;
  /** True when the key was consumed by chord handling (starting `g`, reserved `g t`, or cancelling `g` on Escape). */
  consumed: boolean;
}

function isBlockedForInboxShortcuts(
  event: ShortcutEventLike,
  ctx: ResolveShortcutContext,
): boolean {
  if (ctx.paletteOpen) return true;
  if (
    isEditableEventTarget(event.target) ||
    isEditableEventTarget(ctx.activeElement)
  ) {
    return true;
  }
  if (
    isModalOrPopoverTarget(event.target) ||
    isModalOrPopoverTarget(ctx.activeElement)
  ) {
    return true;
  }
  return false;
}

/**
 * Pure two-key chord + single-key shortcut resolver for Hearth Mail inbox triage.
 * Supports `G` chord jumps (`G I` Inbox, `G D` Drafts, `G A` Archived, `G S` Starred, `G T` reserved no-op)
 * while cancelling pending `G` and falling through to normal shortcut resolution on any other key.
 */
export function resolveInboxShortcutWithChord(
  event: ShortcutEventLike,
  ctx: ResolveShortcutContext,
  pendingChord: PendingShortcutChord = null,
): ResolveShortcutChordResult {
  if (event.defaultPrevented || event.isComposing) {
    return { action: null, nextPendingChord: null, consumed: false };
  }

  const key = event.key;
  const lower = key.toLowerCase();
  const hasCmdOrCtrl = Boolean(event.metaKey || event.ctrlKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);
  const blocked = isBlockedForInboxShortcuts(event, ctx);

  if (pendingChord === "g") {
    if (key === "Escape") {
      if (ctx.paletteOpen) {
        return {
          action: { type: "close_palette" },
          nextPendingChord: null,
          consumed: true,
        };
      }
      return { action: null, nextPendingChord: null, consumed: !blocked };
    }

    if (blocked) {
      return {
        action: resolveInboxShortcut(event, { ...ctx, pendingChord: null }),
        nextPendingChord: null,
        consumed: false,
      };
    }

    if (!hasCmdOrCtrl && !hasAlt && !hasShift) {
      if (lower === "g" && event.repeat) {
        return { action: null, nextPendingChord: "g", consumed: true };
      }
      if (lower === "i") {
        return { action: { type: "go_inbox" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "c") {
        return { action: { type: "go_calendar" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "d") {
        return { action: { type: "go_drafts" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "b") {
        return { action: { type: "go_snoozed" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "a") {
        return { action: { type: "go_archived" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "s") {
        return { action: { type: "go_starred" }, nextPendingChord: null, consumed: true };
      }
      if (lower === "t") {
        // Reserved for Trash: clear pending G and swallow key without dispatching.
        return { action: null, nextPendingChord: null, consumed: true };
      }
      if (lower === "p") {
        // Spam has no G-chord jump: clear pending G without triggering bare-key Calendar Peek.
        return { action: null, nextPendingChord: null, consumed: false };
      }
    }

    // Any other key cancels pending G and runs normally.
    return {
      action: resolveInboxShortcut(event, { ...ctx, pendingChord: null }),
      nextPendingChord: null,
      consumed: false,
    };
  }

  // Bare `g` starts a pending G-chord when not blocked by editable/dialog/palette context.
  if (!blocked && !hasCmdOrCtrl && !hasAlt && !hasShift && lower === "g") {
    return { action: null, nextPendingChord: "g", consumed: true };
  }

  return {
    action: resolveInboxShortcut(event, { ...ctx, pendingChord: null }),
    nextPendingChord: null,
    consumed: false,
  };
}

/**
 * Pure shortcut resolver for Hearth Mail inbox triage.
 * Separates global shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+,, Escape),
 * Superhuman-style Ctrl+0..9 account switching, G-chord jumps, and single-key inbox actions.
 */
export function resolveInboxShortcut(
  event: ShortcutEventLike,
  ctx: ResolveShortcutContext,
): InboxShortcutAction | null {
  if (event.defaultPrevented || event.isComposing) return null;

  if (ctx.pendingChord === "g") {
    return resolveInboxShortcutWithChord(event, ctx, "g").action;
  }

  const key = event.key;
  const lower = key.toLowerCase();
  const hasCmdOrCtrl = Boolean(event.metaKey || event.ctrlKey);
  const hasAlt = Boolean(event.altKey);
  const hasShift = Boolean(event.shiftKey);

  // Global: Cmd+K / Ctrl+K toggles Command Palette
  if (hasCmdOrCtrl && !hasAlt && lower === "k") {
    return { type: "toggle_palette" };
  }

  // Global: Cmd+, / Ctrl+, opens dedicated Settings panel
  if (hasCmdOrCtrl && !hasAlt && key === ",") {
    return { type: "open_settings" };
  }

  // Global (macOS): Cmd+2 switches to Calendar without conflicting with Ctrl+0..9 account switching
  if (event.metaKey && !event.ctrlKey && !hasAlt && !hasShift && key === "2") {
    return { type: "go_calendar" };
  }

  // Global: Cmd+R / Ctrl+R triggers Sync Now (must preventDefault so webview never reloads)
  if (hasCmdOrCtrl && !hasAlt && lower === "r") {
    return { type: "sync_now" };
  }

  // Global (Windows): F5 triggers Sync Now (must preventDefault so WebView2 never reloads)
  if (isWindows() && !hasCmdOrCtrl && !hasAlt && !hasShift && key === "F5") {
    return { type: "sync_now" };
  }

  // Global: Escape
  if (key === "Escape") {
    return ctx.paletteOpen ? { type: "close_palette" } : { type: "escape" };
  }

  // When Command Palette is open, let CommandPalette handle its own keys
  if (ctx.paletteOpen) {
    return null;
  }

  // Ignore triage shortcuts while typing in inputs, textareas, selects, or contenteditable
  if (
    isEditableEventTarget(event.target) ||
    isEditableEventTarget(ctx.activeElement)
  ) {
    return null;
  }

  // Ignore triage/category shortcuts when focus is inside an open modal, dialog, or menu
  if (
    isModalOrPopoverTarget(event.target) ||
    isModalOrPopoverTarget(ctx.activeElement)
  ) {
    return null;
  }

  // Cmd+A (macOS) / Ctrl+A (elsewhere) selects all threads in the current view.
  // Evaluated after editable and modal/popover guards so native select-all-text
  // keeps working inside inputs, textareas, contenteditable, search, compose, and menus.
  if (hasCmdOrCtrl && !hasAlt && !hasShift && lower === "a") {
    return { type: "select_all" };
  }

  // Windows: Ctrl+F opens Hearth mail search instead of WebView2's built-in find bar.
  if (isWindows() && event.ctrlKey && !event.metaKey && !hasAlt && !hasShift && lower === "f") {
    return { type: "open_search" };
  }

  // Ctrl+` cycles Spaces (All -> Space 1 -> ... -> All); does nothing when no Spaces exist.
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !hasAlt &&
    !hasShift &&
    (key === "`" || event.code === "Backquote")
  ) {
    if (!ctx.hasSpaces) return null;
    return { type: "cycle_space" };
  }

  // Superhuman-style Ctrl+0..Ctrl+9 account switching (must not conflict with Cmd+... or bare 0..5).
  // On Windows, Ctrl+Numpad0 and Ctrl+Shift+0 are reserved for Actual Size zoom reset.
  const isWindowsZoomResetChord =
    isWindows() &&
    (event.code === "Numpad0" ||
      (hasShift && (key === "0" || key === ")" || event.code === "Digit0")));
  if (
    event.ctrlKey &&
    !event.metaKey &&
    !hasAlt &&
    !isWindowsZoomResetChord &&
    /^[0-9]$/.test(key)
  ) {
    const accountId = resolveAccountByShortcutDigit(key, ctx.accounts);
    if (!accountId) return null;
    return { type: "switch_account", accountId };
  }

  // Option/Alt+0..4 switches Updates sub-labels (All / Receipts / Shipping / Security / Notifications)
  // when the Updates tab is active. Check event.code as well because macOS Option+digit produces symbols.
  if (ctx.updatesSubCategoriesActive && hasAlt && !hasCmdOrCtrl && !hasShift) {
    const codeMatch = event.code?.match(/^Digit([0-4])$/);
    const digit = /^[0-4]$/.test(key) ? key : codeMatch?.[1] ?? null;
    if (digit !== null) {
      const subCategoryId = resolveUpdatesSubCategoryByShortcutDigit(digit, ctx.categories);
      if (!subCategoryId) return null;
      return { type: "switch_updates_sub_category", subCategoryId };
    }
  }

  // Ignore remaining modifier combos (Cmd+C, Cmd+R, Ctrl+Z, etc.)
  if (hasCmdOrCtrl || hasAlt) {
    return null;
  }

  // Shifted symbol shortcuts (must allow shiftKey: true)
  if (key === "?") {
    return { type: "toggle_shortcuts_hud" };
  }
  if (key === "#") {
    return { type: "trash" };
  }

  // Space / Shift+Space scrolls the thread reader when focus is not on a button/link
  if (key === " " || key === "Spacebar") {
    if (
      isInteractiveSpaceTarget(event.target) ||
      isInteractiveSpaceTarget(ctx.activeElement)
    ) {
      return null;
    }
    return { type: "scroll_reader", direction: hasShift ? -1 : 1 };
  }

  // Shift+J / Shift+K (and Shift+ArrowDown / Shift+ArrowUp) extend multi-selection
  // Checked BEFORE plain j/k navigation.
  if (hasShift && (lower === "j" || key === "ArrowDown")) {
    return { type: "extend_selection", delta: 1 };
  }
  if (hasShift && (lower === "k" || key === "ArrowUp")) {
    return { type: "extend_selection", delta: -1 };
  }

  if (hasShift && lower === "e") {
    return { type: "open_sweep" };
  }

  // Remaining single-key shortcuts require no Shift modifier
  if (hasShift) {
    return null;
  }

  if (lower === "j" || key === "ArrowDown") {
    return { type: "move_selection", delta: 1 };
  }
  if (lower === "k" || key === "ArrowUp") {
    return { type: "move_selection", delta: -1 };
  }
  if (key === "ArrowLeft") {
    return { type: "prev_category" };
  }
  if (key === "ArrowRight") {
    return { type: "next_category" };
  }
  if (lower === "x") {
    return { type: "toggle_select" };
  }
  if (key === "Enter") {
    return { type: "open_thread" };
  }
  if (lower === "e") {
    return { type: "archive" };
  }
  if (key === "Delete" || key === "Backspace" || lower === "d") {
    return { type: "trash" };
  }
  if (lower === "v") {
    return { type: "open_move_picker" };
  }
  if (lower === "b") {
    return { type: "open_snooze_picker" };
  }
  if (lower === "z") {
    return { type: "undo" };
  }
  if (lower === "r") {
    return { type: "reply" };
  }
  if (lower === "a") {
    return { type: "reply_all" };
  }
  if (lower === "f") {
    return { type: "forward" };
  }
  if (lower === "c") {
    return { type: "compose" };
  }
  if (lower === "s") {
    return { type: "toggle_star" };
  }
  if (lower === "u") {
    return { type: "toggle_unread" };
  }
  if (lower === "l") {
    return { type: "toggle_theme" };
  }
  if (lower === "p" && !hasShift) {
    return { type: "toggle_calendar_peek" };
  }
  if (lower === "t" && !hasShift) {
    return { type: "timeblock_thread" };
  }
  if (key === "/") {
    return { type: "open_search" };
  }
  if (ctx.updatesSubCategoriesActive && key === "[") {
    return { type: "prev_updates_sub_category" };
  }
  if (ctx.updatesSubCategoriesActive && key === "]") {
    return { type: "next_updates_sub_category" };
  }
  if (/^[0-9]$/.test(key)) {
    const categoryId = resolveCategoryByShortcutDigit(key, ctx.categories);
    if (!categoryId) return null;
    return { type: "switch_category", categoryId };
  }

  return null;
}

export interface UseInboxShortcutsOptions {
  enabled?: boolean;
  paletteOpen: boolean;
  draftsViewActive?: boolean;
  categories: Category[];
  accounts: Account[];
  hasSpaces?: boolean;
  selectedThread: Thread | null;
  updatesSubCategoriesActive?: boolean;
  onMoveSelection: (delta: 1 | -1) => void;
  onExtendSelection?: (delta: 1 | -1) => void;
  onToggleSelect?: (thread: Thread) => void;
  onSelectAll?: () => void;
  onActivateFocused?: () => boolean;
  onOpenThread: (thread: Thread) => void;
  onArchive: (thread: Thread) => void;
  onTrash?: (thread: Thread) => void;
  onOpenMovePicker?: () => void;
  onOpenSnoozePicker?: () => void;
  onOpenSweep?: () => void;
  onUndo: () => void;
  onReply: (thread: Thread) => void;
  onReplyAll?: (thread: Thread) => void;
  onForward?: (thread: Thread) => void;
  onCompose: () => void;
  onToggleStar: (thread: Thread) => void;
  onToggleUnread: (thread: Thread) => void;
  onScrollReader?: (direction: 1 | -1) => void;
  onSwitchCategory: (categoryId: string) => void;
  onGoInbox?: () => void;
  onGoCalendar?: () => void;
  onGoDrafts?: () => void;
  onGoSnoozed?: () => void;
  onGoArchived?: () => void;
  onGoStarred?: () => void;
  onSwitchUpdatesSubCategory?: (subCategoryId: string) => void;
  onPrevUpdatesSubCategory?: () => void;
  onNextUpdatesSubCategory?: () => void;
  onPrevCategory?: () => void;
  onNextCategory?: () => void;
  onSwitchAccount: (accountId: string) => void;
  onCycleSpace?: () => void;
  onTogglePalette: () => void;
  onClosePalette: () => void;
  onOpenSearch?: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onToggleCalendarPeek?: () => void;
  onTimeblockThread?: (thread: Thread) => void;
  onToggleShortcutsHud?: () => void;
  onSyncNow?: () => void;
  onEscape?: () => void;
}

export function useInboxShortcuts(options: UseInboxShortcutsOptions): void {
  const {
    enabled = true,
    paletteOpen,
    draftsViewActive = false,
    categories,
    accounts,
    hasSpaces = false,
    selectedThread,
    updatesSubCategoriesActive = false,
    onMoveSelection,
    onExtendSelection,
    onToggleSelect,
    onSelectAll,
    onActivateFocused,
    onOpenThread,
    onArchive,
    onTrash,
    onOpenMovePicker,
    onOpenSnoozePicker,
    onOpenSweep,
    onUndo,
    onReply,
    onReplyAll,
    onForward,
    onCompose,
    onToggleStar,
    onToggleUnread,
    onScrollReader,
    onSwitchCategory,
    onGoInbox,
    onGoCalendar,
    onGoDrafts,
    onGoSnoozed,
    onGoArchived,
    onGoStarred,
    onSwitchUpdatesSubCategory,
    onPrevUpdatesSubCategory,
    onNextUpdatesSubCategory,
    onPrevCategory,
    onNextCategory,
    onSwitchAccount,
    onCycleSpace,
    onTogglePalette,
    onClosePalette,
    onOpenSearch,
    onOpenSettings,
    onToggleTheme,
    onToggleCalendarPeek,
    onTimeblockThread,
    onToggleShortcutsHud,
    onSyncNow,
    onEscape,
  } = options;

  const pendingChordRef = useRef<PendingShortcutChord>(null);
  const chordTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearPendingChord = () => {
      pendingChordRef.current = null;
      if (chordTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(chordTimerRef.current);
      }
      chordTimerRef.current = null;
    };

    if (!enabled || paletteOpen) {
      clearPendingChord();
      return;
    }

    if (typeof window === "undefined") return;

    const handleBlur = () => clearPendingChord();
    const handleVisibilityChange = () => {
      if (typeof document !== "undefined" && document.hidden) {
        clearPendingChord();
      }
    };

    window.addEventListener("blur", handleBlur);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibilityChange);
    }

    return () => {
      window.removeEventListener("blur", handleBlur);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibilityChange);
      }
    };
  }, [enabled, paletteOpen]);

  useEffect(
    () => () => {
      pendingChordRef.current = null;
      if (chordTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(chordTimerRef.current);
      }
      chordTimerRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    const clearPendingChord = () => {
      pendingChordRef.current = null;
      if (chordTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(chordTimerRef.current);
      }
      chordTimerRef.current = null;
    };

    const startPendingChord = (chord: Exclude<PendingShortcutChord, null>) => {
      clearPendingChord();
      pendingChordRef.current = chord;
      if (typeof window !== "undefined") {
        chordTimerRef.current = window.setTimeout(() => {
          pendingChordRef.current = null;
          chordTimerRef.current = null;
        }, G_CHORD_TIMEOUT_MS);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const result = resolveInboxShortcutWithChord(
        event,
        {
          paletteOpen,
          categories,
          accounts,
          hasSpaces,
          updatesSubCategoriesActive,
          activeElement: document.activeElement,
        },
        pendingChordRef.current,
      );

      if (result.nextPendingChord) {
        startPendingChord(result.nextPendingChord);
      } else if (pendingChordRef.current !== null) {
        clearPendingChord();
      }

      const { action, consumed } = result;
      if (!action) {
        if (consumed) {
          event.preventDefault();
        }
        return;
      }

      switch (action.type) {
        case "toggle_palette":
          event.preventDefault();
          onTogglePalette();
          break;
        case "close_palette":
          event.preventDefault();
          onClosePalette();
          break;
        case "open_settings":
          event.preventDefault();
          onOpenSettings();
          break;
        case "open_search":
          event.preventDefault();
          onOpenSearch?.();
          break;
        case "escape":
          onEscape?.();
          break;
        case "move_selection":
          if (draftsViewActive) break;
          event.preventDefault();
          noteNavigation(action.delta, event.repeat);
          onMoveSelection(action.delta);
          break;
        case "extend_selection":
          if (draftsViewActive) break;
          event.preventDefault();
          noteNavigation(action.delta, event.repeat);
          onExtendSelection?.(action.delta);
          break;
        case "toggle_select":
          if (draftsViewActive) break;
          if (selectedThread) {
            event.preventDefault();
            onToggleSelect?.(selectedThread);
          }
          break;
        case "select_all":
          if (draftsViewActive) break;
          if (onSelectAll) {
            event.preventDefault();
            onSelectAll();
          }
          break;
        case "open_thread":
          if (draftsViewActive) break;
          if (onActivateFocused?.()) {
            event.preventDefault();
          } else if (selectedThread) {
            event.preventDefault();
            onOpenThread(selectedThread);
          }
          break;
        case "archive":
          if (draftsViewActive) break;
          if (selectedThread) {
            event.preventDefault();
            onArchive(selectedThread);
          }
          break;
        case "trash":
          if (draftsViewActive) break;
          if (selectedThread) {
            event.preventDefault();
            onTrash?.(selectedThread);
          }
          break;
        case "open_move_picker":
          if (draftsViewActive) break;
          if (selectedThread) {
            event.preventDefault();
            onOpenMovePicker?.();
          }
          break;
        case "open_snooze_picker":
          if (draftsViewActive) break;
          if (selectedThread) {
            event.preventDefault();
            onOpenSnoozePicker?.();
          }
          break;
        case "open_sweep":
          if (draftsViewActive) break;
          event.preventDefault();
          onOpenSweep?.();
          break;
        case "undo":
          if (draftsViewActive) break;
          event.preventDefault();
          onUndo();
          break;
        case "reply":
          if (selectedThread) {
            event.preventDefault();
            onReply(selectedThread);
          }
          break;
        case "reply_all":
          if (selectedThread) {
            event.preventDefault();
            onReplyAll?.(selectedThread);
          }
          break;
        case "forward":
          if (selectedThread) {
            event.preventDefault();
            onForward?.(selectedThread);
          }
          break;
        case "compose":
          event.preventDefault();
          onCompose();
          break;
        case "toggle_star":
          if (selectedThread) {
            event.preventDefault();
            onToggleStar(selectedThread);
          }
          break;
        case "toggle_unread":
          if (selectedThread) {
            event.preventDefault();
            onToggleUnread(selectedThread);
          }
          break;
        case "scroll_reader":
          event.preventDefault();
          onScrollReader?.(action.direction);
          break;
        case "toggle_theme":
          event.preventDefault();
          onToggleTheme();
          break;
        case "toggle_shortcuts_hud":
          event.preventDefault();
          onToggleShortcutsHud?.();
          break;
        case "toggle_calendar_peek":
          if (draftsViewActive) break;
          event.preventDefault();
          onToggleCalendarPeek?.();
          break;
        case "timeblock_thread":
          if (draftsViewActive) break;
          if (selectedThread && !isSpamThread(selectedThread) && onTimeblockThread) {
            event.preventDefault();
            onTimeblockThread(selectedThread);
          }
          break;
        case "sync_now":
          event.preventDefault();
          onSyncNow?.();
          break;
        case "go_inbox":
          event.preventDefault();
          onGoInbox?.();
          break;
        case "go_calendar":
          event.preventDefault();
          onGoCalendar?.();
          break;
        case "go_drafts":
          event.preventDefault();
          onGoDrafts?.();
          break;
        case "go_snoozed":
          event.preventDefault();
          onGoSnoozed?.();
          break;
        case "go_archived":
          event.preventDefault();
          onGoArchived?.();
          break;
        case "go_starred":
          event.preventDefault();
          onGoStarred?.();
          break;
        case "switch_category":
          event.preventDefault();
          onSwitchCategory(action.categoryId);
          break;
        case "switch_updates_sub_category":
          event.preventDefault();
          onSwitchUpdatesSubCategory?.(action.subCategoryId);
          break;
        case "prev_updates_sub_category":
          event.preventDefault();
          onPrevUpdatesSubCategory?.();
          break;
        case "next_updates_sub_category":
          event.preventDefault();
          onNextUpdatesSubCategory?.();
          break;
        case "prev_category":
          event.preventDefault();
          onPrevCategory?.();
          break;
        case "next_category":
          event.preventDefault();
          onNextCategory?.();
          break;
        case "switch_account":
          event.preventDefault();
          onSwitchAccount(action.accountId);
          break;
        case "cycle_space":
          event.preventDefault();
          onCycleSpace?.();
          break;
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    enabled,
    paletteOpen,
    draftsViewActive,
    categories,
    accounts,
    hasSpaces,
    selectedThread,
    updatesSubCategoriesActive,
    onMoveSelection,
    onExtendSelection,
    onToggleSelect,
    onSelectAll,
    onActivateFocused,
    onOpenThread,
    onArchive,
    onTrash,
    onOpenMovePicker,
    onOpenSnoozePicker,
    onOpenSweep,
    onUndo,
    onReply,
    onReplyAll,
    onForward,
    onCompose,
    onToggleStar,
    onToggleUnread,
    onScrollReader,
    onSwitchCategory,
    onGoInbox,
    onGoCalendar,
    onGoDrafts,
    onGoSnoozed,
    onGoArchived,
    onGoStarred,
    onSwitchUpdatesSubCategory,
    onPrevUpdatesSubCategory,
    onNextUpdatesSubCategory,
    onPrevCategory,
    onNextCategory,
    onSwitchAccount,
    onCycleSpace,
    onTogglePalette,
    onClosePalette,
    onOpenSearch,
    onOpenSettings,
    onToggleTheme,
    onToggleCalendarPeek,
    onTimeblockThread,
    onToggleShortcutsHud,
    onSyncNow,
    onEscape,
  ]);
}
