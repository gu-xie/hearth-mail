import { useEffect, useMemo, useRef, useState } from "react";
import type { Account, FetchedThread, ListThreadsRequest, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { formatTimestamp } from "../thread/sanitize";
import { decodeHtmlEntities } from "./VirtualizedThreadList";
import "./mailSearch.css";

interface Props {
  accounts: Account[];
  threads: Thread[];
  fetched?: Record<string, FetchedThread>;
  search?: (query: ListThreadsRequest) => Promise<Thread[]>;
  incomplete: boolean;
  selectedId: string | null;
  onPopout?: (thread: Thread) => void;
  onSelect: (thread: Thread) => void;
  onClose: () => void;
}

interface ParsedSpotlightQuery {
  text: string | null;
  sender: string | null;
  hasAttachments: boolean;
  archivedOnly: boolean;
  unreadOnly: boolean;
  starredOnly: boolean;
}

const SPOTLIGHT_TOKEN_RE = /(?:from:(?:"([^"]*)"|'([^']*)'|(\S*))|\S+)/gi;

function parseSpotlightQuery(raw: string): ParsedSpotlightQuery {
  let sender: string | null = null;
  let hasAttachments = false;
  let archivedOnly = false;
  let unreadOnly = false;
  let starredOnly = false;
  const textTokens: string[] = [];

  for (const match of raw.matchAll(SPOTLIGHT_TOKEN_RE)) {
    const token = match[0];
    const lower = token.toLowerCase();
    if (lower.startsWith("from:")) {
      const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
      if (value) sender = value;
      continue;
    }
    if (
      lower === "has:attachment" ||
      lower === "has:attachments" ||
      lower === "has:file" ||
      lower === "has:files"
    ) {
      hasAttachments = true;
      continue;
    }
    if (lower === "is:archived" || lower === "in:archived") {
      archivedOnly = true;
      continue;
    }
    if (lower === "is:unread") {
      unreadOnly = true;
      continue;
    }
    if (lower === "is:starred") {
      starredOnly = true;
      continue;
    }
    textTokens.push(token);
  }

  return {
    text: textTokens.length > 0 ? textTokens.join(" ") : null,
    sender,
    hasAttachments,
    archivedOnly,
    unreadOnly,
    starredOnly,
  };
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
  accounts,
  threads,
  fetched,
  search,
  incomplete,
  selectedId,
  onSelect,
  onPopout,
  onClose,
}: Props) {
  const [rawQuery, setRawQuery] = useState("");
  const [account, setAccount] = useState("");
  const [files, setFiles] = useState(false);
  const [archivedOnly, setArchivedOnly] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [rawResults, setRawResults] = useState<Thread[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef(0);
  const dismissedOnMouseDown = useRef(false);
  // Native queries read the local store directly. Inbox refreshes should not
  // invalidate a paged search or reset its reading position.
  const demoThreads = search ? undefined : threads;
  const demoFetched = search ? undefined : fetched;
  const demoResults = useRef<Thread[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const parsed = useMemo(() => parseSpotlightQuery(rawQuery), [rawQuery]);
  const effectiveHasAttachments = files || parsed.hasAttachments;
  const effectiveArchived = archivedOnly || parsed.archivedOnly;
  const effectiveUnread = unreadOnly || parsed.unreadOnly;
  const effectiveStarred = parsed.starredOnly;
  const hasActiveFilters =
    rawQuery.length > 0 || account !== "" || files || archivedOnly || unreadOnly;

  const results = useMemo(
    () =>
      rawResults.filter(
        (thread) =>
          (!effectiveArchived || thread.is_archived) &&
          (!effectiveUnread || thread.is_unread) &&
          (!effectiveStarred || thread.is_starred),
      ),
    [rawResults, effectiveArchived, effectiveUnread, effectiveStarred],
  );

  useEffect(() => {
    input.current?.focus();
  }, []);

  useEffect(() => {
    const current = ++request.current;
    setLoading(true);
    setError(false);
    setRawResults([]);
    setActiveIndex(0);
    setMore(false);
    const timer = window.setTimeout(() => {
      const query: ListThreadsRequest = {
        text: parsed.text,
        sender: parsed.sender,
        account_id: account || null,
        has_attachments: effectiveHasAttachments,
        limit: 100,
        before: null,
      };
      const local = () =>
        (demoThreads ?? []).filter((thread) => {
          const messages = demoFetched?.[thread.id]?.messages ?? [];
          const haystack = [
            thread.subject,
            thread.snippet,
            ...messages.flatMap((m) => [
              m.subject,
              m.snippet,
              m.body_text ?? "",
              m.body_html ?? "",
            ]),
          ]
            .join(" ")
            .toLowerCase();
          const senderTargets = [
            ...thread.participants,
            ...messages.map((m) => m.from_addr),
          ];
          return (
            !thread.is_trashed &&
            (!account || thread.account_id === account) &&
            (!parsed.text || haystack.includes(parsed.text.toLowerCase())) &&
            (!parsed.sender ||
              senderTargets.some((p) =>
                `${p.name ?? ""} ${p.email}`
                  .toLowerCase()
                  .includes(parsed.sender!.toLowerCase()),
              )) &&
            (!effectiveHasAttachments || messages.some((m) => m.has_attachments)) &&
            (!effectiveArchived || thread.is_archived) &&
            (!effectiveUnread || thread.is_unread) &&
            (!effectiveStarred || thread.is_starred)
          );
        });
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
    }, 150);
    return () => {
      window.clearTimeout(timer);
      request.current++;
    };
  }, [
    parsed.text,
    parsed.sender,
    account,
    effectiveHasAttachments,
    search,
    demoThreads,
    demoFetched,
    search ? false : effectiveArchived,
    search ? false : effectiveUnread,
    search ? false : effectiveStarred,
  ]);

  useEffect(() => {
    setActiveIndex((idx) =>
      results.length === 0 ? 0 : Math.max(0, Math.min(idx, results.length - 1)),
    );
  }, [results.length]);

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
        account_id: account || null,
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
    setFiles(false);
    setArchivedOnly(false);
    setUnreadOnly(false);
    input.current?.focus();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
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
      }
    }
  };

  return (
    <div
      className="mail-search-backdrop"
      onKeyDown={handleKeyDown}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          dismissedOnMouseDown.current = true;
          onClose();
        } else {
          dismissedOnMouseDown.current = false;
        }
      }}
      onClick={(event) => {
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
              placeholder="Search mail, people, or subjects…"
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
              ×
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
          {accounts.length > 1 && (
            <>
              <button
                type="button"
                className="mail-search-pill"
                aria-pressed={account === ""}
                onClick={() => setAccount("")}
              >
                All
              </button>
              {accounts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="mail-search-pill"
                  aria-pressed={account === a.id}
                  onClick={() => setAccount(a.id)}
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
        </div>

        <div className="mail-search-results" aria-label="Mail search results">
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
          {!loading && !error && results.length === 0 && (
            <p className="mail-search-empty">No matching local mail.</p>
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
                        {decodeHtmlEntities(thread.subject) || "(No subject)"}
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
                        {decodeHtmlEntities(thread.snippet) || accountEmail}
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
