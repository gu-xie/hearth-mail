import { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { HEARTH_EVENTS, hearthApi, listenHearthEvent, type Account, type FetchedThread, type OpKind, type PrivacyBadge } from "../../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  browserFallbackGenerateDraft,
  browserFallbackSendMessage,
  createBrowserFallbackInboxApi,
} from "../../demoFallback";
import { ComposeModal, ReplyDraftCard } from "../compose";
import { localDraftId } from "../compose/localDraftStore";
import { messageHeader, replyEnvelope } from "../compose/helpers";
import { ThreadView } from "../thread";
import { openTriageChannel, triageId, type TriageMessage } from "../inbox/triageChannel";
import { isEditableEventTarget } from "../inbox/useInboxShortcuts";
import { getDraftProfilePrivacyBadge } from "../privacy";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useWindowMetrics } from "../../windowMetrics";
import { openPopout, type PopoutRoute } from "./popout";
import "./popout.css";

export function PopoutHost({ route }: { route: PopoutRoute }) {
  const sent = useRef(false);
  const closeRef = useRef<null | (() => Promise<boolean>)>(null);
  const [privacyBadge, setPrivacyBadge] = useState<PrivacyBadge | null>(null);
  const [configLoaded, setConfigLoaded] = useState(false);
  const [zoom, setZoom] = useState(() => {
    try { const n = Number(localStorage.getItem("hearth.zoomFactor") ?? 1); return Number.isFinite(n) ? Math.max(0.75, Math.min(1.5, n)) : 1; } catch { return 1; }
  });
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [isDemoFallback, setIsDemoFallback] = useState(false);
  const demoFallbackPromise = useRef<Promise<boolean> | null>(null);
  const [thread, setThread] = useState<FetchedThread | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<string | null>(null);
  errorRef.current = error;
  const [lastOp, setLastOp] = useState<string | null>(null);
  const lastOpRef = useRef<string | null>(null);
  const undoPending = useRef(new Set<string>());
  const ownOps = useRef(new Set<string>());
  const triageChannel = useRef<BroadcastChannel | null>(null);
  const refreshGeneration = useRef(0);
  useWindowMetrics(true, zoom);
  useEffect(() => { void hearthApi.setZoom(zoom).catch(() => {}); }, [zoom]);
  useEffect(() => {
    let active = true; let dispose: (() => void) | undefined;
    void getCurrentWindow().listen<"in" | "out" | "reset">(HEARTH_EVENTS.ZOOM, ({ payload: action }) => setZoom((previous) => {
      const next = action === "reset" ? 1 : Math.round(Math.max(0.75, Math.min(1.5, previous + (action === "in" ? 0.1 : -0.1))) * 100) / 100;
      try { localStorage.setItem("hearth.zoomFactor", String(next)); } catch { /* unavailable */ }
      return next;
    })).then((fn) => { if (active) dispose = fn; else fn(); }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, []);
  useEffect(() => {
    let active = true;
    void hearthApi.getConfig().then((config) => {
      if (!active) return;
      const profile = config.drafting.profiles[config.drafting.active];
      setPrivacyBadge(profile ? getDraftProfilePrivacyBadge(profile) : null);
      setConfigLoaded(true);
    }).catch(() => {});
    return () => { active = false; };
  }, []);
  const refresh = useCallback(() => {
    if (route.kind === "compose") return;
    const generation = ++refreshGeneration.current;
    void hearthApi.getThread(route.id).then((result) => {
      if (generation === refreshGeneration.current) setThread(result);
    }).catch(async () => {
      const demo = await (demoFallbackPromise.current ?? Promise.resolve(false));
      if (demo) {
        try {
          const fallbackApi = createBrowserFallbackInboxApi();
          const fallbackThread = fallbackApi.getThread ? await fallbackApi.getThread(route.id) : null;
          if (fallbackThread && generation === refreshGeneration.current) {
            setThread(fallbackThread);
          }
          if (fallbackThread) return;
        } catch {
          // Not a demo thread either; report standard load error.
        }
      }
      if (generation === refreshGeneration.current) setError("Could not load this conversation.");
    });
  }, [route.kind, route.id]);
  useEffect(() => {
    let active = true;
    const accountsCheck = hearthApi.listAccounts().then((result) => {
      const demo = result.length === 0;
      if (active) {
        setIsDemoFallback(demo);
        setAccounts(demo ? BROWSER_DEMO_ACCOUNTS : result);
      }
      return demo;
    }).catch(() => {
      if (active) setError("Could not load accounts.");
      return false;
    });
    demoFallbackPromise.current = accountsCheck;
    refresh();
    return () => { active = false; refreshGeneration.current++; };
  }, [refresh]);
  useEffect(() => {
    let dispose: (() => void) | undefined;
    let active = true;
    void listenHearthEvent(HEARTH_EVENTS.THREAD_UPDATED, (event) => { if (event.thread_id === route.id) refresh(); }).then((fn) => { if (active) dispose = fn; else fn(); }).catch(() => {});
    return () => { active = false; dispose?.(); };
  }, [refresh, route.id]);
  useEffect(() => {
    const title = route.kind === "compose" ? "New Message" : thread?.thread.subject || "Thread";
    void getCurrentWindow().setTitle(route.kind === "reply" ? `Re: ${title}` : title).catch(() => {});
  }, [route.kind, thread]);
  useEffect(() => {
    if (route.kind === "thread") return;
    let dispose: (() => void) | undefined;
    let active = true;
    void getCurrentWindow().onCloseRequested(async (event) => {
      if (sent.current) return;
      if (!closeRef.current && errorRef.current) return;
      let saved = false;
      try { saved = closeRef.current ? await closeRef.current() : false; } catch { /* keep the window open */ }
      if (!saved) {
        event.preventDefault();
        setError("Draft is busy or could not be saved. Please retry.");
      }
    }).then((fn) => { if (active) dispose = fn; else fn(); });
    return () => { active = false; dispose?.(); };
  }, [route.kind]);
  const close = () => { void getCurrentWindow().close(); };
  useEffect(() => {
    if (route.kind !== "thread") return;
    const setCurrent = (id: string | null) => { lastOpRef.current = id; setLastOp(id); };
    const channel = openTriageChannel((message) => {
      if (message.type === "history") setCurrent(message.latest);
      if (message.type === "started") setCurrent(message.id);
      if (message.type === "removed" || message.type === "error") {
        undoPending.current.delete(message.id);
        const owned = ownOps.current.delete(message.id);
        const wasCurrent = lastOpRef.current === message.id;
        if (wasCurrent) {
          setCurrent(null);
          channel?.postMessage({ type: "history-request" } satisfies TriageMessage);
        }
        if (message.type === "error" && (owned || wasCurrent)) setError("Could not update this conversation.");
        if (owned || wasCurrent || message.type === "removed") refresh();
      }
      if (message.type === "settled") {
        ownOps.current.delete(message.id);
        if (message.threadId === route.id) refresh();
      }
      if (message.type === "retry") {
        undoPending.current.delete(message.id);
        setCurrent(message.id);
        setError("Could not undo this action. Try again.");
      }
    });
    triageChannel.current = channel;
    channel?.postMessage({ type: "history-request" } satisfies TriageMessage);
    return () => { channel?.close(); if (triageChannel.current === channel) triageChannel.current = null; };
  }, [refresh, route.kind, route.id]);
  const undo = useCallback(() => {
    const id = lastOpRef.current;
    if (!id || undoPending.current.has(id) || !triageChannel.current) return;
    undoPending.current.add(id);
    triageChannel.current.postMessage({ type: "undo", id } satisfies TriageMessage);
  }, []);
  useEffect(() => {
    if (route.kind !== "thread") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "z" || isEditableEventTarget(event.target) || isEditableEventTarget(document.activeElement)) return;
      event.preventDefault();
      undo();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [route.kind, undo]);
  const triage = (kind: OpKind) => {
    if (!thread || !triageChannel.current) { setError("Could not update this conversation."); return; }
    const id = triageId();
    ownOps.current.add(id);
    lastOpRef.current = id;
    setLastOp(id);
    triageChannel.current.postMessage({ type: "triage", id, threadId: thread.thread.id, kind } satisfies TriageMessage);
  };
  const windowTitle =
    route.kind === "compose"
      ? "New Message"
      : route.kind === "reply"
        ? `Re: ${thread?.thread.subject || "Reply"}`
        : thread?.thread.subject || "Thread";

  const account = accounts.find(
    (a) => a.id === (route.kind === "compose" ? route.accountId : thread?.thread.account_id),
  );
  const titlebarIcon =
    route.kind === "compose" ? "mail" : route.kind === "reply" ? "reply" : "inbox";

  const handleTitlebarMouseDown = (event: React.MouseEvent<HTMLElement>) => {
    if (event.button !== 0 || event.detail > 1) return;
    if (event.clientX > 0 && event.clientX < 88) return;
    if ((event.target as HTMLElement).closest("button, a, input, select")) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  const titlebar = (
    <header
      className="popout-titlebar"
      data-tauri-drag-region
      onMouseDown={handleTitlebarMouseDown}
    >
      <span className="popout-titlebar-icon" aria-hidden="true" data-tauri-drag-region>
        <Icon name={titlebarIcon} size={14} />
      </span>
      <span className="popout-title" data-tauri-drag-region>
        {windowTitle}
      </span>
      {account && (
        <span className="popout-titlebar-account" data-tauri-drag-region>
          {account.email}
        </span>
      )}
    </header>
  );

  const errorBanner = error ? (
    <div className="popout-alert" role="alert">
      <span className="popout-alert-icon" aria-hidden="true">
        <Icon name="warning" size={14} />
      </span>
      <span className="popout-alert-text">{error}</span>
      <button
        type="button"
        className="popout-alert-dismiss"
        onClick={() => setError(null)}
        aria-label="Dismiss error"
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  ) : null;

  if (route.kind === "compose") return <div className="popout-host" data-popout-kind="compose">
    {titlebar}
    <div className="popout-body">
      {errorBanner}
      <ComposeModal
        closeRef={closeRef}
        onDiscard={() => { sent.current = true; }}
        privacyBadge={privacyBadge}
        isOpen
        draftId={route.id}
        accounts={accounts}
        initialAccountId={route.accountId}
        onGenerateDraft={isDemoFallback ? browserFallbackGenerateDraft : undefined}
        onSend={isDemoFallback ? browserFallbackSendMessage : undefined}
        onSendWithIdempotency={isDemoFallback ? browserFallbackSendMessage : undefined}
        onCheckSent={isDemoFallback ? async (idempotency_key) => ({
          idempotency_key,
          status: "failed",
          found_in_sent: false,
          provider_message_id: null,
          error_message: "Demo mode: no email was sent.",
        }) : undefined}
        onClose={close}
        onSent={() => { sent.current = true; close(); }}
      />
    </div>
  </div>;
  const demoPrivacyBadge: PrivacyBadge = {
    scope: "on_this_mac",
    host: "127.0.0.1",
    label: "Stays on this Mac",
    leaves_device: false,
    is_cloud: false,
  };
  const effectivePrivacyBadge = isDemoFallback
    ? (privacyBadge ?? demoPrivacyBadge)
    : (configLoaded ? privacyBadge : null);
  const message = thread?.messages[thread.messages.length - 1];
  const isReplyRoute = route.kind === "reply";
  return <div className="popout-host" data-popout-kind={route.kind}>
    {titlebar}
    <div className="popout-body">
      {errorBanner}
      {isReplyRoute ? (
        thread && account ? (
          <ReplyDraftCard
            closeRef={closeRef}
            privacyBadge={effectivePrivacyBadge}
            autoDraftOnOpen={isDemoFallback || configLoaded}
            draftId={localDraftId(isDemoFallback, thread.thread.account_id, thread.thread.id)}
            accounts={accounts}
            accountId={thread.thread.account_id}
            accountEmail={account?.email}
            threadId={thread.thread.id}
            subject={thread.thread.subject}
            to={replyEnvelope(message, accounts.map((a) => a.email), "reply").to}
            message={message}
            selfEmails={accounts.map((a) => a.email)}
            inReplyToMessageId={messageHeader(message?.headers_json, "message-id")}
            threadContext={message?.body_text ?? thread.thread.snippet}
            onGenerateDraft={isDemoFallback ? browserFallbackGenerateDraft : undefined}
            onSend={isDemoFallback ? browserFallbackSendMessage : undefined}
            onCollapse={close}
            onDiscard={() => { sent.current = true; close(); }}
            onSent={() => { sent.current = true; close(); }}
          />
        ) : (
          <div className="popout-state" role="status" aria-live="polite">
            <span className="popout-state-icon" aria-hidden="true">
              <Icon name={error ? "warning" : "reply"} size={20} />
            </span>
            <p className="popout-state-title">
              {error ? "Unable to open reply" : "Loading conversation…"}
            </p>
            <p className="popout-state-detail">
              {error
                ? "The conversation could not be loaded right now."
                : "Preparing the thread context for your reply."}
            </p>
            {error && (
              <button
                type="button"
                className="hearth-btn-ghost"
                onClick={() => {
                  setError(null);
                  refresh();
                }}
              >
                Retry
              </button>
            )}
          </div>
        )
      ) : (
        <ThreadView
          thread={thread}
          account={account ?? null}
          category={null}
          isLoading={!thread && !error}
          onArchive={() => void triage("archive")}
          onToggleStar={() => void triage(thread?.thread.is_starred ? "unstar" : "star")}
          onToggleUnread={() => void triage(thread?.thread.is_unread ? "mark_read" : "mark_unread")}
          onReply={() => {
            if (thread) {
              void openPopout({ kind: "reply", id: thread.thread.id }).catch(() =>
                setError("Could not open the reply window."),
              );
            }
          }}
        />
      )}
      {lastOp && (
        <div className="popout-undo-toast" role="status" aria-live="polite">
          <span className="popout-undo-label">Action applied</span>
          <button
            type="button"
            className="popout-undo-btn"
            onClick={undo}
            title="Undo last action (Z)"
          >
            <span>Undo</span>
            <KeyboardHint>Z</KeyboardHint>
          </button>
        </div>
      )}
    </div>
  </div>;
}
