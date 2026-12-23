import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import type {
  Calendar,
  CalendarConfig,
  CalendarEvent,
  CalendarRsvpStatus,
  CreateCalendarEventRequest,
  CreateCalendarRequest,
  DraftRequest,
  DraftResponse,
  PrivateEventNote,
  Space,
  UpdateCalendarEventRequest,
  UpdateCalendarRequest,
} from "../../contracts";
import { HearthEmblem } from "../shared/HearthEmblem";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { WorkspaceModeSwitch } from "../shared/WorkspaceModeSwitch";
import { formatShortcut, isWindows, staysOnDeviceLabel } from "../shared/platform";
import { WindowControls, isWindowsCustomChromeActive } from "../shared/WindowControls";
import { PaneDivider, usePaneLayout, useSidebarToggleShortcuts } from "../inbox/PaneLayout";
import { ShortcutsHud } from "../inbox/ShortcutsHud";
import {
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../shared/windowDrag";
import {
  DEFAULT_SECONDARY_TIMEZONES,
  GRID_END_HOUR,
  GRID_START_HOUR,
  addDays,
  buildMonthMatrix,
  calendarColorClass,
  eventOccursOnLocalDay,
  eventStartLocalDay,
  expandEventsForRange,
  findUpNextEvent,
  formatDayShortHeader,
  formatEventDuration,
  formatEventTimeRange,
  formatFullDateLabel,
  formatHourShort,
  formatLocalDateKey,
  formatMonthHeading,
  formatMonthHeadingShort,
  resolveSecondaryTimezone,
  formatSharedSlotsText,
  formatUtcDateKey,
  getIsoWeekNumber,
  getLocalTimezoneIana,
  getLocalTimezoneShort,
  getTimezoneDeltaHours,
  getVisibleDays,
  isSameLocalDay,
  layoutDayEvents,
  parseNaturalEventInput,
  resolveDefaultCalendar,
  startOfLocalDay,
  type CalendarViewMode,
  type ShareTimeSlot,
} from "./calendarState";
import "./calendar.css";

export interface CalendarWorkspaceApi {
  createCalendar: (req: CreateCalendarRequest) => Promise<Calendar>;
  updateCalendar: (req: UpdateCalendarRequest) => Promise<Calendar>;
  deleteCalendar: (calendarId: string) => Promise<void>;
  createEvent: (req: CreateCalendarEventRequest) => Promise<CalendarEvent>;
  updateEvent: (req: UpdateCalendarEventRequest) => Promise<CalendarEvent>;
  deleteEvent: (eventId: string) => Promise<void>;
  getPrivateNote: (eventId: string) => Promise<PrivateEventNote | null>;
  setPrivateNote: (eventId: string, markdown: string) => Promise<PrivateEventNote>;
  importIcs: (calendarId: string, icsContent: string) => Promise<CalendarEvent[]>;
  exportIcs: (calendarId: string) => Promise<string>;
  openVideoUrl: (url: string) => Promise<void>;
}

export interface MeetingPrepBrief {
  bullets: string[];
  privacyLabel: string;
  sourceThreads: Array<{ id: string; subject: string }>;
}

export interface CalendarWorkspaceProps {
  calendars: Calendar[];
  events: CalendarEvent[];
  spaces?: readonly Space[];
  activeSpaceId?: string | null;
  initialFocusEventId?: string | null;
  initialShareMode?: boolean;
  onConsumeInitialFocus?: () => void;
  calendarConfig?: CalendarConfig;
  onSecondaryTimezonesChange?: (nextIds: string[]) => void;
  hasGoogleCalendarConnected?: boolean;
  localOnlyMode?: boolean;
  onSyncCaldav?: () => Promise<void> | void;
  syncingCaldav?: boolean;
  theme: "dark" | "light";
  dense?: boolean;
  api: CalendarWorkspaceApi;
  onSwitchToMail: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  /** Optional persistent bottom-left update reminder rendered in the space above the Mail/Calendar switcher. */
  updateReminder?: ReactNode;
  onOpenLinkedThread?: (threadId: string) => void;
  onEmailAttendees?: (emails: string[], subject: string) => void;
  onInsertSharedTimesToCompose?: (formattedText: string) => void;
  onPrepMeeting?: (event: CalendarEvent) => Promise<MeetingPrepBrief>;
  onCalendarsChanged?: () => void;
  onEventsChanged?: () => void;
  showWindowControls?: boolean;
  /** Enables manual AI description suggest/complete when a drafting profile is active. */
  draftingEnabled?: boolean;
  /** Enables automatic debounced inline ghost autocomplete while typing a description. */
  autoDraftOnReply?: boolean;
  onGenerateDraft?: (req: DraftRequest) => Promise<DraftResponse>;
  onCancelDraftRequest?: (requestId: string) => Promise<void>;
  defaultAccountId?: string;
}

const DRAFT_EVENT_ID = "__hearth_draft_event__";
const DRAG_THRESHOLD_PX = 5;
const SNAP_MINUTES = 15;
const MIN_HOUR_HEIGHT_PX = 30;
const MAX_HOUR_HEIGHT_PX = 120;
const HOUR_HEIGHT_STORAGE_KEY = "hearth.calendar.hourHeight";

interface EventDragState {
  event: CalendarEvent;
  masterStartMs: number;
  masterEndMs: number;
  origStartMs: number;
  origEndMs: number;
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startRectTop: number;
  started: boolean;
  targetDayIndex: number;
  targetStartMinutes: number;
}

interface EventResizeState {
  event: CalendarEvent;
  edge: "top" | "bottom";
  masterStartMs: number;
  masterEndMs: number;
  origStartMinutes: number;
  origEndMinutes: number;
  pointerId: number;
  startClientY: number;
  startRectTop: number;
  started: boolean;
  nextStartMinutes: number;
  nextEndMinutes: number;
}

interface ShareDragState {
  mode: "create" | "resize-top" | "resize-bottom";
  slotId: string | null;
  dayIndex: number;
  day: Date;
  anchorMinutes: number;
  origStartMinutes: number;
  origEndMinutes: number;
  startMinutes: number;
  endMinutes: number;
  pointerId: number;
  startClientY: number;
  startRectTop: number;
  started: boolean;
}

interface InspectorAnchorRect {
  left: number;
  top: number;
  right: number;
}

interface CalendarUndoAction {
  message: string;
  undo: () => Promise<void>;
}

export function CalendarWorkspace({
  calendars,
  events,
  spaces = [],
  activeSpaceId = null,
  initialFocusEventId = null,
  initialShareMode = false,
  onConsumeInitialFocus,
  calendarConfig,
  onSecondaryTimezonesChange,
  hasGoogleCalendarConnected = false,
  localOnlyMode = false,
  onSyncCaldav,
  syncingCaldav = false,
  theme,
  dense = false,
  api,
  onSwitchToMail,
  onOpenSettings,
  onToggleTheme,
  updateReminder,
  onOpenLinkedThread,
  onEmailAttendees,
  onInsertSharedTimesToCompose,
  onPrepMeeting,
  onCalendarsChanged,
  onEventsChanged,
  showWindowControls = true,
  draftingEnabled = false,
  autoDraftOnReply = false,
  onGenerateDraft,
  onCancelDraftRequest,
  defaultAccountId = "",
}: CalendarWorkspaceProps) {
  const { layout, setLayout, sidebar, narrow } = usePaneLayout();
  const toggleSidebar = useCallback(
    () =>
      setLayout((prev) => ({
        ...prev,
        sidebar: prev.sidebar === "expanded" ? "rail" : "expanded",
      })),
    [setLayout],
  );
  const nativeWindow =
    typeof window !== "undefined" &&
    Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
  useSidebarToggleShortcuts(toggleSidebar, { enabled: true, nativeWindow });
  const [shortcutsHudOpen, setShortcutsHudOpen] = useState(false);
  const [anchorDate, setAnchorDate] = useState<Date>(() => startOfLocalDay(new Date()));
  const [miniMonthAnchor, setMiniMonthAnchor] = useState<Date>(() =>
    startOfLocalDay(new Date()),
  );
  const weekStartsOn = calendarConfig?.week_starts_on ?? "sunday";
  const workStartHour = calendarConfig?.work_day_start_hour ?? 9;
  const workEndHour = calendarConfig?.work_day_end_hour ?? 18;
  const hasRemoteCalendars =
    hasGoogleCalendarConnected ||
    calendars.some((c) => c.provider === "google" || c.provider === "caldav") ||
    (calendarConfig?.caldav_accounts?.length ?? 0) > 0;
  const [viewMode, setViewMode] = useState<CalendarViewMode>(
    () => calendarConfig?.default_view ?? "week",
  );
  const [customDayCount, setCustomDayCount] = useState<number | null>(null);
  const [periodSlide, setPeriodSlide] = useState<{ seq: number; dir: -1 | 0 | 1 }>({
    seq: 0,
    dir: 0,
  });
  const [selectedEventId, setSelectedEventId] = useState<string | null>(
    () => initialFocusEventId ?? null,
  );
  const [inspectorOpen, setInspectorOpen] = useState(() => Boolean(initialFocusEventId));
  const [timeZonesOpen, setTimeZonesOpen] = useState(false);
  const [calendarsOpen, setCalendarsOpen] = useState(false);
  const [enabledSecondaryTzIds, setEnabledSecondaryTzIds] = useState<string[]>(() =>
    calendarConfig?.secondary_timezones ? [...calendarConfig.secondary_timezones] : ["pt"],
  );

  const configuredSecondaryTzKey = calendarConfig?.secondary_timezones
    ? calendarConfig.secondary_timezones.join(",")
    : null;
  useEffect(() => {
    if (calendarConfig?.secondary_timezones) {
      setEnabledSecondaryTzIds([...calendarConfig.secondary_timezones]);
    }
  }, [configuredSecondaryTzKey]);
  const [shareMode, setShareMode] = useState(initialShareMode);
  const [prepByEventId, setPrepByEventId] = useState<Record<string, MeetingPrepBrief>>({});
  const [prepLoading, setPrepLoading] = useState(false);
  const [shareSlots, setShareSlots] = useState<ShareTimeSlot[]>([]);
  const [sharePlaceHolds, setSharePlaceHolds] = useState(true);

  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [quickAddInput, setQuickAddInput] = useState("");
  const [quickAddCalendarOverride, setQuickAddCalendarOverride] = useState<string | null>(null);
  const quickAddInputRef = useRef<HTMLInputElement | null>(null);

  const [privateNoteDraft, setPrivateNoteDraft] = useState("");
  const [privateNoteSaved, setPrivateNoteSaved] = useState(false);
  const [editingTitle, setEditingTitle] = useState("");
  const [editingLocation, setEditingLocation] = useState("");
  const [editingDescription, setEditingDescription] = useState("");
  const [descGhostText, setDescGhostText] = useState<string | null>(null);
  const [descGhostLoading, setDescGhostLoading] = useState(false);
  const descGhostTimerRef = useRef<number | null>(null);
  const descGhostReqIdRef = useRef<string | null>(null);
  const inspectorTitleInputRef = useRef<HTMLInputElement | null>(null);
  const pendingFocusEventIdRef = useRef<string | null>(null);
  const slotCreateInFlightRef = useRef(false);
  const [pendingCreatedEvents, setPendingCreatedEvents] = useState<CalendarEvent[]>([]);
  const [draftEvent, setDraftEvent] = useState<CalendarEvent | null>(null);
  const [optimisticMoves, setOptimisticMoves] = useState<
    Record<string, { start_at: string; end_at: string }>
  >({});
  const [dragState, setDragState] = useState<EventDragState | null>(null);
  const dragStateRef = useRef<EventDragState | null>(null);
  const [resizeState, setResizeState] = useState<EventResizeState | null>(null);
  const resizeStateRef = useRef<EventResizeState | null>(null);
  const [shareDragState, setShareDragState] = useState<ShareDragState | null>(null);
  const shareDragStateRef = useRef<ShareDragState | null>(null);
  const [inspectorAnchor, setInspectorAnchor] = useState<InspectorAnchorRect | null>(null);
  const [inspectorPos, setInspectorPos] = useState<{
    left: number;
    top: number;
    side: "right" | "left" | "center";
  } | null>(null);
  const stageRef = useRef<HTMLElement | null>(null);
  const gridScrollRef = useRef<HTMLDivElement | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  const [customHourHeightPx, setCustomHourHeightPx] = useState<number | null>(() => {
    try {
      const raw = localStorage.getItem(HOUR_HEIGHT_STORAGE_KEY)?.trim();
      if (!raw) return null;
      const n = Number(raw);
      return Number.isFinite(n)
        ? Math.max(MIN_HOUR_HEIGHT_PX, Math.min(MAX_HOUR_HEIGHT_PX, Math.round(n)))
        : null;
    } catch {
      return null;
    }
  });
  const pendingScrollAnchorRef = useRef<{ pointerOffsetY: number; gridRatioY: number } | null>(null);
  const [justDroppedEventId, setJustDroppedEventId] = useState<string | null>(null);
  const dropAnimTimerRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const dayColumnsRef = useRef<HTMLDivElement | null>(null);
  const suppressNextEventClickRef = useRef(false);
  const suppressClickCleanupRef = useRef<(() => void) | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    event: CalendarEvent;
    x: number;
    y: number;
  } | null>(null);
  const contextMenuRef = useRef<HTMLDivElement | null>(null);
  const contextMenuTriggerRef = useRef<HTMLElement | null>(null);
  const wheelStateRef = useRef({
    accumX: 0,
    lastEventMs: 0,
    lastDir: 0 as -1 | 0 | 1,
    lockedUntilMs: 0,
    lastAbsDeltaX: 0,
    awaitingRelease: false,
  });
  const [pendingRsvpConfirm, setPendingRsvpConfirm] = useState<CalendarRsvpStatus | null>(
    null,
  );
  const [dismissedUpNextId, setDismissedUpNextId] = useState<string | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    undoAction?: CalendarUndoAction;
  } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const hasWindowsChrome = showWindowControls && isWindowsCustomChromeActive();
  const win = isWindows();
  const devicePrivacyCopy = staysOnDeviceLabel();
  const localTzShort = useMemo(() => getLocalTimezoneShort(), []);
  const localTzIana = useMemo(() => getLocalTimezoneIana(), []);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const now = useMemo(() => new Date(nowMs), [nowMs]);
  const todayKey = formatLocalDateKey(now);
  const today = useMemo(() => {
    const [y, m, d] = todayKey.split("-").map(Number);
    return new Date(y, m - 1, d);
  }, [todayKey]);
  const pendingGChordRef = useRef<number | null>(null);

  const showToast = useCallback(
    (message: string, undoAction?: CalendarUndoAction) => {
      setToast({ message, undoAction });
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => setToast(null), 4500);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    };
  }, []);

  const calendarById = useMemo(() => {
    const map = new Map<string, Calendar>();
    for (const c of calendars) map.set(c.id, c);
    return map;
  }, [calendars]);

  const activeSpace = useMemo(
    () =>
      activeSpaceId && activeSpaceId !== "all"
        ? (spaces.find((s) => s.id === activeSpaceId) ?? null)
        : null,
    [spaces, activeSpaceId],
  );

  const writableCalendars = useMemo(
    () =>
      calendars.filter(
        (c) => !c.is_read_only && !c.is_local_only && c.provider !== "local",
      ),
    [calendars],
  );

  const visibleCalendarIds = useMemo(() => {
    const set = new Set<string>();
    for (const c of calendars) {
      if (!c.is_visible || c.is_local_only || c.provider === "local") continue;
      if (activeSpaceId && activeSpaceId !== "all" && c.space_id && c.space_id !== activeSpaceId) {
        continue;
      }
      set.add(c.id);
    }
    return set;
  }, [calendars, activeSpaceId]);

  useEffect(() => {
    setPendingCreatedEvents((prev) => {
      if (prev.length === 0) return prev;
      const ids = new Set(events.map((e) => e.id));
      const next = prev.filter((e) => !ids.has(e.id));
      return next.length === prev.length ? prev : next;
    });
  }, [events]);

  const armSuppressNextClick = useCallback((waitForPointerUp = false) => {
    suppressClickCleanupRef.current?.();
    suppressClickCleanupRef.current = null;
    suppressNextEventClickRef.current = true;
    const scheduleClear = () => {
      const tid = window.setTimeout(() => {
        suppressNextEventClickRef.current = false;
        suppressClickCleanupRef.current = null;
      }, 0);
      suppressClickCleanupRef.current = () => {
        window.clearTimeout(tid);
      };
    };
    if (!waitForPointerUp) {
      scheduleClear();
      return;
    }
    const onRelease = () => {
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onRelease, true);
      scheduleClear();
    };
    window.addEventListener("pointerup", onRelease, true);
    window.addEventListener("pointercancel", onRelease, true);
    suppressClickCleanupRef.current = () => {
      window.removeEventListener("pointerup", onRelease, true);
      window.removeEventListener("pointercancel", onRelease, true);
    };
  }, []);

  const cancelActiveGesture = useCallback(
    (waitForPointerUp = false) => {
      const hadStarted = Boolean(
        dragStateRef.current?.started ||
          resizeStateRef.current?.started ||
          shareDragStateRef.current?.started,
      );
      if (dragCleanupRef.current) {
        dragCleanupRef.current();
        dragCleanupRef.current = null;
      }
      dragStateRef.current = null;
      resizeStateRef.current = null;
      shareDragStateRef.current = null;
      setDragState(null);
      setResizeState(null);
      setShareDragState(null);
      if (hadStarted && waitForPointerUp) {
        armSuppressNextClick(true);
      } else {
        suppressClickCleanupRef.current?.();
        suppressClickCleanupRef.current = null;
        suppressNextEventClickRef.current = false;
      }
    },
    [armSuppressNextClick],
  );

  useEffect(() => {
    return () => {
      if (dropAnimTimerRef.current) window.clearTimeout(dropAnimTimerRef.current);
      dragCleanupRef.current?.();
      dragCleanupRef.current = null;
      suppressClickCleanupRef.current?.();
      suppressClickCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    setOptimisticMoves((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      const pendingIds = new Set(pendingCreatedEvents.map((p) => p.id));
      for (const id of keys) {
        const match = events.find((e) => e.id === id);
        if (!match && !pendingIds.has(id)) {
          delete next[id];
          changed = true;
          continue;
        }
        if (
          match &&
          Date.parse(match.start_at) === Date.parse(prev[id].start_at) &&
          Date.parse(match.end_at) === Date.parse(prev[id].end_at)
        ) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [events, pendingCreatedEvents]);

  // Discard any unsaved slot-click draft when leaving time-grid views or entering Share Times.
  useEffect(() => {
    if (!draftEvent) return;
    if (viewMode === "month" || viewMode === "agenda" || shareMode) {
      setDraftEvent(null);
      setEditingTitle("");
      setEditingLocation("");
      setEditingDescription("");
      setDescGhostText(null);
      setPrivateNoteDraft("");
      setSelectedEventId((prev) => (prev === DRAFT_EVENT_ID ? null : prev));
      setInspectorOpen(false);
      setInspectorAnchor(null);
      setInspectorPos(null);
    }
  }, [draftEvent, viewMode, shareMode]);

  const allEvents = useMemo(() => {
    const hasMoves = Object.keys(optimisticMoves).length > 0;
    const base = hasMoves
      ? events.map((e) => {
          const mv = optimisticMoves[e.id];
          return mv ? { ...e, start_at: mv.start_at, end_at: mv.end_at } : e;
        })
      : events;
    const ids = new Set(base.map((e) => e.id));
    const extras = pendingCreatedEvents
      .filter((e) => !ids.has(e.id))
      .map((e) => {
        const mv = optimisticMoves[e.id];
        return mv ? { ...e, start_at: mv.start_at, end_at: mv.end_at } : e;
      });
    return extras.length === 0 ? base : [...base, ...extras];
  }, [events, pendingCreatedEvents, optimisticMoves]);

  const rawVisibleEvents = useMemo(
    () => allEvents.filter((ev) => visibleCalendarIds.has(ev.calendar_id)),
    [allEvents, visibleCalendarIds],
  );

  const selectedEvent = useMemo(
    () =>
      selectedEventId === DRAFT_EVENT_ID
        ? draftEvent
        : (allEvents.find((e) => e.id === selectedEventId) ?? null),
    [allEvents, selectedEventId, draftEvent],
  );
  const isDraftSelected = selectedEvent?.id === DRAFT_EVENT_ID;

  useEffect(() => {
    if (
      !inspectorOpen ||
      quickAddOpen ||
      !selectedEvent ||
      pendingFocusEventIdRef.current !== selectedEvent.id
    ) {
      return;
    }
    const input = inspectorTitleInputRef.current;
    if (!input) return;
    pendingFocusEventIdRef.current = null;
    input.focus();
    input.select();
  }, [inspectorOpen, quickAddOpen, selectedEvent?.id, draftEvent?.start_at]);

  useEffect(() => {
    if (selectedEvent?.id === DRAFT_EVENT_ID) {
      return;
    }
    if (descGhostTimerRef.current !== null) {
      window.clearTimeout(descGhostTimerRef.current);
      descGhostTimerRef.current = null;
    }
    if (descGhostReqIdRef.current) {
      const prevId = descGhostReqIdRef.current;
      descGhostReqIdRef.current = null;
      void onCancelDraftRequest?.(prevId)?.catch(() => {});
    }
    setDescGhostLoading(false);
    setEditingTitle(selectedEvent?.title ?? "");
    setEditingLocation(selectedEvent?.location ?? "");
    setEditingDescription(selectedEvent?.description ?? "");
    setDescGhostText(null);
    setPendingRsvpConfirm(null);
    setPrivateNoteSaved(false);
    if (!selectedEvent) {
      setPrivateNoteDraft("");
      return;
    }
    let active = true;
    void api
      .getPrivateNote(selectedEvent.id)
      .then((note) => {
        if (active) setPrivateNoteDraft(note?.markdown ?? "");
      })
      .catch(() => {
        if (active) setPrivateNoteDraft("");
      });
    return () => {
      active = false;
    };
  }, [selectedEvent?.id, selectedEvent?.title, api]);

  const appliedFocusEventIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!initialFocusEventId) {
      appliedFocusEventIdRef.current = null;
      return;
    }
    if (appliedFocusEventIdRef.current === initialFocusEventId) {
      return;
    }
    setInspectorAnchor(null);
    setInspectorPos(null);
    setSelectedEventId(initialFocusEventId);
    setInspectorOpen(true);
    const target = events.find((e) => e.id === initialFocusEventId);
    if (target) {
      const d = eventStartLocalDay(target.start_at, target.is_all_day);
      setAnchorDate(d);
      setMiniMonthAnchor(d);
      appliedFocusEventIdRef.current = initialFocusEventId;
      onConsumeInitialFocus?.();
    }
  }, [initialFocusEventId, events, onConsumeInitialFocus]);

  useEffect(() => {
    if (initialShareMode) {
      setShareMode(true);
    }
  }, [initialShareMode]);

  const formatErrorMessage = useCallback((err: unknown, fallback: string) => {
    if (err instanceof Error && err.message.trim()) return err.message;
    if (typeof err === "string" && err.trim()) return err;
    return fallback;
  }, []);

  const handleRunMeetingPrep = useCallback(async () => {
    if (!selectedEvent || !onPrepMeeting) return;
    setPrepLoading(true);
    try {
      const brief = await onPrepMeeting(selectedEvent);
      setPrepByEventId((prev) => ({ ...prev, [selectedEvent.id]: brief }));
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not prepare meeting brief."));
    } finally {
      setPrepLoading(false);
    }
  }, [selectedEvent, onPrepMeeting, showToast, formatErrorMessage]);

  const slideClass =
    periodSlide.dir > 0 ? "is-slide-next" : periodSlide.dir < 0 ? "is-slide-prev" : "";

  const visibleDays = useMemo(
    () => getVisibleDays(anchorDate, viewMode, customDayCount, weekStartsOn),
    [anchorDate, viewMode, customDayCount, weekStartsOn],
  );

  const miniMatrix = useMemo(
    () => buildMonthMatrix(miniMonthAnchor, weekStartsOn),
    [miniMonthAnchor, weekStartsOn],
  );
  const monthMatrix = useMemo(
    () => buildMonthMatrix(anchorDate, weekStartsOn),
    [anchorDate, weekStartsOn],
  );

  const visibleEvents = useMemo(() => {
    const candidates = [
      visibleDays[0],
      visibleDays[visibleDays.length - 1],
      miniMatrix[0]?.date,
      miniMatrix[miniMatrix.length - 1]?.date,
      monthMatrix[0]?.date,
      monthMatrix[monthMatrix.length - 1]?.date,
    ].filter((d): d is Date => Boolean(d));
    if (candidates.length === 0) return [];
    let minMs = candidates[0].getTime();
    let maxMs = candidates[0].getTime();
    for (const d of candidates) {
      const t = d.getTime();
      if (t < minMs) minMs = t;
      if (t > maxMs) maxMs = t;
    }
    return expandEventsForRange(
      rawVisibleEvents,
      addDays(new Date(minMs), -1),
      addDays(new Date(maxMs), 2),
    );
  }, [rawVisibleEvents, visibleDays, miniMatrix, monthMatrix]);

  const upcomingWindowEvents = useMemo(
    () => expandEventsForRange(rawVisibleEvents, addDays(today, -1), addDays(today, 15)),
    [rawVisibleEvents, today],
  );

  const busyDateKeys = useMemo(() => {
    const set = new Set<string>();
    for (const ev of visibleEvents) {
      set.add(
        ev.is_all_day
          ? formatUtcDateKey(ev.start_at)
          : formatLocalDateKey(new Date(ev.start_at)),
      );
    }
    return set;
  }, [visibleEvents]);

  const upNext = useMemo(
    () => findUpNextEvent(upcomingWindowEvents, now.getTime()),
    [upcomingWindowEvents, now],
  );

  const comingUp = useMemo(() => {
    const tomorrow = addDays(today, 1);
    const horizonEnd = addDays(today, 14);
    const horizonEndKey = formatLocalDateKey(horizonEnd);
    const tomorrowKey = formatLocalDateKey(tomorrow);
    const active = upcomingWindowEvents
      .filter((ev) => {
        if (ev.status === "cancelled" || ev.self_rsvp === "declined") return false;
        if (ev.is_all_day) {
          const startKey = formatUtcDateKey(ev.start_at);
          if (!startKey) return false;
          const endKey = formatUtcDateKey(ev.end_at);
          const isOngoingOrFuture = endKey > startKey ? endKey > todayKey : startKey >= todayKey;
          return isOngoingOrFuture && startKey <= horizonEndKey;
        }
        return (
          new Date(ev.end_at).getTime() > nowMs &&
          new Date(ev.start_at).getTime() < addDays(horizonEnd, 1).getTime()
        );
      })
      .sort((a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime());

    const todayList = active.filter((ev) => eventOccursOnLocalDay(ev, today));
    const needsRsvp = active.filter((ev) => ev.self_rsvp === "needs_action").slice(0, 6);
    const later = active
      .filter((ev) => {
        if (eventOccursOnLocalDay(ev, today)) return false;
        const key = ev.is_all_day
          ? formatUtcDateKey(ev.start_at)
          : formatLocalDateKey(new Date(ev.start_at));
        return key >= tomorrowKey && key <= horizonEndKey;
      })
      .slice(0, 12);

    return { todayList, needsRsvp, later };
  }, [upcomingWindowEvents, today, todayKey, nowMs]);

  const defaultCalendarId = calendarConfig?.default_calendar_id ?? null;

  const parsedQuickAdd = useMemo(
    () =>
      parseNaturalEventInput(
        quickAddInput,
        anchorDate,
        calendars,
        allEvents,
        defaultCalendarId,
      ),
    [quickAddInput, anchorDate, calendars, allEvents, defaultCalendarId],
  );

  const activeSecondaryTzs = useMemo(
    () =>
      enabledSecondaryTzIds
        .map((id) => resolveSecondaryTimezone(id, anchorDate))
        .filter((tz): tz is NonNullable<typeof tz> => tz !== null)
        .map((tz) => ({
          ...tz,
          offsetDeltaHours: getTimezoneDeltaHours(tz.iana, anchorDate),
        })),
    [enabledSecondaryTzIds, anchorDate],
  );
  const allSecondaryTzsWithDelta = useMemo(() => {
    const seen = new Set<string>();
    const combined = [...DEFAULT_SECONDARY_TIMEZONES];
    for (const tz of combined) seen.add(tz.id);
    for (const id of enabledSecondaryTzIds) {
      if (seen.has(id)) continue;
      const resolved = resolveSecondaryTimezone(id, anchorDate);
      if (resolved && !seen.has(resolved.id)) {
        seen.add(resolved.id);
        combined.push(resolved);
      }
    }
    return combined.map((tz) => ({
      ...tz,
      offsetDeltaHours: getTimezoneDeltaHours(tz.iana, anchorDate),
    }));
  }, [enabledSecondaryTzIds, anchorDate]);

  const defaultHourHeightPx = dense ? 42 : 54;
  const hourHeightPx = customHourHeightPx ?? defaultHourHeightPx;
  const hourHeightRef = useRef(hourHeightPx);
  hourHeightRef.current = hourHeightPx;
  const isTimeGrid = viewMode !== "month" && viewMode !== "agenda";

  // Anchor vertical scroll around pointer Y when Cmd/Ctrl + wheel zooms hour height.
  useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current;
    const el = gridScrollRef.current;
    if (!anchor || !el) return;
    pendingScrollAnchorRef.current = null;
    const totalNextHeight = hourHeightPx * (GRID_END_HOUR - GRID_START_HOUR);
    el.scrollTop = Math.max(0, anchor.gridRatioY * totalNextHeight - anchor.pointerOffsetY);
  }, [hourHeightPx]);

  useEffect(() => {
    const el = gridScrollRef.current;
    if (!el || !isTimeGrid) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 480 : 1;
      const dy = e.deltaY * scale;
      if (dy === 0) return;
      const prev = hourHeightRef.current;
      const next = Math.max(
        MIN_HOUR_HEIGHT_PX,
        Math.min(MAX_HOUR_HEIGHT_PX, Math.round(prev * Math.exp(-dy * 0.0025))),
      );
      if (next === prev) return;
      const rect = el.getBoundingClientRect();
      const pointerOffsetY = e.clientY - rect.top;
      const totalPrevHeight = prev * (GRID_END_HOUR - GRID_START_HOUR);
      if (!pendingScrollAnchorRef.current && totalPrevHeight > 0) {
        pendingScrollAnchorRef.current = {
          pointerOffsetY,
          gridRatioY: (el.scrollTop + pointerOffsetY) / totalPrevHeight,
        };
      }
      hourHeightRef.current = next;
      setCustomHourHeightPx(next);
      try {
        localStorage.setItem(HOUR_HEIGHT_STORAGE_KEY, String(next));
      } catch {
        // Ignore storage errors in restricted environments.
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [isTimeGrid]);

  // Cancel incompatible active pointer gestures when leaving Share Times or the time grid.
  useEffect(() => {
    const hasShare = Boolean(shareDragStateRef.current);
    const hasEventGesture = Boolean(dragStateRef.current || resizeStateRef.current);
    if ((hasShare && (!shareMode || !isTimeGrid)) || (hasEventGesture && (shareMode || !isTimeGrid))) {
      cancelActiveGesture(true);
    }
  }, [shareMode, isTimeGrid, cancelActiveGesture]);

  const handleResetZoom = useCallback(() => {
    pendingScrollAnchorRef.current = null;
    setCustomHourHeightPx(null);
    try {
      localStorage.removeItem(HOUR_HEIGHT_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }, []);
  const hours = useMemo(
    () =>
      Array.from(
        { length: GRID_END_HOUR - GRID_START_HOUR },
        (_, idx) => GRID_START_HOUR + idx,
      ),
    [],
  );

  const stepPeriod = useCallback(
    (delta: 1 | -1) => {
      setPeriodSlide((prev) => ({ seq: prev.seq + 1, dir: delta }));
      setAnchorDate((prev) => {
        if (viewMode === "month") {
          return new Date(prev.getFullYear(), prev.getMonth() + delta, 1);
        }
        const daysStep = customDayCount ?? (viewMode === "day" ? 1 : viewMode === "3day" ? 3 : 7);
        return addDays(prev, delta * daysStep);
      });
    },
    [viewMode, customDayCount],
  );

  const jumpToday = useCallback(() => {
    const t = startOfLocalDay(new Date());
    setAnchorDate(t);
    setMiniMonthAnchor(t);
  }, []);

  const openQuickAdd = useCallback((prefill = "") => {
    pendingFocusEventIdRef.current = null;
    setQuickAddInput(prefill);
    setQuickAddCalendarOverride(null);
    setQuickAddOpen(true);
    window.setTimeout(() => quickAddInputRef.current?.focus(), 0);
  }, []);

  const quickAddExplicitTag = /\/[a-z0-9_-]+/i.test(quickAddInput);
  const effectiveQuickAddCalendarId = useMemo(() => {
    if (
      !quickAddExplicitTag &&
      quickAddCalendarOverride &&
      writableCalendars.some((c) => c.id === quickAddCalendarOverride)
    ) {
      return quickAddCalendarOverride;
    }
    return parsedQuickAdd.calendarId;
  }, [quickAddExplicitTag, quickAddCalendarOverride, writableCalendars, parsedQuickAdd.calendarId]);

  const handleCommitQuickAdd = useCallback(async () => {
    if (!quickAddInput.trim()) return;
    const p = parsedQuickAdd;
    const targetCalendarId = effectiveQuickAddCalendarId;
    if (!targetCalendarId) {
      showToast("Connect Google Calendar or a CalDAV calendar in Settings first.");
      return;
    }
    try {
      const created = await api.createEvent({
        calendar_id: targetCalendarId,
        title: p.title,
        location: p.location,
        start_at: p.startAt.toISOString(),
        end_at: p.endAt.toISOString(),
        timezone: localTzIana,
        is_all_day: false,
        self_rsvp: "accepted",
      });
      setQuickAddOpen(false);
      setQuickAddInput("");
      setQuickAddCalendarOverride(null);
      setInspectorAnchor(null);
      setInspectorPos(null);
      setSelectedEventId(created.id);
      setInspectorOpen(true);
      onEventsChanged?.();
      showToast(`Created "${created.title}"`, {
        message: `Created "${created.title}"`,
        undo: async () => {
          try {
            await api.deleteEvent(created.id);
            onEventsChanged?.();
          } catch (err) {
            showToast(formatErrorMessage(err, "Could not undo event creation."));
          }
        },
      });
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not create event."));
    }
  }, [
    quickAddInput,
    parsedQuickAdd,
    effectiveQuickAddCalendarId,
    api,
    localTzIana,
    onEventsChanged,
    showToast,
    formatErrorMessage,
  ]);

  const handleToggleCalendarVisible = useCallback(
    async (cal: Calendar) => {
      try {
        await api.updateCalendar({ id: cal.id, is_visible: !cal.is_visible });
        onCalendarsChanged?.();
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not update calendar visibility."));
      }
    },
    [api, onCalendarsChanged, showToast, formatErrorMessage],
  );

  const handleDiscardDraft = useCallback((closeInspector = true) => {
    setDraftEvent(null);
    setEditingTitle("");
    setEditingLocation("");
    setEditingDescription("");
    setDescGhostText(null);
    setPrivateNoteDraft("");
    setPrivateNoteSaved(false);
    setSelectedEventId((prev) => (prev === DRAFT_EVENT_ID ? null : prev));
    if (closeInspector) {
      setInspectorOpen(false);
      setInspectorAnchor(null);
      setInspectorPos(null);
    }
  }, []);

  const captureStageAnchor = useCallback((el?: HTMLElement | null): InspectorAnchorRect | null => {
    const stage = stageRef.current;
    if (!el || !stage) return null;
    const stageRect = stage.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (stageRect.width <= 0 || stageRect.height <= 0 || elRect.width <= 0 || elRect.height <= 0) {
      return null;
    }
    return {
      left: elRect.left - stageRect.left,
      top: elRect.top - stageRect.top,
      right: elRect.right - stageRect.left,
    };
  }, []);

  const openInspectorForEvent = useCallback(
    (eventId: string, anchorEl?: HTMLElement | null) => {
      const anchor = captureStageAnchor(anchorEl);
      setInspectorAnchor(anchor);
      if (!anchor) setInspectorPos(null);
      setSelectedEventId(eventId);
      setInspectorOpen(true);
    },
    [captureStageAnchor],
  );

  const handleCommitDraft = useCallback(async () => {
    if (!draftEvent || slotCreateInFlightRef.current) return;
    const title = editingTitle.trim() || "New Event";
    const locationToSave = editingLocation.trim() || null;
    const descriptionToSave = editingDescription;
    const noteToSave = privateNoteDraft;
    slotCreateInFlightRef.current = true;
    try {
      const created = await api.createEvent({
        calendar_id: draftEvent.calendar_id,
        title,
        description: descriptionToSave,
        location: locationToSave,
        start_at: draftEvent.start_at,
        end_at: draftEvent.end_at,
        timezone: draftEvent.timezone,
        is_all_day: false,
        self_rsvp: "accepted",
      });
      let noteFailed = false;
      if (noteToSave.trim()) {
        await api.setPrivateNote(created.id, noteToSave).catch(() => {
          noteFailed = true;
        });
      }
      setDraftEvent(null);
      setPendingCreatedEvents((prev) => [...prev.filter((e) => e.id !== created.id), created]);
      setEditingTitle(created.title);
      setEditingLocation(created.location ?? "");
      setEditingDescription(created.description ?? "");
      setDescGhostText(null);
      setSelectedEventId(created.id);
      setInspectorOpen(true);
      onEventsChanged?.();
      const createdMsg = noteFailed
        ? `Created "${created.title}" (private note could not be saved)`
        : `Created "${created.title}"`;
      showToast(createdMsg, {
        message: `Created "${created.title}"`,
        undo: async () => {
          try {
            await api.deleteEvent(created.id);
            setPendingCreatedEvents((prev) => prev.filter((e) => e.id !== created.id));
            setSelectedEventId((prev) => (prev === created.id ? null : prev));
            onEventsChanged?.();
          } catch (err) {
            showToast(formatErrorMessage(err, "Could not undo event creation."));
          }
        },
      });
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not create event."));
    } finally {
      slotCreateInFlightRef.current = false;
    }
  }, [draftEvent, editingTitle, editingLocation, editingDescription, privateNoteDraft, api, onEventsChanged, showToast, formatErrorMessage]);

  const handleSaveTitle = useCallback(async () => {
    if (
      !selectedEvent ||
      selectedEvent.id === DRAFT_EVENT_ID ||
      calendarById.get(selectedEvent.calendar_id)?.is_read_only
    )
      return;
    const trimmed = editingTitle.trim();
    if (!trimmed || trimmed === selectedEvent.title) return;
    const prevTitle = selectedEvent.title;
    try {
      await api.updateEvent({ id: selectedEvent.id, title: trimmed });
      setPendingCreatedEvents((prev) =>
        prev.some((e) => e.id === selectedEvent.id)
          ? prev.map((e) => (e.id === selectedEvent.id ? { ...e, title: trimmed } : e))
          : prev,
      );
      onEventsChanged?.();
      showToast(`Renamed to "${trimmed}"`, {
        message: "Rename undone",
        undo: async () => {
          try {
            await api.updateEvent({ id: selectedEvent.id, title: prevTitle });
            setPendingCreatedEvents((prev) =>
              prev.some((e) => e.id === selectedEvent.id)
                ? prev.map((e) => (e.id === selectedEvent.id ? { ...e, title: prevTitle } : e))
                : prev,
            );
            onEventsChanged?.();
          } catch (err) {
            showToast(formatErrorMessage(err, "Could not undo rename."));
          }
        },
      });
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not rename event."));
    }
  }, [selectedEvent, editingTitle, api, onEventsChanged, showToast, formatErrorMessage]);

  const cancelDescriptionGhost = useCallback(() => {
    if (descGhostTimerRef.current !== null) {
      window.clearTimeout(descGhostTimerRef.current);
      descGhostTimerRef.current = null;
    }
    if (descGhostReqIdRef.current) {
      const prevId = descGhostReqIdRef.current;
      descGhostReqIdRef.current = null;
      void onCancelDraftRequest?.(prevId)?.catch(() => {});
    }
    setDescGhostLoading(false);
  }, [onCancelDraftRequest]);

  useEffect(() => () => cancelDescriptionGhost(), [cancelDescriptionGhost]);

  const requestDescriptionGhost = useCallback(
    async (currentText: string, mode: "continuation" | "manual") => {
      if (!selectedEvent || !draftingEnabled || !onGenerateDraft) return;
      if (selectedEvent && calendarById.get(selectedEvent.calendar_id)?.is_read_only) return;
      cancelDescriptionGhost();
      const requestId = `cal-desc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      descGhostReqIdRef.current = requestId;
      setDescGhostLoading(true);
      const title = editingTitle.trim() || selectedEvent.title || "Calendar event";
      const location = editingLocation.trim() || selectedEvent.location || "";
      const attendees = selectedEvent.attendees
        .map((a) => a.display_name || a.email)
        .filter(Boolean)
        .join(", ");
      const contextLines = [
        `Event title: ${title}`,
        `Date: ${formatFullDateLabel(eventStartLocalDay(selectedEvent.start_at, selectedEvent.is_all_day))}`,
        selectedEvent.is_all_day
          ? "Time: All day"
          : `Time: ${formatEventTimeRange(selectedEvent.start_at, selectedEvent.end_at)}`,
      ];
      if (location) contextLines.push(`Location: ${location}`);
      if (attendees) contextLines.push(`Attendees: ${attendees}`);
      const isCont = mode === "continuation" && currentText.trim().length > 0;
      try {
        const resp = await onGenerateDraft({
          request_id: requestId,
          account_id: defaultAccountId,
          subject: title,
          reply_mode: "compose",
          suggestion_kind: isCont ? "continuation_ghost" : "manual",
          typed_prefix: isCont ? currentText : undefined,
          thread_context: contextLines.join("\n"),
          tone: "concise",
          prompt: isCont
            ? "Continue this calendar event description concisely (1 short sentence or a brief agenda line) directly from the cursor. Do not repeat text already written, and do not include email greetings, sign-offs, or subjects."
            : "Write a concise, helpful 1–3 line calendar event description or brief agenda for this event. Output only the description text with no email greeting or sign-off.",
        });
        if (descGhostReqIdRef.current !== requestId) return;
        const suggestion = resp.body_text ?? "";
        if (suggestion.trim()) {
          if (mode === "manual" && !currentText.trim()) {
            setEditingDescription(suggestion.trim());
            setDescGhostText(null);
          } else {
            const needsSpace =
              isCont &&
              currentText.length > 0 &&
              !/\s$/.test(currentText) &&
              !/^[\s.,!?;:)]/.test(suggestion);
            setDescGhostText(needsSpace ? ` ${suggestion.trimStart()}` : suggestion);
          }
        }
      } catch {
        // Ignore cancelled or transient ghost errors silently.
      } finally {
        if (descGhostReqIdRef.current === requestId) {
          descGhostReqIdRef.current = null;
          setDescGhostLoading(false);
        }
      }
    },
    [
      selectedEvent,
      calendarById,
      draftingEnabled,
      onGenerateDraft,
      cancelDescriptionGhost,
      editingTitle,
      editingLocation,
      defaultAccountId,
    ],
  );

  const handleDescriptionChange = useCallback(
    (nextValue: string, caretAtEnd: boolean) => {
      setEditingDescription(nextValue);
      setDescGhostText(null);
      cancelDescriptionGhost();
      if (
        caretAtEnd &&
        draftingEnabled &&
        autoDraftOnReply &&
        onGenerateDraft &&
        !(selectedEvent && calendarById.get(selectedEvent.calendar_id)?.is_read_only) &&
        nextValue.trim().length >= 3
      ) {
        descGhostTimerRef.current = window.setTimeout(() => {
          void requestDescriptionGhost(nextValue, "continuation");
        }, 650);
      }
    },
    [draftingEnabled, autoDraftOnReply, onGenerateDraft, selectedEvent, calendarById, cancelDescriptionGhost, requestDescriptionGhost],
  );

  const handleSaveLocation = useCallback(async () => {
    if (!selectedEvent || selectedEvent.id === DRAFT_EVENT_ID || calendarById.get(selectedEvent.calendar_id)?.is_read_only) return;
    const trimmed = editingLocation.trim();
    const nextLocation = trimmed || null;
    const prevLocation = selectedEvent.location ?? null;
    if (nextLocation === prevLocation) return;
    try {
      await api.updateEvent({ id: selectedEvent.id, location: nextLocation });
      setPendingCreatedEvents((prev) =>
        prev.some((e) => e.id === selectedEvent.id)
          ? prev.map((e) => (e.id === selectedEvent.id ? { ...e, location: nextLocation } : e))
          : prev,
      );
      onEventsChanged?.();
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not update location."));
    }
  }, [selectedEvent, calendarById, editingLocation, api, onEventsChanged, showToast, formatErrorMessage]);

  const handleSaveDescription = useCallback(async () => {
    if (!selectedEvent || selectedEvent.id === DRAFT_EVENT_ID || calendarById.get(selectedEvent.calendar_id)?.is_read_only) return;
    if (editingDescription === (selectedEvent.description ?? "")) return;
    try {
      await api.updateEvent({ id: selectedEvent.id, description: editingDescription });
      setPendingCreatedEvents((prev) =>
        prev.some((e) => e.id === selectedEvent.id)
          ? prev.map((e) =>
              e.id === selectedEvent.id ? { ...e, description: editingDescription } : e,
            )
          : prev,
      );
      onEventsChanged?.();
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not update description."));
    }
  }, [selectedEvent, calendarById, editingDescription, api, onEventsChanged, showToast, formatErrorMessage]);

  const handleShiftSelectedEvent = useCallback(
    async (deltaMinutes: number) => {
      if (!selectedEvent) return;
      if (
        selectedEvent.id !== DRAFT_EVENT_ID &&
        calendarById.get(selectedEvent.calendar_id)?.is_read_only
      )
        return;
      const prevStart = selectedEvent.start_at;
      const prevEnd = selectedEvent.end_at;
      const nextStart = new Date(new Date(prevStart).getTime() + deltaMinutes * 60_000).toISOString();
      const nextEnd = new Date(new Date(prevEnd).getTime() + deltaMinutes * 60_000).toISOString();
      if (selectedEvent.id === DRAFT_EVENT_ID) {
        setDraftEvent((prev) => (prev ? { ...prev, start_at: nextStart, end_at: nextEnd } : prev));
        return;
      }
      try {
        await api.updateEvent({ id: selectedEvent.id, start_at: nextStart, end_at: nextEnd });
        setOptimisticMoves((prev) => {
          if (!prev[selectedEvent.id]) return prev;
          const copy = { ...prev };
          delete copy[selectedEvent.id];
          return copy;
        });
        setPendingCreatedEvents((prev) =>
          prev.some((e) => e.id === selectedEvent.id)
            ? prev.map((e) =>
                e.id === selectedEvent.id ? { ...e, start_at: nextStart, end_at: nextEnd } : e,
              )
            : prev,
        );
        onEventsChanged?.();
        showToast(`Moved "${selectedEvent.title}"`, {
          message: "Move undone",
          undo: async () => {
            try {
              await api.updateEvent({ id: selectedEvent.id, start_at: prevStart, end_at: prevEnd });
              setOptimisticMoves((prev) => {
                if (!prev[selectedEvent.id]) return prev;
                const copy = { ...prev };
                delete copy[selectedEvent.id];
                return copy;
              });
              setPendingCreatedEvents((prev) =>
                prev.some((e) => e.id === selectedEvent.id)
                  ? prev.map((e) =>
                      e.id === selectedEvent.id
                        ? { ...e, start_at: prevStart, end_at: prevEnd }
                        : e,
                    )
                  : prev,
              );
              onEventsChanged?.();
            } catch (err) {
              showToast(formatErrorMessage(err, "Could not undo move."));
            }
          },
        });
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not move event."));
      }
    },
    [selectedEvent, api, onEventsChanged, showToast, formatErrorMessage],
  );

  const handleDuplicateEvent = useCallback(
    async (ev: CalendarEvent) => {
      if (ev.id === DRAFT_EVENT_ID) return;
      if (calendarById.get(ev.calendar_id)?.is_read_only) return;
      const shiftMs = ev.is_all_day ? 24 * 60 * 60_000 : 60 * 60_000;
      const nextStart = new Date(new Date(ev.start_at).getTime() + shiftMs).toISOString();
      const nextEnd = new Date(new Date(ev.end_at).getTime() + shiftMs).toISOString();
      try {
        const created = await api.createEvent({
          calendar_id: ev.calendar_id,
          title: ev.title,
          description: ev.description,
          location: ev.location,
          video_url: ev.video_url,
          start_at: nextStart,
          end_at: nextEnd,
          timezone: ev.timezone,
          is_all_day: ev.is_all_day,
          rrule: null,
          status: ev.status,
          self_rsvp: "accepted",
          is_timeblock: ev.is_timeblock,
        });
        setDraftEvent(null);
        setPendingCreatedEvents((prev) => [...prev.filter((e) => e.id !== created.id), created]);
        setInspectorAnchor(null);
        setInspectorPos(null);
        setSelectedEventId(created.id);
        setInspectorOpen(true);
        onEventsChanged?.();
        showToast(`Duplicated "${created.title}"`, {
          message: `Removed duplicate "${created.title}"`,
          undo: async () => {
            try {
              await api.deleteEvent(created.id);
              setPendingCreatedEvents((prev) => prev.filter((e) => e.id !== created.id));
              setSelectedEventId((prev) => (prev === created.id ? null : prev));
              onEventsChanged?.();
            } catch (err) {
              showToast(formatErrorMessage(err, "Could not undo duplicate."));
            }
          },
        });
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not duplicate event."));
      }
    },
    [api, onEventsChanged, showToast, formatErrorMessage],
  );

  const handleDeleteEvent = useCallback(
    async (snapshot: CalendarEvent, providedPrivateNote?: string) => {
      if (snapshot.id === DRAFT_EVENT_ID) {
        handleDiscardDraft(true);
        return;
      }
      if (calendarById.get(snapshot.calendar_id)?.is_read_only) {
        showToast("This calendar is read-only and cannot be modified.");
        return;
      }
      try {
        const savedPrivateNote =
          providedPrivateNote !== undefined
            ? providedPrivateNote
            : await api
                .getPrivateNote(snapshot.id)
                .then((n) => n?.markdown ?? "")
                .catch(() => "");
        await api.deleteEvent(snapshot.id);
        setDraftEvent(null);
        setOptimisticMoves((prev) => {
          if (!prev[snapshot.id]) return prev;
          const copy = { ...prev };
          delete copy[snapshot.id];
          return copy;
        });
        setPendingCreatedEvents((prev) => prev.filter((e) => e.id !== snapshot.id));
        setSelectedEventId((prev) => (prev === snapshot.id ? null : prev));
        onEventsChanged?.();
        showToast(`Deleted "${snapshot.title}"`, {
          message: `Restored "${snapshot.title}"`,
          undo: async () => {
            try {
              const recreated = await api.createEvent({
                calendar_id: snapshot.calendar_id,
                title: snapshot.title,
                description: snapshot.description,
                location: snapshot.location,
                video_url: snapshot.video_url,
                start_at: snapshot.start_at,
                end_at: snapshot.end_at,
                timezone: snapshot.timezone,
                is_all_day: snapshot.is_all_day,
                rrule: snapshot.rrule,
                status: snapshot.status,
                self_rsvp: snapshot.self_rsvp,
                organizer_email: snapshot.organizer_email,
                organizer_name: snapshot.organizer_name,
                linked_thread_id: snapshot.linked_thread_id,
                is_timeblock: snapshot.is_timeblock,
                attendees: snapshot.attendees,
                uid: snapshot.uid,
              });
              if (savedPrivateNote.trim()) {
                await api.setPrivateNote(recreated.id, savedPrivateNote);
              }
              setDraftEvent(null);
              setPendingCreatedEvents((prev) => [
                ...prev.filter((e) => e.id !== recreated.id),
                recreated,
              ]);
              setSelectedEventId(recreated.id);
              onEventsChanged?.();
            } catch (err) {
              showToast(formatErrorMessage(err, "Could not restore deleted event."));
            }
          },
        });
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not delete event."));
      }
    },
    [api, onEventsChanged, showToast, formatErrorMessage, handleDiscardDraft],
  );

  const handleDeleteSelectedEvent = useCallback(async () => {
    if (!selectedEvent) return;
    await handleDeleteEvent(selectedEvent, privateNoteDraft);
  }, [selectedEvent, privateNoteDraft, handleDeleteEvent]);

  const handleSavePrivateNote = useCallback(async () => {
    if (!selectedEvent || selectedEvent.id === DRAFT_EVENT_ID) return;
    try {
      await api.setPrivateNote(selectedEvent.id, privateNoteDraft);
      setPrivateNoteSaved(true);
    } catch (err) {
      showToast(formatErrorMessage(err, "Could not save private note."));
    }
  }, [selectedEvent, privateNoteDraft, api, showToast, formatErrorMessage]);

  const handleConfirmRsvp = useCallback(
    async (status: CalendarRsvpStatus) => {
      if (!selectedEvent || selectedEvent.id === DRAFT_EVENT_ID) return;
      try {
        await api.updateEvent({ id: selectedEvent.id, self_rsvp: status });
        setPendingRsvpConfirm(null);
        onEventsChanged?.();
        const label =
          status === "accepted" ? "Yes" : status === "tentative" ? "Maybe" : "No";
        showToast(`RSVP saved locally as ${label}`);
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not update RSVP."));
      }
    },
    [selectedEvent, api, onEventsChanged, showToast, formatErrorMessage],
  );

  const handleGridSlotClick = useCallback(
    (day: Date, hour: number, anchorEl?: HTMLElement | null) => {
      if (suppressNextEventClickRef.current) {
        suppressNextEventClickRef.current = false;
        return;
      }
      const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, 0, 0, 0);
      const end = new Date(start.getTime() + 60 * 60_000);
      if (shareMode) {
        const slotId = `${start.toISOString()}_${end.toISOString()}`;
        setShareSlots((prev) =>
          prev.some((s) => s.id === slotId)
            ? prev.filter((s) => s.id !== slotId)
            : [...prev, { id: slotId, startIso: start.toISOString(), endIso: end.toISOString() }],
        );
        return;
      }
      const targetCal = resolveDefaultCalendar(calendars, defaultCalendarId, {
        visibleOnly: visibleCalendarIds,
      });
      if (!targetCal) {
        const hasAnyWritable = Boolean(resolveDefaultCalendar(calendars, defaultCalendarId));
        showToast(
          hasAnyWritable
            ? "No visible writable calendar available."
            : "Connect Google Calendar or a CalDAV calendar in Settings first.",
        );
        return;
      }
      const nowIso = new Date().toISOString();
      const draft: CalendarEvent = {
        id: DRAFT_EVENT_ID,
        calendar_id: targetCal.id,
        uid: `${DRAFT_EVENT_ID}@local`,
        provider_event_id: null,
        title: "",
        description: "",
        location: null,
        video_url: null,
        start_at: start.toISOString(),
        end_at: end.toISOString(),
        timezone: localTzIana,
        is_all_day: false,
        rrule: null,
        status: "confirmed",
        self_rsvp: "accepted",
        organizer_email: null,
        organizer_name: null,
        linked_thread_id: null,
        is_timeblock: false,
        attendees: [],
        created_at: nowIso,
        updated_at: nowIso,
      };
      pendingFocusEventIdRef.current = DRAFT_EVENT_ID;
      setDraftEvent(draft);
      setEditingTitle("");
      setEditingLocation("");
      setEditingDescription("");
      setDescGhostText(null);
      setPrivateNoteDraft("");
      setPrivateNoteSaved(false);
      openInspectorForEvent(DRAFT_EVENT_ID, anchorEl);
    },
    [
      shareMode,
      calendars,
      defaultCalendarId,
      visibleCalendarIds,
      localTzIana,
      showToast,
      openInspectorForEvent,
    ],
  );

  // Discard an unsaved slot-click draft whenever the user clicks outside the floating popup.
  const hasDraft = Boolean(draftEvent);
  useEffect(() => {
    if (!hasDraft) return;
    const onPointerDownOutside = (e: PointerEvent) => {
      if (dragStateRef.current?.started || resizeStateRef.current?.started) return;
      const raw = e.target as Node | null;
      const el = raw instanceof Element ? raw : raw?.parentElement ?? null;
      if (
        el?.closest(
          `.cal-inspector, [data-testid="cal-event-${DRAFT_EVENT_ID}"], [data-testid="cal-toast"]`,
        )
      ) {
        return;
      }
      const clickingAnotherTarget =
        e.button === 0 &&
        Boolean(
          el?.closest(
            ".cal-hour-slot, .cal-event, .cal-allday-pill, .cal-month-ev-chip, .cal-agenda-row",
          ),
        );
      setDraftEvent(null);
      setEditingTitle("");
      setPrivateNoteDraft("");
      setSelectedEventId((prev) => (prev === DRAFT_EVENT_ID ? null : prev));
      if (!clickingAnotherTarget) {
        setInspectorOpen(false);
        setInspectorAnchor(null);
        setInspectorPos(null);
      }
    };
    document.addEventListener("pointerdown", onPointerDownOutside);
    return () => document.removeEventListener("pointerdown", onPointerDownOutside);
  }, [hasDraft]);

  const handleEventPointerDown = useCallback(
    (
      e: ReactPointerEvent<HTMLButtonElement>,
      occurrence: CalendarEvent,
      dayIndex: number,
      isReadOnly: boolean,
    ) => {
      if (e.button !== 0 || shareMode || isReadOnly || occurrence.is_all_day) return;
      const master =
        occurrence.id === DRAFT_EVENT_ID
          ? occurrence
          : (allEvents.find((ev) => ev.id === occurrence.id) ?? occurrence);
      const origStart = new Date(occurrence.start_at);
      const origEnd = new Date(occurrence.end_at);
      const origStartMinutes = origStart.getHours() * 60 + origStart.getMinutes();
      const durationMinutes = Math.max(
        SNAP_MINUTES,
        Math.round((origEnd.getTime() - origStart.getTime()) / 60_000),
      );
      const startRectTop = dayColumnsRef.current?.getBoundingClientRect().top ?? 0;
      const initial: EventDragState = {
        event: occurrence,
        masterStartMs: new Date(master.start_at).getTime(),
        masterEndMs: new Date(master.end_at).getTime(),
        origStartMs: origStart.getTime(),
        origEndMs: origEnd.getTime(),
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startRectTop,
        started: false,
        targetDayIndex: dayIndex,
        targetStartMinutes: origStartMinutes,
      };
      cancelActiveGesture(false);
      dragStateRef.current = initial;

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.style.cursor = "";
        if (dragCleanupRef.current === cleanup) {
          dragCleanupRef.current = null;
        }
      };
      dragCleanupRef.current = cleanup;

      const onMove = (ev: PointerEvent) => {
        const cur = dragStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        const dist = Math.hypot(ev.clientX - cur.startClientX, ev.clientY - cur.startClientY);
        if (!cur.started && dist < DRAG_THRESHOLD_PX) return;
        const started = true;
        if (!cur.started) {
          document.body.style.cursor = "grabbing";
          setContextMenu(null);
          if (cur.event.id !== DRAFT_EVENT_ID) {
            setInspectorOpen((open) => (open && selectedEventId === cur.event.id ? false : open));
            if (selectedEventId === cur.event.id) {
              setInspectorAnchor(null);
              setInspectorPos(null);
            }
          }
        }
        const rect = dayColumnsRef.current?.getBoundingClientRect();
        let nextDayIdx = cur.targetDayIndex;
        if (rect && rect.width > 0 && visibleDays.length > 0) {
          const colWidth = rect.width / visibleDays.length;
          nextDayIdx = Math.max(
            0,
            Math.min(visibleDays.length - 1, Math.floor((ev.clientX - rect.left) / colWidth)),
          );
        }
        const deltaY =
          ev.clientY - (rect?.top ?? cur.startRectTop) - (cur.startClientY - cur.startRectTop);
        const deltaMin = Math.round(((deltaY / hourHeightPx) * 60) / SNAP_MINUTES) * SNAP_MINUTES;
        const minStart = GRID_START_HOUR * 60;
        const maxStart = Math.max(minStart, GRID_END_HOUR * 60 - durationMinutes);
        const nextStartMin = Math.max(minStart, Math.min(maxStart, origStartMinutes + deltaMin));

        const updated: EventDragState = {
          ...cur,
          started,
          targetDayIndex: nextDayIdx,
          targetStartMinutes: nextStartMin,
        };
        dragStateRef.current = updated;
        setDragState(updated);
      };

      const onCancel = (waitForPointerUp = false) => {
        const wasStarted = Boolean(dragStateRef.current?.started);
        dragStateRef.current = null;
        setDragState(null);
        cleanup();
        if (wasStarted) {
          armSuppressNextClick(waitForPointerUp);
        }
      };

      const onPointerCancel = () => onCancel(false);

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && dragStateRef.current?.started) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          onCancel(true);
        }
      };

      const onUp = (ev: PointerEvent) => {
        const cur = dragStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        cleanup();
        dragStateRef.current = null;
        setDragState(null);
        if (!cur.started) return;

        armSuppressNextClick(false);

        const targetDay = visibleDays[cur.targetDayIndex];
        if (!targetDay) return;
        const nextOccStart = new Date(
          targetDay.getFullYear(),
          targetDay.getMonth(),
          targetDay.getDate(),
          Math.floor(cur.targetStartMinutes / 60),
          cur.targetStartMinutes % 60,
          0,
          0,
        );
        const deltaMs = nextOccStart.getTime() - cur.origStartMs;
        if (deltaMs === 0) return;

        if (dropAnimTimerRef.current) window.clearTimeout(dropAnimTimerRef.current);
        setJustDroppedEventId(cur.event.id);
        dropAnimTimerRef.current = window.setTimeout(() => setJustDroppedEventId(null), 240);

        const nextMasterStart = new Date(cur.masterStartMs + deltaMs).toISOString();
        const nextMasterEnd = new Date(cur.masterEndMs + deltaMs).toISOString();

        if (cur.event.id === DRAFT_EVENT_ID) {
          setDraftEvent((prev) =>
            prev ? { ...prev, start_at: nextMasterStart, end_at: nextMasterEnd } : prev,
          );
          return;
        }

        const prevStartIso = new Date(cur.masterStartMs).toISOString();
        const prevEndIso = new Date(cur.masterEndMs).toISOString();
        const eventId = cur.event.id;
        const eventTitle = cur.event.title;

        setOptimisticMoves((prev) => ({
          ...prev,
          [eventId]: { start_at: nextMasterStart, end_at: nextMasterEnd },
        }));
        setPendingCreatedEvents((prev) =>
          prev.some((item) => item.id === eventId)
            ? prev.map((item) =>
                item.id === eventId
                  ? { ...item, start_at: nextMasterStart, end_at: nextMasterEnd }
                  : item,
              )
            : prev,
        );

        void api
          .updateEvent({ id: eventId, start_at: nextMasterStart, end_at: nextMasterEnd })
          .then(() => {
            onEventsChanged?.();
            showToast(`Moved "${eventTitle}"`, {
              message: "Move undone",
              undo: async () => {
                try {
                  setOptimisticMoves((prev) => ({
                    ...prev,
                    [eventId]: { start_at: prevStartIso, end_at: prevEndIso },
                  }));
                  await api.updateEvent({
                    id: eventId,
                    start_at: prevStartIso,
                    end_at: prevEndIso,
                  });
                  setPendingCreatedEvents((prev) =>
                    prev.some((item) => item.id === eventId)
                      ? prev.map((item) =>
                          item.id === eventId
                            ? { ...item, start_at: prevStartIso, end_at: prevEndIso }
                            : item,
                        )
                      : prev,
                  );
                  onEventsChanged?.();
                } catch (err) {
                  setOptimisticMoves((prev) => {
                    if (
                      prev[eventId]?.start_at !== prevStartIso ||
                      prev[eventId]?.end_at !== prevEndIso
                    ) {
                      return prev;
                    }
                    const copy = { ...prev };
                    delete copy[eventId];
                    return copy;
                  });
                  showToast(formatErrorMessage(err, "Could not undo move."));
                }
              },
            });
          })
          .catch((err) => {
            setOptimisticMoves((prev) => {
              if (
                prev[eventId]?.start_at !== nextMasterStart ||
                prev[eventId]?.end_at !== nextMasterEnd
              ) {
                return prev;
              }
              const copy = { ...prev };
              delete copy[eventId];
              return copy;
            });
            setPendingCreatedEvents((prev) =>
              prev.some(
                (item) =>
                  item.id === eventId &&
                  item.start_at === nextMasterStart &&
                  item.end_at === nextMasterEnd,
              )
                ? prev.map((item) =>
                    item.id === eventId &&
                    item.start_at === nextMasterStart &&
                    item.end_at === nextMasterEnd
                      ? { ...item, start_at: prevStartIso, end_at: prevEndIso }
                      : item,
                  )
                : prev,
            );
            showToast(formatErrorMessage(err, "Could not move event."));
          });
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
    [
      shareMode,
      allEvents,
      visibleDays,
      hourHeightPx,
      api,
      onEventsChanged,
      showToast,
      formatErrorMessage,
      selectedEventId,
      armSuppressNextClick,
      cancelActiveGesture,
    ],
  );

  const handleEventResizePointerDown = useCallback(
    (
      e: ReactPointerEvent<HTMLSpanElement>,
      occurrence: CalendarEvent,
      edge: "top" | "bottom",
      isReadOnly: boolean,
    ) => {
      if (e.button !== 0 || shareMode || isReadOnly || occurrence.is_all_day) return;
      e.stopPropagation();
      e.preventDefault();
      const master =
        occurrence.id === DRAFT_EVENT_ID
          ? occurrence
          : (allEvents.find((ev) => ev.id === occurrence.id) ?? occurrence);
      const origStart = new Date(occurrence.start_at);
      const origEnd = new Date(occurrence.end_at);
      const origStartMinutes = origStart.getHours() * 60 + origStart.getMinutes();
      const durationMinutes = Math.max(
        SNAP_MINUTES,
        Math.round((origEnd.getTime() - origStart.getTime()) / 60_000),
      );
      const origEndMinutes = origStartMinutes + durationMinutes;
      const startRectTop = dayColumnsRef.current?.getBoundingClientRect().top ?? 0;

      cancelActiveGesture(false);

      const initial: EventResizeState = {
        event: occurrence,
        edge,
        masterStartMs: new Date(master.start_at).getTime(),
        masterEndMs: new Date(master.end_at).getTime(),
        origStartMinutes,
        origEndMinutes,
        pointerId: e.pointerId,
        startClientY: e.clientY,
        startRectTop,
        started: false,
        nextStartMinutes: origStartMinutes,
        nextEndMinutes: origEndMinutes,
      };
      resizeStateRef.current = initial;

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.style.cursor = "";
        if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      };
      dragCleanupRef.current = cleanup;

      const onMove = (ev: PointerEvent) => {
        const cur = resizeStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        if (!cur.started && Math.abs(ev.clientY - cur.startClientY) < 2) return;
        if (!cur.started) {
          document.body.style.cursor = "ns-resize";
          setContextMenu(null);
        }
        const rect = dayColumnsRef.current?.getBoundingClientRect();
        const deltaY =
          ev.clientY - (rect?.top ?? cur.startRectTop) - (cur.startClientY - cur.startRectTop);
        const deltaMin =
          Math.round(((deltaY / hourHeightRef.current) * 60) / SNAP_MINUTES) * SNAP_MINUTES;
        const minMin = GRID_START_HOUR * 60;
        const maxMin = GRID_END_HOUR * 60;
        const lower = Math.min(minMin, cur.origStartMinutes);
        const upper = Math.max(maxMin, cur.origEndMinutes);
        let nextStartMinutes = cur.origStartMinutes;
        let nextEndMinutes = cur.origEndMinutes;
        if (cur.edge === "top") {
          nextStartMinutes = Math.min(
            cur.origEndMinutes - SNAP_MINUTES,
            Math.max(lower, cur.origStartMinutes + deltaMin),
          );
        } else {
          nextEndMinutes = Math.max(
            cur.origStartMinutes + SNAP_MINUTES,
            Math.min(upper, cur.origEndMinutes + deltaMin),
          );
        }
        const updated: EventResizeState = {
          ...cur,
          started: true,
          nextStartMinutes,
          nextEndMinutes,
        };
        resizeStateRef.current = updated;
        setResizeState(updated);
      };

      const onCancel = (waitForPointerUp = false) => {
        const wasStarted = Boolean(resizeStateRef.current?.started);
        resizeStateRef.current = null;
        setResizeState(null);
        cleanup();
        if (wasStarted) {
          armSuppressNextClick(waitForPointerUp);
        }
      };

      const onPointerCancel = () => onCancel(false);

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && resizeStateRef.current?.started) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          onCancel(true);
        }
      };

      const onUp = (ev: PointerEvent) => {
        const cur = resizeStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        cleanup();
        resizeStateRef.current = null;
        setResizeState(null);
        if (!cur.started) return;

        armSuppressNextClick(false);

        const startDeltaMs = (cur.nextStartMinutes - cur.origStartMinutes) * 60_000;
        const endDeltaMs = (cur.nextEndMinutes - cur.origEndMinutes) * 60_000;
        if (startDeltaMs === 0 && endDeltaMs === 0) return;

        const nextMasterStart = new Date(cur.masterStartMs + startDeltaMs).toISOString();
        const nextMasterEnd = new Date(cur.masterEndMs + endDeltaMs).toISOString();

        if (cur.event.id === DRAFT_EVENT_ID) {
          setDraftEvent((prev) =>
            prev ? { ...prev, start_at: nextMasterStart, end_at: nextMasterEnd } : prev,
          );
          return;
        }

        const prevStartIso = new Date(cur.masterStartMs).toISOString();
        const prevEndIso = new Date(cur.masterEndMs).toISOString();
        const eventId = cur.event.id;
        const eventTitle = cur.event.title;

        setOptimisticMoves((prev) => ({
          ...prev,
          [eventId]: { start_at: nextMasterStart, end_at: nextMasterEnd },
        }));
        setPendingCreatedEvents((prev) =>
          prev.some((item) => item.id === eventId)
            ? prev.map((item) =>
                item.id === eventId
                  ? { ...item, start_at: nextMasterStart, end_at: nextMasterEnd }
                  : item,
              )
            : prev,
        );

        void api
          .updateEvent({ id: eventId, start_at: nextMasterStart, end_at: nextMasterEnd })
          .then(() => {
            onEventsChanged?.();
            showToast(`Resized "${eventTitle}"`, {
              message: "Resize undone",
              undo: async () => {
                try {
                  setOptimisticMoves((prev) => ({
                    ...prev,
                    [eventId]: { start_at: prevStartIso, end_at: prevEndIso },
                  }));
                  await api.updateEvent({
                    id: eventId,
                    start_at: prevStartIso,
                    end_at: prevEndIso,
                  });
                  setPendingCreatedEvents((prev) =>
                    prev.some((item) => item.id === eventId)
                      ? prev.map((item) =>
                          item.id === eventId
                            ? { ...item, start_at: prevStartIso, end_at: prevEndIso }
                            : item,
                        )
                      : prev,
                  );
                  onEventsChanged?.();
                } catch (err) {
                  setOptimisticMoves((prev) => {
                    if (
                      prev[eventId]?.start_at !== prevStartIso ||
                      prev[eventId]?.end_at !== prevEndIso
                    ) {
                      return prev;
                    }
                    const copy = { ...prev };
                    delete copy[eventId];
                    return copy;
                  });
                  showToast(formatErrorMessage(err, "Could not undo resize."));
                }
              },
            });
          })
          .catch((err) => {
            setOptimisticMoves((prev) => {
              if (
                prev[eventId]?.start_at !== nextMasterStart ||
                prev[eventId]?.end_at !== nextMasterEnd
              ) {
                return prev;
              }
              const copy = { ...prev };
              delete copy[eventId];
              return copy;
            });
            setPendingCreatedEvents((prev) =>
              prev.some(
                (item) =>
                  item.id === eventId &&
                  item.start_at === nextMasterStart &&
                  item.end_at === nextMasterEnd,
              )
                ? prev.map((item) =>
                    item.id === eventId &&
                    item.start_at === nextMasterStart &&
                    item.end_at === nextMasterEnd
                      ? { ...item, start_at: prevStartIso, end_at: prevEndIso }
                      : item,
                  )
                : prev,
            );
            showToast(formatErrorMessage(err, "Could not resize event."));
          });
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
    [
      shareMode,
      allEvents,
      api,
      onEventsChanged,
      showToast,
      formatErrorMessage,
      armSuppressNextClick,
      cancelActiveGesture,
    ],
  );

  const startSharePointerGesture = useCallback(
    (
      e: ReactPointerEvent<HTMLElement>,
      mode: "create" | "resize-top" | "resize-bottom",
      day: Date,
      dayIndex: number,
      existingSlot?: ShareTimeSlot,
      fallbackHour?: number,
    ) => {
      if (e.button !== 0 || !shareMode) return;
      if (mode !== "create") {
        e.stopPropagation();
        e.preventDefault();
      }
      const rect = dayColumnsRef.current?.getBoundingClientRect();
      const startRectTop = rect?.top ?? 0;
      const minMin = GRID_START_HOUR * 60;
      const maxMin = GRID_END_HOUR * 60;

      let anchorMinutes = (fallbackHour ?? GRID_START_HOUR) * 60;
      let origStartMinutes = anchorMinutes;
      let origEndMinutes = Math.min(maxMin, anchorMinutes + SNAP_MINUTES);
      if (existingSlot) {
        const s = new Date(existingSlot.startIso);
        const en = new Date(existingSlot.endIso);
        origStartMinutes = s.getHours() * 60 + s.getMinutes();
        origEndMinutes = Math.max(origStartMinutes + SNAP_MINUTES, en.getHours() * 60 + en.getMinutes());
        anchorMinutes = mode === "resize-top" ? origStartMinutes : origEndMinutes;
      } else if (rect && rect.height > 0) {
        const relY = Math.max(0, e.clientY - rect.top);
        const rawMin = minMin + Math.floor(((relY / hourHeightRef.current) * 60) / SNAP_MINUTES) * SNAP_MINUTES;
        anchorMinutes = Math.max(minMin, Math.min(maxMin - SNAP_MINUTES, rawMin));
        origStartMinutes = anchorMinutes;
        origEndMinutes = Math.min(maxMin, anchorMinutes + SNAP_MINUTES);
      }

      cancelActiveGesture(false);

      const initial: ShareDragState = {
        mode,
        slotId: existingSlot?.id ?? null,
        dayIndex,
        day,
        anchorMinutes,
        origStartMinutes,
        origEndMinutes,
        startMinutes: origStartMinutes,
        endMinutes: origEndMinutes,
        pointerId: e.pointerId,
        startClientY: e.clientY,
        startRectTop,
        started: false,
      };
      shareDragStateRef.current = initial;

      const cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onPointerCancel);
        window.removeEventListener("keydown", onKeyDown, true);
        document.body.style.cursor = "";
        if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
      };
      dragCleanupRef.current = cleanup;

      const onMove = (ev: PointerEvent) => {
        const cur = shareDragStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        const threshold = cur.mode === "create" ? DRAG_THRESHOLD_PX : 2;
        if (!cur.started && Math.abs(ev.clientY - cur.startClientY) < threshold) return;
        if (!cur.started) {
          document.body.style.cursor = cur.mode === "create" ? "crosshair" : "ns-resize";
          setContextMenu(null);
        }
        const curRect = dayColumnsRef.current?.getBoundingClientRect();
        const deltaY =
          ev.clientY - (curRect?.top ?? cur.startRectTop) - (cur.startClientY - cur.startRectTop);
        const deltaMin =
          Math.round(((deltaY / hourHeightRef.current) * 60) / SNAP_MINUTES) * SNAP_MINUTES;
        let startMinutes = cur.origStartMinutes;
        let endMinutes = cur.origEndMinutes;
        if (cur.mode === "create") {
          const currentMin = Math.max(minMin, Math.min(maxMin, cur.anchorMinutes + deltaMin));
          if (currentMin >= cur.anchorMinutes) {
            startMinutes = cur.anchorMinutes;
            endMinutes = Math.max(cur.anchorMinutes + SNAP_MINUTES, Math.min(maxMin, currentMin));
          } else {
            startMinutes = Math.max(minMin, currentMin);
            endMinutes = cur.anchorMinutes + SNAP_MINUTES;
          }
        } else if (cur.mode === "resize-top") {
          startMinutes = Math.max(
            minMin,
            Math.min(cur.origEndMinutes - SNAP_MINUTES, cur.origStartMinutes + deltaMin),
          );
        } else {
          endMinutes = Math.min(
            maxMin,
            Math.max(cur.origStartMinutes + SNAP_MINUTES, cur.origEndMinutes + deltaMin),
          );
        }
        const updated: ShareDragState = {
          ...cur,
          started: true,
          startMinutes,
          endMinutes,
        };
        shareDragStateRef.current = updated;
        setShareDragState(updated);
      };

      const onCancel = (waitForPointerUp = false) => {
        const wasStarted = Boolean(shareDragStateRef.current?.started);
        shareDragStateRef.current = null;
        setShareDragState(null);
        cleanup();
        if (wasStarted) {
          armSuppressNextClick(waitForPointerUp);
        }
      };

      const onPointerCancel = () => onCancel(false);

      const onKeyDown = (ev: KeyboardEvent) => {
        if (ev.key === "Escape" && shareDragStateRef.current?.started) {
          ev.preventDefault();
          ev.stopPropagation();
          ev.stopImmediatePropagation();
          onCancel(true);
        }
      };

      const onUp = (ev: PointerEvent) => {
        const cur = shareDragStateRef.current;
        if (!cur || ev.pointerId !== cur.pointerId) return;
        cleanup();
        shareDragStateRef.current = null;
        setShareDragState(null);
        if (!cur.started) return;

        armSuppressNextClick(false);

        const nextStart = new Date(
          cur.day.getFullYear(),
          cur.day.getMonth(),
          cur.day.getDate(),
          Math.floor(cur.startMinutes / 60),
          cur.startMinutes % 60,
          0,
          0,
        );
        const nextEnd = new Date(
          cur.day.getFullYear(),
          cur.day.getMonth(),
          cur.day.getDate(),
          Math.floor(cur.endMinutes / 60),
          cur.endMinutes % 60,
          0,
          0,
        );
        const nextStartIso = nextStart.toISOString();
        const nextEndIso = nextEnd.toISOString();
        const nextId = `${nextStartIso}_${nextEndIso}`;

        setShareSlots((prev) => {
          const filtered = cur.slotId ? prev.filter((s) => s.id !== cur.slotId) : prev;
          if (filtered.some((s) => s.id === nextId)) return filtered;
          return [...filtered, { id: nextId, startIso: nextStartIso, endIso: nextEndIso }];
        });
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onPointerCancel);
      window.addEventListener("keydown", onKeyDown, true);
    },
    [shareMode, armSuppressNextClick, cancelActiveGesture],
  );

  const handleStageWheel = useCallback(
    (e: ReactWheelEvent<HTMLElement>) => {
      if (e.ctrlKey || e.metaKey || quickAddOpen) return;
      const rawTarget = e.target as Node | null;
      const target =
        rawTarget instanceof HTMLElement ? rawTarget : rawTarget?.parentElement ?? null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          Boolean(target.closest(".cal-inspector")))
      ) {
        return;
      }
      const scale = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 480 : 1;
      const deltaX = e.deltaX * scale;
      const deltaY = e.deltaY * scale;
      const absX = Math.abs(deltaX);
      const absY = Math.abs(deltaY);
      const s = wheelStateRef.current;
      if (absX === 0 || absX <= absY) {
        s.accumX = 0;
        return;
      }
      const now = Date.now();
      const dir: -1 | 1 = deltaX > 0 ? 1 : -1;
      const gap = now - s.lastEventMs;

      // Reset gesture state after a pause or when the user reverses direction.
      if (gap > 180 || (s.lastDir !== 0 && dir !== s.lastDir)) {
        s.accumX = 0;
        s.lockedUntilMs = 0;
        s.awaitingRelease = false;
      }

      if (s.awaitingRelease) {
        const isNewPush = now >= s.lockedUntilMs && absX > 18 && absX > s.lastAbsDeltaX * 1.6;
        s.lastEventMs = now;
        s.lastAbsDeltaX = absX;
        if (!isNewPush) {
          return;
        }
        s.awaitingRelease = false;
        s.accumX = 0;
      }

      s.lastEventMs = now;
      s.lastAbsDeltaX = absX;
      s.lastDir = dir;
      s.accumX += deltaX;

      if (Math.abs(s.accumX) >= 48) {
        s.accumX = 0;
        s.lockedUntilMs = now + 420;
        s.awaitingRelease = true;
        stepPeriod(dir);
      }
    },
    [quickAddOpen, stepPeriod],
  );

  const handleCopySharedTimes = useCallback(
    async (insertIntoCompose = false) => {
      if (shareSlots.length === 0) return;
      try {
        const formatted = formatSharedSlotsText(shareSlots, localTzShort);
        let holdsSkipped = false;
        if (sharePlaceHolds) {
          const targetCal = resolveDefaultCalendar(calendars, defaultCalendarId);
          if (!targetCal) {
            holdsSkipped = true;
          } else {
            for (const slot of shareSlots) {
              await api.createEvent({
                calendar_id: targetCal.id,
                title: "Hold (Shared Availability)",
                start_at: slot.startIso,
                end_at: slot.endIso,
                timezone: localTzIana,
                status: "tentative",
                self_rsvp: "tentative",
              });
            }
            onEventsChanged?.();
          }
        }
        if (insertIntoCompose && onInsertSharedTimesToCompose) {
          onInsertSharedTimesToCompose(formatted);
        } else {
          await navigator.clipboard?.writeText(formatted).catch(() => {});
        }
        setShareMode(false);
        setShareSlots([]);
        const baseMessage =
          insertIntoCompose && onInsertSharedTimesToCompose
            ? `Inserted ${shareSlots.length} available slot(s) into compose`
            : `Copied ${shareSlots.length} available slot(s) (${localTzShort})`;
        showToast(
          holdsSkipped
            ? `${baseMessage} — connect Google Calendar or a CalDAV calendar in Settings to place holds.`
            : baseMessage,
        );
      } catch (err) {
        showToast(formatErrorMessage(err, "Could not share availability slots."));
      }
    },
    [
      shareSlots,
      localTzShort,
      localTzIana,
      sharePlaceHolds,
      calendars,
      defaultCalendarId,
      api,
      onEventsChanged,
      onInsertSharedTimesToCompose,
      showToast,
      formatErrorMessage,
    ],
  );

  const handleToggleSecondaryTimezone = useCallback(
    (tzId: string) => {
      const next = enabledSecondaryTzIds.includes(tzId)
        ? enabledSecondaryTzIds.filter((id) => id !== tzId)
        : [...enabledSecondaryTzIds, tzId];
      setEnabledSecondaryTzIds(next);
      onSecondaryTimezonesChange?.(next);
    },
    [enabledSecondaryTzIds, onSecondaryTimezonesChange],
  );

  const handleEventContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLElement>, ev: CalendarEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (ev.id === DRAFT_EVENT_ID || shareMode) return;
      contextMenuTriggerRef.current = e.currentTarget;
      const isKeyboard = e.clientX === 0 && e.clientY === 0;
      const anchorRect = isKeyboard ? e.currentTarget.getBoundingClientRect() : null;
      const rawX = anchorRect ? anchorRect.left + Math.min(anchorRect.width / 2, 48) : e.clientX;
      const rawY = anchorRect ? anchorRect.bottom + 4 : e.clientY;
      const margin = 8;
      const estW = 216;
      const estH = 210;
      const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
      const vh = typeof window !== "undefined" ? window.innerHeight : 800;
      setContextMenu({
        event: ev,
        x: Math.max(margin, Math.min(rawX, vw - estW - margin)),
        y: Math.max(margin, Math.min(rawY, vh - estH - margin)),
      });
    },
    [shareMode],
  );

  const hasContextMenu = Boolean(contextMenu);
  const contextMenuEventId = contextMenu?.event.id ?? null;
  const contextMenuEventStart = contextMenu?.event.start_at ?? null;
  const contextMenuX = contextMenu?.x ?? 0;
  const contextMenuY = contextMenu?.y ?? 0;

  useLayoutEffect(() => {
    if (!hasContextMenu || typeof window === "undefined") return;
    const menuEl = contextMenuRef.current;
    if (!menuEl) return;
    const width = menuEl.offsetWidth;
    const height = menuEl.offsetHeight;
    if (width <= 0 || height <= 0) return;
    const margin = 8;
    const clampedX = Math.max(margin, Math.min(contextMenuX, window.innerWidth - width - margin));
    const clampedY = Math.max(margin, Math.min(contextMenuY, window.innerHeight - height - margin));
    if (clampedX !== contextMenuX || clampedY !== contextMenuY) {
      setContextMenu((prev) => (prev ? { ...prev, x: clampedX, y: clampedY } : null));
    }
  }, [hasContextMenu, contextMenuEventId, contextMenuEventStart, contextMenuX, contextMenuY]);

  useEffect(() => {
    if (!hasContextMenu) return;
    const firstItem = contextMenuRef.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled)',
    );
    firstItem?.focus();
  }, [hasContextMenu, contextMenuEventId, contextMenuEventStart]);

  useEffect(() => {
    if (!hasContextMenu) return;
    const close = () => setContextMenu(null);
    const onPointerDown = (e: PointerEvent) => {
      const raw = e.target as Node | null;
      const el = raw instanceof Element ? raw : raw?.parentElement ?? null;
      if (el?.closest(".cal-context-menu")) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        close();
        contextMenuTriggerRef.current?.focus();
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const items = Array.from(
          contextMenuRef.current?.querySelectorAll<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)',
          ) ?? [],
        );
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : items.length - 1) : (curIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("scroll", close, true);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [hasContextMenu]);

  useEffect(() => {
    if (dragState?.started) {
      setContextMenu(null);
    }
  }, [dragState?.started]);

  const handleCloseInspector = useCallback(() => {
    setDraftEvent(null);
    setInspectorOpen(false);
    setSelectedEventId(null);
    setInspectorAnchor(null);
    setInspectorPos(null);
  }, []);

  // Position the floating Event Inspector next to the clicked event/slot inside .cal-stage.
  useLayoutEffect(() => {
    if (!inspectorOpen || !inspectorAnchor || !selectedEvent) {
      setInspectorPos(null);
      return;
    }
    const stage = stageRef.current;
    const pop = inspectorRef.current;
    if (!stage || !pop) return;
    const stageW = stage.clientWidth;
    const stageH = stage.clientHeight;
    if (stageW <= 0 || stageH <= 0) return;
    const popW = pop.offsetWidth || 324;
    const popH = pop.offsetHeight || 360;
    const topbarEl = stage.querySelector<HTMLElement>(".cal-topbar");
    const topbarH = topbarEl?.offsetHeight || 44;
    const gap = 12;
    const margin = 12;

    const spaceRight = stageW - inspectorAnchor.right - margin - gap;
    const spaceLeft = inspectorAnchor.left - margin - gap;
    let side: "right" | "left" | "center";
    let left: number;
    if (spaceRight >= popW) {
      side = "right";
      left = Math.round(inspectorAnchor.right + gap);
    } else if (spaceLeft >= popW) {
      side = "left";
      left = Math.round(inspectorAnchor.left - gap - popW);
    } else {
      side = "center";
      left = Math.max(margin, Math.round((stageW - popW) / 2));
    }
    const top = Math.round(
      Math.max(topbarH + margin, Math.min(inspectorAnchor.top, stageH - popH - margin)),
    );
    setInspectorPos((prev) =>
      prev && prev.left === left && prev.top === top && prev.side === side
        ? prev
        : { left, top, side },
    );
  }, [inspectorOpen, inspectorAnchor, selectedEvent?.id]);

  // Keyboard shortcuts scoped to Calendar mode
  useEffect(() => {
    const clearGChord = () => {
      if (pendingGChordRef.current) {
        window.clearTimeout(pendingGChordRef.current);
        pendingGChordRef.current = null;
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable = Boolean(
        target &&
          (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) ||
            target.isContentEditable),
      );

      // Global: Cmd+, / Ctrl+, opens Settings
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key === ",") {
        e.preventDefault();
        clearGChord();
        onOpenSettings();
        return;
      }
      // macOS: Cmd+1 returns to Mail without conflicting with Ctrl+0..9 account shortcuts
      if (!win && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && e.key === "1") {
        e.preventDefault();
        clearGChord();
        onSwitchToMail();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "j") {
        const joinTarget = upNext?.event.video_url ?? selectedEvent?.video_url;
        if (joinTarget) {
          e.preventDefault();
          void api.openVideoUrl(joinTarget);
        }
        return;
      }
      if (e.key === "Escape") {
        clearGChord();
        if (shortcutsHudOpen) {
          setShortcutsHudOpen(false);
          return;
        }
        if (quickAddOpen) {
          setQuickAddOpen(false);
          return;
        }
        if (shareMode) {
          setShareMode(false);
          setShareSlots([]);
          return;
        }
        if (inspectorOpen) {
          handleCloseInspector();
          return;
        }
      }
      if (shortcutsHudOpen) return;
      if (isEditable || e.metaKey || e.ctrlKey || e.altKey) return;
      const inTablist = target instanceof Element && Boolean(target.closest('[role="tablist"]'));

      const k = e.key.toLowerCase();
      if (pendingGChordRef.current) {
        clearGChord();
        if (k === "i" || k === "m") {
          e.preventDefault();
          onSwitchToMail();
          return;
        }
        if (k === "c") {
          e.preventDefault();
          return;
        }
      }
      if (k === "g" && !e.shiftKey) {
        pendingGChordRef.current = window.setTimeout(() => {
          pendingGChordRef.current = null;
        }, 1200);
        return;
      }
      if (k === "t") {
        e.preventDefault();
        jumpToday();
      } else if (k === "j" || (e.key === "ArrowRight" && !inTablist)) {
        e.preventDefault();
        stepPeriod(1);
      } else if (k === "k" || (e.key === "ArrowLeft" && !inTablist)) {
        e.preventDefault();
        stepPeriod(-1);
      } else if (k === "d") {
        setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
        setCustomDayCount(null);
        setViewMode("day");
      } else if (k === "w") {
        setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
        setCustomDayCount(null);
        setViewMode("week");
      } else if (k === "m") {
        setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
        setCustomDayCount(null);
        setViewMode("month");
      } else if (k === "a") {
        setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
        setCustomDayCount(null);
        setViewMode("agenda");
      } else if (k >= "1" && k <= "7") {
        const count = Number(k);
        setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
        setCustomDayCount(count);
        setViewMode(count === 1 ? "day" : count === 3 ? "3day" : "week");
      } else if (k === "c" || k === "q") {
        e.preventDefault();
        openQuickAdd();
      } else if (k === "s") {
        e.preventDefault();
        setShareMode((prev) => !prev);
      } else if (k === "i") {
        if (inspectorOpen) {
          handleCloseInspector();
        } else {
          setInspectorAnchor(null);
          setInspectorPos(null);
          setInspectorOpen(true);
        }
      } else if (e.key === "?") {
        e.preventDefault();
        setShortcutsHudOpen((open) => !open);
      } else if (k === "l") {
        onToggleTheme();
      } else if (k === "z" && toast?.undoAction) {
        e.preventDefault();
        void toast.undoAction.undo().then(() => setToast(null));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearGChord();
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [
    win,
    onOpenSettings,
    onSwitchToMail,
    upNext,
    selectedEvent,
    api,
    quickAddOpen,
    shortcutsHudOpen,
    calendarsOpen,
    shareMode,
    inspectorOpen,
    handleCloseInspector,
    jumpToday,
    stepPeriod,
    openQuickAdd,
    onToggleTheme,
    toast,
  ]);

  const selectedCal = selectedEvent ? calendarById.get(selectedEvent.calendar_id) : null;
  const nowMinutesFromStart =
    (now.getHours() - GRID_START_HOUR) * 60 + now.getMinutes();
  const showNowLine =
    nowMinutesFromStart >= 0 &&
    nowMinutesFromStart <= (GRID_END_HOUR - GRID_START_HOUR) * 60;
  const nowTopPercent =
    (nowMinutesFromStart / ((GRID_END_HOUR - GRID_START_HOUR) * 60)) * 100;

  return (
    <div
      className={`app-shell${activeSpace ? ` has-active-space space-preset-${activeSpace.color_preset}` : ""}`}
      data-theme={theme}
      data-active-space={activeSpace ? activeSpace.id : undefined}
      data-sidebar={sidebar}
      data-narrow={narrow || undefined}
      data-windows-chrome={hasWindowsChrome ? "true" : undefined}
      data-testid="calendar-workspace"
      style={{ "--sidebar-width": `${layout.sidebarWidth}px` } as CSSProperties}
    >
      {hasWindowsChrome && <WindowControls overlay className="inbox-window-controls" />}

      {/* Left Smoked-Glass Sidebar (shared pane width with Mail) */}
      <aside id="calendar-sidebar" className="sidebar" aria-label="Calendar Navigation">
        <div
          className="titlebar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
          onDoubleClick={toggleWindowMaximizeOnDoubleClick}
        >
          <div className="brand-tag">
            <HearthEmblem />
            <span>Hearth Mail</span>
          </div>
        </div>

        {/* Primary CTA */}
        <div className="sidebar-top-actions">
          <button
            type="button"
            className="btn-compose"
            data-testid="calendar-new-event-btn"
            onClick={() => openQuickAdd()}
            title="New Event (C)"
          >
            <span className="btn-compose-left">
              <Icon name="plus" size={14} />
              <span>New Event</span>
            </span>
            <KeyboardHint>C</KeyboardHint>
          </button>
        </div>

        <div className="sidebar-scroll">
          {/* Interactive Mini Month Calendar */}
          <div className="cal-mini-wrap" aria-label="Mini month calendar">
            <div className="cal-mini-head">
              <span className="cal-mini-title">{formatMonthHeading(miniMonthAnchor)}</span>
              <div className="cal-mini-nav">
                <button
                  type="button"
                  className="cal-mini-nav-btn"
                  aria-label="Previous month"
                  onClick={() =>
                    setMiniMonthAnchor(
                      (prev) => new Date(prev.getFullYear(), prev.getMonth() - 1, 1),
                    )
                  }
                >
                  <Icon name="chevronLeft" size={12} />
                </button>
                <button
                  type="button"
                  className="cal-mini-nav-btn"
                  aria-label="Next month"
                  onClick={() =>
                    setMiniMonthAnchor(
                      (prev) => new Date(prev.getFullYear(), prev.getMonth() + 1, 1),
                    )
                  }
                >
                  <Icon name="chevronRight" size={12} />
                </button>
              </div>
            </div>
            <div className="cal-mini-grid tabular">
              {(weekStartsOn === "sunday"
                ? ["S", "M", "T", "W", "T", "F", "S"]
                : ["M", "T", "W", "T", "F", "S", "S"]
              ).map((d, i) => (
                <span key={`${d}-${i}`} className="cal-mini-dow">
                  {d}
                </span>
              ))}
              {miniMatrix.map(({ date, inMonth }) => {
                const key = formatLocalDateKey(date);
                const isTodayCell = isSameLocalDay(date, today);
                const inRange = visibleDays.some((vd) => isSameLocalDay(vd, date));
                const hasEv = busyDateKeys.has(key);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`cal-mini-day ${!inMonth ? "is-outside" : ""} ${inRange ? "is-in-range" : ""} ${isTodayCell ? "is-today" : ""} ${hasEv ? "has-events" : ""}`}
                    onClick={() => setAnchorDate(date)}
                    aria-label={formatFullDateLabel(date)}
                  >
                    {date.getDate()}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Time Zones (collapsed by default) */}
          <div className="cal-section-head">
            <button
              type="button"
              className="cal-section-toggle"
              aria-expanded={timeZonesOpen}
              data-testid="cal-timezones-toggle"
              onClick={() => setTimeZonesOpen((o) => !o)}
            >
              <Icon name={timeZonesOpen ? "chevronDown" : "chevronRight"} size={12} />
              <span className="type-caps">Time Zones</span>
            </button>
            <span className="cal-section-count tabular">
              {1 + activeSecondaryTzs.length}
            </span>
          </div>
          {timeZonesOpen && (
            <>
              <div className="nav-item active">
                <span className="nav-item-left">
                  <Icon name="globe" size={14} />
                  <span className="truncate">{localTzShort} (Local)</span>
                </span>
                <span className="cal-tz-offset">Now</span>
              </div>
              {allSecondaryTzsWithDelta.map((tz) => {
                const on = enabledSecondaryTzIds.includes(tz.id);
                return (
                  <button
                    key={tz.id}
                    type="button"
                    className="nav-item"
                    data-testid={`cal-sidebar-tz-${tz.id}`}
                    aria-pressed={on}
                    onClick={() => handleToggleSecondaryTimezone(tz.id)}
                  >
                    <span className="nav-item-left">
                      <span className={`cal-check-box ${on ? "is-checked" : ""}`}>
                        {on && <Icon name="check" size={12} />}
                      </span>
                      <span className="truncate">{tz.label}</span>
                    </span>
                    <span className="cal-tz-offset tabular">
                      {tz.offsetDeltaHours >= 0
                        ? `+${tz.offsetDeltaHours}h`
                        : `${tz.offsetDeltaHours}h`}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {/* Calendars (collapsed by default) */}
          <div className="cal-section-head">
            <button
              type="button"
              className="cal-section-toggle"
              aria-expanded={calendarsOpen}
              data-testid="cal-calendars-toggle"
              onClick={() => setCalendarsOpen((o) => !o)}
            >
              <Icon name={calendarsOpen ? "chevronDown" : "chevronRight"} size={12} />
              <span className="type-caps">Calendars</span>
            </button>
            <div className="cal-section-head-right">
              <span className="cal-section-count tabular">{visibleCalendarIds.size}</span>
            </div>
          </div>

          {calendarsOpen && (
            <>
              {calendars
                .filter((c) => !c.is_local_only && c.provider !== "local")
                .map((cal) => {
                const space = cal.space_id ? spaces.find((s) => s.id === cal.space_id) : null;
                return (
                  <button
                    key={cal.id}
                    type="button"
                    className="nav-item"
                    data-testid={`calendar-toggle-${cal.id}`}
                    onClick={() => void handleToggleCalendarVisible(cal)}
                    title={`${cal.name}${cal.is_read_only ? " (Read-only)" : ""}${space ? ` · ${space.name}` : ""}`}
                  >
                    <span className="nav-item-left">
                      <span
                        className={`cal-check-box ${calendarColorClass(cal.color_preset)} ${cal.is_visible ? "is-checked" : ""}`}
                      >
                        {cal.is_visible && <Icon name="check" size={12} />}
                      </span>
                      <span className="truncate">{cal.name}</span>
                    </span>
                    {cal.is_read_only && (
                      <span className="cal-tz-offset" title="Read-only calendar">
                        Read-only
                      </span>
                    )}
                  </button>
                );
              })}

              {!calendars.some((c) => c.provider === "google") && (
                <div className="cal-sidebar-connect-row">
                  <button
                    type="button"
                    className="hearth-btn-ghost cal-sidebar-connect-btn"
                    onClick={onOpenSettings}
                    title="Connect Google Calendar in Settings → Calendar"
                    data-testid="cal-sidebar-connect-google"
                  >
                    <Icon name="calendar" size={12} />
                    <span>Connect Google Calendar</span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {updateReminder}

        {/* Mail | Calendar Mode Switcher */}
        <WorkspaceModeSwitch active="calendar" onSelectMail={onSwitchToMail} />

        {/* Shared Sidebar Footer */}
        <div className="sidebar-footer">
          <button
            type="button"
            className="settings-launch-btn"
            onClick={onOpenSettings}
            title={`Open Settings (${formatShortcut({ mod: true, key: "," })})`}
          >
            <span className="nav-item-left">
              <Icon name="settings" />
              <span>Settings</span>
            </span>
            <KeyboardHint>{formatShortcut({ mod: true, key: "," })}</KeyboardHint>
          </button>
          <div className="sidebar-footer-utils">
            <button
              type="button"
              className="btn-icon sidebar-util-btn"
              onClick={onToggleTheme}
              title="Toggle Light / Dark Theme (L)"
              aria-label="Toggle theme"
            >
              <Icon name={theme === "dark" ? "sun" : "moon"} />
            </button>
            <button
              type="button"
              className="btn-icon sidebar-util-btn"
              onClick={() => setShortcutsHudOpen((open) => !open)}
              title="Keyboard Shortcuts (?)"
              aria-label="Keyboard shortcuts"
              aria-expanded={shortcutsHudOpen}
            >
              <Icon name="help" />
            </button>
          </div>
        </div>
      </aside>

      {sidebar === "expanded" && (
        <PaneDivider
          label="Resize sidebar"
          controls="calendar-sidebar"
          cssVar="--sidebar-width"
          value={layout.sidebarWidth}
          min={180}
          max={320}
          reset={224}
          onChange={(sidebarWidth) => setLayout((prev) => ({ ...prev, sidebarWidth }))}
        />
      )}

      {/* Main Calendar Area + Collapsible Event Inspector */}
      <main className="main-area">
        <section
          ref={stageRef}
          className={`cal-stage ${dense ? "is-dense" : ""}`}
          style={
            {
              "--cal-tz-count": activeSecondaryTzs.length + 1,
              "--cal-hour-height": `${hourHeightPx}px`,
              "--cal-hour-height-dense": `${hourHeightPx}px`,
            } as CSSProperties
          }
          onWheel={handleStageWheel}
        >
          <header
            className="cal-topbar is-rightmost"
            data-tauri-drag-region
            onMouseDown={startWindowDragOnMouseDown}
            onDoubleClick={toggleWindowMaximizeOnDoubleClick}
          >
            <div className="cal-topbar-inner">
            <div className="cal-topbar-row">
            <div className="cal-topbar-group">
              <button
                type="button"
                className="pane-control pane-control-icon"
                title={
                  sidebar === "expanded"
                    ? `Collapse sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                    : `Expand sidebar (${formatShortcut({ mod: true, alt: true, key: "S" })})`
                }
                aria-label={sidebar === "expanded" ? "Collapse sidebar" : "Expand sidebar"}
                aria-expanded={sidebar === "expanded"}
                aria-controls="calendar-sidebar"
                onClick={toggleSidebar}
              >
                <Icon name="sidebar" />
              </button>
              <button
                type="button"
                className="btn-icon"
                aria-label="Previous period"
                title="Previous (K)"
                onClick={() => stepPeriod(-1)}
              >
                <Icon name="chevronLeft" size={14} />
              </button>
              <button
                type="button"
                className="hearth-btn-ghost cal-today-btn"
                onClick={jumpToday}
                aria-label="Jump to Today"
                title="Jump to Today (T)"
              >
                <span className="cal-today-icon" aria-hidden="true">
                  <Icon name="calendar" size={12} />
                </span>
                <span className="cal-btn-label">Today</span>
                <KeyboardHint subtle>T</KeyboardHint>
              </button>
              <button
                type="button"
                className="btn-icon"
                aria-label="Next period"
                title="Next (J)"
                onClick={() => stepPeriod(1)}
              >
                <Icon name="chevronRight" size={14} />
              </button>
              <h1
                className="cal-period-heading"
                aria-label={formatMonthHeading(anchorDate)}
                title={formatMonthHeading(anchorDate)}
              >
                <span className="cal-period-full" aria-hidden="true">
                  {formatMonthHeading(anchorDate)}
                </span>
                <span className="cal-period-short" aria-hidden="true">
                  {formatMonthHeadingShort(anchorDate)}
                </span>
              </h1>
              <span className="cal-week-chip tabular">W{getIsoWeekNumber(anchorDate)}</span>
            </div>

            <div className="cal-segmented" role="tablist" aria-label="Calendar view mode">
              {(
                [
                  ["day", "Day"],
                  ["3day", "3-Day"],
                  ["week", "Week"],
                  ["month", "Month"],
                  ["agenda", "Agenda"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={viewMode === mode}
                  className={`cal-seg-btn ${viewMode === mode ? "active" : ""}`}
                  data-testid={`cal-view-${mode}`}
                  onClick={() => {
                    setPeriodSlide((prev) => (prev.dir === 0 ? prev : { ...prev, dir: 0 }));
                    setCustomDayCount(null);
                    setViewMode(mode);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="cal-topbar-group">
              {hasRemoteCalendars && onSyncCaldav && (
                <button
                  type="button"
                  className="hearth-btn-ghost cal-sync-btn"
                  data-testid="cal-sync-caldav-btn"
                  disabled={syncingCaldav || localOnlyMode}
                  onClick={() => void onSyncCaldav()}
                  aria-label={
                    localOnlyMode
                      ? "Calendar sync paused while Local-only mode is enabled"
                      : syncingCaldav
                        ? "Syncing calendars…"
                        : "Sync calendars"
                  }
                  title={
                    localOnlyMode
                      ? "Calendar sync paused while Local-only mode is enabled"
                      : "Sync Google & CalDAV calendars now"
                  }
                >
                  <Icon name="sync" size={12} />
                  <span className="cal-btn-label">
                    {localOnlyMode
                      ? "Local-only"
                      : syncingCaldav
                        ? "Syncing…"
                        : "Sync"}
                  </span>
                </button>
              )}
              <button
                type="button"
                className={`hearth-btn-ghost cal-share-btn ${shareMode ? "is-active" : ""}`}
                data-testid="cal-share-times-btn"
                aria-label="Share times"
                onClick={() => {
                  setShareMode((prev) => !prev);
                  if (shareMode) setShareSlots([]);
                }}
                title="Paint available slots to share in email (S)"
              >
                <span className="cal-share-icon" aria-hidden="true">
                  <Icon name="clock" size={12} />
                </span>
                <span className="cal-btn-label">Share times</span>
                <KeyboardHint subtle>S</KeyboardHint>
              </button>
              <button
                type="button"
                className="btn-icon"
                aria-label="Toggle event inspector"
                aria-pressed={inspectorOpen}
                title="Coming Up & Event Inspector (I)"
                onClick={() => {
                  if (inspectorOpen) {
                    handleCloseInspector();
                  } else {
                    setInspectorAnchor(null);
                    setInspectorPos(null);
                    setInspectorOpen(true);
                  }
                }}
              >
                <Icon name="paneList" size={14} />
              </button>
            </div>
            </div>
            </div>
          </header>

          {/* TIME GRID VIEW (Day / 3-Day / Week / Custom N-Day) */}
          {isTimeGrid && (
            <>
              <div className="cal-grid-header">
                <div className="cal-day-headers-row">
                  <div className="cal-gutter-head">
                    {activeSecondaryTzs.map((tz) => (
                      <span key={tz.id} className="cal-tz-tag">
                        {tz.shortLabel}
                      </span>
                    ))}
                    <span className="cal-tz-tag is-primary">{localTzShort}</span>
                  </div>
                  <div
                    key={`head-${periodSlide.seq}`}
                    className={`cal-days-head-cols ${slideClass}`}
                    style={{ gridTemplateColumns: `repeat(${visibleDays.length}, 1fr)` }}
                  >
                    {visibleDays.map((day) => {
                      const isTodayCol = isSameLocalDay(day, today);
                      return (
                        <div
                          key={formatLocalDateKey(day)}
                          className={`cal-day-head ${isTodayCol ? "is-today" : ""}`}
                        >
                          <span className="cal-day-dow">{formatDayShortHeader(day)}</span>
                          <span className="cal-day-num tabular">{day.getDate()}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* All-Day Strip */}
                <div className="cal-allday-row">
                  <div className="cal-allday-gutter">All-day</div>
                  <div
                    key={`allday-${periodSlide.seq}`}
                    className={`cal-allday-cols ${slideClass}`}
                    style={{ gridTemplateColumns: `repeat(${visibleDays.length}, 1fr)` }}
                  >
                    {visibleDays.map((day) => {
                      const allDayEvs = visibleEvents.filter(
                        (ev) => ev.is_all_day && eventOccursOnLocalDay(ev, day),
                      );
                      return (
                        <div key={formatLocalDateKey(day)} className="cal-allday-cell">
                          {allDayEvs.map((ev) => {
                            const cal = calendarById.get(ev.calendar_id);
                            return (
                              <button
                                key={`${ev.id}:${ev.start_at}`}
                                type="button"
                                className={`cal-allday-pill ${calendarColorClass(cal?.color_preset ?? "cobalt")}`}
                                onClick={(e) => {
                                  openInspectorForEvent(ev.id, e.currentTarget);
                                }}
                                onContextMenu={(e) => handleEventContextMenu(e, ev)}
                              >
                                {ev.title}
                              </button>
                            );
                          })}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div ref={gridScrollRef} className="cal-grid-scroll">
                <div className="cal-grid-body">
                  {/* Dual Timezone Gutter */}
                  <div className="cal-time-gutter tabular">
                    {activeSecondaryTzs.map((tz) => (
                      <div key={tz.id} className="cal-tz-col is-secondary">
                        {hours.slice(1).map((h) => (
                          <span
                            key={h}
                            className="cal-hour-label"
                            style={{ top: `${(h - GRID_START_HOUR) * hourHeightPx}px` }}
                          >
                            {formatHourShort(h + tz.offsetDeltaHours)}
                          </span>
                        ))}
                      </div>
                    ))}
                    <div className="cal-tz-col">
                      {hours.slice(1).map((h) => (
                        <span
                          key={h}
                          className="cal-hour-label"
                          style={{ top: `${(h - GRID_START_HOUR) * hourHeightPx}px` }}
                        >
                          {formatHourShort(h)}
                        </span>
                      ))}
                      {showNowLine && visibleDays.some((d) => isSameLocalDay(d, today)) && (
                        <span
                          className="cal-now-time-pill tabular"
                          style={{ top: `${nowTopPercent}%` }}
                        >
                          {`${now.getHours()}:${String(now.getMinutes()).padStart(2, "0")}`}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Day Columns */}
                  <div
                    ref={dayColumnsRef}
                    key={`cols-${periodSlide.seq}`}
                    className={`cal-day-columns ${shareMode ? "is-share-mode" : ""} ${dragState?.started || resizeState?.started || shareDragState?.started ? "is-dragging-active" : ""} ${slideClass}`}
                    style={{ gridTemplateColumns: `repeat(${visibleDays.length}, 1fr)` }}
                  >
                    {visibleDays.map((day, dayIndex) => {
                      const isWeekend = day.getDay() === 0 || day.getDay() === 6;
                      const isTodayCol = isSameLocalDay(day, today);
                      const isDropTarget =
                        Boolean(dragState?.started) && dragState?.targetDayIndex === dayIndex;
                      const baseDayEvents = visibleEvents.filter(
                        (ev) => !ev.is_all_day && isSameLocalDay(new Date(ev.start_at), day),
                      );
                      const dayEvents =
                        draftEvent &&
                        visibleCalendarIds.has(draftEvent.calendar_id) &&
                        isSameLocalDay(new Date(draftEvent.start_at), day)
                          ? [...baseDayEvents, draftEvent]
                          : baseDayEvents;
                      const positioned = layoutDayEvents(dayEvents);
                      const dayShareSlots = shareSlots.filter((slot) =>
                        isSameLocalDay(new Date(slot.startIso), day),
                      );

                      return (
                        <div
                          key={formatLocalDateKey(day)}
                          className={`cal-day-col ${isWeekend ? "is-weekend" : ""} ${isDropTarget ? "is-drop-target" : ""}`}
                        >
                          {hours.map((h) => (
                            <div
                              key={h}
                              className={`cal-hour-slot ${h < workStartHour || h >= workEndHour ? "is-offhours" : ""}`}
                              onPointerDown={(e) => {
                                if (shareMode) {
                                  startSharePointerGesture(e, "create", day, dayIndex, undefined, h);
                                }
                              }}
                              onClick={(e) => handleGridSlotClick(day, h, e.currentTarget)}
                            />
                          ))}

                          {positioned.map((item) => {
                            const isResizing =
                              Boolean(resizeState?.started) &&
                              resizeState?.event.id === item.event.id &&
                              resizeState?.event.start_at === item.event.start_at;
                            const effStartHour =
                              isResizing && resizeState
                                ? resizeState.nextStartMinutes / 60
                                : item.startHour;
                            const effDurationHours =
                              isResizing && resizeState
                                ? (resizeState.nextEndMinutes - resizeState.nextStartMinutes) / 60
                                : item.durationHours;
                            const clampedStart = Math.max(
                              GRID_START_HOUR,
                              Math.min(GRID_END_HOUR - 0.25, effStartHour),
                            );
                            const clampedEnd = Math.max(
                              clampedStart + 0.25,
                              Math.min(GRID_END_HOUR, effStartHour + effDurationHours),
                            );
                            const cal = calendarById.get(item.event.calendar_id);
                            const topPx = (clampedStart - GRID_START_HOUR) * hourHeightPx;
                            const heightPx = Math.max(
                              20,
                              (clampedEnd - clampedStart) * hourHeightPx - 3,
                            );
                            const widthPct = 100 / item.colCount;
                            const leftPct = item.colIndex * widthPct;
                            const isSelected = item.event.id === selectedEventId;
                            const isDraft = item.event.id === DRAFT_EVENT_ID;
                            const isReadOnly = Boolean(cal?.is_read_only);
                            const isDragOrigin =
                              Boolean(dragState?.started) &&
                              dragState?.event.id === item.event.id &&
                              dragState?.event.start_at === item.event.start_at;
                            const isJustDropped = justDroppedEventId === item.event.id;
                            const displayTitle = isDraft
                              ? editingTitle.trim() || "New Event"
                              : item.event.title;
                            const displayRange =
                              isResizing && resizeState
                                ? formatEventTimeRange(
                                    new Date(
                                      day.getFullYear(),
                                      day.getMonth(),
                                      day.getDate(),
                                      Math.floor(resizeState.nextStartMinutes / 60),
                                      resizeState.nextStartMinutes % 60,
                                    ).toISOString(),
                                    new Date(
                                      day.getFullYear(),
                                      day.getMonth(),
                                      day.getDate(),
                                      Math.floor(resizeState.nextEndMinutes / 60),
                                      resizeState.nextEndMinutes % 60,
                                    ).toISOString(),
                                  )
                                : formatEventTimeRange(item.event.start_at, item.event.end_at);
                            const stateClass = [
                              "cal-event",
                              calendarColorClass(cal?.color_preset ?? "cobalt"),
                              !shareMode && !isReadOnly ? "is-draggable" : "",
                              isSelected ? "is-selected" : "",
                              isDraft ? "is-draft" : "",
                              isDragOrigin ? "is-drag-origin" : "",
                              isResizing ? "is-resizing" : "",
                              isJustDropped ? "is-just-dropped" : "",
                              heightPx >= 50 ? "is-multiline" : "",
                              item.event.self_rsvp === "needs_action" ? "is-needs-rsvp" : "",
                              item.event.self_rsvp === "tentative" || item.event.status === "tentative"
                                ? "is-tentative"
                                : "",
                              item.event.self_rsvp === "declined" ? "is-declined" : "",
                            ]
                              .filter(Boolean)
                              .join(" ");

                            return (
                              <button
                                key={`${item.event.id}:${item.event.start_at}`}
                                type="button"
                                className={stateClass}
                                data-testid={`cal-event-${item.event.id}`}
                                style={{
                                  top: `${topPx}px`,
                                  height: `${heightPx}px`,
                                  left: `calc(${leftPct}% + 3px)`,
                                  width: `calc(${widthPct}% - 6px)`,
                                }}
                                onPointerDown={(e) =>
                                  handleEventPointerDown(e, item.event, dayIndex, isReadOnly)
                                }
                                onContextMenu={(e) => handleEventContextMenu(e, item.event)}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (suppressNextEventClickRef.current) {
                                    suppressNextEventClickRef.current = false;
                                    return;
                                  }
                                  openInspectorForEvent(item.event.id, e.currentTarget);
                                }}
                              >
                                {!shareMode && !isReadOnly && (
                                  <span
                                    className="cal-resize-handle is-top"
                                    data-testid={`cal-resize-top-${item.event.id}`}
                                    aria-hidden="true"
                                    onPointerDown={(e) =>
                                      handleEventResizePointerDown(e, item.event, "top", isReadOnly)
                                    }
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                )}
                                <div className="cal-ev-head">
                                  <span className="cal-ev-title">{displayTitle}</span>
                                  {item.event.self_rsvp === "needs_action" && (
                                    <span className="cal-rsvp-dot" title="Needs RSVP" />
                                  )}
                                  {item.event.video_url && heightPx >= 36 && (
                                    <Icon name="video" size={12} />
                                  )}
                                </div>
                                {heightPx >= 34 && (
                                  <div className="cal-ev-meta tabular">{displayRange}</div>
                                )}
                                {!shareMode && !isReadOnly && (
                                  <span
                                    className="cal-resize-handle is-bottom"
                                    data-testid={`cal-resize-bottom-${item.event.id}`}
                                    aria-hidden="true"
                                    onPointerDown={(e) =>
                                      handleEventResizePointerDown(
                                        e,
                                        item.event,
                                        "bottom",
                                        isReadOnly,
                                      )
                                    }
                                    onClick={(e) => e.stopPropagation()}
                                  />
                                )}
                              </button>
                            );
                          })}

                          {shareMode &&
                            dayShareSlots.map((slot) => {
                              const isResizingSlot =
                                Boolean(shareDragState?.started) &&
                                shareDragState?.slotId === slot.id;
                              const s = new Date(slot.startIso);
                              const e = new Date(slot.endIso);
                              const startMin =
                                isResizingSlot && shareDragState
                                  ? shareDragState.startMinutes
                                  : s.getHours() * 60 + s.getMinutes();
                              const endMin =
                                isResizingSlot && shareDragState
                                  ? shareDragState.endMinutes
                                  : Math.max(startMin + SNAP_MINUTES, e.getHours() * 60 + e.getMinutes());
                              const startHr = startMin / 60;
                              const durHr = (endMin - startMin) / 60;
                              const dispStartIso = new Date(
                                day.getFullYear(),
                                day.getMonth(),
                                day.getDate(),
                                Math.floor(startMin / 60),
                                startMin % 60,
                              ).toISOString();
                              const dispEndIso = new Date(
                                day.getFullYear(),
                                day.getMonth(),
                                day.getDate(),
                                Math.floor(endMin / 60),
                                endMin % 60,
                              ).toISOString();
                              return (
                                <button
                                  key={slot.id}
                                  type="button"
                                  className={`cal-share-slot tabular ${isResizingSlot ? "is-resizing" : ""}`}
                                  data-testid="cal-share-slot"
                                  style={{
                                    top: `${(startHr - GRID_START_HOUR) * hourHeightPx}px`,
                                    height: `${Math.max(20, durHr * hourHeightPx - 3)}px`,
                                  }}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    if (suppressNextEventClickRef.current) {
                                      suppressNextEventClickRef.current = false;
                                      return;
                                    }
                                    setShareSlots((prev) => prev.filter((x) => x.id !== slot.id));
                                  }}
                                >
                                  <span
                                    className="cal-resize-handle is-top"
                                    data-testid="cal-share-resize-top"
                                    aria-hidden="true"
                                    onPointerDown={(ev) =>
                                      startSharePointerGesture(ev, "resize-top", day, dayIndex, slot)
                                    }
                                    onClick={(ev) => ev.stopPropagation()}
                                  />
                                  <span>
                                    Open · {formatEventTimeRange(dispStartIso, dispEndIso)}
                                  </span>
                                  <Icon name="close" size={12} />
                                  <span
                                    className="cal-resize-handle is-bottom"
                                    data-testid="cal-share-resize-bottom"
                                    aria-hidden="true"
                                    onPointerDown={(ev) =>
                                      startSharePointerGesture(
                                        ev,
                                        "resize-bottom",
                                        day,
                                        dayIndex,
                                        slot,
                                      )
                                    }
                                    onClick={(ev) => ev.stopPropagation()}
                                  />
                                </button>
                              );
                            })}

                          {shareMode &&
                            shareDragState?.started &&
                            shareDragState.mode === "create" &&
                            shareDragState.dayIndex === dayIndex &&
                            (() => {
                              const startHr = shareDragState.startMinutes / 60;
                              const durHr =
                                (shareDragState.endMinutes - shareDragState.startMinutes) / 60;
                              const pStart = new Date(
                                day.getFullYear(),
                                day.getMonth(),
                                day.getDate(),
                                Math.floor(shareDragState.startMinutes / 60),
                                shareDragState.startMinutes % 60,
                              ).toISOString();
                              const pEnd = new Date(
                                day.getFullYear(),
                                day.getMonth(),
                                day.getDate(),
                                Math.floor(shareDragState.endMinutes / 60),
                                shareDragState.endMinutes % 60,
                              ).toISOString();
                              return (
                                <div
                                  className="cal-share-slot is-preview tabular"
                                  data-testid="cal-share-preview"
                                  aria-hidden="true"
                                  style={{
                                    top: `${(startHr - GRID_START_HOUR) * hourHeightPx}px`,
                                    height: `${Math.max(20, durHr * hourHeightPx - 3)}px`,
                                  }}
                                >
                                  <span>Open · {formatEventTimeRange(pStart, pEnd)}</span>
                                </div>
                              );
                            })()}

                          {isTodayCol && showNowLine && (
                            <div className="cal-now-line" style={{ top: `${nowTopPercent}%` }}>
                              <span className="cal-now-dot" />
                              <span className="cal-now-bar" />
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {dragState?.started &&
                      (() => {
                        const targetDay = visibleDays[dragState.targetDayIndex];
                        if (!targetDay) return null;
                        const durationMs = Math.max(
                          SNAP_MINUTES * 60_000,
                          dragState.origEndMs - dragState.origStartMs,
                        );
                        const previewStart = new Date(
                          targetDay.getFullYear(),
                          targetDay.getMonth(),
                          targetDay.getDate(),
                          Math.floor(dragState.targetStartMinutes / 60),
                          dragState.targetStartMinutes % 60,
                          0,
                          0,
                        );
                        const previewEnd = new Date(previewStart.getTime() + durationMs);
                        const startHr = dragState.targetStartMinutes / 60;
                        const durHr = durationMs / 3_600_000;
                        const clampedEndHr = Math.min(GRID_END_HOUR, startHr + durHr);
                        const topPx = (startHr - GRID_START_HOUR) * hourHeightPx;
                        const heightPx = Math.max(24, (clampedEndHr - startHr) * hourHeightPx - 3);
                        const colPct = 100 / Math.max(1, visibleDays.length);
                        const leftPct = dragState.targetDayIndex * colPct;
                        const cal = calendarById.get(dragState.event.calendar_id);
                        const title =
                          dragState.event.id === DRAFT_EVENT_ID
                            ? editingTitle.trim() || "New Event"
                            : dragState.event.title;
                        return (
                          <div
                            className={`cal-event is-dragging ${calendarColorClass(cal?.color_preset ?? "cobalt")}`}
                            data-testid="cal-drag-preview"
                            aria-hidden="true"
                            style={{
                              top: `${topPx}px`,
                              height: `${heightPx}px`,
                              left: `calc(${leftPct}% + 3px)`,
                              width: `calc(${colPct}% - 6px)`,
                            }}
                          >
                            <div className="cal-ev-head">
                              <span className="cal-ev-title">{title}</span>
                            </div>
                            <div className="cal-ev-meta tabular">
                              {`${formatDayShortHeader(targetDay)} · ${formatEventTimeRange(
                                previewStart.toISOString(),
                                previewEnd.toISOString(),
                              )}`}
                            </div>
                          </div>
                        );
                      })()}
                  </div>
                </div>
              </div>
            </>
          )}

          {/* MONTH VIEW */}
          {viewMode === "month" && (
            <div
              key={`month-${periodSlide.seq}`}
              className={`cal-month-grid ${slideClass}`}
              data-testid="cal-month-view"
            >
              {(weekStartsOn === "sunday"
                ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
                : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
              ).map((d) => (
                <div key={d} className="cal-month-dow">
                  {d}
                </div>
              ))}
              {monthMatrix.map(({ date, inMonth }) => {
                const key = formatLocalDateKey(date);
                const dayEvs = visibleEvents.filter((ev) => eventOccursOnLocalDay(ev, date));
                return (
                  <div
                    key={key}
                    className={`cal-month-cell ${!inMonth ? "is-outside" : ""} ${isSameLocalDay(date, today) ? "is-today" : ""}`}
                  >
                    <span className="cal-month-day-num tabular">{date.getDate()}</span>
                    {dayEvs.slice(0, 3).map((ev) => {
                      const cal = calendarById.get(ev.calendar_id);
                      return (
                        <button
                          key={`${ev.id}:${ev.start_at}`}
                          type="button"
                          className={`cal-month-ev-chip ${calendarColorClass(cal?.color_preset ?? "cobalt")}`}
                          onClick={(e) => {
                            openInspectorForEvent(ev.id, e.currentTarget);
                          }}
                          onContextMenu={(e) => handleEventContextMenu(e, ev)}
                        >
                          {ev.title}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {/* AGENDA VIEW */}
          {viewMode === "agenda" && (
            <div
              key={`agenda-${periodSlide.seq}`}
              className={`cal-agenda-list ${slideClass}`}
              data-testid="cal-agenda-view"
            >
              {visibleDays.map((day) => {
                const dayEvs = visibleEvents
                  .filter((ev) => eventOccursOnLocalDay(ev, day))
                  .sort(
                    (a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime(),
                  );
                if (dayEvs.length === 0) return null;
                return (
                  <div key={formatLocalDateKey(day)} className="cal-agenda-group">
                    <div className="cal-agenda-day-title">
                      {formatFullDateLabel(day)}
                      {isSameLocalDay(day, today) ? " · Today" : ""}
                    </div>
                    {dayEvs.map((ev) => {
                      const cal = calendarById.get(ev.calendar_id);
                      return (
                        <button
                          key={`${ev.id}:${ev.start_at}`}
                          type="button"
                          className={`cal-agenda-row ${calendarColorClass(cal?.color_preset ?? "cobalt")} ${ev.id === selectedEventId ? "is-selected" : ""}`}
                          onClick={(e) => {
                            openInspectorForEvent(ev.id, e.currentTarget);
                          }}
                          onContextMenu={(e) => handleEventContextMenu(e, ev)}
                        >
                          <span className="cal-agenda-time tabular">
                            {ev.is_all_day
                              ? "All day"
                              : formatEventTimeRange(ev.start_at, ev.end_at)}
                          </span>
                          <div>
                            <div className="cal-ev-title">{ev.title}</div>
                            <div className="cal-ev-meta">
                              {cal?.name ?? "Calendar"}
                              {ev.location ? ` · ${ev.location}` : ""}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          )}

          {/* Up-Next Floating Pill (anchored inside calendar stage, never covering sidebar footer) */}
          {upNext && upNext.event.id !== dismissedUpNextId && !shareMode && (
            <div className="cal-upnext-pill" data-testid="cal-upnext-pill">
              <span className="cal-live-dot" />
              <span className="cal-upnext-label">
                <strong>{upNext.event.title}</strong>{" "}
                <span className="tabular">
                  {upNext.isLive ? "now" : `in ${upNext.minutesUntil}m`}
                </span>
              </span>
              {upNext.event.video_url && (
                <button
                  type="button"
                  className="hearth-btn-primary"
                  onClick={() => void api.openVideoUrl(upNext.event.video_url!)}
                >
                  <span>Join</span>
                  <KeyboardHint>{formatShortcut({ mod: true, key: "J" })}</KeyboardHint>
                </button>
              )}
              <button
                type="button"
                className="cal-mini-nav-btn"
                aria-label="Dismiss up next reminder"
                onClick={() => setDismissedUpNextId(upNext.event.id)}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )}

          {/* Share Times Floating Bar (anchored inside calendar stage) */}
          {shareMode && (
            <div className="cal-share-bar" data-testid="cal-share-bar">
              <strong className="cal-share-title">Share Times</strong>
              <span className="cal-share-count tabular">
                {shareSlots.length} {shareSlots.length === 1 ? "slot" : "slots"} ({localTzShort})
              </span>
              <label className="cal-share-hold-toggle">
                <input
                  type="checkbox"
                  checked={sharePlaceHolds}
                  onChange={(e) => setSharePlaceHolds(e.target.checked)}
                />
                <span>Tentative holds</span>
              </label>
              <button
                type="button"
                className="cal-send-cta"
                disabled={shareSlots.length === 0}
                onClick={() => void handleCopySharedTimes(false)}
              >
                <span>Copy slots</span>
              </button>
              {onInsertSharedTimesToCompose && (
                <button
                  type="button"
                  className="hearth-btn-primary"
                  disabled={shareSlots.length === 0}
                  onClick={() => void handleCopySharedTimes(true)}
                >
                  <span>Insert into Compose</span>
                </button>
              )}
              <button
                type="button"
                className="hearth-btn-ghost"
                onClick={() => {
                  setShareMode(false);
                  setShareSlots([]);
                }}
              >
                <span>Done</span>
                <KeyboardHint subtle>Esc</KeyboardHint>
              </button>
            </div>
          )}
          {isTimeGrid &&
            customHourHeightPx !== null &&
            customHourHeightPx !== defaultHourHeightPx && (
              <button
                type="button"
                className="cal-zoom-pill tabular"
                data-testid="cal-zoom-reset-btn"
                title="Reset calendar zoom to 100%"
                onClick={handleResetZoom}
              >
                {Math.round((hourHeightPx / defaultHourHeightPx) * 100)}%
              </button>
            )}
        {/* FLOATING EVENT INSPECTOR POPUP (anchored beside clicked event or upper-right for Coming Up) */}
        {inspectorOpen && (
          <aside
            ref={inspectorRef}
            className={`cal-inspector ${inspectorPos ? `is-anchored is-side-${inspectorPos.side}` : ""}`}
            aria-label="Event details"
            data-testid="cal-inspector"
            style={
              inspectorPos
                ? {
                    left: `${inspectorPos.left}px`,
                    top: `${inspectorPos.top}px`,
                    right: "auto",
                  }
                : undefined
            }
          >
            <div className="cal-inspector-topbar">
              {selectedEvent ? (
                <div className="cal-topbar-group">
                  <button
                    type="button"
                    className="btn-icon"
                    aria-label="Back to Coming Up"
                    title="Back to Coming Up"
                    onClick={() => {
                      setDraftEvent(null);
                      setSelectedEventId(null);
                      setInspectorAnchor(null);
                      setInspectorPos(null);
                    }}
                  >
                    <Icon name="chevronLeft" size={14} />
                  </button>
                  {isDraftSelected && writableCalendars.length > 0 ? (
                    <label className="cal-dest-picker" title="Destination calendar for new event">
                      <span
                        className={`space-dot ${calendarColorClass(selectedCal?.color_preset ?? "cobalt")}`}
                      />
                      <select
                        className="cal-dest-select"
                        aria-label="Destination calendar"
                        data-testid="cal-draft-calendar-select"
                        value={selectedEvent.calendar_id}
                        onChange={(e) => {
                          const nextCalId = e.target.value;
                          setDraftEvent((prev) =>
                            prev ? { ...prev, calendar_id: nextCalId } : prev,
                          );
                        }}
                      >
                        {writableCalendars.map((cal) => (
                          <option key={cal.id} value={cal.id}>
                            {cal.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : selectedCal ? (
                    <span className="hearth-chip">
                      <span
                        className={`space-dot ${calendarColorClass(selectedCal.color_preset)}`}
                      />
                      <span>{selectedCal.name}</span>
                      {selectedCal.is_read_only && (
                        <span className="cal-tz-offset">· Read-only</span>
                      )}
                    </span>
                  ) : (
                    <span className="type-caps">Event Details</span>
                  )}
                </div>
              ) : (
                <span className="type-caps">Coming Up</span>
              )}
              <div className="cal-topbar-group">
                {selectedEvent && !isDraftSelected && !selectedCal?.is_read_only && (
                  <button
                    type="button"
                    className="btn-icon"
                    aria-label="Delete event"
                    title="Delete event"
                    onClick={() => void handleDeleteSelectedEvent()}
                  >
                    <Icon name="trash" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="btn-icon"
                  aria-label="Close inspector"
                  title="Close (I)"
                  onClick={handleCloseInspector}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            </div>

            {selectedEvent ? (
              <>
                <div className="cal-inspector-body">
                  <input
                    ref={inspectorTitleInputRef}
                    type="text"
                    className="cal-insp-title-input"
                    value={editingTitle}
                    placeholder={isDraftSelected ? "New Event" : undefined}
                    aria-label="Event title"
                    disabled={Boolean(!isDraftSelected && selectedCal?.is_read_only)}
                    onChange={(e) => setEditingTitle(e.target.value)}
                    onBlur={() => void handleSaveTitle()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        if (isDraftSelected) {
                          void handleCommitDraft();
                        } else {
                          void handleSaveTitle();
                        }
                      }
                    }}
                  />

                  <div className="cal-insp-card">
                    <div className="cal-insp-row">
                      <Icon name="clock" size={14} />
                      <strong className="tabular">
                        {formatFullDateLabel(
                          eventStartLocalDay(selectedEvent.start_at, selectedEvent.is_all_day),
                        )}
                      </strong>
                    </div>
                    <div className="cal-insp-row tabular">
                      <span>
                        {selectedEvent.is_all_day
                          ? "All-day event"
                          : `${formatEventTimeRange(selectedEvent.start_at, selectedEvent.end_at)} · ${formatEventDuration(selectedEvent.start_at, selectedEvent.end_at)}`}
                      </span>
                    </div>
                    {!selectedEvent.is_all_day && !selectedCal?.is_read_only && (
                      <div className="cal-topbar-group">
                        <button
                          type="button"
                          className="hearth-btn-ghost"
                          onClick={() => void handleShiftSelectedEvent(-30)}
                        >
                          -30m
                        </button>
                        <button
                          type="button"
                          className="hearth-btn-ghost"
                          onClick={() => void handleShiftSelectedEvent(30)}
                        >
                          +30m
                        </button>
                      </div>
                    )}
                    <div className="cal-insp-row">
                      <Icon name="mapPin" size={14} />
                      <input
                        type="text"
                        className="cal-insp-location-input"
                        aria-label="Event location"
                        data-testid="cal-event-location-input"
                        placeholder={selectedCal?.is_read_only ? "No location" : "Add location"}
                        value={editingLocation}
                        disabled={Boolean(selectedCal?.is_read_only)}
                        onChange={(e) => setEditingLocation(e.target.value)}
                        onBlur={() => void handleSaveLocation()}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            if (isDraftSelected) {
                              void handleCommitDraft();
                            } else {
                              void handleSaveLocation();
                            }
                          }
                        }}
                      />
                    </div>
                  </div>

                  {selectedEvent.video_url && (
                    <button
                      type="button"
                      className="hearth-btn-primary"
                      onClick={() => void api.openVideoUrl(selectedEvent.video_url!)}
                    >
                      <Icon name="video" size={14} />
                      <span>Join Video Call</span>
                      <KeyboardHint>{formatShortcut({ mod: true, key: "J" })}</KeyboardHint>
                    </button>
                  )}

                  {selectedEvent.attendees.length > 0 && (
                    <div>
                      <div className="cal-insp-section-head">
                        <span className="type-caps">
                          Attendees ({selectedEvent.attendees.length})
                        </span>
                        {onEmailAttendees && (
                          <button
                            type="button"
                            className="hearth-btn-ghost"
                            onClick={() =>
                              onEmailAttendees(
                                selectedEvent.attendees.map((a) => a.email),
                                selectedEvent.title,
                              )
                            }
                          >
                            <Icon name="mail" size={12} />
                            <span>Email all</span>
                          </button>
                        )}
                      </div>
                      <div className="cal-insp-card">
                        {selectedEvent.attendees.map((att) => (
                          <div key={att.email} className="cal-attendee-row">
                            <span className="truncate">{att.display_name || att.email}</span>
                            <span className="cal-tz-offset">{att.rsvp_status}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {selectedEvent.linked_thread_id && onOpenLinkedThread && (
                    <div className="cal-insp-card">
                      <div className="cal-insp-section-head">
                        <span className="type-caps">Linked Email Thread</span>
                        <button
                          type="button"
                          className="hearth-btn-ghost"
                          onClick={() => onOpenLinkedThread(selectedEvent.linked_thread_id!)}
                        >
                          <span>Open thread</span>
                          <Icon name="popout" size={12} />
                        </button>
                      </div>
                    </div>
                  )}

                  {onPrepMeeting &&
                    (selectedEvent.attendees.length > 0 ||
                      Boolean(selectedEvent.organizer_email) ||
                      Boolean(selectedEvent.linked_thread_id)) && (
                      <div>
                        <div className="cal-insp-section-head">
                          <span className="type-caps">Meeting Prep</span>
                          <button
                            type="button"
                            className="hearth-btn-ghost"
                            disabled={prepLoading}
                            data-testid="cal-prep-meeting-btn"
                            onClick={() => void handleRunMeetingPrep()}
                          >
                            <Icon name="sparkle" size={12} />
                            <span>
                              {prepLoading ? "Reading local mail…" : "Prep from recent mail"}
                            </span>
                          </button>
                        </div>
                        {prepByEventId[selectedEvent.id] && (
                          <div className="cal-prep-box" data-testid="cal-prep-box">
                            <div className="cal-insp-section-head">
                              <strong>Recent Mail Context</strong>
                              <span className="cal-privacy-pill">
                                <Icon name="lock" size={12} />
                                <span>{prepByEventId[selectedEvent.id].privacyLabel}</span>
                              </span>
                            </div>
                            <ul className="cal-prep-list">
                              {prepByEventId[selectedEvent.id].bullets.map((bullet, idx) => (
                                <li key={idx}>{bullet}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    )}

                  {(!selectedCal?.is_read_only || Boolean(editingDescription)) && (
                    <div>
                      <div className="cal-insp-section-head">
                        <span className="type-caps">Description</span>
                        {!selectedCal?.is_read_only && draftingEnabled && onGenerateDraft && (
                          <button
                            type="button"
                            className="hearth-btn-ghost"
                            disabled={descGhostLoading}
                            data-testid="cal-desc-ai-suggest-btn"
                            onClick={() => void requestDescriptionGhost(editingDescription, "manual")}
                          >
                            <Icon name="sparkle" size={12} />
                            <span>
                              {descGhostLoading
                                ? "Suggesting…"
                                : editingDescription.trim()
                                  ? "Complete"
                                  : "Suggest"}
                            </span>
                          </button>
                        )}
                      </div>
                      <div className="cal-desc-wrap">
                        <textarea
                          className="cal-notes-textarea cal-insp-desc-textarea"
                          aria-label="Event description"
                          data-testid="cal-event-description-input"
                          placeholder={
                            selectedCal?.is_read_only
                              ? "No description"
                              : draftingEnabled && autoDraftOnReply && onGenerateDraft
                                ? "Add description… (AI autocomplete enabled, Tab to accept)"
                                : "Add description…"
                          }
                          value={editingDescription}
                          disabled={Boolean(selectedCal?.is_read_only)}
                          onChange={(e) => {
                            const caretAtEnd =
                              e.target.selectionStart === e.target.value.length &&
                              e.target.selectionEnd === e.target.value.length;
                            handleDescriptionChange(e.target.value, caretAtEnd);
                          }}
                          onBlur={() => {
                            setDescGhostText(null);
                            cancelDescriptionGhost();
                            void handleSaveDescription();
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Tab" && descGhostText) {
                              e.preventDefault();
                              const next = editingDescription + descGhostText;
                              setEditingDescription(next);
                              setDescGhostText(null);
                              cancelDescriptionGhost();
                            } else if (e.key === "Escape" && descGhostText) {
                              e.preventDefault();
                              e.stopPropagation();
                              setDescGhostText(null);
                              cancelDescriptionGhost();
                            }
                          }}
                        />
                        {descGhostText && (
                          <div
                            className="cal-desc-ghost-overlay"
                            aria-hidden="true"
                            data-testid="cal-desc-ghost-overlay"
                          >
                            <span className="cal-desc-ghost-prefix">{editingDescription}</span>
                            <span className="cal-desc-ghost-suffix">{descGhostText}</span>
                          </div>
                        )}
                      </div>
                      {descGhostText && (
                        <span className="cal-tz-offset">Press Tab to accept · Esc to dismiss</span>
                      )}
                    </div>
                  )}

                  {/* Strictly Local-Only Private Notes */}
                  <div>
                    <div className="cal-insp-section-head">
                      <span className="type-caps">Private Notes</span>
                      <span className="cal-privacy-pill">
                        <Icon name="lock" size={12} />
                        <span>{devicePrivacyCopy}</span>
                      </span>
                    </div>
                    <textarea
                      className="cal-notes-textarea"
                      aria-label="Private local-only notes"
                      placeholder="Private notes never sync to attendees or external calendars..."
                      value={privateNoteDraft}
                      onChange={(e) => {
                        setPrivateNoteDraft(e.target.value);
                        setPrivateNoteSaved(false);
                      }}
                      onBlur={() => void handleSavePrivateNote()}
                    />
                    {privateNoteSaved && (
                      <span className="cal-tz-offset">Saved locally in encrypted DB</span>
                    )}
                  </div>
                </div>

                {/* Explicit Outbound RSVP Footer (Hard Rule #1) */}
                <div className="cal-inspector-footer">
                  {isDraftSelected ? (
                    <div className="cal-draft-actions">
                      <button
                        type="button"
                        className="hearth-btn-ghost"
                        data-testid="cal-draft-cancel-btn"
                        onClick={() => handleDiscardDraft(true)}
                      >
                        <span>Cancel</span>
                        <KeyboardHint subtle>Esc</KeyboardHint>
                      </button>
                      <button
                        type="button"
                        className="hearth-btn-primary"
                        data-testid="cal-draft-save-btn"
                        onClick={() => void handleCommitDraft()}
                      >
                        <span>Save</span>
                        <KeyboardHint>↵</KeyboardHint>
                      </button>
                    </div>
                  ) : selectedEvent.attendees.length > 0 ? (
                    <>
                      <div className="cal-rsvp-group" role="group" aria-label="RSVP response">
                        <button
                          type="button"
                          className={`cal-rsvp-btn ${(pendingRsvpConfirm ?? selectedEvent.self_rsvp) === "accepted" ? "is-accepted" : ""}`}
                          onClick={() => setPendingRsvpConfirm("accepted")}
                        >
                          Yes
                        </button>
                        <button
                          type="button"
                          className={`cal-rsvp-btn ${(pendingRsvpConfirm ?? selectedEvent.self_rsvp) === "tentative" ? "is-tentative" : ""}`}
                          onClick={() => setPendingRsvpConfirm("tentative")}
                        >
                          Maybe
                        </button>
                        <button
                          type="button"
                          className={`cal-rsvp-btn ${(pendingRsvpConfirm ?? selectedEvent.self_rsvp) === "declined" ? "is-declined" : ""}`}
                          onClick={() => setPendingRsvpConfirm("declined")}
                        >
                          No
                        </button>
                      </div>
                      {pendingRsvpConfirm && (
                        <button
                          type="button"
                          className="cal-send-cta"
                          data-testid="cal-confirm-rsvp-btn"
                          onClick={() => void handleConfirmRsvp(pendingRsvpConfirm)}
                        >
                          <Icon name="check" size={14} />
                          <span>
                            Save RSVP (
                            {pendingRsvpConfirm === "accepted"
                              ? "Yes"
                              : pendingRsvpConfirm === "tentative"
                                ? "Maybe"
                                : "No"}
                            )
                          </span>
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="cal-insp-section-head">
                      <span className="cal-tz-offset">Cached locally · Private notes stay on device</span>
                      <span className="cal-privacy-pill">
                        <Icon name="lock" size={12} />
                        <span>Encrypted</span>
                      </span>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="cal-inspector-body" data-testid="cal-coming-up-view">
                {comingUp.todayList.length === 0 &&
                comingUp.needsRsvp.length === 0 &&
                comingUp.later.length === 0 ? (
                  <p className="cal-coming-up-empty">
                    All clear for the next two weeks. Click any slot or press C to add an event.
                  </p>
                ) : (
                  <>
                    {(
                      [
                        ["Today", comingUp.todayList, false],
                        ["Needs RSVP", comingUp.needsRsvp, true],
                        ["Next 14 Days", comingUp.later, true],
                      ] as const
                    ).map(([label, list, showDate]) => {
                      if (list.length === 0) return null;
                      return (
                        <div key={label} className="cal-coming-up-section">
                          <div className="type-caps">{label}</div>
                          <div className="cal-coming-up-list">
                            {list.map((ev) => {
                              const cal = calendarById.get(ev.calendar_id);
                              const evDay = eventStartLocalDay(ev.start_at, ev.is_all_day);
                              const timeLabel = ev.is_all_day
                                ? "All day"
                                : formatEventTimeRange(ev.start_at, ev.end_at);
                              const meta = showDate
                                ? `${formatFullDateLabel(evDay)} · ${timeLabel}`
                                : timeLabel;
                              return (
                                <button
                                  key={`${label}:${ev.id}:${ev.start_at}`}
                                  type="button"
                                  className="cal-coming-up-item"
                                  data-testid={`cal-coming-up-item-${ev.id}`}
                                  onClick={() => {
                                    setPeriodSlide((prev) =>
                                      prev.dir === 0 ? prev : { ...prev, dir: 0 },
                                    );
                                    setAnchorDate(evDay);
                                    setMiniMonthAnchor(evDay);
                                    setInspectorAnchor(null);
                                    setInspectorPos(null);
                                    setSelectedEventId(ev.id);
                                  }}
                                >
                                  <span
                                    className={`space-dot ${calendarColorClass(cal?.color_preset ?? "cobalt")}`}
                                  />
                                  <span className="cal-coming-up-main">
                                    <span className="cal-coming-up-title truncate">{ev.title}</span>
                                    <span className="cal-coming-up-meta tabular">{meta}</span>
                                  </span>
                                  {ev.video_url && (
                                    <Icon name="video" size={12} />
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            )}
          </aside>
        )}
        </section>
      </main>

      {/* Natural-Language Quick Add Sheet (100% Local Parser) */}
      {quickAddOpen && (
        <div
          className="cal-quickadd-scrim"
          role="dialog"
          aria-modal="true"
          aria-label="Quick add calendar event"
          data-testid="cal-quickadd-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setQuickAddOpen(false);
          }}
        >
          <div className="cal-quickadd-sheet">
            <div className="cal-quickadd-input-row">
              <Icon name="plus" size={16} />
              <input
                ref={quickAddInputRef}
                type="text"
                className="cal-quickadd-input"
                placeholder='e.g. "Coffee with Sam tomorrow 10:30-11:15am @ Blue Bottle /personal"'
                value={quickAddInput}
                onChange={(e) => setQuickAddInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCommitQuickAdd();
                  }
                  if (e.key === "Escape") setQuickAddOpen(false);
                }}
              />
              <KeyboardHint subtle>Esc</KeyboardHint>
            </div>
            <div className="cal-quickadd-chips tabular">
              <span className="hearth-chip">
                <strong>{parsedQuickAdd.title}</strong>
              </span>
              <span className="hearth-chip">
                {formatFullDateLabel(parsedQuickAdd.startAt)}
              </span>
              <span className="hearth-chip">
                {formatEventTimeRange(
                  parsedQuickAdd.startAt.toISOString(),
                  parsedQuickAdd.endAt.toISOString(),
                )}
              </span>
              {parsedQuickAdd.location && (
                <span className="hearth-chip">
                  <Icon name="mapPin" size={12} />
                  <span>{parsedQuickAdd.location}</span>
                </span>
              )}
              {writableCalendars.length > 0 && (
                <label className="hearth-chip cal-dest-picker" title="Destination calendar">
                  <span
                    className={`space-dot ${calendarColorClass(
                      calendarById.get(effectiveQuickAddCalendarId)?.color_preset ?? "cobalt",
                    )}`}
                  />
                  <select
                    className="cal-dest-select"
                    aria-label="Destination calendar"
                    data-testid="cal-quickadd-calendar-select"
                    value={effectiveQuickAddCalendarId}
                    onChange={(e) => setQuickAddCalendarOverride(e.target.value)}
                  >
                    {writableCalendars.map((cal) => (
                      <option key={cal.id} value={cal.id}>
                        {cal.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {parsedQuickAdd.hasConflict ? (
                <span className="cal-conflict-pill">
                  <Icon name="warning" size={12} />
                  <span>Overlaps {parsedQuickAdd.conflictTitle}</span>
                </span>
              ) : (
                <span className="cal-privacy-pill">
                  <Icon name="check" size={12} />
                  <span>Slot is free</span>
                </span>
              )}
            </div>
            <div className="cal-quickadd-footer">
              <span className="cal-privacy-pill">
                <Icon name="lock" size={12} />
                <span>Parsed locally · {devicePrivacyCopy}</span>
              </span>
              <div className="cal-topbar-group">
                <button
                  type="button"
                  className="hearth-btn-ghost"
                  onClick={() => setQuickAddOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="hearth-btn-primary"
                  data-testid="cal-quickadd-submit"
                  onClick={() => void handleCommitQuickAdd()}
                >
                  <span>Add event</span>
                  <KeyboardHint>↵</KeyboardHint>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Event Context Menu (Right-click / Shift+F10) */}
      {contextMenu &&
        (() => {
          const ev = contextMenu.event;
          const cal = calendarById.get(ev.calendar_id);
          const isReadOnly = Boolean(cal?.is_read_only);
          const hasAttendees = ev.attendees.length > 0 && Boolean(onEmailAttendees);
          const close = () => setContextMenu(null);
          return (
            <div
              ref={contextMenuRef}
              className="cal-context-menu"
              role="menu"
              aria-label="Event actions"
              data-testid="cal-event-context-menu"
              style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
            >
              <button
                type="button"
                role="menuitem"
                className="cal-context-item"
                data-testid="cal-ctx-open"
                onClick={() => {
                  setDraftEvent(null);
                  openInspectorForEvent(ev.id, contextMenuTriggerRef.current);
                  close();
                }}
              >
                <Icon name="paneList" size={14} />
                <span>Open details</span>
              </button>
              {ev.video_url && (
                <button
                  type="button"
                  role="menuitem"
                  className="cal-context-item"
                  data-testid="cal-ctx-join"
                  onClick={() => {
                    void api.openVideoUrl(ev.video_url!);
                    close();
                  }}
                >
                  <Icon name="video" size={14} />
                  <span>Join video call</span>
                </button>
              )}
              {hasAttendees && (
                <button
                  type="button"
                  role="menuitem"
                  className="cal-context-item"
                  data-testid="cal-ctx-email"
                  onClick={() => {
                    onEmailAttendees!(
                      ev.attendees.map((a) => a.email),
                      ev.title,
                    );
                    close();
                  }}
                >
                  <Icon name="mail" size={14} />
                  <span>Email attendees</span>
                </button>
              )}
              {!isReadOnly && (
                <>
                  <div className="cal-context-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="cal-context-item"
                    data-testid="cal-ctx-duplicate"
                    onClick={() => {
                      close();
                      void handleDuplicateEvent(ev);
                    }}
                  >
                    <Icon name="copy" size={14} />
                    <span>Duplicate</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="cal-context-item is-danger"
                    data-testid="cal-ctx-delete"
                    onClick={() => {
                      close();
                      const master = allEvents.find((item) => item.id === ev.id) ?? ev;
                      void handleDeleteEvent(
                        master,
                        master.id === selectedEvent?.id ? privateNoteDraft : undefined,
                      );
                    }}
                  >
                    <Icon name="trash" size={14} />
                    <span>Delete</span>
                  </button>
                </>
              )}
            </div>
          );
        })()}

      {/* Undo Toast */}
      {toast && (
        <div className="cal-toast" role="status" aria-live="polite" data-testid="cal-toast">
          <span>{toast.message}</span>
          {toast.undoAction && (
            <button
              type="button"
              className="hearth-btn-ghost"
              onClick={() => void toast.undoAction!.undo().then(() => setToast(null))}
            >
              <span>Undo</span>
              <KeyboardHint subtle>Z</KeyboardHint>
            </button>
          )}
        </div>
      )}
      <ShortcutsHud open={shortcutsHudOpen} onClose={() => setShortcutsHudOpen(false)} />
    </div>
  );
}
