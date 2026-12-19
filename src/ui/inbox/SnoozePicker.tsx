import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { buildSnoozePresets, toDatetimeLocalValue } from "./snoozeTime";
import "./snoozePicker.css";

interface Props {
  open: boolean;
  threadCount: number;
  alreadySnoozed: boolean;
  onSnooze: (snoozedUntilIso: string) => void;
  onUnsnooze?: () => void;
  onClose: () => void;
}

export function SnoozePicker({
  open,
  threadCount,
  alreadySnoozed,
  onSnooze,
  onUnsnooze,
  onClose,
}: Props) {
  const presets = useMemo(() => buildSnoozePresets(new Date()), [open]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [customOpen, setCustomOpen] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const customInputRef = useRef<HTMLInputElement>(null);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = document.activeElement;
    setActiveIndex(0);
    setCustomOpen(false);
    setCustomError(null);
    const defaultCustom = new Date(Date.now() + 24 * 60 * 60 * 1000);
    defaultCustom.setMinutes(0, 0, 0);
    setCustomValue(toDatetimeLocalValue(defaultCustom));
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (!(trigger instanceof HTMLElement) || !trigger.isConnected ||
        trigger.closest("[hidden], [inert]")) return;
      // Focus the row first to reveal its keyboard actions after the picker closes.
      trigger.closest<HTMLElement>(".focus-item[tabindex]")?.focus({ preventScroll: true });
      trigger.focus({ preventScroll: true });
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open && customOpen) {
      customInputRef.current?.focus();
    }
  }, [open, customOpen]);

  if (!open) return null;

  const totalOptions = presets.length + (alreadySnoozed && onUnsnooze ? 1 : 0);

  const commitCustom = () => {
    const parsed = new Date(customValue);
    if (Number.isNaN(parsed.getTime())) {
      setCustomError("Choose a valid date and time.");
      return;
    }
    if (parsed.getTime() <= Date.now() + 30_000) {
      setCustomError("Choose a time in the future.");
      return;
    }
    setCustomError(null);
    onSnooze(parsed.toISOString());
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (customOpen) {
        setCustomOpen(false);
        dialogRef.current?.focus();
      } else {
        onClose();
      }
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    if (event.key === "Tab") {
      // WebKit can skip native buttons on Tab. Always advance inside the dialog.
      const controls = Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>("button:enabled, input:enabled") ?? [],
      );
      if (!controls.length) return;
      event.preventDefault();
      const index = target ? controls.indexOf(target) : -1;
      const next = event.shiftKey
        ? (index <= 0 ? controls.length - 1 : index - 1)
        : (index + 1) % controls.length;
      controls[next].focus();
      return;
    }
    if (event.key === "Enter" && target?.closest('button:not([role="option"])')) return;
    if (target?.tagName.toLowerCase() === "input") {
      if (event.key === "Enter") {
        event.preventDefault();
        commitCustom();
      }
      return;
    }

    const down = event.key === "ArrowDown" || event.key === "j";
    const up = event.key === "ArrowUp" || event.key === "k";
    if (down || up) {
      event.preventDefault();
      const next = Math.max(0, Math.min(totalOptions - 1, activeIndex + (down ? 1 : -1)));
      dialogRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (alreadySnoozed && onUnsnooze) {
        if (activeIndex === 0) {
          onUnsnooze();
          return;
        }
        const preset = presets[activeIndex - 1];
        if (preset) onSnooze(preset.date.toISOString());
      } else {
        const preset = presets[activeIndex];
        if (preset) onSnooze(preset.date.toISOString());
      }
      return;
    }
    if (event.key === "0" && alreadySnoozed && onUnsnooze) {
      event.preventDefault();
      onUnsnooze();
      return;
    }
    const digit = Number.parseInt(event.key, 10);
    if (digit >= 1 && digit <= presets.length) {
      event.preventDefault();
      const preset = presets[digit - 1];
      if (preset) onSnooze(preset.date.toISOString());
    }
  };

  const title =
    threadCount > 1 ? `Snooze ${threadCount} threads` : "Snooze until…";

  return (
    <div
      className="snooze-picker-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="snooze-picker"
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="snooze-picker-head">
          <span className="snooze-picker-title">
            <Icon name="clock" size={16} />
            <span>{title}</span>
          </span>
          <button
            type="button"
            className="snooze-picker-close"
            onClick={onClose}
            aria-label="Close snooze picker"
          >
            <Icon name="close" size={14} />
            <KeyboardHint subtle>Esc</KeyboardHint>
          </button>
        </div>

        <div className="snooze-picker-list" role="listbox" aria-label="Snooze presets">
          {alreadySnoozed && onUnsnooze && (
            <button
              type="button"
              role="option"
              aria-selected={activeIndex === 0}
              className={`snooze-picker-option snooze-picker-option-unsnooze${activeIndex === 0 ? " is-active" : ""}`}
              onFocus={() => setActiveIndex(0)}
              onMouseEnter={() => setActiveIndex(0)}
              onClick={onUnsnooze}
            >
              <span className="snooze-picker-option-label">Unsnooze now (return to Inbox)</span>
              <span className="snooze-picker-option-right">
                <KeyboardHint subtle>0</KeyboardHint>
              </span>
            </button>
          )}
          {presets.map((preset, idx) => {
            const optionIdx = alreadySnoozed && onUnsnooze ? idx + 1 : idx;
            const isActive = optionIdx === activeIndex;
            return (
              <button
                key={preset.id}
                type="button"
                role="option"
                aria-selected={isActive}
                className={`snooze-picker-option${isActive ? " is-active" : ""}`}
                onFocus={() => setActiveIndex(optionIdx)}
                onMouseEnter={() => setActiveIndex(optionIdx)}
                onClick={() => onSnooze(preset.date.toISOString())}
              >
                <span className="snooze-picker-option-label">{preset.label}</span>
                <span className="snooze-picker-option-right">
                  <span className="snooze-picker-option-hint tabular">{preset.hint}</span>
                  <KeyboardHint subtle>{preset.shortcut}</KeyboardHint>
                </span>
              </button>
            );
          })}
        </div>

        <div className="snooze-picker-custom">
          {!customOpen ? (
            <button
              type="button"
              className="snooze-picker-custom-toggle"
              onClick={() => setCustomOpen(true)}
            >
              <Icon name="clock" size={14} />
              <span>Pick date &amp; time…</span>
            </button>
          ) : (
            <div className="snooze-picker-custom-form">
              <label className="snooze-picker-custom-label">
                <span>Return to inbox at</span>
                <input
                  ref={customInputRef}
                  type="datetime-local"
                  className="snooze-picker-custom-input"
                  value={customValue}
                  onChange={(e) => {
                    setCustomValue(e.target.value);
                    setCustomError(null);
                  }}
                />
              </label>
              {customError && (
                <p className="snooze-picker-custom-error" role="alert">
                  {customError}
                </p>
              )}
              <div className="snooze-picker-custom-actions">
                <button
                  type="button"
                  className="snooze-picker-btn"
                  onClick={() => {
                    setCustomOpen(false);
                    dialogRef.current?.focus({ preventScroll: true });
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="snooze-picker-btn is-primary"
                  onClick={commitCustom}
                >
                  Snooze
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
