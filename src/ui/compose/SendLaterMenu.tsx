import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { Icon } from "../shared/Icon";
import {
  SEND_LATER_HELPER_OFF_COPY,
  SEND_LATER_HELPER_ON_COPY,
  computeSendLaterPresets,
  defaultCustomPickerDate,
  formatLocalDateInputValue,
  formatLocalTimeInputValue,
  getMaxScheduledDate,
  parseLocalDateAndTimeInputs,
  useDeviceTimeZone,
  validateCustomScheduleTime,
} from "./sendLaterTime";

export interface SendLaterMenuProps {
  open: boolean;
  mode?: "schedule" | "reschedule";
  placement?: "above" | "below";
  anchorRef: RefObject<HTMLElement | null>;
  helperActive: boolean;
  initialSendAt?: string | null;
  now?: Date;
  onSelectTime: (sendAtIso: string) => void;
  onClose: () => void;
}

export function SendLaterMenu({
  open,
  mode = "schedule",
  placement = "above",
  anchorRef,
  helperActive,
  initialSendAt = null,
  now,
  onSelectTime,
  onClose,
}: SendLaterMenuProps) {
  const tz = useDeviceTimeZone();
  const [showPicker, setShowPicker] = useState(false);
  const [openedAt, setOpenedAt] = useState<Date>(() => now ?? new Date());
  const [dateValue, setDateValue] = useState("");
  const [timeValue, setTimeValue] = useState("");
  const [submitError, setSubmitError] = useState<string | null>(null);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const dateInputRef = useRef<HTMLInputElement | null>(null);
  const activeIndexRef = useRef(0);

  const effectiveNow = now ?? openedAt;

  const presets = useMemo(
    () => computeSendLaterPresets(effectiveNow),
    [effectiveNow, tz.key],
  );

  const resetAndClose = useCallback(
    (restoreFocus: boolean) => {
      setShowPicker(false);
      setSubmitError(null);
      onClose();
      if (restoreFocus) {
        anchorRef.current?.focus();
      }
    },
    [anchorRef, onClose],
  );

  useEffect(() => {
    if (!open) {
      setShowPicker(false);
      setSubmitError(null);
      return;
    }
    const baseNow = now ?? new Date();
    setOpenedAt(baseNow);
    setShowPicker(false);
    setSubmitError(null);
    activeIndexRef.current = 0;

    const timer = window.setTimeout(() => {
      itemRefs.current[0]?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, now]);

  useEffect(() => {
    if (!open || !showPicker) return;
    const timer = window.setTimeout(() => {
      dateInputRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, showPicker]);

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      resetAndClose(false);
    };

    const onDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      resetAndClose(true);
    };

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onDocumentKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onDocumentKeyDown, true);
    };
  }, [open, anchorRef, resetAndClose]);

  const openCustomPicker = useCallback(() => {
    const baseNow = now ?? new Date();
    setOpenedAt(baseNow);
    const initialDate = defaultCustomPickerDate(baseNow, initialSendAt);
    setDateValue(formatLocalDateInputValue(initialDate));
    setTimeValue(formatLocalTimeInputValue(initialDate));
    setSubmitError(null);
    setShowPicker(true);
  }, [now, initialSendAt]);

  const handleSelectPreset = useCallback(
    (sendAtIso: string) => {
      setShowPicker(false);
      setSubmitError(null);
      onClose();
      onSelectTime(sendAtIso);
    },
    [onClose, onSelectTime],
  );

  const parsedCandidate = useMemo(
    () => parseLocalDateAndTimeInputs(dateValue, timeValue),
    [dateValue, timeValue],
  );

  const liveValidation = useMemo(
    () => validateCustomScheduleTime(parsedCandidate, effectiveNow),
    [parsedCandidate, effectiveNow],
  );

  const handleConfirmCustom = useCallback(() => {
    const checkNow = now ?? new Date();
    const candidate = parseLocalDateAndTimeInputs(dateValue, timeValue);
    const result = validateCustomScheduleTime(candidate, checkNow);
    if (!result.valid) {
      setOpenedAt(checkNow);
      setSubmitError(result.error);
      return;
    }
    setShowPicker(false);
    setSubmitError(null);
    onClose();
    onSelectTime(result.sendAtIso);
  }, [dateValue, timeValue, now, onClose, onSelectTime]);

  const totalMenuItems = presets.length + 1;

  const focusMenuItem = useCallback((index: number) => {
    const clamped =
      ((index % totalMenuItems) + totalMenuItems) % totalMenuItems;
    activeIndexRef.current = clamped;
    itemRefs.current[clamped]?.focus();
  }, [totalMenuItems]);

  const handleMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        focusMenuItem(activeIndexRef.current + 1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        focusMenuItem(activeIndexRef.current - 1);
        return;
      }
      if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        focusMenuItem(0);
        return;
      }
      if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        focusMenuItem(totalMenuItems - 1);
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        event.stopPropagation();
        const idx = activeIndexRef.current;
        if (idx < presets.length) {
          handleSelectPreset(presets[idx].sendAtIso);
        } else {
          openCustomPicker();
        }
        return;
      }
      if (event.key === "Tab") {
        resetAndClose(false);
      }
    },
    [
      focusMenuItem,
      totalMenuItems,
      presets,
      handleSelectPreset,
      openCustomPicker,
      resetAndClose,
    ],
  );

  const handlePickerKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Enter" && !event.shiftKey) {
        if (event.target instanceof HTMLButtonElement) return;
        event.preventDefault();
        event.stopPropagation();
        if (liveValidation.valid) {
          handleConfirmCustom();
        }
      }
    },
    [liveValidation.valid, handleConfirmCustom],
  );

  if (!open) {
    return null;
  }

  const placementClass = placement === "below" ? "is-below" : "is-above";
  const headingText = mode === "reschedule" ? "Reschedule" : "Send later";
  const confirmLabel = mode === "reschedule" ? "Reschedule" : "Schedule";
  const minDateStr = formatLocalDateInputValue(effectiveNow);
  const maxDateStr = formatLocalDateInputValue(getMaxScheduledDate(effectiveNow));
  const errorMessage = !liveValidation.valid ? liveValidation.error : submitError;

  if (showPicker) {
    return (
      <div
        ref={popoverRef}
        role="dialog"
        aria-label="Pick date and time"
        data-testid="send-later-picker"
        className={`send-later-picker ${placementClass}`}
        onKeyDown={handlePickerKeyDown}
      >
        <h4 className="send-later-picker-title">Pick date and time</h4>
        <div className="send-later-picker-row">
          <label className="send-later-picker-field">
            <span className="send-later-picker-label">Date</span>
            <input
              ref={dateInputRef}
              type="date"
              className="send-later-picker-input"
              aria-label="Date"
              data-testid="send-later-date-input"
              value={dateValue}
              min={minDateStr}
              max={maxDateStr}
              onChange={(event) => {
                setDateValue(event.target.value);
                setSubmitError(null);
              }}
            />
          </label>
          <label className="send-later-picker-field send-later-picker-time">
            <span className="send-later-picker-label">Time</span>
            <input
              type="time"
              className="send-later-picker-input"
              aria-label="Time"
              data-testid="send-later-time-input"
              value={timeValue}
              onChange={(event) => {
                setTimeValue(event.target.value);
                setSubmitError(null);
              }}
            />
          </label>
        </div>
        <div className="send-later-picker-tz" data-testid="send-later-picker-tz">
          {tz.name} ({tz.utcOffset}) · your device&apos;s time zone
        </div>
        {errorMessage && (
          <div
            className="send-later-picker-error"
            role="alert"
            data-testid="send-later-picker-error"
          >
            {errorMessage}
          </div>
        )}
        <div className="send-later-picker-actions">
          <button
            type="button"
            className="btn-triage"
            data-testid="send-later-picker-cancel"
            onClick={() => resetAndClose(true)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="btn-triage primary"
            data-testid="send-later-picker-confirm"
            disabled={!liveValidation.valid}
            onClick={handleConfirmCustom}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    );
  }

  itemRefs.current.length = totalMenuItems;

  return (
    <div
      ref={popoverRef}
      role="menu"
      aria-label={headingText}
      data-testid="send-later-menu"
      className={`send-later-menu ${placementClass}`}
      onKeyDown={handleMenuKeyDown}
    >
      <div className="send-later-menu-label">{headingText}</div>
      {presets.map((preset, index) => (
        <button
          key={preset.id}
          ref={(el) => {
            itemRefs.current[index] = el;
          }}
          type="button"
          role="menuitem"
          className="send-later-menu-item"
          data-testid={`send-later-preset-${preset.id}`}
          onFocus={() => {
            activeIndexRef.current = index;
          }}
          onMouseEnter={() => {
            activeIndexRef.current = index;
          }}
          onClick={() => handleSelectPreset(preset.sendAtIso)}
        >
          <span className="send-later-menu-icon" aria-hidden="true">
            <Icon name="clock" size={14} />
          </span>
          <span className="send-later-menu-text">{preset.label}</span>
          <span className="send-later-menu-spacer" />
          <span className="send-later-hint tabular">{preset.hint}</span>
        </button>
      ))}
      <button
        ref={(el) => {
          itemRefs.current[presets.length] = el;
        }}
        type="button"
        role="menuitem"
        className="send-later-menu-item"
        data-testid="send-later-pick-custom"
        onFocus={() => {
          activeIndexRef.current = presets.length;
        }}
        onMouseEnter={() => {
          activeIndexRef.current = presets.length;
        }}
        onClick={openCustomPicker}
      >
        <span className="send-later-menu-icon" aria-hidden="true">
          <Icon name="clock" size={14} />
        </span>
        <span className="send-later-menu-text">Pick date and time…</span>
      </button>
      <div className="send-later-menu-note" data-testid="send-later-menu-note">
        Times are in {tz.name}.{" "}
        {helperActive
          ? SEND_LATER_HELPER_ON_COPY
          : SEND_LATER_HELPER_OFF_COPY}
      </div>
    </div>
  );
}
