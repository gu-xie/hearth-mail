import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  Account,
  FetchedThread,
  ListThreadsRequest,
  SemanticSearchRerankResult,
  Space,
  Thread,
} from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { isWindows } from "../shared/platform";
import { formatTimestamp } from "../thread/sanitize";
import {
  matchesDemoSearch,
  parseSpotlightQuery,
  splitHighlightSegments,
} from "./searchQuery";
import { decodeHtmlEntities } from "./VirtualizedThreadList";
import "./mailSearch.css";

interface Props {
  open?: boolean;
  hidden?: boolean;
  accounts: Account[];
  activeSpace?: Space | null;
  spaceAccountIds?: readonly string[] | null;
  threads: Thread[];
  fetched?: Record<string, FetchedThread>;
  search?: (query: ListThreadsRequest) => Promise<Thread[]>;
  onRerankSearch?: (
    query: string,
    scope: { accountId: string | null; spaceId: string | null; folder: string | null },
  ) => Promise<SemanticSearchRerankResult>;
  incomplete: boolean;
  selectedId: string | null;
  onPopout?: (thread: Thread) => void;
  onSelect: (thread: Thread) => void;
  onClose: () => void;
}

function getInitials(label: string): string {
  const cleaned = label.trim();
  if (!cleaned) return "?";
  const base =
    cleaned.includes("@") && !cleaned.includes(" ") ? cleaned.split("@")[0] : cleaned;
  const parts = base.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  }
  return base.slice(0, 2).toUpperCase();
}

