import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "../shared/Icon";
import { formatShortcut, isWindows } from "../shared/platform";

export type SlashCommandId =
  | "draft"
  | "ask"
  | "shorten"
  | "friendlier"
  | "grammar"
  | "summarize"
  | "bulletList"
  | "orderedList"
  | "blockquote"
  | "codeBlock"
  | "link"
  | "signature"
  | "attach"
  | "insertImage";

export type SlashCommandGroup = "AI" | "Format" | "Insert";

export interface SlashMenuItem {
  id: SlashCommandId;
  group: SlashCommandGroup;
  label: string;
  hint: string;
  icon: IconName;
  isAi?: boolean;
  disabled: boolean;
  title?: string;
  keywords: string[];
}

export interface SlashMenuProps {
  open: boolean;
  query: string;
  anchorRect: { left: number; top: number; bottom: number } | null;
  aiDisabled?: boolean;
  showSummarize?: boolean;
  attachmentsDisabled?: boolean;
  /** Optional externally-controlled highlighted item index (used by RichTextEditor keyboard nav). */
  activeIndex?: number;
  onActiveIndexChange?: (index: number) => void;
  onSelect: (id: SlashCommandId) => void;
  onClose: () => void;
}

export function getSlashMenuItems(options: {
  query: string;
  aiDisabled?: boolean;
  showSummarize?: boolean;
  attachmentsDisabled?: boolean;
}): SlashMenuItem[] {
  const {
    query,
    aiDisabled = false,
    showSummarize = false,
    attachmentsDisabled = false,
  } = options;

  const askAiKey = formatShortcut({ mod: true, key: "J" });
  const bulletKey = formatShortcut({ mod: true, shift: true, key: "8" });
  const orderedKey = formatShortcut({ mod: true, shift: true, key: "7" });
  const quoteKey = formatShortcut({ mod: true, shift: true, key: "9" });
  const codeBlockKey = isWindows() ? "Ctrl+Alt+C" : "⌥⌘C";
  const linkKey = formatShortcut({ mod: true, key: "K" });
  const attachKey = formatShortcut({ mod: true, shift: true, key: "A" });
  const allItems: SlashMenuItem[] = [
    {
      id: "draft",
      group: "AI",
      label: "Draft reply",
      hint: "/draft",
      icon: "sparkle",
      isAi: true,
      disabled: aiDisabled,
      title: aiDisabled ? "Local AI is offline" : "Draft reply with AI",
      keywords: ["draft", "reply", "write", "ai"],
    },
    {
      id: "ask",
      group: "AI",
      label: "Ask AI…",
      hint: askAiKey,
      icon: "sparkle",
      isAi: true,
      disabled: aiDisabled,
      title: aiDisabled ? "Local AI is offline" : `Open Ask AI bar (${askAiKey})`,
      keywords: ["ask", "ai", "prompt", "custom"],
    },
    {
      id: "shorten",
      group: "AI",
      label: "Shorten",
      hint: "",
      icon: "sparkle",
      isAi: true,
      disabled: aiDisabled,
      title: aiDisabled ? "Local AI is offline" : "Shorten current paragraph",
      keywords: ["shorten", "shorter", "concise", "ai"],
    },
    {
      id: "friendlier",
      group: "AI",
      label: "Friendlier",
      hint: "",
      icon: "sparkle",
      isAi: true,
      disabled: aiDisabled,
      title: aiDisabled ? "Local AI is offline" : "Make current paragraph friendlier",
      keywords: ["friendlier", "friendly", "warm", "tone", "ai"],
    },
    {
      id: "grammar",
      group: "AI",
      label: "Fix grammar",
      hint: "",
      icon: "sparkle",
      isAi: true,
      disabled: aiDisabled,
      title: aiDisabled ? "Local AI is offline" : "Fix grammar in current paragraph",
      keywords: ["grammar", "spelling", "fix", "proofread", "ai"],
    },
    ...(showSummarize
      ? [
          {
            id: "summarize" as const,
            group: "AI" as const,
            label: "Summarize thread",
            hint: "",
            icon: "fileText" as const,
            isAi: true,
            disabled: aiDisabled,
            title: aiDisabled ? "Local AI is offline" : "Insert thread summary",
            keywords: ["summarize", "summary", "thread", "ai"],
          },
        ]
      : []),
    {
      id: "bulletList",
      group: "Format",
      label: "Bulleted list",
      hint: bulletKey,
      icon: "listUnordered",
      disabled: false,
      title: `Bulleted list (${bulletKey})`,
      keywords: ["bullet", "bulleted", "list", "ul"],
    },
    {
      id: "orderedList",
      group: "Format",
      label: "Numbered list",
      hint: orderedKey,
      icon: "listOrdered",
      disabled: false,
      title: `Numbered list (${orderedKey})`,
      keywords: ["numbered", "ordered", "list", "ol"],
    },
    {
      id: "blockquote",
      group: "Format",
      label: "Quote",
      hint: quoteKey,
      icon: "quote",
      disabled: false,
      title: `Quote (${quoteKey})`,
      keywords: ["quote", "blockquote"],
    },
    {
      id: "codeBlock",
      group: "Format",
      label: "Code block",
      hint: codeBlockKey,
      icon: "codeBlock",
      disabled: false,
      title: `Code block (${codeBlockKey})`,
      keywords: ["code", "codeblock", "pre", "snippet"],
    },
    {
      id: "link",
      group: "Format",
      label: "Link",
      hint: linkKey,
      icon: "link",
      disabled: false,
      title: `Insert or edit link (${linkKey})`,
      keywords: ["link", "url", "href"],
    },
    {
      id: "signature",
      group: "Insert",
      label: "Signature",
      hint: "",
      icon: "signature",
      disabled: false,
      title: "Insert account signature",
      keywords: ["signature", "sig", "sign"],
    },
    {
      id: "attach",
      group: "Insert",
      label: "Attach file",
      hint: attachKey,
      icon: "paperclip",
      disabled: attachmentsDisabled,
      title: attachmentsDisabled
        ? "Attachments — coming soon"
        : `Attach file (${attachKey})`,
      keywords: ["attach", "file", "attachment", "paperclip"],
    },
    {
      id: "insertImage",
      group: "Insert",
      label: "Insert image…",
      hint: "",
      icon: "image",
      disabled: attachmentsDisabled,
      title: attachmentsDisabled
        ? "Attachments — coming soon"
        : "Insert image inline",
      keywords: ["image", "photo", "picture", "inline", "img", "insert"],
    },
  ];

  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return allItems;

  return allItems.filter(
    (item) =>
      item.label.toLowerCase().includes(trimmed) ||
      item.hint.toLowerCase().includes(trimmed) ||
      item.id.toLowerCase().includes(trimmed) ||
      item.keywords.some((kw) => kw.includes(trimmed)),
  );
}

