import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Category, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { isHiddenCategory, isSpamCategory, SPAM_CATEGORY } from "./inboxState";
import "./moveCategoryPicker.css";

export interface MoveCategoryPickerProps {
  open: boolean;
  targetThreads: Thread[];
  categories: Category[];
  onMove: (threads: Thread[], categoryId: string) => void;
  onMarkSpam?: (threads: Thread[]) => void;
  onClose: () => void;
}

export function MoveCategoryPicker({
  open,
  targetThreads,
  categories,
  onMove,
  onMarkSpam,
  onClose,
}: MoveCategoryPickerProps) {
  const assignable = useMemo(() => {
    const visible = categories.filter(
      (c) => !isHiddenCategory(c) && !isSpamCategory(c),
    );
    return onMarkSpam ? [...visible, SPAM_CATEGORY] : visible;
  }, [categories, onMarkSpam]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [present, setPresent] = useState(open && targetThreads.length > 0);
  const [renderedThreads, setRenderedThreads] = useState<Thread[]>(targetThreads);
  const overlayRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const isOpen = open && targetThreads.length > 0;
  if (isOpen && targetThreads !== renderedThreads) {
    setRenderedThreads(targetThreads);
  }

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
    if (isOpen && !wasOpen.current) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const single = targetThreads.length === 1 ? targetThreads[0] : null;
      const currentIdx = single
        ? assignable.findIndex(
            (c) => c.id === single.category_id || c.slug === single.category_id,
          )
        : -1;
      setActiveIndex(currentIdx >= 0 ? currentIdx : 0);
      setPresent(true);
      dialogRef.current?.focus({ preventScroll: true });
    } else if (!isOpen && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = isOpen;
  }, [isOpen, assignable, targetThreads]);

  useLayoutEffect(() => {
    if (isOpen && present) {
      dialogRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, present]);

  useEffect(() => {
    if (isOpen || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 220);
    return () => window.clearTimeout(timer);
  }, [isOpen, present]);

  useEffect(
    () => () => {
      if (wasOpen.current) restoreFocus();
    },
    [],
  );

  useEffect(() => {
    setActiveIndex((idx) =>
      assignable.length === 0 ? 0 : Math.max(0, Math.min(idx, assignable.length - 1)),
    );
  }, [assignable.length]);

  useEffect(() => {
    if (!isOpen) return;
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }, [isOpen, activeIndex]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [isOpen, onClose]);

  if (!isOpen && !present) return null;

  const activeThreads = isOpen ? targetThreads : renderedThreads;
  if (activeThreads.length === 0) return null;

  const commitCategory = (cat: Category | undefined) => {
    if (!cat || !isOpen) return;
    restoreFocus();
    onClose();
    if (isSpamCategory(cat) && onMarkSpam) {
      onMarkSpam(activeThreads);
      return;
    }
    onMove(activeThreads, cat.id);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!isOpen) return;
    if (event.key === "ArrowDown" || event.key.toLowerCase() === "j") {
      event.preventDefault();
      event.stopPropagation();
      if (assignable.length > 0) {
        setActiveIndex((prev) => (prev + 1) % assignable.length);
      }
      return;
    }
    if (event.key === "ArrowUp" || event.key.toLowerCase() === "k") {
      event.preventDefault();
      event.stopPropagation();
      if (assignable.length > 0) {
        setActiveIndex((prev) => (prev - 1 + assignable.length) % assignable.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitCategory(assignable[activeIndex]);
      return;
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && /^[1-9]$/.test(event.key)) {
      const idx = Number.parseInt(event.key, 10) - 1;
      if (idx >= 0 && idx < assignable.length) {
        event.preventDefault();
        event.stopPropagation();
        commitCategory(assignable[idx]);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const isBulk = activeThreads.length > 1;
  const singleThread = !isBulk ? activeThreads[0] : null;
  const heading = isBulk
    ? `Move ${activeThreads.length} conversations`
    : "Move to Category";

  return (
    <div
      ref={overlayRef}
      className={`overlay open move-picker-overlay ${isOpen ? "is-open" : "is-exiting"}`}
      aria-hidden={!isOpen || undefined}
      inert={!isOpen || undefined}
      onAnimationEnd={(event) => {
        if (!isOpen && event.target === event.currentTarget) {
          setPresent(false);
        }
      }}
      onClick={(event) => {
        if (isOpen && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="move-picker surface-glass"
        role="dialog"
        aria-modal="true"
        aria-label="Move to Category"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="move-picker-header">
          <div className="move-picker-title-wrap">
            <Icon name="folderMove" size={16} />
            <div className="move-picker-titles">
              <span className="move-picker-title type-heading">{heading}</span>
              {singleThread && (
                <span className="move-picker-subtitle">
                  {singleThread.subject || "(No subject)"}
                </span>
              )}
            </div>
          </div>
          <KeyboardHint>Esc</KeyboardHint>
        </div>

        <div className="move-picker-list" role="listbox" aria-label="Categories">
          {assignable.length === 0 ? (
            <div className="move-picker-empty">No categories available</div>
          ) : (
            assignable.map((cat, idx) => {
              const isActive = idx === activeIndex;
              const isCurrent =
                Boolean(singleThread) &&
                (singleThread?.category_id === cat.id ||
                  singleThread?.category_id === cat.slug);
              return (
                <button
                  key={cat.id}
                  ref={(el) => { itemRefs.current[idx] = el; }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isActive}
                  className={`move-picker-item ${isActive ? "active" : ""}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => commitCategory(cat)}
                >
                  <span className="move-picker-item-left">
                    {isSpamCategory(cat) ? (
                      <Icon name="shield" size={14} />
                    ) : (
                      <span
                        className="move-picker-dot"
                        style={{ background: cat.color ?? "var(--text-muted)" }}
                        aria-hidden="true"
                      />
                    )}
                    <span className="move-picker-name">{cat.name}</span>
                    {isCurrent && (
                      <span className="move-picker-current" aria-label="Current category">
                        <Icon name="check" size={14} />
                      </span>
                    )}
                  </span>
                  {idx < 9 && <KeyboardHint subtle={!isActive}>{String(idx + 1)}</KeyboardHint>}
                </button>
              );
            })
          )}
        </div>

        <div className="move-picker-footer">
          <span>
            <KeyboardHint subtle>↑</KeyboardHint> <KeyboardHint subtle>↓</KeyboardHint> navigate
          </span>
          <span>
            <KeyboardHint subtle>1</KeyboardHint>–<KeyboardHint subtle>{String(Math.min(9, assignable.length || 1))}</KeyboardHint> quick move
          </span>
          <span>
            <KeyboardHint subtle>↵</KeyboardHint> confirm
          </span>
        </div>
      </div>
    </div>
  );
}