export function MailSearch({
  open = true,
  hidden = false,
  accounts,
  activeSpace = null,
  spaceAccountIds = null,
  threads,
  fetched,
  search,
  onRerankSearch,
  incomplete,
  selectedId,
  onSelect,
  onPopout,
  onClose,
}: Props) {
  const [present, setPresent] = useState(open);
  const [rawQuery, setRawQuery] = useState("");
  const [account, setAccount] = useState("");
  const [spaceScopeId, setSpaceScopeId] = useState<string | null>(() => activeSpace?.id ?? null);
  const [files, setFiles] = useState(false);
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [starredOnly, setStarredOnly] = useState(false);
  const [rawResults, setRawResults] = useState<Thread[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [repeating, setRepeating] = useState(false);
  const [indicator, setIndicator] = useState<{ top: number; height: number } | null>(null);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [reranking, setReranking] = useState(false);
  const [rerankScores, setRerankScores] = useState<Map<string, number> | null>(null);
  const [rerankedThreads, setRerankedThreads] = useState<Thread[] | null>(null);
  const [rerankMeta, setRerankMeta] = useState<string | null>(null);
  const [rerankError, setRerankError] = useState<string | null>(null);
  const request = useRef(0);
  const dismissedOnMouseDown = useRef(false);
  // Native queries read the local store directly. Inbox refreshes should not
  // invalidate a paged search or reset its reading position.
  const demoThreads = search ? undefined : threads;
  const demoFetched = search ? undefined : fetched;
  const demoResults = useRef<Thread[]>([]);
  const backdropRef = useRef<HTMLDivElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);

  const prefersReducedMotion = () =>
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const restoreFocus = () => {
    const focused = document.activeElement;
    const prev = previousFocus.current;
    previousFocus.current = null;
    const focusInOverlay = Boolean(focused && backdropRef.current?.contains(focused));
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
      backdropRef.current?.contains(document.activeElement)
    ) {
      document.activeElement.blur();
    }
  };

  const parsed = useMemo(() => parseSpotlightQuery(rawQuery), [rawQuery]);
  const effectiveHasAttachments = files || parsed.hasAttachments;
  const effectiveArchived = archivedOnly || parsed.archivedOnly;
  const effectiveIsUnread = unreadOnly ? true : parsed.isUnread;
  const effectiveStarred = starredOnly || parsed.starredOnly;
  const effectiveFolder = effectiveArchived ? "archived" : parsed.folder;
  const hasActiveFilters =
    rawQuery.length > 0 ||
    account !== "" ||
    spaceScopeId !== null ||
    files ||
    archivedOnly ||
    unreadOnly ||
    starredOnly;

  const spaceAccountSet = useMemo(
    () => (spaceAccountIds ? new Set(spaceAccountIds) : null),
    [spaceAccountIds],
  );

  useEffect(() => {
    setRerankScores(null);
    setRerankedThreads(null);
    setRerankMeta(null);
    setRerankError(null);
  }, [rawQuery, account, spaceScopeId, effectiveFolder]);

  const handleRerank = async () => {
    if (!onRerankSearch || rawQuery.trim().length < 2) return;
    setReranking(true);
    setRerankError(null);
    try {
      const res = await onRerankSearch(rawQuery.trim(), {
        accountId: account || null,
        spaceId: account ? null : spaceScopeId,
        folder: effectiveFolder ?? null,
      });
      const scoreMap = new Map<string, number>();
      const hydrated: Thread[] = [];
      for (const item of res.ranked) {
        scoreMap.set(item.thread_id, item.score);
        if (item.thread) {
          hydrated.push(item.thread);
        }
      }
      if (hydrated.length > 0) {
        const strong = hydrated.filter((t) => (scoreMap.get(t.id) ?? 0) >= 1.0);
        setRerankedThreads(strong.length > 0 ? strong : hydrated.slice(0, 5));
      } else {
        setRerankedThreads(null);
      }
      setRerankScores(scoreMap);
      setRerankMeta(`AI ranked (${res.latency_ms}ms)`);
      setActiveIndex(0);
    } catch (err) {
      setRerankError(err instanceof Error ? err.message : String(err));
    } finally {
      setReranking(false);
    }
  };

  const results = useMemo(() => {
    const base = rerankedThreads ?? rawResults;
    // Retain the search order, but reflect local triage and Undo immediately.
    const live = open && search && base.length
      ? new Map(threads.map((thread) => [thread.id, thread]))
      : null;
    const current = live ? base.map((thread) => live.get(thread.id) ?? thread) : base;
    const filtered = current.filter(
      (thread) =>
        (!effectiveArchived || thread.is_archived) &&
        (effectiveIsUnread === null || thread.is_unread === effectiveIsUnread) &&
        (!effectiveStarred || thread.is_starred),
    );
    if (!rerankScores || rerankScores.size === 0) return filtered;
    return [...filtered].sort((a, b) => {
      const sa = rerankScores.get(a.id) ?? -1;
      const sb = rerankScores.get(b.id) ?? -1;
      return sb - sa;
    });
  }, [rawResults, rerankedThreads, effectiveArchived, effectiveIsUnread, effectiveStarred, rerankScores, open, search, threads]);

  const renderHighlighted = (value: string) => {
    const segments = splitHighlightSegments(value, parsed.highlightTerms);
    if (segments.length === 1 && !segments[0].match) {
      return value;
    }
    return segments.map((seg, i) =>
      seg.match ? (
        <mark key={i} className="mail-search-highlight">
          {seg.text}
        </mark>
      ) : (
        <span key={i}>{seg.text}</span>
      ),
    );
  };

  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      previousFocus.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRawQuery("");
      setAccount("");
      setSpaceScopeId(activeSpace?.id ?? null);
      setFiles(false);
      setArchivedOnly(false);
      setUnreadOnly(false);
      setStarredOnly(false);
      setRawResults([]);
      setActiveIndex(0);
      setRepeating(false);
      setMore(false);
      setError(false);
      setPresent(true);
      input.current?.focus();
    } else if (!open && wasOpen.current) {
      restoreFocus();
      if (prefersReducedMotion()) {
        setPresent(false);
      }
    }
    wasOpen.current = open;
  }, [open, activeSpace?.id]);

  useLayoutEffect(() => {
    if (open && present) input.current?.focus();
  }, [open, present]);

  useEffect(() => {
    if (open || !present) return;
    const timer = window.setTimeout(() => setPresent(false), 240);
    return () => window.clearTimeout(timer);
  }, [open, present]);

  useEffect(() => () => {
    if (wasOpen.current) restoreFocus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const current = ++request.current;
    setLoading(true);
    setError(false);
    setMore(false);
    const timer = window.setTimeout(() => {
      const query: ListThreadsRequest = {
        text: parsed.text,
        sender: parsed.sender,
        recipient: parsed.recipient,
        subject: parsed.subject,
        folder: effectiveFolder,
        category_id: parsed.categoryId,
        account_id: account || null,
        space_id: account ? null : spaceScopeId,
        is_unread: effectiveIsUnread,
        is_starred: effectiveStarred ? true : null,
        after: parsed.after,
        before_date: parsed.beforeDate,
        has_attachments: effectiveHasAttachments,
        limit: 100,
        before: null,
      };
      const local = () =>
        (demoThreads ?? []).filter(
          (thread) =>
            (account !== "" ||
              !spaceScopeId ||
              (spaceAccountSet ? spaceAccountSet.has(thread.account_id) : false)) &&
            matchesDemoSearch(thread, demoFetched, parsed, {
              account,
              hasAttachments: effectiveHasAttachments,
              archivedOnly: effectiveArchived,
              isUnread: effectiveIsUnread,
              starredOnly: effectiveStarred,
            }),
        );
      if (!search) demoResults.current = local();
      void (search ? search(query) : Promise.resolve(demoResults.current.slice(0, 100)))
        .then((items) => {
          if (current !== request.current) return;
          setRawResults(items);
          setActiveIndex(0);
          setMore(items.length === 100);
          setLoading(false);
        })
        .catch(() => {
          if (current === request.current) {
            setError(true);
            setLoading(false);
          }
        });
    }, 50);
    return () => {
      window.clearTimeout(timer);
      request.current++;
    };
  }, [
    open,
    parsed.text,
    parsed.sender,
    parsed.recipient,
    parsed.subject,
    parsed.categoryId,
    parsed.after,
    parsed.beforeDate,
    effectiveFolder,
    effectiveIsUnread,
    effectiveStarred,
    account,
    spaceScopeId,
    spaceAccountSet,
    effectiveHasAttachments,
    effectiveArchived,
    search,
    demoThreads,
    demoFetched,
  ]);

  useEffect(() => {
    setActiveIndex((idx) =>
      results.length === 0 ? 0 : Math.max(0, Math.min(idx, results.length - 1)),
    );
  }, [results.length]);

  useLayoutEffect(() => {
    const row = resultRefs.current[activeIndex];
    if (!open || !row || results.length === 0) {
      setIndicator(null);
      return;
    }
    setIndicator({ top: row.offsetTop, height: row.offsetHeight });
  }, [open, activeIndex, results]);

  if (!open && !present) return null;

  const loadMore = async () => {
    const last = rawResults[rawResults.length - 1];
    if (!last || loading) return;
    const current = request.current;
    setLoading(true);
    setError(false);
    try {
      const query: ListThreadsRequest = {
        text: parsed.text,
        sender: parsed.sender,
        recipient: parsed.recipient,
        subject: parsed.subject,
        folder: effectiveFolder,
        category_id: parsed.categoryId,
        account_id: account || null,
        space_id: account ? null : spaceScopeId,
        is_unread: effectiveIsUnread,
        is_starred: effectiveStarred ? true : null,
        after: parsed.after,
        before_date: parsed.beforeDate,
        has_attachments: effectiveHasAttachments,
        limit: 100,
        before: [last.last_message_at, last.id],
      };
      const items = search
        ? await search(query)
        : demoResults.current.slice(rawResults.length, rawResults.length + 100);
      if (current !== request.current) return;
      setRawResults((previous) => [
        ...previous,
        ...items.filter((item) => !previous.some((p) => p.id === item.id)),
      ]);
      setMore(items.length === 100);
    } catch {
      if (current === request.current) setError(true);
    } finally {
      if (current === request.current) setLoading(false);
    }
  };

  const handleClear = () => {
    setRawQuery("");
    setAccount("");
    setSpaceScopeId(null);
    setFiles(false);
    setArchivedOnly(false);
    setUnreadOnly(false);
    setStarredOnly(false);
    input.current?.focus();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!open) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (
      isWindows() &&
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "f"
    ) {
      event.preventDefault();
      event.stopPropagation();
      input.current?.focus();
      input.current?.select();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    const target = event.target instanceof HTMLElement ? event.target : null;
    const tag = target?.tagName.toLowerCase() ?? "";

    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (tag === "select" || results.length === 0) return;
      event.preventDefault();
      if (event.repeat) setRepeating(true);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(results.length - 1, activeIndex + delta));
      setActiveIndex(next);
      resultRefs.current[next]?.scrollIntoView?.({ block: "nearest" });
      return;
    }

    if (event.key === "Enter") {
      if (tag === "button" || tag === "select") return;
      if (tag === "input" && (target as HTMLInputElement).type === "checkbox") return;
      const active = results[activeIndex];
      if (active) {
        event.preventDefault();
        onSelect(active);
      } else if (
        onRerankSearch &&
        !loading &&
        !reranking &&
        !rerankedThreads &&
        rawQuery.trim().length >= 2
      ) {
        event.preventDefault();
        void handleRerank();
      }
    }
  };

  return (
    <div
      ref={backdropRef}
      className={`mail-search-backdrop ${open ? "is-open" : "is-exiting"}`}
      hidden={hidden || undefined}
      aria-hidden={!open || hidden || undefined}
      inert={!open || hidden || undefined}
      onAnimationEnd={(event) => {
        if (!open && event.target === event.currentTarget) {
          setPresent(false);
        }
      }}
      onKeyDown={handleKeyDown}
      onKeyUp={(event) => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          setRepeating(false);
        }
      }}
      onMouseDown={(event) => {
        if (!open) return;
        if (event.target === event.currentTarget) {
          dismissedOnMouseDown.current = true;
          onClose();
        } else {
          dismissedOnMouseDown.current = false;
        }
      }}
      onClick={(event) => {
        if (!open) return;
        if (dismissedOnMouseDown.current) {
          dismissedOnMouseDown.current = false;
          return;
        }
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="mail-search"
        role="dialog"
        aria-modal="false"
        aria-label="Search mail"
      >
        <div className="mail-search-hero">
          <span className="mail-search-hero-icon" aria-hidden="true">
            <Icon name="search" size={16} />
          </span>
          <label className="mail-search-main-label">
            <span className="mail-search-sr-label">Search mail</span>
            <input
              ref={input}
              type="search"
              className="mail-search-main-input"
              placeholder={
                onRerankSearch
                  ? 'Search mail… or ask in plain English (from:, subject:, after:, "phrase")'
                  : 'Search mail… try from:, to:, subject:, after:, "phrase", -exclude'
              }
              value={rawQuery}
              onChange={(e) => setRawQuery(e.target.value)}
            />
          </label>
          {hasActiveFilters && (
            <button
              type="button"
              className="mail-search-clear"
              onClick={handleClear}
              aria-label="Clear search query"
              title="Clear search query"
            >
              <Icon name="close" size={12} />
            </button>
          )}
          <button
            type="button"
            className="mail-search-close"
            onClick={onClose}
            aria-label="Close search"
            title="Close search (Esc)"
          >
            <Icon name="close" size={14} />
            <KeyboardHint subtle>Esc</KeyboardHint>
          </button>
        </div>

        <div className="mail-search-pills" role="group" aria-label="Search filters">
          {(accounts.length > 1 || activeSpace) && (
            <>
              <button
                type="button"
                className="mail-search-pill"
                data-testid="mail-search-scope-all"
                aria-pressed={account === "" && spaceScopeId === null}
                onClick={() => {
                  setAccount("");
                  setSpaceScopeId(null);
                }}
              >
                All
              </button>
              {activeSpace && (
                <button
                  type="button"
                  className={`mail-search-pill mail-search-pill-space space-preset-${activeSpace.color_preset}`}
                  data-testid="mail-search-scope-space"
                  aria-pressed={account === "" && spaceScopeId === activeSpace.id}
                  onClick={() => {
                    setAccount("");
                    setSpaceScopeId((prev) =>
                      prev === activeSpace.id ? null : activeSpace.id,
                    );
                  }}
                >
                  <span className="mail-search-space-dot" aria-hidden="true" />
                  <span>{activeSpace.name}</span>
                </button>
              )}
              {accounts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="mail-search-pill"
                  aria-pressed={account === a.id}
                  onClick={() => {
                    setSpaceScopeId(null);
                    setAccount(a.id);
                  }}
                >
                  {a.display_name ?? a.email}
                </button>
              ))}
              <span className="mail-search-pills-divider" aria-hidden="true" />
            </>
          )}
          <button
            type="button"
            className="mail-search-pill"
            aria-pressed={files}
            onClick={() => setFiles((prev) => !prev)}
          >
            <Icon name="paperclip" size={14} />
            <span>Has attachments</span>
          </button>
          <button
            type="button"
            className="mail-search-pill"
            aria-pressed={archivedOnly}
            onClick={() => setArchivedOnly((prev) => !prev)}
          >
            <Icon name="archive" size={14} />
            <span>Archived</span>
          </button>
          <button
            type="button"
            className="mail-search-pill"
            aria-pressed={unreadOnly}
            onClick={() => setUnreadOnly((prev) => !prev)}
          >
            <span>Unread</span>
          </button>
          <button
            type="button"
            className="mail-search-pill"
            aria-pressed={starredOnly}
            onClick={() => setStarredOnly((prev) => !prev)}
          >
            <Icon name="star" size={14} />
            <span>Starred</span>
          </button>
          {onRerankSearch && rawQuery.trim().length >= 2 && (
            <button
              type="button"
              className="mail-search-pill"
              data-testid="mail-search-rerank-btn"
              aria-pressed={Boolean(rerankScores)}
              disabled={reranking}
              onClick={() => void handleRerank()}
              title="Search and rerank by meaning in a single Decision 2 pass"
            >
              <span>{reranking ? "AI Searching…" : rerankMeta ?? "AI Search"}</span>
            </button>
          )}
        </div>
        {rerankError && (
          <div
            className="mail-search-status-row"
            role="alert"
            data-testid="mail-search-rerank-error"
          >
            <p className="mail-search-status">{rerankError}</p>
          </div>
        )}

        <div
          ref={resultsRef}
          className={`mail-search-results${repeating ? " is-repeating" : ""}${loading && results.length > 0 ? " is-refreshing" : ""}`}
          aria-label="Mail search results"
        >
          <div className="mail-search-status-row">
            <p className="mail-search-status tabular" role="status">
              {loading
                ? results.length > 0
                  ? "Loading more local mail…"
                  : "Searching local mail…"
                : error
                  ? "Search failed. Change a filter to retry."
                  : `${results.length} loaded ${results.length === 1 ? "result" : "results"}${more ? "; more may be available" : ""}`}
            </p>
            {incomplete && (
              <span className="mail-search-incomplete">
                Sync is incomplete; results may be missing.
              </span>
            )}
          </div>
          {loading && results.length === 0 && (
            <div className="mail-search-skeletons" aria-hidden="true">
              {[0, 1, 2].map((idx) => (
                <div key={idx} className="mail-search-skeleton-row">
                  <span className="mail-search-skeleton-avatar hearth-skeleton-bar" />
                  <div className="mail-search-skeleton-body">
                    <span className="mail-search-skeleton-line hearth-skeleton-bar" />
                    <span className="mail-search-skeleton-line short hearth-skeleton-bar" />
                  </div>
                </div>
              ))}
            </div>
          )}
          {!loading && !error && results.length === 0 && (
            <div className="mail-search-empty">
              <p>No exact local keyword matches.</p>
              {onRerankSearch && rawQuery.trim().length >= 2 && !rerankScores && (
                <button
                  type="button"
                  className="mail-search-pill"
                  data-testid="mail-search-empty-ai-btn"
                  disabled={reranking}
                  onClick={() => void handleRerank()}
                >
                  <span>{reranking ? "AI Searching…" : "Search by meaning with AI"}</span>
                  {!reranking && <KeyboardHint subtle>Enter</KeyboardHint>}
                </button>
              )}
            </div>
          )}
          {indicator && results.length > 0 && (
            <span
              aria-hidden="true"
              className="mail-search-indicator"
              style={{ transform: `translateY(${indicator.top}px)`, height: indicator.height }}
            />
          )}
          {results.map((thread, idx) => {
            const isActive = idx === activeIndex;
            const isSelected = selectedId === thread.id;
            const senderNames = thread.participants
              .map((p) => p.name || p.email)
              .filter(Boolean)
              .join(", ");
            const primaryParticipant = thread.participants[0];
            const initials = getInitials(
              primaryParticipant?.name ||
                primaryParticipant?.email ||
                thread.subject ||
                "?",
            );
            const accountEmail = accounts.find((a) => a.id === thread.account_id)?.email;
            return (
              <button
                key={thread.id}
                ref={(el) => {
                  resultRefs.current[idx] = el;
                }}
                type="button"
                className={`mail-search-row ${isActive ? "is-active" : ""} ${thread.is_unread ? "is-unread" : ""}`}
                data-active={isActive ? "true" : undefined}
                aria-pressed={isSelected}
                onMouseEnter={() => setActiveIndex(idx)}
                onDoubleClick={() => onPopout?.(thread)}
                onClick={() => {
                  setActiveIndex(idx);
                  onSelect(thread);
                }}
              >
                <span
                  className={`mail-search-avatar ${thread.is_unread ? "is-unread" : ""}`}
                  aria-hidden="true"
                >
                  {initials}
                </span>
                <span className="mail-search-row-body">
                  <span className="mail-search-row-top">
                    <span className="mail-search-row-heading">
                      {senderNames && (
                        <span className="mail-search-row-sender">{senderNames}</span>
                      )}
                      <strong className="mail-search-row-subject">
                        {renderHighlighted(decodeHtmlEntities(thread.subject) || "(No subject)")}
                      </strong>
                    </span>
                    <span className="mail-search-row-right">
                      {thread.is_archived && (
                        <span className="mail-search-badge">Archived</span>
                      )}
                      <span className="mail-search-row-time tabular">
                        {formatTimestamp(thread.last_message_at)}
                      </span>
                    </span>
                  </span>
                  {(thread.snippet || (accounts.length > 1 && accountEmail)) && (
                    <span className="mail-search-row-sub">
                      <span className="mail-search-row-snippet">
                        {thread.snippet
                          ? renderHighlighted(decodeHtmlEntities(thread.snippet))
                          : accountEmail}
                      </span>
                      {accounts.length > 1 && accountEmail && thread.snippet && (
                        <span className="mail-search-row-account">{accountEmail}</span>
                      )}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
          {more && (
            <button
              type="button"
              className="mail-search-more"
              disabled={loading}
              onClick={() => void loadMore()}
            >
              Load more results
            </button>
          )}
        </div>

        <div className="mail-search-footer">
          <div className="mail-search-hints" aria-hidden="true">
            <span>
              <KeyboardHint subtle>↑</KeyboardHint>
              <KeyboardHint subtle>↓</KeyboardHint>
              Navigate
            </span>
            <span>
              <KeyboardHint subtle>↵</KeyboardHint>
              Open
            </span>
            <span>
              Click outside or <KeyboardHint subtle>Esc</KeyboardHint> to close
            </span>
          </div>
          <span className="mail-search-footer-count tabular">
            {loading
              ? "Searching…"
              : `${results.length}${more ? "+" : ""} ${results.length === 1 && !more ? "result" : "results"}`}
          </span>
        </div>
      </div>
    </div>
  );
}
