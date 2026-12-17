import { useEffect, useRef, type KeyboardEvent } from "react";
import { Icon } from "./Icon";
import { isWindows } from "./platform";

export type WorkspaceMode = "mail" | "calendar";

let pendingFocusMode: WorkspaceMode | null = null;

function focusVisibleModeTab(mode: WorkspaceMode): boolean {
  if (typeof document === "undefined") return false;
  const testId = mode === "mail" ? "mode-switch-mail" : "mode-switch-calendar";
  const candidates = document.querySelectorAll<HTMLButtonElement>(
    `[data-testid="${testId}"][aria-selected="true"]`,
  );
  for (const el of candidates) {
    if (!el.closest("[hidden]")) {
      el.focus({ preventScroll: true });
      return true;
    }
  }
  return false;
}

export interface WorkspaceModeSwitchProps {
  active: WorkspaceMode;
  onSelectMail?: () => void;
  onSelectCalendar?: () => void;
}

export function WorkspaceModeSwitch({
  active,
  onSelectMail,
  onSelectCalendar,
}: WorkspaceModeSwitchProps) {
  const win = isWindows();
  const mailRef = useRef<HTMLButtonElement | null>(null);
  const calendarRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (pendingFocusMode !== active) return;
    const target = active === "mail" ? mailRef.current : calendarRef.current;
    if (target && !target.closest("[hidden]")) {
      target.focus({ preventScroll: true });
      pendingFocusMode = null;
    }
  }, [active]);

  const switchTo = (next: WorkspaceMode) => {
    if (next === active) return;
    const onSelect = next === "mail" ? onSelectMail : onSelectCalendar;
    if (!onSelect) return;
    const canRestoreFocus = typeof requestAnimationFrame === "function";
    if (canRestoreFocus) {
      pendingFocusMode = next;
    }
    onSelect();
    if (canRestoreFocus) {
      requestAnimationFrame(() => {
        if (pendingFocusMode === next) {
          focusVisibleModeTab(next);
          pendingFocusMode = null;
        }
      });
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    let next: WorkspaceMode | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      next = active === "mail" ? "calendar" : "mail";
    } else if (event.key === "Home") {
      next = "mail";
    } else if (event.key === "End") {
      next = "calendar";
    }
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (next === active) {
      (active === "mail" ? mailRef.current : calendarRef.current)?.focus({ preventScroll: true });
      return;
    }
    switchTo(next);
  };

  return (
    <div className="sidebar-mode-switch-wrap">
      <div
        className="sidebar-mode-switch"
        role="tablist"
        aria-label="Workspace mode"
        onKeyDown={handleKeyDown}
      >
        <button
          ref={mailRef}
          type="button"
          role="tab"
          aria-selected={active === "mail"}
          tabIndex={active === "mail" ? 0 : -1}
          className={`cal-mode-btn${active === "mail" ? " active" : ""}`}
          data-testid="mode-switch-mail"
          onClick={active === "mail" ? undefined : () => switchTo("mail")}
          title={win ? "Mail (G I)" : "Mail (⌘1 · G I)"}
        >
          <Icon name="mail" size={14} />
          <span>Mail</span>
        </button>
        <button
          ref={calendarRef}
          type="button"
          role="tab"
          aria-selected={active === "calendar"}
          tabIndex={active === "calendar" ? 0 : -1}
          className={`cal-mode-btn${active === "calendar" ? " active" : ""}`}
          data-testid="mode-switch-calendar"
          onClick={active === "calendar" ? undefined : () => switchTo("calendar")}
          title={win ? "Calendar (G C)" : "Calendar (⌘2 · G C)"}
        >
          <Icon name="calendar" size={14} />
          <span>Calendar</span>
        </button>
      </div>
    </div>
  );
}
