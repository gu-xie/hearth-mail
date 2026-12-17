import { KeyboardHint } from "../shared/KeyboardHint";
import { Icon } from "../shared/Icon";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { filterCommandPaletteItems, type CommandPaletteItem } from "./commandPaletteModel";
import "./commandPalette.css";

export interface CommandPaletteProps {
  open: boolean;
  items: CommandPaletteItem[];
  onClose: () => void;
}

export function CommandPalette({ open, items, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [present, setPresent] = useState(open);
  const [repeating, setRepeating] = useState(false);
  const [indicator, setIndicator] = useState<{ top: number; height: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  const listId = useId();
  const filtered = useMemo(() => filterCommandPaletteItems(items, query), [items, query]);
  const enabled = useMemo(() => filtered.filter((item) => !item.disabled), [filtered]);
  const active = enabled[Math.min(activeIndex, enabled.length - 1)];

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const restoreFocus = () => {
    const focused = document.activeElement;
    const prev = previousFocus.current;
    previousFocus.current = null;
    const focusInOverlay = Boolean(focused && overlayRef.current?.contains(focused));
    const prevUsable = Boolean(
      prev &&
        prev !== document.body &&
        prev.isConnected &&
        !prev.closest("[inert], .is-exiting, [hidden]"),
    );
    if (prevUsable && (!focused || focused === document.body || focusInOverlay)) {
      prev!.focus({ preventScroll: true });
    }
    if (
      document.activeElement instanceof HTMLElement &&
      overlayRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  };

  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuery("");
      setActiveIndex(0);
      setRepeating(false);
      setPresent(true);
      inputRef.current?.focus();
    } else if (!open && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = open;
  }, [open]);

  // The first render after reopening can precede the mounted input.
  useLayoutEffect(() => {
    if (open && present) inputRef.current?.focus();
  }, [open, present]);

  useEffect(() => {
    if (open || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 250);
    return () => window.clearTimeout(timer);
  }, [open, present]);

  useEffect(() => () => {
    if (wasOpen.current) restoreFocus();
  }, []);

  useEffect(() => {
    setActiveIndex((index) => Math.max(0, Math.min(index, enabled.length - 1)));
  }, [enabled.length]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const option = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!open || !list || !option) {
      setIndicator(null);
      return;
    }
    const top = option.offsetTop;
    const bottom = top + option.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    setIndicator({ top: option.offsetTop, height: option.offsetHeight });
  }, [open, active?.id, filtered]);

  if (!open && !present) return null;

  const executeItem = (item: CommandPaletteItem | undefined) => {
    if (!item || item.disabled || !open) return;
    restoreFocus();
    onClose();
    item.run();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    // Enter and arrow keys belong to the input method while composing text.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Tab") {
      e.preventDefault();
      inputRef.current?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (e.repeat) setRepeating(true);
      setActiveIndex((prev) => Math.max(0, Math.min(enabled.length - 1, prev + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      e.preventDefault();
      executeItem(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div
      ref={overlayRef}
      className={`overlay open command-palette-overlay ${open ? "is-open" : "is-exiting"}`}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
      onAnimationEnd={(e) => {
        if (!open && e.target === e.currentTarget) setPresent(false);
      }}
      onClick={(e) => { if (open && e.target === e.currentTarget) onClose(); }}
    >
      <div className="palette command-palette surface-glass" role="dialog" aria-modal="true" aria-label="Command Palette"
        onKeyDown={handleKeyDown} onKeyUp={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") setRepeating(false);
        }}>
        <div className="palette-input-wrap">
          <Icon name="search" size={16} />
          <input ref={inputRef} className="palette-input" value={query}
            onChange={(e) => { setQuery(e.target.value); setActiveIndex(0); }}
            placeholder="Type a command, category, account, or action..." aria-label="Search commands"
            role="combobox" aria-expanded="true" aria-controls={listId}
            aria-activedescendant={active ? `${listId}-${filtered.indexOf(active)}` : undefined}
            autoComplete="off" />
          <KeyboardHint>Esc</KeyboardHint>
        </div>
        <div ref={listRef} id={listId} className={`palette-list${repeating ? " is-repeating" : ""}`} role="listbox" aria-label="Commands">
          {indicator && <span aria-hidden="true" className="palette-indicator" style={{ transform: `translateY(${indicator.top}px)`, height: indicator.height }} />}
          {filtered.length === 0 ? <div className="palette-empty">No matching commands</div> : filtered.map((item, idx) => (
            <button key={item.id} id={`${listId}-${idx}`} type="button" role="option" tabIndex={-1}
              aria-selected={item === active} aria-disabled={item.disabled || undefined}
              className={`palette-item ${item === active ? "active" : ""}`}
              onMouseEnter={() => { if (!item.disabled) setActiveIndex(enabled.indexOf(item)); }}
              onClick={() => executeItem(item)}>
              <span className="palette-item-left"><span className="palette-group">{item.group}</span><span className="palette-item-label">{item.label}</span></span>
              {item.hint && <KeyboardHint>{item.hint}</KeyboardHint>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