export function findNextEnabledSlashIndex(
  items: SlashMenuItem[],
  currentIndex: number,
  delta: 1 | -1,
): number {
  if (items.length === 0) return -1;
  const anyEnabled = items.some((it) => !it.disabled);
  if (!anyEnabled) return 0;
  let idx = currentIndex;
  for (let step = 0; step < items.length; step++) {
    idx = (idx + delta + items.length) % items.length;
    if (!items[idx]?.disabled) return idx;
  }
  return Math.max(0, Math.min(currentIndex, items.length - 1));
}

export function findFirstEnabledSlashIndex(items: SlashMenuItem[]): number {
  const firstEnabled = items.findIndex((it) => !it.disabled);
  return firstEnabled >= 0 ? firstEnabled : 0;
}

export function SlashMenu({
  open,
  query,
  anchorRect,
  aiDisabled = false,
  showSummarize = false,
  attachmentsDisabled = false,
  activeIndex,
  onActiveIndexChange,
  onSelect,
  onClose,
}: SlashMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [internalIndex, setInternalIndex] = useState(0);
  const [coords, setCoords] = useState<{
    left: number;
    top: number;
    flipped: boolean;
  }>({ left: 16, top: 48, flipped: false });

  const items = useMemo(
    () =>
      getSlashMenuItems({
        query,
        aiDisabled,
        showSummarize,
        attachmentsDisabled,
      }),
    [query, aiDisabled, showSummarize, attachmentsDisabled],
  );

  const currentIdx =
    activeIndex !== undefined
      ? Math.max(0, Math.min(activeIndex, Math.max(0, items.length - 1)))
      : Math.max(0, Math.min(internalIndex, Math.max(0, items.length - 1)));

  useEffect(() => {
    if (!open) return;
    const first = findFirstEnabledSlashIndex(items);
    if (activeIndex === undefined) {
      setInternalIndex(first);
    }
  }, [open, query, items, activeIndex]);

  const recomputePosition = useCallback(() => {
    if (!open || !anchorRect) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const measuredWidth =
      menuRef.current && menuRef.current.offsetWidth > 0
        ? menuRef.current.offsetWidth
        : 300;
    const measuredHeight =
      menuRef.current && menuRef.current.offsetHeight > 0
        ? menuRef.current.offsetHeight
        : Math.min(420, items.length * 32 + 72);

    const left = Math.max(8, Math.min(anchorRect.left, vw - measuredWidth - 8));
    const belowTop = anchorRect.bottom + 6;
    const overflowsBottom = belowTop + measuredHeight > vh - 8;
    const aboveTop = anchorRect.top - measuredHeight - 6;
    const flipped = overflowsBottom && aboveTop >= 8;
    const maxTop = Math.max(8, vh - measuredHeight - 8);
    const rawTop = flipped ? aboveTop : belowTop;
    const top = Math.max(8, Math.min(rawTop, maxTop));

    setCoords((prev) =>
      prev.left === left && prev.top === top && prev.flipped === flipped
        ? prev
        : { left, top, flipped },
    );
  }, [open, anchorRect, items.length]);

  useLayoutEffect(() => {
    recomputePosition();
  }, [recomputePosition, items]);

  useEffect(() => {
    if (!open || !anchorRect || typeof window === "undefined") return;
    window.addEventListener("resize", recomputePosition);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && menuRef.current) {
      observer = new ResizeObserver(() => {
        recomputePosition();
      });
      observer.observe(menuRef.current);
    }
    return () => {
      window.removeEventListener("resize", recomputePosition);
      observer?.disconnect();
    };
  }, [open, anchorRect, recomputePosition]);

  // Close when clicking outside the menu.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        onClose();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open, onClose]);

  if (!open) return null;

  const grouped: Array<{ group: SlashCommandGroup; entries: Array<{ item: SlashMenuItem; flatIndex: number }> }> = [];
  items.forEach((item, flatIndex) => {
    const existing = grouped.find((g) => g.group === item.group);
    if (existing) {
      existing.entries.push({ item, flatIndex });
    } else {
      grouped.push({ group: item.group, entries: [{ item, flatIndex }] });
    }
  });

  const menu = (
    <div
      ref={menuRef}
      className={`slash-menu${coords.flipped ? " is-flipped" : ""}`}
      role="listbox"
      aria-label="Slash commands"
      data-testid="slash-menu"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
    >
      {items.length === 0 ? (
        <div className="slash-menu-empty" data-testid="slash-menu-empty">
          No matching commands
        </div>
      ) : (
        grouped.map(({ group, entries }) => (
          <div key={group} className="slash-menu-group" data-slash-group={group}>
            <div className="slash-menu-group-label">{group}</div>
            {entries.map(({ item, flatIndex }) => {
              const isSelected = flatIndex === currentIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  aria-disabled={item.disabled || undefined}
                  disabled={item.disabled}
                  title={item.title}
                  data-slash-id={item.id}
                  className={`slash-menu-item${item.isAi ? " is-ai" : ""}${
                    isSelected ? " is-active" : ""
                  }`}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => {
                    if (!item.disabled) {
                      if (onActiveIndexChange) onActiveIndexChange(flatIndex);
                      else setInternalIndex(flatIndex);
                    }
                  }}
                  onClick={() => {
                    if (!item.disabled) {
                      onSelect(item.id);
                    }
                  }}
                >
                  <span className="slash-menu-item-icon" aria-hidden="true">
                    <Icon name={item.icon} size={14} />
                  </span>
                  <span className="slash-menu-item-label">{item.label}</span>
                  <span className="slash-menu-item-spacer" />
                  {item.hint && (
                    <span className="slash-menu-item-hint">{item.hint}</span>
                  )}
                </button>
              );
            })}
          </div>
        ))
      )}
    </div>
  );

  return typeof document !== "undefined" ? createPortal(menu, document.body) : menu;
}
