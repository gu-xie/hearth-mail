import { useEffect } from "react";
import type { Account, Category, Thread } from "../../contracts";
import { noteNavigation } from "./navigationMotion";
import {
  resolveAccountByShortcutDigit,
  resolveCategoryByShortcutDigit,
} from "./inboxState";

export interface ShortcutEventLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}

export type InboxShortcutAction =
  | { type: "toggle_palette" }
  | { type: "close_palette" }
  | { type: "open_settings" }
  | { type: "escape" }
  | { type: "move_selection"; delta: 1 | -1 }
  | { type: "open_thread" }
  | { type: "archive" }
  | { type: "undo" }
  | { type: "reply" }
  | { type: "compose" }
  | { type: "toggle_star" }
  | { type: "toggle_unread" }
  | { type: "toggle_theme" }
  | { type: "sync_now" }
  | { type: "switch_category"; categoryId: string }
  | { type: "switch_account"; accountId: string };

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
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
      if (el.closest('[contenteditable="true"], [contenteditable=""], input, textarea, select')) {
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
  activeElement?: EventTarget | null;
}

/**
 * Pure shortcut resolver for Hearth Mail inbox triage.
 * Separates global shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+,, Escape),
 * Superhuman-style Ctrl+0..9 account switching, and single-key inbox actions.
 */
export function resolveInboxShortcut(
  event: ShortcutEventLike,
  ctx: ResolveShortcutContext,
): InboxShortcutAction | null {
  if (event.defaultPrevented) return null;

  const key = event.key;
  const lower = key.toLowerCase();
  const hasCmdOrCtrl = Boolean(event.metaKey || event.ctrlKey);
  const hasAlt = Boolean(event.altKey);

  // Global: Cmd+K / Ctrl+K toggles Command Palette
  if (hasCmdOrCtrl && !hasAlt && lower === "k") {
    return { type: "toggle_palette" };
  }

  // Global: Cmd+, / Ctrl+, opens dedicated Settings panel
  if (hasCmdOrCtrl && !hasAlt && key === ",") {
    return { type: "open_settings" };
  }

  // Global: Cmd+R / Ctrl+R triggers Sync Now (must preventDefault so webview never reloads)
  if (hasCmdOrCtrl && !hasAlt && lower === "r") {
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

  // Superhuman-style Ctrl+0..Ctrl+9 account switching (must not conflict with Cmd+... or bare 0..5)
  if (event.ctrlKey && !event.metaKey && !hasAlt && /^[0-9]$/.test(key)) {
    const accountId = resolveAccountByShortcutDigit(key, ctx.accounts);
    if (!accountId) return null;
    return { type: "switch_account", accountId };
  }

  // Ignore remaining modifier combos (Cmd+C, Cmd+R, Ctrl+Z, etc.)
  if (hasCmdOrCtrl || hasAlt) {
    return null;
  }

  if (lower === "j" || key === "ArrowDown") {
    return { type: "move_selection", delta: 1 };
  }
  if (lower === "k" || key === "ArrowUp") {
    return { type: "move_selection", delta: -1 };
  }
  if (key === "Enter") {
    return { type: "open_thread" };
  }
  if (lower === "e") {
    return { type: "archive" };
  }
  if (lower === "z") {
    return { type: "undo" };
  }
  if (lower === "r") {
    return { type: "reply" };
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
  if (key === "/") {
    return { type: "toggle_palette" };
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
  categories: Category[];
  accounts: Account[];
  selectedThread: Thread | null;
  onMoveSelection: (delta: 1 | -1) => void;
  onOpenThread: (thread: Thread) => void;
  onArchive: (thread: Thread) => void;
  onUndo: () => void;
  onReply: (thread: Thread) => void;
  onCompose: () => void;
  onToggleStar: (thread: Thread) => void;
  onToggleUnread: (thread: Thread) => void;
  onSwitchCategory: (categoryId: string) => void;
  onSwitchAccount: (accountId: string) => void;
  onTogglePalette: () => void;
  onClosePalette: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onSyncNow?: () => void;
  onEscape?: () => void;
}

export function useInboxShortcuts(options: UseInboxShortcutsOptions): void {
  const {
    enabled = true,
    paletteOpen,
    categories,
    accounts,
    selectedThread,
    onMoveSelection,
    onOpenThread,
    onArchive,
    onUndo,
    onReply,
    onCompose,
    onToggleStar,
    onToggleUnread,
    onSwitchCategory,
    onSwitchAccount,
    onTogglePalette,
    onClosePalette,
    onOpenSettings,
    onToggleTheme,
    onSyncNow,
    onEscape,
  } = options;

  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const action = resolveInboxShortcut(event, {
        paletteOpen,
        categories,
        accounts,
        activeElement: document.activeElement,
      });

      if (!action) return;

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
        case "escape":
          onEscape?.();
          break;
        case "move_selection":
          event.preventDefault();
          noteNavigation(action.delta, event.repeat);
          onMoveSelection(action.delta);
          break;
        case "open_thread":
          if (selectedThread) {
            event.preventDefault();
            onOpenThread(selectedThread);
          }
          break;
        case "archive":
          if (selectedThread) {
            event.preventDefault();
            onArchive(selectedThread);
          }
          break;
        case "undo":
          event.preventDefault();
          onUndo();
          break;
        case "reply":
          if (selectedThread) {
            event.preventDefault();
            onReply(selectedThread);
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
        case "toggle_theme":
          event.preventDefault();
          onToggleTheme();
          break;
        case "sync_now":
          event.preventDefault();
          onSyncNow?.();
          break;
        case "switch_category":
          event.preventDefault();
          onSwitchCategory(action.categoryId);
          break;
        case "switch_account":
          event.preventDefault();
          onSwitchAccount(action.accountId);
          break;
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    enabled,
    paletteOpen,
    categories,
    accounts,
    selectedThread,
    onMoveSelection,
    onOpenThread,
    onArchive,
    onUndo,
    onReply,
    onCompose,
    onToggleStar,
    onToggleUnread,
    onSwitchCategory,
    onSwitchAccount,
    onTogglePalette,
    onClosePalette,
    onOpenSettings,
    onToggleTheme,
    onSyncNow,
    onEscape,
  ]);
}
