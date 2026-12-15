import { useEffect, useRef, useState } from "react";
import type { Account, FetchedThread, ListThreadsRequest, Thread } from "../../contracts";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { formatTimestamp } from "../thread/sanitize";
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
  const [text, setText] = useState("");
  const [sender, setSender] = useState("");
  const [account, setAccount] = useState("");
  const [files, setFiles] = useState(false);
  const [results, setResults] = useState<Thread[]>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const request = useRef(0);
  // Native queries read the local store directly. Inbox refreshes should not
  // invalidate a paged search or reset its reading position.
  const demoThreads = search ? undefined : threads;
  const demoResults = useRef<Thread[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const resultRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    input.current?.focus();
  }, []);

  useEffect(() => {
    const current = ++request.current;
    setLoading(true);
    setError(false);
    setResults([]);
    setActiveIndex(0);
    setMore(false);
    const timer = window.setTimeout(() => {
      const query: ListThreadsRequest = {
        text: text.trim() || null,
        sender: sender.trim() || null,
        account_id: account || null,
        has_attachments: files,
        limit: 100,
        before: null,
      };
      const local = () =>
        (demoThreads ?? []).filter((thread) => {
          const messages = fetched?.[thread.id]?.messages ?? [];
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
          return (
            !thread.is_trashed &&
            (!account || thread.account_id === account) &&
            (!text.trim() || haystack.includes(text.trim().toLowerCase())) &&
            (!sender.trim() ||
              messages.some((m) =>
                `${m.from_addr.name ?? ""} ${m.from_addr.email}`
                  .toLowerCase()
                  .includes(sender.trim().toLowerCase()),
              )) &&
            (!files || messages.some((m) => m.has_attachments))
          );
        });
      if (!search) demoResults.current = local();
      void (search ? search(query) : Promise.resolve(demoResults.current.slice(0, 100)))
        .then((items) => {
          if (current !== request.current) return;
          setResults(items);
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
  }, [text, sender, account, files, search, demoThreads, fetched]);

  useEffect(() => {
    setActiveIndex((idx) =>
      results.length === 0 ? 0 : Math.max(0, Math.min(idx, results.length - 1)),
    );
  }, [results.length]);

  const loadMore = async () => {
    const last = results[results.length - 1];
    if (!last || loading) return;
    const current = request.current;
    setLoading(true);
    setError(false);
    try {
      const query: ListThreadsRequest = {
        text: text.trim() || null,
        sender: sender.trim() || null,
        account_id: account || null,
        has_attachments: files,
        limit: 100,
        before: [last.last_message_at, last.id],
      };
      const items = search
        ? await search(query)
        : demoResults.current.slice(results.length, results.length + 100);
      if (current !== request.current) return;
      setResults((previous) => [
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
    <div className="mail-search" onKeyDown={handleKeyDown}>
      <div className="mail-search-header">
        <div className="mail-search-primary-field">
          <Icon name="search" size={14} />
          <label className="mail-search-main-label">
            <span className="mail-search-sr-label">Search local mail</span>
            <input
              ref={input}
              type="search"
              className="mail-search-main-input"
              placeholder="Search local mail…"
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="mail-search-close"
            onClick={onClose}
            aria-label="Close search"
            title="Close search (Esc)"
          >
            <KeyboardHint subtle>Esc</KeyboardHint>
          </button>
        </div>

        <div className="mail-search-fields">
          <label className="mail-search-filter">
            <span>Sender</span>
            <input
              type="search"
              placeholder="From…"
              value={sender}
              onChange={(e) => setSender(e.target.value)}
            />
          </label>
          <label className="mail-search-filter">
            <span>Account</span>
            <select value={account} onChange={(e) => setAccount(e.target.value)}>
              <option value="">All accounts</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.display_name ?? a.email}
                </option>
              ))}
            </select>
          </label>
          <label className="mail-search-checkbox">
            <input
              type="checkbox"
              checked={files}
              onChange={(e) => setFiles(e.target.checked)}
            />
            <span>Has files</span>
          </label>
        </div>
      </div>

      <p className="mail-search-scope">
        Searching locally stored mail across categories, including archived mail.{" "}
        {incomplete
          ? "Sync is incomplete; results may be missing."
          : "Only synced mail is searchable."}
      </p>

      <div className="mail-search-results" aria-label="Mail search results">
        <p className="mail-search-status tabular" role="status">
          {loading
            ? results.length > 0
              ? "Loading more local mail…"
              : "Searching local mail…"
            : error
              ? "Search failed. Change a filter to retry."
              : `${results.length} loaded ${results.length === 1 ? "result" : "results"}${more ? "; more may be available" : ""}`}
        </p>
        {!loading && !error && results.length === 0 && (
          <p className="mail-search-empty">No matching local mail.</p>
        )}
        {results.map((thread, idx) => {
          const isActive = idx === activeIndex;
          const isSelected = selectedId === thread.id;
          return (
            <button
              key={thread.id}
              ref={(el) => {
                resultRefs.current[idx] = el;
              }}
              type="button"
              className={`mail-search-row ${isActive ? "is-active" : ""}`}
              data-active={isActive ? "true" : undefined}
              aria-pressed={isSelected}
              onMouseEnter={() => setActiveIndex(idx)}
              onDoubleClick={() => onPopout?.(thread)}
              onClick={() => {
                setActiveIndex(idx);
                onSelect(thread);
              }}
            >
              <span className="mail-search-row-top">
                <strong>{thread.subject || "(No subject)"}</strong>
                <span className="mail-search-row-time tabular">
                  {formatTimestamp(thread.last_message_at)}
                </span>
              </span>
              <span className="mail-search-row-meta">
                {thread.participants.map((p) => p.name || p.email).join(", ")} ·{" "}
                {accounts.find((a) => a.id === thread.account_id)?.email}
              </span>
              {thread.snippet && (
                <span className="mail-search-row-snippet">{thread.snippet}</span>
              )}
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

      <div className="mail-search-hints" aria-hidden="true">
        <span>
          <KeyboardHint subtle>↑</KeyboardHint> <KeyboardHint subtle>↓</KeyboardHint> navigate
        </span>
        <span>
          <KeyboardHint subtle>↵</KeyboardHint> open
        </span>
        <span>
          <KeyboardHint subtle>Esc</KeyboardHint> close
        </span>
      </div>
    </div>
  );
}
