import { KeyboardHint } from "../shared/KeyboardHint";
import { HtmlEmailBody } from "./HtmlEmailBody";
import { hasRenderableHtml } from "./htmlEmail";
import { Icon, type IconName } from "../shared/Icon";
import { isAltGraph } from "../shared/platform";
import { startWindowDragOnMouseDown } from "../shared/windowDrag";
import { isModalOrPopoverTarget } from "../inbox/useInboxShortcuts";
import {
  DEFAULT_TWO_PANE_EMAIL_ZOOM,
  MAX_TWO_PANE_EMAIL_ZOOM,
  MIN_TWO_PANE_EMAIL_ZOOM,
  TWO_PANE_EMAIL_ZOOM_STEP,
  clampTwoPaneEmailZoom,
  normalizeDarkEmailSenderKey,
} from "../settings/configUtils";
import type { DarkEmailResult } from "./darkEmail";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type ReactNode,
} from "react";
import type {
  Account,
  CalendarEvent,
  CalendarRsvpStatus,
  Category,
  DarkEmailMode,
  DarkEmailSenderPref,
  FetchedThread,
  Message,
  PrivacyBadge,
  PrivacyScope,
  SmartRule,
  Thread,
} from "../../contracts";
import {
  buildCollapsedMessagePreview,
  formatEmailAddress,
  formatSenderShort,
  formatTimestamp,
  getInitials,
  renderSafeEmailBody,
} from "./sanitize";
import "./thread.css";
import "./readerFeedback.css";
import { AttachmentSection } from "./AttachmentSection";
import { ThreadSummaryCard } from "./ThreadSummaryCard";
import { VerificationCodeCard } from "./VerificationCodeCard";
import { extractVerificationCodeFromMessages } from "./verificationCode";
import {
  ThreadInviteCard,
  extractInviteFromMessages,
  type ExtractedThreadInvite,
} from "../calendar";
import type { ReplyMode } from "../compose/helpers";
import { archiveToggleKind } from "../inbox/inboxState";
import { formatSnoozeIso } from "../inbox/snoozeTime";
import { resolveThreadUnsubscribeInfo } from "./unsubscribe";
import type {
  QuickReplySuggestion,
  ThreadSummaryResponse,
  UnsubscribeInfo,
  UnsubscribeResult,
} from "../../contracts";

export const ThreadMessageActionContext = createContext<
  ((thread: Thread, message: Message, mode: ReplyMode) => void) | undefined
>(undefined);

export interface ReplySlotContext {
  thread: Thread;
  fetchedThread: FetchedThread;
  defaultActions: ReactNode;
  messages: Message[];
}

export interface ThreadViewProps {
  thread?: FetchedThread | null;
  account?: Account | null;
  category?: Category | null;
  subCategory?: Category | null;
  isLoading?: boolean;
  isPreview?: boolean;
  /** True while a rapid-archive burst is coalescing before settling onto the target thread. */
  burstSettling?: boolean;
  /** Uses a tighter settle duration when landing right after a rapid-archive burst. */
  fastEnter?: boolean;
  onRetry?: () => void;
  onArchive?: (thread: Thread) => void;
  onSnooze?: (thread: Thread) => void;
  onUnsnooze?: (thread: Thread) => void;
  onUnsubscribe?: (
    thread: Thread,
    info: UnsubscribeInfo,
    alsoArchive: boolean,
  ) => Promise<UnsubscribeResult | null | void> | void;
  onTrash?: (thread: Thread) => void;
  onMarkSpam?: (thread: Thread) => void;
  onUnmarkSpam?: (thread: Thread) => void;
  onReply?: (thread: Thread) => void;
  onReplyAll?: (thread: Thread) => void;
  onForward?: (thread: Thread) => void;
  onPopout?: (thread: Thread) => void;
  /** Open a composer targeting this exact message. */
  onMessageAction?: (thread: Thread, message: Message, mode: ReplyMode) => void;
  onToggleStar?: (thread: Thread) => void;
  onToggleUnread?: (thread: Thread) => void;
  onToggleNeedsReply?: (thread: Thread) => void;
  /** Optional control(s) folded into the leading edge of the unified 44px toolbar. */
  leadingToolbar?: ReactNode;
  /** Optional banner rendered at the top of the reader scroll region below the 44px toolbar. */
  topBanner?: ReactNode;
  /** Optional moment-of-action privacy indicator shown inside the AI category chip. */
  aiPrivacyBadge?: PrivacyBadge | null;
  /** Whether this thread is quarantined in Spam (shows Not Spam action & blocks remote images). */
  isSpam?: boolean;
  /** Whether remote images in HTML emails load automatically (default `true`). */
  loadRemoteImagesByDefault?: boolean;
  /** Resolved UI theme (`"dark" | "light"`). When omitted, observes `document.documentElement[data-theme]`. */
  theme?: "dark" | "light";
  /** Dark-mode email body adaptation mode (`"always" | "needed" | "off"`, default `"needed"`). */
  darkEmailMode?: DarkEmailMode;
  /** Slightly dim images in darkened HTML emails (default `false`). */
  darkEmailDimImages?: boolean;
  /** Per-sender dark-email preferences keyed by lowercase sender address. */
  darkEmailSenderPrefs?: Record<string, DarkEmailSenderPref>;
  /** Persist or clear (`null`) a per-sender dark-email preference. */
  onSetDarkEmailSenderPref?: (
    senderEmail: string,
    pref: DarkEmailSenderPref | null,
  ) => void;
  /** Whether reader-level global shortcuts (such as `H`) are enabled (default `true`). */
  shortcutsEnabled?: boolean;
  /** Imperative handle populated with a toggle callback for Command Palette integration. */
  toggleOriginalRef?: MutableRefObject<(() => boolean) | null>;
  /** Imperative handle populated with a summarize trigger for Command Palette integration. */
  summarizeRef?: MutableRefObject<(() => void) | null>;
  /** Optional local-first thread summarizer (`summarize_thread`). */
  onSummarizeThread?: (
    thread: Thread,
    forceRefresh: boolean,
  ) => Promise<ThreadSummaryResponse>;
  /** Opens the inline Reply composer pre-filled with a quick reply draft (Manual Send Only). */
  onUseQuickReply?: (thread: Thread, suggestion: QuickReplySuggestion) => void;
  /** Optional privacy badge shown on the Summarize trigger before invocation. */
  summaryPrivacyBadge?: PrivacyBadge | null;
  /** Reports whether the currently active message can toggle dark/original colors. */
  onActiveDarkEmailStateChange?: (state: {
    canToggle: boolean;
    showingOriginal: boolean;
  }) => void;
  /**
   * Slot/callback for embedding the Phase 1F Review-Only AI Reply composer.
   */
  renderReplySlot?: (context: ReplySlotContext) => ReactNode;
  /** Local calendar events for live free/conflict detection on inline .ics invite cards. */
  calendarEvents?: readonly CalendarEvent[];
  /** Called when the user explicitly confirms an inline invite RSVP. */
  onConfirmInviteRsvp?: (
    thread: Thread,
    invite: ExtractedThreadInvite,
    rsvp: CalendarRsvpStatus,
  ) => Promise<void> | void;
  /** Jumps to Calendar optionally focused on a specific event ID. */
  onViewInCalendar?: (eventId?: string) => void;
  /** Whether the Calendar Peek rail is currently open. */
  calendarPeekOpen?: boolean;
  /** Toggles the right-hand Calendar Peek rail in Mail. */
  onToggleCalendarPeek?: () => void;
  /** Called when the user copies a detected verification code from the reader card. */
  onCopyVerificationCode?: (thread: Thread, code: string) => void;
  /** Optional user-defined Smart Rules for resolving matched rule badges in the thread header. */
  smartRules?: readonly SmartRule[];
  /** Reader-only email zoom percentage (100 in 3-panel; 100–150 in 2-panel focus mode). */
  emailZoomPercent?: number;
  /** Whether to show inline email zoom controls in the reader toolbar (2-panel focus mode). */
  showEmailZoomControls?: boolean;
  /** Called when the user adjusts email reading zoom from the reader toolbar. */
  onChangeEmailZoom?: (nextPercent: number) => void;
}

function readThreadDocumentTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function useThreadTheme(explicitTheme?: "dark" | "light"): "dark" | "light" {
  const [docTheme, setDocTheme] = useState<"dark" | "light">(readThreadDocumentTheme);

  useEffect(() => {
    if (explicitTheme !== undefined) return;
    setDocTheme(readThreadDocumentTheme());
    if (typeof document === "undefined" || typeof MutationObserver !== "function") {
      return;
    }
    const observer = new MutationObserver(() => {
      setDocTheme(readThreadDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [explicitTheme]);

  return explicitTheme ?? docTheme;
}

const EMPTY_MESSAGES: Message[] = [];

const MESSAGE_ACTIONS: ReadonlyArray<readonly [ReplyMode, string, IconName]> = [
  ["reply", "Reply", "reply"],
  ["replyAll", "Reply All", "replyAll"],
  ["forward", "Forward", "forwardMail"],
];

function privacyScopeClass(
  scope: PrivacyScope,
  _host?: string | null,
): string {
  switch (scope) {
    case "on_this_mac":
      return "scope-mac";
    case "on_your_network":
      return "scope-lan";
    case "external_host":
      return "scope-cloud";
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") {
      return true;
    }
  }
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return true;
    }
  }
  if (typeof el.closest === "function") {
    if (
      el.closest(
        'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]',
      )
    ) {
      return true;
    }
  }
  return false;
}

function defaultExpandedIds(messages: Message[]): Set<string> {
  if (messages.length <= 1) {
    return new Set(messages.map((m) => m.id));
  }
  const expanded = new Set<string>();
  const lastId = messages[messages.length - 1]?.id;
  if (lastId) expanded.add(lastId);
  for (const m of messages) {
    if (m.is_unread) expanded.add(m.id);
  }
  return expanded;
}

export const ThreadView = memo(function ThreadView({
  thread,
  account,
  category,
  subCategory = null,
  isLoading = false,
  isPreview = false,
  burstSettling = false,
  fastEnter = false,
  onRetry,
  onArchive,
  onSnooze,
  onUnsnooze,
  onUnsubscribe,
  onTrash,
  onMarkSpam,
  onUnmarkSpam,
  onReply,
  onReplyAll,
  onForward,
  onPopout,
  onMessageAction,
  onToggleStar,
  onToggleUnread,
  onToggleNeedsReply,
  leadingToolbar,
  topBanner,
  aiPrivacyBadge,
  isSpam = false,
  loadRemoteImagesByDefault = true,
  theme,
  darkEmailMode = "needed",
  darkEmailDimImages = false,
  darkEmailSenderPrefs,
  onSetDarkEmailSenderPref,
  shortcutsEnabled = true,
  toggleOriginalRef,
  summarizeRef,
  onSummarizeThread,
  onUseQuickReply,
  summaryPrivacyBadge = null,
  onActiveDarkEmailStateChange,
  renderReplySlot,
  calendarEvents = [],
  onConfirmInviteRsvp,
  onViewInCalendar,
  calendarPeekOpen = false,
  onToggleCalendarPeek,
  onCopyVerificationCode,
  smartRules = [],
  emailZoomPercent = 100,
  showEmailZoomControls = false,
  onChangeEmailZoom,
}: ThreadViewProps) {
  const effectiveTheme = useThreadTheme(theme);
  const contextMessageAction = useContext(ThreadMessageActionContext);
  const effectiveMessageAction = onMessageAction ?? contextMessageAction;
  const messages = thread?.messages ?? EMPTY_MESSAGES;
  const activeThread = thread?.thread ?? null;
  const threadId = activeThread?.id ?? null;

  const [expandedIds, setExpandedIds] = useState<Set<string>>(() =>
    defaultExpandedIds(messages),
  );
  const [activeMessageId, setActiveMessageId] = useState<string | null>(null);
  const [perMessageDarkPref, setPerMessageDarkPref] = useState<
    Record<string, DarkEmailSenderPref>
  >({});
  const [localSenderPrefs, setLocalSenderPrefs] = useState<
    Record<string, DarkEmailSenderPref>
  >(() => darkEmailSenderPrefs ?? {});
  const [darkStatusByMsgId, setDarkStatusByMsgId] = useState<
    Record<string, DarkEmailResult>
  >({});
  const [unsubConfirmOpen, setUnsubConfirmOpen] = useState(false);
  const [unsubAlsoArchive, setUnsubAlsoArchive] = useState(true);
  const [unsubBusy, setUnsubBusy] = useState(false);
  const [unsubStatus, setUnsubStatus] = useState<string | null>(null);
  const [unsubError, setUnsubError] = useState<string | null>(null);

  const unsubscribeInfo = useMemo(
    () => resolveThreadUnsubscribeInfo(messages),
    [messages],
  );

  const executeUnsubscribe = useCallback(
    (alsoArchive: boolean) => {
      if (!activeThread || !unsubscribeInfo || !onUnsubscribe) return;
      setUnsubBusy(true);
      setUnsubError(null);
      void Promise.resolve(onUnsubscribe(activeThread, unsubscribeInfo, alsoArchive))
        .then((res) => {
          setUnsubBusy(false);
          setUnsubConfirmOpen(false);
          if (res && res.status === "opened_browser") {
            setUnsubStatus("Opened unsubscribe page");
          } else if (res && res.status === "compose_mailto") {
            setUnsubStatus("Unsubscribe draft opened");
          } else {
            setUnsubStatus("Unsubscribed");
          }
        })
        .catch((err) => {
          setUnsubBusy(false);
          setUnsubError(err instanceof Error ? err.message : String(err));
        });
    },
    [activeThread, unsubscribeInfo, onUnsubscribe],
  );

  const threadInvite = useMemo(
    () => extractInviteFromMessages(messages),
    [messages],
  );

  const verificationCode = useMemo(
    () =>
      isSpam
        ? null
        : extractVerificationCodeFromMessages(messages, activeThread),
    [isSpam, messages, activeThread],
  );

  const existingInviteEvent = useMemo(() => {
    if (!threadInvite || calendarEvents.length === 0) return null;
    return (
      calendarEvents.find(
        (ev) =>
          ev.uid === threadInvite.uid ||
          (activeThread && ev.linked_thread_id === activeThread.id && !ev.is_timeblock),
      ) ?? null
    );
  }, [threadInvite, calendarEvents, activeThread]);

  useEffect(() => {
    setUnsubConfirmOpen(false);
    setUnsubAlsoArchive(true);
    setUnsubBusy(false);
    setUnsubStatus(null);
    setUnsubError(null);
  }, [threadId]);

  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryData, setSummaryData] = useState<ThreadSummaryResponse | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const summaryRequestSeqRef = useRef(0);

  useEffect(() => {
    summaryRequestSeqRef.current += 1;
    setSummaryOpen(false);
    setSummaryLoading(false);
    setSummaryData(null);
    setSummaryError(null);
  }, [threadId]);

  const runSummarize = useCallback(
    (forceRefresh = false) => {
      if (!activeThread || !onSummarizeThread) return;
      const reqId = ++summaryRequestSeqRef.current;
      setSummaryOpen(true);
      setSummaryLoading(true);
      setSummaryError(null);
      void onSummarizeThread(activeThread, forceRefresh)
        .then((res) => {
          if (reqId !== summaryRequestSeqRef.current) return;
          setSummaryData(res);
          setSummaryLoading(false);
        })
        .catch((err) => {
          if (reqId !== summaryRequestSeqRef.current) return;
          setSummaryError(err instanceof Error ? err.message : String(err));
          setSummaryLoading(false);
        });
    },
    [activeThread, onSummarizeThread],
  );

  useEffect(() => {
    if (!summarizeRef) return;
    summarizeRef.current = onSummarizeThread ? () => runSummarize(false) : null;
    return () => {
      summarizeRef.current = null;
    };
  }, [summarizeRef, onSummarizeThread, runSummarize]);
  const [pendingPromptByMsgId, setPendingPromptByMsgId] = useState<
    Record<string, DarkEmailSenderPref>
  >({});
  const sectionRef = useRef<HTMLElement>(null);
  const msgHeadRefs = useRef(new Map<string, HTMLButtonElement>());

  useEffect(() => {
    if (darkEmailSenderPrefs) {
      setLocalSenderPrefs(darkEmailSenderPrefs);
    }
  }, [darkEmailSenderPrefs]);

  const effectiveSenderPrefs = darkEmailSenderPrefs ?? localSenderPrefs;

  const threadResetKey = `${threadId ?? ""}:${messages.map((m) => m.id).join("\0")}`;
  const prevThreadResetKeyRef = useRef(threadResetKey);
  useEffect(() => {
    if (prevThreadResetKeyRef.current === threadResetKey) return;
    prevThreadResetKeyRef.current = threadResetKey;
    setExpandedIds(defaultExpandedIds(messages));
    setActiveMessageId(null);
    setPendingPromptByMsgId({});
    const validIds = new Set(messages.map((m) => m.id));
    setDarkStatusByMsgId((prev) => {
      const next: Record<string, DarkEmailResult> = {};
      for (const [id, status] of Object.entries(prev)) {
        if (validIds.has(id)) next[id] = status;
      }
      return next;
    });
  }, [threadResetKey, messages]);

  const handleDarkEmailStatusChange = useCallback(
    (msgId: string, status: DarkEmailResult) => {
      setDarkStatusByMsgId((prev) => {
        const cur = prev[msgId];
        if (
          cur &&
          cur.state === status.state &&
          cur.canvas === status.canvas &&
          cur.canToggle === status.canToggle &&
          cur.authoredDark === status.authoredDark
        ) {
          return prev;
        }
        return { ...prev, [msgId]: status };
      });
    },
    [],
  );

  const persistSenderPref = useCallback(
    (senderEmail: string, pref: DarkEmailSenderPref | null) => {
      const key = normalizeDarkEmailSenderKey(senderEmail);
      if (!key) return;
      if (onSetDarkEmailSenderPref) {
        onSetDarkEmailSenderPref(key, pref);
        return;
      }
      setLocalSenderPrefs((prev) => {
        const next = { ...prev };
        if (pref === null) {
          delete next[key];
        } else {
          next[key] = pref;
        }
        return next;
      });
    },
    [onSetDarkEmailSenderPref],
  );

  const handleToggleMessageOriginal = useCallback(
    (message: Message): boolean => {
      if (effectiveTheme !== "dark" || darkEmailMode === "off") return false;
      const status = darkStatusByMsgId[message.id];
      if (!status?.canToggle) return false;
      const senderKey = normalizeDarkEmailSenderKey(message.from_addr.email);
      const senderPref = senderKey ? effectiveSenderPrefs[senderKey] : undefined;
      const currentPref = perMessageDarkPref[message.id] ?? senderPref;
      const currentlyOriginal =
        status.state === "original" || currentPref === "original";
      const nextPref: DarkEmailSenderPref = currentlyOriginal ? "dark" : "original";
      setActiveMessageId(message.id);
      setPerMessageDarkPref((prev) => ({ ...prev, [message.id]: nextPref }));
      const baseline: DarkEmailSenderPref = senderPref ?? "dark";
      setPendingPromptByMsgId((prev) => {
        if (nextPref !== baseline) {
          return { ...prev, [message.id]: nextPref };
        }
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
      return true;
    },
    [
      effectiveTheme,
      darkEmailMode,
      darkStatusByMsgId,
      effectiveSenderPrefs,
      perMessageDarkPref,
    ],
  );

  const handleRememberSender = useCallback(
    (message: Message, pref: DarkEmailSenderPref) => {
      persistSenderPref(message.from_addr.email, pref);
      setPerMessageDarkPref((prev) => {
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
      setPendingPromptByMsgId((prev) => {
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
    },
    [persistSenderPref],
  );

  const handleForgetSender = useCallback(
    (message: Message) => {
      persistSenderPref(message.from_addr.email, null);
      setPerMessageDarkPref((prev) => {
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
      setPendingPromptByMsgId((prev) => {
        if (!(message.id in prev)) return prev;
        const next = { ...prev };
        delete next[message.id];
        return next;
      });
    },
    [persistSenderPref],
  );

  const resolveTargetMessageForToggle = useCallback(
    (eventTarget?: EventTarget | null): Message | null => {
      if (effectiveTheme !== "dark" || darkEmailMode === "off" || messages.length === 0) {
        return null;
      }
      const isToggleable = (m: Message) =>
        expandedIds.has(m.id) &&
        hasRenderableHtml(m.body_html) &&
        Boolean(darkStatusByMsgId[m.id]?.canToggle);

      const targetEl = eventTarget instanceof Element ? eventTarget : null;
      const activeEl =
        typeof document !== "undefined" && document.activeElement instanceof Element
          ? document.activeElement
          : null;
      const focusedCard =
        targetEl?.closest<HTMLElement>("[data-message-id]") ??
        activeEl?.closest<HTMLElement>("[data-message-id]");
      const focusedId = focusedCard?.getAttribute("data-message-id");
      if (focusedId) {
        const focusedMsg = messages.find((m) => m.id === focusedId);
        if (focusedMsg && isToggleable(focusedMsg)) return focusedMsg;
      }
      if (activeMessageId) {
        const activeMsg = messages.find((m) => m.id === activeMessageId);
        if (activeMsg && isToggleable(activeMsg)) return activeMsg;
      }
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (isToggleable(messages[i])) {
          return messages[i];
        }
      }
      return null;
    },
    [effectiveTheme, darkEmailMode, messages, expandedIds, darkStatusByMsgId, activeMessageId],
  );

  useEffect(() => {
    if (!toggleOriginalRef) return;
    toggleOriginalRef.current = () => {
      const target = resolveTargetMessageForToggle();
      if (!target) return false;
      return handleToggleMessageOriginal(target);
    };
    return () => {
      toggleOriginalRef.current = null;
    };
  }, [toggleOriginalRef, resolveTargetMessageForToggle, handleToggleMessageOriginal]);

  const lastActiveDarkStateRef = useRef<{
    canToggle: boolean;
    showingOriginal: boolean;
  } | null>(null);
  const onActiveDarkEmailStateChangeRef = useRef(onActiveDarkEmailStateChange);
  onActiveDarkEmailStateChangeRef.current = onActiveDarkEmailStateChange;

  useEffect(() => {
    const cb = onActiveDarkEmailStateChangeRef.current;
    if (!cb) return;
    const target = resolveTargetMessageForToggle();
    let next: { canToggle: boolean; showingOriginal: boolean };
    if (!target) {
      next = { canToggle: false, showingOriginal: false };
    } else {
      const status = darkStatusByMsgId[target.id];
      const senderKey = normalizeDarkEmailSenderKey(target.from_addr.email);
      const effectivePref =
        perMessageDarkPref[target.id] ??
        (senderKey ? effectiveSenderPrefs[senderKey] : undefined);
      const showingOriginal =
        status?.state === "original" || effectivePref === "original";
      next = { canToggle: true, showingOriginal };
    }
    const prev = lastActiveDarkStateRef.current;
    if (
      prev &&
      prev.canToggle === next.canToggle &&
      prev.showingOriginal === next.showingOriginal
    ) {
      return;
    }
    lastActiveDarkStateRef.current = next;
    cb(next);
  }, [
    resolveTargetMessageForToggle,
    darkStatusByMsgId,
    perMessageDarkPref,
    effectiveSenderPrefs,
  ]);

  useEffect(() => {
    if (!shortcutsEnabled || typeof document === "undefined") return;
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey ||
        isAltGraph(event)
      ) {
        return;
      }
      if (event.key.toLowerCase() !== "h") return;
      if (sectionRef.current?.closest("[hidden], [inert]")) return;
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(document.activeElement) ||
        isModalOrPopoverTarget(event.target) ||
        isModalOrPopoverTarget(document.activeElement)
      ) {
        return;
      }
      const targetMsg = resolveTargetMessageForToggle(event.target);
      if (!targetMsg) return;
      event.preventDefault();
      event.stopPropagation();
      handleToggleMessageOriginal(targetMsg);
    };
    document.addEventListener("keydown", onGlobalKeyDown);
    return () => document.removeEventListener("keydown", onGlobalKeyDown);
  }, [shortcutsEnabled, resolveTargetMessageForToggle, handleToggleMessageOriginal]);

  const toggleMessage = useCallback((id: string) => {
    setActiveMessageId(id);
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const allExpanded =
    messages.length > 0 && messages.every((m) => expandedIds.has(m.id));

  const toggleExpandAll = useCallback(() => {
    if (messages.length === 0) return;
    setExpandedIds((prev) => {
      const currentlyAllExpanded = messages.every((m) => prev.has(m.id));
      if (currentlyAllExpanded) {
        const last = messages[messages.length - 1];
        return last ? new Set([last.id]) : new Set();
      }
      return new Set(messages.map((m) => m.id));
    });
  }, [messages]);

  const focusMessageHeader = useCallback((index: number) => {
    const target = messages[index];
    if (!target) return;
    setActiveMessageId(target.id);
    const btn = msgHeadRefs.current.get(target.id);
    btn?.focus();
  }, [messages]);

  const handleReaderKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key === "Enter" && event.target instanceof Element &&
        event.target.closest(".reader-toolbar button")) {
        event.stopPropagation();
        return;
      }
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)
      ) {
        return;
      }
      if (messages.length === 0) return;

      const lower = event.key.toLowerCase();
      if (event.key === "O" || (lower === "o" && event.shiftKey)) {
        event.preventDefault();
        event.stopPropagation();
        toggleExpandAll();
        return;
      }

      if (lower === "o" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        const targetEl = event.target as HTMLElement | null;
        const activeEl =
          typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null;
        const focusedCard =
          targetEl?.closest?.<HTMLElement>("[data-message-id]") ??
          activeEl?.closest?.<HTMLElement>("[data-message-id]");
        const focusedId = focusedCard?.getAttribute("data-message-id");

        let targetId: string | undefined;
        if (focusedId && messages.some((m) => m.id === focusedId)) {
          targetId = focusedId;
        } else if (activeMessageId && messages.some((m) => m.id === activeMessageId)) {
          targetId = activeMessageId;
        } else {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            if (!expandedIds.has(messages[i].id)) {
              targetId = messages[i].id;
              break;
            }
          }
          if (!targetId) {
            targetId = messages[messages.length - 1]?.id;
          }
        }
        if (targetId) {
          toggleMessage(targetId);
        }
      }
    },
    [activeMessageId, expandedIds, messages, toggleExpandAll, toggleMessage],
  );

  const handleMessageListKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (
        isEditableTarget(event.target) ||
        isEditableTarget(typeof document !== "undefined" ? document.activeElement : null)
      ) {
        return;
      }
      if (messages.length <= 1) return;

      const targetEl = event.target as HTMLElement | null;
      const card = targetEl?.closest?.<HTMLElement>("[data-message-id]");
      const cardId = card?.getAttribute("data-message-id");
      const currentIndex = cardId ? messages.findIndex((m) => m.id === cardId) : -1;
      if (currentIndex === -1) return;

      const isOnHead = Boolean(targetEl?.closest?.(".msg-head"));
      if (messages.length <= 1 || !isOnHead) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const nextIndex = Math.min(currentIndex + 1, messages.length - 1);
        focusMessageHeader(nextIndex);
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const prevIndex = Math.max(currentIndex - 1, 0);
        focusMessageHeader(prevIndex);
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        focusMessageHeader(0);
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        focusMessageHeader(messages.length - 1);
      }
    },
    [focusMessageHeader, messages],
  );

  const handleMessageHeadKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLButtonElement>, messageId: string) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
        return;
      }
      if (event.key === "Enter" || event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        event.stopPropagation();
        toggleMessage(messageId);
      }
    },
    [toggleMessage],
  );

  const participants = useMemo(() => {
    if (!activeThread) return [];
    if (activeThread.participants.length > 0) return activeThread.participants;
    const seen = new Map<string, Message["from_addr"]>();
    for (const m of messages) {
      if (!seen.has(m.from_addr.email)) {
        seen.set(m.from_addr.email, m.from_addr);
      }
    }
    return Array.from(seen.values());
  }, [activeThread, messages]);

  if (isLoading) {
    return (
      <section
        className="reader-pane"
        aria-label="Thread Reader"
        aria-busy="true"
      >
        <div
          className="reader-toolbar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
        >
          <div className="toolbar-group" data-tauri-drag-region>
            {leadingToolbar && (
              <>
                <div className="toolbar-leading">{leadingToolbar}</div>
                <span className="toolbar-divider" aria-hidden="true" />
              </>
            )}
            <span
              className="badge badge-neutral reader-status-pill"
              data-tauri-drag-region
            >
              Loading thread…
            </span>
          </div>
        </div>
        <div className="reader-scroll">
          <div className="reader-measure">
            <div className="skeleton-stack" data-testid="thread-loading-skeleton">
              <div className="skeleton-header">
                <div className="skeleton-line title" />
                <div className="skeleton-line meta" />
                <div className="skeleton-chips">
                  <div className="skeleton-chip" />
                  <div className="skeleton-chip" />
                </div>
              </div>
              <div className="skeleton-card">
                <div className="skeleton-card-head">
                  <div className="skeleton-avatar" />
                  <div className="skeleton-line short" />
                </div>
                <div className="skeleton-line" />
                <div className="skeleton-line medium" />
              </div>
              <div className="skeleton-card">
                <div className="skeleton-card-head">
                  <div className="skeleton-avatar" />
                  <div className="skeleton-line short" />
                </div>
                <div className="skeleton-line" />
                <div className="skeleton-line medium" />
                <div className="skeleton-line short" />
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (!thread || !activeThread) {
    return (
      <section className="reader-pane is-empty" aria-label="Thread Reader">
        <div
          className="reader-toolbar"
          data-tauri-drag-region
          onMouseDown={startWindowDragOnMouseDown}
        >
          {leadingToolbar && <div className="toolbar-leading">{leadingToolbar}</div>}
        </div>
        <div className="reader-empty" data-testid="thread-empty-state">
          <Icon name="mail" size={20} />
          <h3>No thread selected</h3>
          <p>
            Select a conversation or press <KeyboardHint>J</KeyboardHint> /{" "}
            <KeyboardHint>K</KeyboardHint> to navigate, <KeyboardHint>C</KeyboardHint>{" "}
            to compose.
          </p>
        </div>
      </section>
    );
  }

  const defaultActions: ReactNode = null;
  const replyContent = renderReplySlot
    ? renderReplySlot({
        thread: activeThread,
        fetchedThread: thread,
        defaultActions,
        messages,
      })
    : null;

  const moveToInbox = archiveToggleKind(activeThread) !== "archive";
  const isSpamThread =
    isSpam ||
    activeThread.category_id === "cat-spam" ||
    activeThread.category_id === "spam" ||
    Boolean(activeThread.label_ids?.includes("SPAM"));
  const categoryColor = category?.color ?? (isSpamThread ? "var(--red)" : "var(--accent)");
  const categoryName =
    category && subCategory
      ? `${category.name} · ${subCategory.name}`
      : (category?.name ?? (isSpamThread ? "Spam" : "Uncategorized"));
  const showNeedsReplyChip = !isSpamThread && Boolean(activeThread.needs_reply);
  const effectiveEmailZoomPercent = clampTwoPaneEmailZoom(
    showEmailZoomControls ? emailZoomPercent : 100,
  );
  const effectiveEmailZoomFactor = showEmailZoomControls
    ? effectiveEmailZoomPercent / 100
    : 1;
  const hasSecondaryToolbar =
    (showEmailZoomControls && Boolean(onChangeEmailZoom)) ||
    messages.length > 1 ||
    Boolean(onPopout) ||
    Boolean(onToggleCalendarPeek);
  const aiPillBaseTitle = activeThread.ai_provider_id
    ? `AI classification from ${activeThread.ai_provider_id}`
    : "Category";
  const aiPillTitle = aiPrivacyBadge
    ? `${aiPillBaseTitle} · ${aiPrivacyBadge.label}`
    : aiPillBaseTitle;

  return (
    <section
      ref={sectionRef}
      className="reader-pane"
      aria-label="Thread Reader"
      data-email-zoomed={effectiveEmailZoomFactor > 1.001 ? "true" : undefined}
      style={
        effectiveEmailZoomFactor > 1.001
          ? ({
              "--reader-zoom": String(effectiveEmailZoomFactor),
              "--reader-measure-max": `${Math.round(820 * effectiveEmailZoomFactor)}px`,
            } as React.CSSProperties)
          : undefined
      }
      onKeyDown={handleReaderKeyDown}
    >
      <div
        className="reader-toolbar"
        data-tauri-drag-region
        onMouseDown={startWindowDragOnMouseDown}
      >
        <div className="toolbar-group toolbar-group-primary" data-tauri-drag-region>
          {leadingToolbar && (
            <>
              <div className="toolbar-leading">{leadingToolbar}</div>
              <span className="toolbar-divider" aria-hidden="true" />
            </>
          )}
          <button
            type="button"
            className="btn-triage primary toolbar-btn"
            onClick={() => onReply?.(activeThread)}
            title="Reply (R)"
            aria-label="Reply"
          >
            <Icon name="reply" />
            <span className="toolbar-btn-label">Reply</span>
            <KeyboardHint>R</KeyboardHint>
          </button>
          {onReplyAll && (
            <button
              type="button"
              className="btn-triage toolbar-btn"
              onClick={() => onReplyAll(activeThread)}
              title="Reply All (A)"
              aria-label="Reply All"
            >
              <Icon name="replyAll" />
              <span className="toolbar-btn-label">Reply All</span>
              <KeyboardHint>A</KeyboardHint>
            </button>
          )}
          {onForward && (
            <button
              type="button"
              className="btn-triage toolbar-btn"
              onClick={() => onForward(activeThread)}
              title="Forward (F)"
              aria-label="Forward"
            >
              <Icon name="forwardMail" />
              <span className="toolbar-btn-label">Forward</span>
              <KeyboardHint>F</KeyboardHint>
            </button>
          )}
          <span className="toolbar-divider" aria-hidden="true" />
          <button
            type="button"
            className="btn-triage toolbar-btn"
            onClick={() => onArchive?.(activeThread)}
            title={moveToInbox ? "Move to Inbox (E)" : "Archive (E)"}
            aria-label={moveToInbox ? "Move to Inbox" : "Archive"}
          >
            <Icon name={moveToInbox ? "inbox" : "archive"} />
            <span className="toolbar-btn-label">
              {moveToInbox ? "Move to Inbox" : "Archive"}
            </span>
            <KeyboardHint>E</KeyboardHint>
          </button>
          {onSnooze && !isSpam && (
            <button
              type="button"
              className="btn-triage toolbar-btn"
              onClick={() => onSnooze(activeThread)}
              title={activeThread.snoozed_until ? "Change Snooze (B)" : "Snooze (B)"}
              aria-label={activeThread.snoozed_until ? "Change Snooze" : "Snooze"}
            >
              <Icon name="clock" />
              <span className="toolbar-btn-label">
                {activeThread.snoozed_until ? "Snoozed" : "Snooze"}
              </span>
              <KeyboardHint>B</KeyboardHint>
            </button>
          )}
          {isSpam && onUnmarkSpam && (
            <button
              type="button"
              className="btn-triage primary toolbar-btn"
              onClick={() => onUnmarkSpam(activeThread)}
              title="Move out of Spam to Inbox"
              aria-label="Not Spam"
            >
              <Icon name="shield" />
              <span className="toolbar-btn-label">Not Spam</span>
            </button>
          )}
          {!isSpam && onMarkSpam && (
            <button
              type="button"
              className="btn-triage toolbar-btn danger"
              onClick={() => onMarkSpam(activeThread)}
              title="Report Spam"
              aria-label="Report Spam"
            >
              <Icon name="shield" />
              <span className="toolbar-btn-label">Spam</span>
            </button>
          )}
          {onTrash && (
            <button
              type="button"
              className="btn-triage toolbar-btn danger"
              onClick={() => onTrash(activeThread)}
              title="Trash (Delete / D)"
              aria-label="Trash"
            >
              <Icon name="trash" />
              <span className="toolbar-btn-label">Trash</span>
              <KeyboardHint>D</KeyboardHint>
            </button>
          )}
          <button
            type="button"
            className={`btn-triage toolbar-btn ${activeThread.is_starred ? "starred" : ""}`}
            onClick={() => onToggleStar?.(activeThread)}
            title={activeThread.is_starred ? "Unstar (S)" : "Star (S)"}
            aria-label={activeThread.is_starred ? "Starred" : "Star"}
            aria-pressed={activeThread.is_starred}
          >
            <Icon name="star" />
            <span className="toolbar-btn-label">
              {activeThread.is_starred ? "Starred" : "Star"}
            </span>
            <KeyboardHint>S</KeyboardHint>
          </button>
          <button
            type="button"
            className="btn-triage toolbar-btn"
            onClick={() => onToggleUnread?.(activeThread)}
            title="Toggle Read / Unread (U)"
            aria-label={activeThread.is_unread ? "Mark Read" : "Mark Unread"}
            aria-pressed={activeThread.is_unread}
          >
            <Icon name="mail" />
            <span className="toolbar-btn-label">
              {activeThread.is_unread ? "Mark Read" : "Mark Unread"}
            </span>
            <KeyboardHint>U</KeyboardHint>
          </button>
        </div>
        {hasSecondaryToolbar && (
          <div className="toolbar-group toolbar-group-secondary" data-tauri-drag-region>
            {showEmailZoomControls && onChangeEmailZoom && (
              <div
                className="reader-zoom-pill"
                role="group"
                aria-label="Email reading zoom"
                data-testid="reader-email-zoom-controls"
              >
                <button
                  type="button"
                  className="reader-zoom-btn"
                  data-testid="reader-email-zoom-out"
                  aria-label="Zoom out email"
                  title="Zoom out email"
                  disabled={effectiveEmailZoomPercent <= MIN_TWO_PANE_EMAIL_ZOOM}
                  onClick={() =>
                    onChangeEmailZoom(
                      clampTwoPaneEmailZoom(
                        effectiveEmailZoomPercent - TWO_PANE_EMAIL_ZOOM_STEP,
                      ),
                    )
                  }
                >
                  −
                </button>
                <button
                  type="button"
                  className="reader-zoom-value tabular"
                  data-testid="reader-email-zoom-reset"
                  aria-label={`Email zoom ${effectiveEmailZoomPercent}% (click to toggle default)`}
                  title={
                    effectiveEmailZoomPercent === DEFAULT_TWO_PANE_EMAIL_ZOOM
                      ? "Reset email zoom to 100%"
                      : `Reset email zoom to ${DEFAULT_TWO_PANE_EMAIL_ZOOM}%`
                  }
                  onClick={() =>
                    onChangeEmailZoom(
                      effectiveEmailZoomPercent === DEFAULT_TWO_PANE_EMAIL_ZOOM
                        ? MIN_TWO_PANE_EMAIL_ZOOM
                        : DEFAULT_TWO_PANE_EMAIL_ZOOM,
                    )
                  }
                >
                  {effectiveEmailZoomPercent}%
                </button>
                <button
                  type="button"
                  className="reader-zoom-btn"
                  data-testid="reader-email-zoom-in"
                  aria-label="Zoom in email"
                  title="Zoom in email"
                  disabled={effectiveEmailZoomPercent >= MAX_TWO_PANE_EMAIL_ZOOM}
                  onClick={() =>
                    onChangeEmailZoom(
                      clampTwoPaneEmailZoom(
                        effectiveEmailZoomPercent + TWO_PANE_EMAIL_ZOOM_STEP,
                      ),
                    )
                  }
                >
                  +
                </button>
              </div>
            )}
            {onToggleCalendarPeek && (
              <button
                type="button"
                className={`btn-triage toolbar-btn ${calendarPeekOpen ? "primary" : ""}`}
                data-testid="reader-calendar-peek-btn"
                aria-pressed={calendarPeekOpen}
                onClick={onToggleCalendarPeek}
                title="Toggle Calendar Peek (P)"
                aria-label="Toggle Calendar Peek"
              >
                <Icon name="calendar" />
                <span className="toolbar-btn-label">Peek</span>
                <KeyboardHint>P</KeyboardHint>
              </button>
            )}
            {messages.length > 1 && (
              <button
                type="button"
                className="btn-triage toolbar-btn"
                onClick={toggleExpandAll}
                title={
                  allExpanded
                    ? "Collapse older messages (Shift+O)"
                    : "Expand all messages (Shift+O)"
                }
              >
                <Icon name={allExpanded ? "chevronDown" : "chevronRight"} />
                <span className="toolbar-secondary-label">{allExpanded ? "Collapse older" : `Expand all (${messages.length})`}</span>
              </button>
            )}
            {onPopout && (
              <button
                type="button"
                className="btn-triage btn-triage-icon"
                onClick={() => onPopout(activeThread)}
                title="Open in new window"
                aria-label="Open thread in new window"
              >
                <Icon name="popout" />
              </button>
            )}
          </div>
        )}
      </div>

      <div
        className="reader-scroll"
        data-burst-settling={burstSettling ? "true" : undefined}
      >
        <div
          className="reader-measure reader-thread-enter"
          data-fast-enter={fastEnter ? "true" : undefined}
          key={threadId}
        >
          {topBanner}
          {isSpam && (
            <div className="reader-preview-notice" role="status" data-testid="spam-quarantine-banner">
              <span className="reader-preview-copy">
                <Icon name="shield" />
                <span>Quarantined in Spam · Remote images are blocked for your safety.</span>
              </span>
              {onUnmarkSpam && (
                <button
                  type="button"
                  className="btn-triage"
                  onClick={() => onUnmarkSpam(activeThread)}
                >
                  Not Spam
                </button>
              )}
            </div>
          )}
          {activeThread.snoozed_until && (
            <div className="reader-snooze-banner" role="status" data-testid="reader-snooze-banner">
              <span className="reader-snooze-copy">
                <Icon name="clock" size={14} />
                <span>Snoozed until {formatSnoozeIso(activeThread.snoozed_until)}</span>
              </span>
              <div className="reader-snooze-actions">
                {onSnooze && (
                  <button
                    type="button"
                    className="btn-triage"
                    onClick={() => onSnooze(activeThread)}
                  >
                    Change
                  </button>
                )}
                {onUnsnooze && (
                  <button
                    type="button"
                    className="btn-triage primary"
                    onClick={() => onUnsnooze(activeThread)}
                  >
                    Unsnooze
                  </button>
                )}
              </div>
            </div>
          )}
          {isPreview && (
            <div className="reader-preview-notice" role="status">
              <span className="reader-preview-copy">
                <Icon name="warning" />
                <span>Preview only · The full conversation could not be loaded.</span>
              </span>
              {onRetry && (
                <button type="button" className="btn-triage" onClick={onRetry}>
                  Retry
                </button>
              )}
            </div>
          )}
          <header className="thread-header">
            <div className="thread-subject-row">
              <h1 className="thread-subject-title">
                {activeThread.subject || "(No subject)"}
              </h1>
              <div className="thread-subject-badges">
              {(category || activeThread.category_id || isSpamThread) && (
                <div className="thread-ai-pill" title={aiPillTitle}>
                  <span
                    className="thread-cat-dot"
                    style={{ background: categoryColor }}
                    aria-hidden="true"
                  />
                  <span>{categoryName}</span>
                  {aiPrivacyBadge && (
                    <span
                      className={`thread-privacy-indicator ${privacyScopeClass(aiPrivacyBadge.scope, aiPrivacyBadge.host)}`}
                      data-privacy-scope={aiPrivacyBadge.scope}
                      title={aiPrivacyBadge.label}
                      aria-label={aiPrivacyBadge.label}
                    >
                      <span className="thread-privacy-dot" aria-hidden="true" />
                    </span>
                  )}
                </div>
              )}
              {showNeedsReplyChip &&
                (onToggleNeedsReply ? (
                  <button
                    type="button"
                    className="thread-ai-pill needs-reply-pill needs-reply-pill-btn"
                    data-testid="reader-needs-reply-badge"
                    title="Remove Needs Reply"
                    aria-label="Remove Needs Reply"
                    onClick={() => onToggleNeedsReply(activeThread)}
                  >
                    <span>Needs Reply</span>
                    <span className="needs-reply-pill-dismiss" aria-hidden="true">
                      ×
                    </span>
                  </button>
                ) : (
                  <span
                    className="thread-ai-pill needs-reply-pill"
                    data-testid="reader-needs-reply-badge"
                  >
                    Needs Reply
                  </span>
                ))}
              {unsubscribeInfo && onUnsubscribe && !isSpamThread && (
                <button
                  type="button"
                  className="thread-unsub-trigger"
                  data-testid="thread-unsubscribe-btn"
                  disabled={unsubBusy || unsubStatus !== null}
                  onClick={() => {
                    setUnsubError(null);
                    if (unsubscribeInfo.kind === "one_click_https") {
                      executeUnsubscribe(true);
                    } else {
                      setUnsubConfirmOpen((prev) => !prev);
                    }
                  }}
                >
                  {unsubBusy ? "Unsubscribing…" : unsubStatus ?? "Unsubscribe"}
                </button>
              )}
              {onSummarizeThread && !isSpamThread && (
                <button
                  type="button"
                  className="thread-summary-trigger"
                  data-testid="thread-summarize-btn"
                  disabled={summaryLoading}
                  title={
                    summaryPrivacyBadge
                      ? `Summarize thread · ${summaryPrivacyBadge.label}`
                      : "Summarize thread (TL;DR & action items)"
                  }
                  onClick={() => {
                    if (summaryOpen && summaryData) {
                      setSummaryOpen(false);
                    } else {
                      runSummarize(false);
                    }
                  }}
                >
                  <Icon name="sparkle" size={12} />
                  <span>{summaryLoading ? "Summarizing…" : summaryOpen && summaryData ? "Hide summary" : "Summarize"}</span>
                </button>
              )}
              </div>
            </div>

            {unsubConfirmOpen && unsubscribeInfo && onUnsubscribe && (
              <div
                className="thread-unsub-confirm"
                role="region"
                aria-label="Confirm unsubscribe"
                data-testid="thread-unsubscribe-confirm"
              >
                <div className="thread-unsub-confirm-copy">
                  {unsubscribeInfo.kind === "one_click_https"
                    ? `Send a one-click unsubscribe request to ${unsubscribeInfo.host ?? "this sender"}?`
                    : unsubscribeInfo.kind === "https_link"
                      ? `Open ${unsubscribeInfo.host ?? "this sender's"} unsubscribe page in your browser?`
                      : `Open a pre-filled unsubscribe draft to ${unsubscribeInfo.mailto?.to ?? "this sender"}?`}
                </div>
                <div className="thread-unsub-confirm-controls">
                  <label className="thread-unsub-archive-check">
                    <input
                      type="checkbox"
                      checked={unsubAlsoArchive}
                      onChange={(e) => setUnsubAlsoArchive(e.target.checked)}
                    />
                    <span>Also archive</span>
                  </label>
                  <button
                    type="button"
                    className="btn-triage"
                    disabled={unsubBusy}
                    onClick={() => setUnsubConfirmOpen(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn-triage primary"
                    disabled={unsubBusy}
                    data-testid="thread-unsubscribe-confirm-btn"
                    onClick={() => executeUnsubscribe(unsubAlsoArchive)}
                  >
                    {unsubBusy ? "Unsubscribing…" : "Confirm"}
                  </button>
                </div>
                {unsubError && (
                  <p className="thread-unsub-error" role="alert">
                    {unsubError}
                  </p>
                )}
              </div>
            )}
            {!unsubConfirmOpen && unsubError && (
              <div
                className="thread-unsub-confirm"
                role="alert"
                data-testid="thread-unsubscribe-error"
              >
                <p className="thread-unsub-error">{unsubError}</p>
              </div>
            )}

            {verificationCode && !isSpamThread && (
              <VerificationCodeCard
                code={verificationCode.code}
                onCopied={
                  onCopyVerificationCode
                    ? (code) => onCopyVerificationCode(activeThread, code)
                    : undefined
                }
              />
            )}

            {threadInvite && onConfirmInviteRsvp && onViewInCalendar && (
              <ThreadInviteCard
                key={threadInvite.uid}
                invite={threadInvite}
                calendarEvents={calendarEvents}
                existingEvent={existingInviteEvent}
                onConfirmRsvp={(inv, rsvp) => onConfirmInviteRsvp(activeThread, inv, rsvp)}
                onViewInCalendar={onViewInCalendar}
              />
            )}

            {summaryOpen && onSummarizeThread && (
              <ThreadSummaryCard
                summary={summaryData}
                loading={summaryLoading}
                error={summaryError}
                onRefresh={() => runSummarize(true)}
                onDismiss={() => setSummaryOpen(false)}
                onUseQuickReply={
                  onUseQuickReply
                    ? (suggestion) => onUseQuickReply(activeThread, suggestion)
                    : undefined
                }
              />
            )}

            {activeThread &&
              typeof activeThread.decision_signals?.phishing_risk === "number" &&
              activeThread.decision_signals.phishing_risk >= 0.7 && (
                <div
                  className="thread-phishing-banner"
                  role="alert"
                  data-testid="thread-phishing-banner"
                >
                  <Icon name="warning" size={16} />
                  <span className="thread-phishing-copy">
                    Possible phishing or impersonation detected — verify links and sender before
                    replying, paying, or signing in.
                  </span>
                  {onMarkSpam && !isSpamThread && (
                    <button
                      type="button"
                      className="btn-triage thread-phishing-action"
                      data-testid="thread-phishing-mark-spam-btn"
                      onClick={() => onMarkSpam(activeThread)}
                    >
                      Move to Spam
                    </button>
                  )}
                </div>
              )}

            <div className="thread-meta-bar">
              <span className="tabular">
                {isPreview
                  ? "Conversation preview"
                  : `${messages.length} message${messages.length === 1 ? "" : "s"}`}
              </span>
              {activeThread &&
                typeof activeThread.decision_signals?.urgency_score === "number" &&
                activeThread.decision_signals.urgency_score >= 3.0 && (
                  <>
                    <span className="thread-meta-sep" aria-hidden="true">·</span>
                    <span
                      className="thread-signal-chip urgent"
                      data-testid="thread-urgency-chip"
                    >
                      Urgent
                    </span>
                  </>
                )}
              {activeThread?.decision_signals?.has_deadline && (
                <>
                  <span className="thread-meta-sep" aria-hidden="true">·</span>
                  <span
                    className="thread-signal-chip deadline"
                    data-testid="thread-deadline-chip"
                  >
                    Deadline
                  </span>
                </>
              )}
              {activeThread?.decision_signals?.smart_rule_ids &&
                activeThread.decision_signals.smart_rule_ids.length > 0 &&
                smartRules.length > 0 &&
                activeThread.decision_signals.smart_rule_ids
                  .map((id) => smartRules.find((r) => r.id === id))
                  .filter((r): r is SmartRule => Boolean(r))
                  .map((rule) => (
                    <span
                      key={rule.id}
                      className="thread-signal-chip smart-rule"
                      data-testid={`thread-smart-rule-${rule.id}`}
                    >
                      <span
                        className="cat-pill-dot"
                        style={{ background: rule.color }}
                      />
                      <span>{rule.name}</span>
                    </span>
                  ))}
              {thread.labels.length > 0 && (
                <>
                  <span className="thread-meta-sep" aria-hidden="true">·</span>
                  <span>{thread.labels.map((l) => l.name).join(", ")}</span>
                </>
              )}
            </div>

            {participants.length > 0 && (
              <div className="thread-participants" aria-label="Participants">
                {participants.map((p) => (
                  <span key={p.email} className="participant-chip">
                    {formatSenderShort(p)}
                  </span>
                ))}
              </div>
            )}
          </header>

          {messages.length === 0 ? (
            <div className="message-card">
              <div className="msg-body">{activeThread.snippet}</div>
            </div>
          ) : (
            <div className="reader-messages" onKeyDown={handleMessageListKeyDown}>
              {messages.map((message, index) => {
                const isExpanded = expandedIds.has(message.id);
                const useHtmlBody = hasRenderableHtml(message.body_html);
                const safeBody = !useHtmlBody ? renderSafeEmailBody(message) : "";
                const collapsedPreview = !isExpanded
                  ? buildCollapsedMessagePreview(message)
                  : "";
                const toList = message.to_addrs.map(formatEmailAddress).join(", ");
                const ccList = message.cc_addrs.map(formatEmailAddress).join(", ");
                const senderName = formatSenderShort(message.from_addr);
                const senderKey = normalizeDarkEmailSenderKey(message.from_addr.email);
                const senderPref = senderKey ? effectiveSenderPrefs[senderKey] : undefined;
                const msgPref = perMessageDarkPref[message.id];
                const effectivePref = msgPref ?? senderPref;
                const showOriginal = effectivePref === "original";
                const darkStatus = darkStatusByMsgId[message.id];
                const showDarkToggle =
                  isExpanded &&
                  useHtmlBody &&
                  effectiveTheme === "dark" &&
                  darkEmailMode !== "off" &&
                  Boolean(darkStatus?.canToggle);
                const showingOriginal =
                  showDarkToggle &&
                  (darkStatus?.state === "original" || showOriginal);
                const stateBadgeLabel = !showDarkToggle
                  ? ""
                  : darkStatus?.state === "original"
                    ? "Original colors"
                    : darkStatus?.state === "authored"
                      ? "Sender's dark mode"
                      : "";
                const pendingPrompt = pendingPromptByMsgId[message.id];

                return (
                  <article
                    key={message.id}
                    className={`message-card ${isExpanded ? "expanded" : "collapsed"}`}
                    data-message-id={message.id}
                    onFocusCapture={() => setActiveMessageId(message.id)}
                    onClick={!isExpanded ? (event) => {
                      if ((event.target as HTMLElement).closest("button, a, input")) return;
                      toggleMessage(message.id);
                    } : undefined}
                  >
                    <div className="msg-head-row">
                      <button
                        ref={(node) => {
                          if (node) {
                            msgHeadRefs.current.set(message.id, node);
                          } else {
                            msgHeadRefs.current.delete(message.id);
                          }
                        }}
                        type="button"
                        className="msg-head"
                        aria-expanded={isExpanded}
                        onFocus={() => setActiveMessageId(message.id)}
                        onClick={() => toggleMessage(message.id)}
                        onKeyDown={(event) => handleMessageHeadKeyDown(event, message.id)}
                      >
                        <div className="msg-sender">
                          <div className="avatar" aria-hidden="true">
                            {getInitials(message.from_addr)}
                          </div>
                          <div className="msg-sender-meta">
                            <div className="msg-from-name">
                              {senderName}
                            </div>
                            {isExpanded ? (
                              <div className="msg-from-email">
                                {message.from_addr.email}
                              </div>
                            ) : (
                              <div className="msg-collapsed-preview">
                                {collapsedPreview}
                              </div>
                            )}
                          </div>
                        </div>
                      </button>
                      <div
                        className="msg-head-trailing"
                        onClick={(event) => {
                          if ((event.target as HTMLElement).closest("button")) return;
                          toggleMessage(message.id);
                        }}
                      >
                        {stateBadgeLabel && (
                          <span className="de-state" data-testid={`de-state-${message.id}`}>
                            {stateBadgeLabel}
                          </span>
                        )}
                        {showDarkToggle && (
                          <button
                            type="button"
                            className="de-toggle"
                            data-testid={`de-toggle-${message.id}`}
                            aria-label={
                              showingOriginal ? "Show dark colors" : "Show original colors"
                            }
                            aria-pressed={showingOriginal}
                            title={
                              showingOriginal
                                ? "Show dark colors (H)"
                                : "Show original colors (H)"
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              handleToggleMessageOriginal(message);
                            }}
                          >
                            <Icon name="contrast" size={14} />
                            <span className="lbl">
                              {showingOriginal ? "Show dark" : "Show original"}
                            </span>
                          </button>
                        )}
                        {message.has_attachments && (
                          <span className="badge badge-neutral msg-attachment-chip">
                            <Icon name="paperclip" />
                            <span>Attachment</span>
                          </span>
                        )}
                        <span className="msg-time tabular">
                          {formatTimestamp(message.sent_at)}
                        </span>
                        <span className="msg-chevron" aria-hidden="true">
                          <Icon name="chevronRight" />
                        </span>
                      </div>
                    </div>

                    {isExpanded && (
                      <div className="msg-content">
                        {showDarkToggle && pendingPrompt ? (
                          <div
                            className="de-remember"
                            role="status"
                            data-testid={`de-remember-${message.id}`}
                          >
                            <span>
                              {pendingPrompt === "original"
                                ? `Always show original colors from ${senderName}?`
                                : `Always darken from ${senderName}?`}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleRememberSender(message, pendingPrompt)}
                            >
                              Remember
                            </button>
                          </div>
                        ) : showDarkToggle && senderPref ? (
                          <div
                            className="de-remember"
                            role="status"
                            data-testid={`de-remember-${message.id}`}
                          >
                            <span>
                              {`Remembered for ${senderName}: ${
                                senderPref === "original" ? "original colors" : "dark colors"
                              } ·`}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleForgetSender(message)}
                            >
                              Forget
                            </button>
                          </div>
                        ) : null}
                        {(toList || ccList) && (
                          <div className="msg-recipients">
                            {toList && (
                              <div className="msg-recipient-line">
                                <span className="msg-recipient-label">To</span>
                                <span>{toList}</span>
                              </div>
                            )}
                            {ccList && (
                              <div className="msg-recipient-line">
                                <span className="msg-recipient-label">Cc</span>
                                <span>{ccList}</span>
                              </div>
                            )}
                          </div>
                        )}
                        {useHtmlBody && message.body_html ? (
                          <HtmlEmailBody
                            html={message.body_html}
                            threadId={isPreview ? undefined : message.thread_id}
                            messageId={isPreview ? undefined : message.id}
                            loadRemoteImagesByDefault={loadRemoteImagesByDefault}
                            theme={effectiveTheme}
                            darkEmailMode={darkEmailMode}
                            darkEmailDimImages={darkEmailDimImages}
                            darkEmailShowOriginal={showOriginal}
                            emailZoom={effectiveEmailZoomFactor}
                            onDarkEmailStatusChange={(status) =>
                              handleDarkEmailStatusChange(message.id, status)
                            }
                          />
                        ) : (
                          <div className="msg-body">{safeBody}</div>
                        )}
                        {message.has_attachments && (
                          <AttachmentSection
                            message={message}
                            account={account}
                            isPreview={isPreview}
                          />
                        )}
                        {!isPreview &&
                          effectiveMessageAction &&
                          messages.length > 1 &&
                          index < messages.length - 1 && (
                          <div
                            className="msg-actions"
                            role="group"
                            aria-label={`Actions for message from ${formatSenderShort(message.from_addr)}`}
                          >
                            {MESSAGE_ACTIONS.map(([mode, label, icon]) => (
                              <button
                                key={mode}
                                type="button"
                                className="btn-triage"
                                onClick={() =>
                                  effectiveMessageAction(activeThread, message, mode)
                                }
                              >
                                <Icon name={icon} />
                                <span>{label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {replyContent ?? defaultActions}
        </div>
      </div>
    </section>
  );
});
