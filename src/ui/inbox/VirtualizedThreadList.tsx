import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Account, Category, Thread } from "../../contracts";
import { formatSenderShort, formatTimestamp } from "../thread/sanitize";
import {
  COMPACT_ROW_HEIGHT,
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  computeScrollTopForIndex,
  computeVirtualWindow,
} from "./virtualization";

export interface VirtualizedThreadListProps {
  threads: Thread[];
  categories: Category[];
  accounts: Account[];
  selectedThreadId: string | null;
  activeCategoryName: string;
  showAccountChips?: boolean;
  dense?: boolean;
  isLoading?: boolean;
  onSelectThread: (thread: Thread) => void;
  onArchiveThread: (thread: Thread) => void;
  onToggleStarThread: (thread: Thread) => void;
}

const ACCOUNT_PALETTE = [
  "#38bdf8",
  "#10b981",
  "#f59e0b",
  "#a78bfa",
  "#fb7185",
  "#2dd4bf",
];

export function getAccountColor(account: Account | undefined, index: number): string {
  if (!account) return "#818cf8";
  if (index >= 0) return ACCOUNT_PALETTE[index % ACCOUNT_PALETTE.length];
  let hash = 0;
  for (let i = 0; i < account.id.length; i++) {
    hash = (hash * 31 + account.id.charCodeAt(i)) >>> 0;
  }
  return ACCOUNT_PALETTE[hash % ACCOUNT_PALETTE.length];
}

export function VirtualizedThreadList({
  threads,
  categories,
  accounts,
  selectedThreadId,
  activeCategoryName,
  showAccountChips = true,
  dense = false,
  isLoading = false,
  onSelectThread,
  onArchiveThread,
  onToggleStarThread,
}: VirtualizedThreadListProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);

  const rowHeight = dense ? COMPACT_ROW_HEIGHT : DEFAULT_ROW_HEIGHT;

  const categoryById = useMemo(() => {
    const map = new Map<string, Category>();
    for (const c of categories) {
      map.set(c.id, c);
      map.set(c.slug, c);
    }
    return map;
  }, [categories]);

  const accountLookup = useMemo(() => {
    const map = new Map<string, { account: Account; color: string }>();
    accounts.forEach((account, index) => {
      map.set(account.id, { account, color: getAccountColor(account, index) });
    });
    return map;
  }, [accounts]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;

    const updateHeight = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight);
      }
    };
    updateHeight();

    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const selectedIndex = useMemo(() => {
    if (!selectedThreadId) return -1;
    return threads.findIndex((t) => t.id === selectedThreadId);
  }, [threads, selectedThreadId]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || selectedIndex < 0) return;

    const nextScrollTop = computeScrollTopForIndex({
      index: selectedIndex,
      scrollTop: el.scrollTop,
      viewportHeight: el.clientHeight || viewportHeight,
      itemHeight: rowHeight,
    });

    if (nextScrollTop !== null) {
      el.scrollTop = nextScrollTop;
      setScrollTop(nextScrollTop);
    }
  }, [selectedIndex, rowHeight, viewportHeight]);

  const virtualWindow = useMemo(
    () =>
      computeVirtualWindow({
        totalCount: threads.length,
        scrollTop,
        viewportHeight,
        itemHeight: rowHeight,
        overscan: DEFAULT_OVERSCAN,
      }),
    [threads.length, scrollTop, viewportHeight, rowHeight],
  );

  if (isLoading) {
    return (
      <div className="thread-list" aria-busy="true" data-testid="thread-list-skeleton">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div key={idx} className="thread-row-skeleton">
            <div className="skeleton-bar w-40" />
            <div className="skeleton-bar w-75" />
            <div className="skeleton-bar w-90" />
          </div>
        ))}
      </div>
    );
  }

  if (threads.length === 0) {
    return (
      <div className="thread-list" data-testid="thread-list-empty">
        <div className="empty-state">
          <div className="empty-check" aria-hidden="true">
            <Icon name="check" size={20} />
          </div>
          <h4>Inbox Zero in {activeCategoryName}</h4>
          <p>
            Switch split tabs with <KeyboardHint>1</KeyboardHint>–
            <KeyboardHint>5</KeyboardHint> or press <KeyboardHint>Z</KeyboardHint>{" "}
            to undo.
          </p>
        </div>
      </div>
    );
  }

  const visibleSlice = threads.slice(
    virtualWindow.startIndex,
    virtualWindow.endIndex,
  );

  return (
    <div
      ref={containerRef}
      className="thread-list"
      role="listbox"
      aria-label="Thread list"
      data-testid="virtualized-thread-list"
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div
        className="virtual-spacer"
        style={{
          height: `${virtualWindow.totalHeight}px`,
          position: "relative",
        }}
      >
        <div
          className="virtual-window"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            transform: `translateY(${virtualWindow.offsetTop}px)`,
          }}
        >
          {visibleSlice.map((thread) => {
            const isSelected = thread.id === selectedThreadId;
            const sender = thread.participants[0]
              ? formatSenderShort(thread.participants[0])
              : "Unknown sender";
            const cat = thread.category_id
              ? categoryById.get(thread.category_id)
              : undefined;
            const acctMeta = accountLookup.get(thread.account_id);
            const confidencePct =
              typeof thread.ai_confidence === "number"
                ? Math.round(thread.ai_confidence * 100)
                : null;

            return (
              <div
                key={thread.id}
                role="option"
                aria-selected={isSelected}
                data-thread-id={thread.id}
                style={{ height: `${rowHeight}px` }}
                className={`thread-row ${thread.is_unread ? "unread" : ""} ${
                  isSelected ? "selected" : ""
                }`}
                onClick={() => onSelectThread(thread)}
              >
                <div className="row-line-1">
                  <div className="row-sender-wrap">
                    <span
                      className={`unread-dot ${thread.is_unread ? "" : "read"}`}
                      aria-hidden="true"
                    />
                    <span className="row-sender">{sender}</span>
                    {thread.is_starred && (
                      <span
                        className="row-star-indicator"
                        title="Starred"
                        aria-label="Starred"
                      >
                        <Icon name="star" />
                      </span>
                    )}
                  </div>
                  <div className="row-meta-right">
                    <span className="row-time tabular">
                      {formatTimestamp(thread.last_message_at)}
                    </span>
                    <div
                      className="row-actions-hover"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        type="button"
                        className="mini-act"
                        title="Archive (E)"
                        aria-label={`Archive ${thread.subject}`}
                        onClick={() => onArchiveThread(thread)}
                      >
                        E
                      </button>
                      <button
                        type="button"
                        className={`mini-act ${thread.is_starred ? "active-star" : ""}`}
                        title="Star (S)"
                        aria-label={`${
                          thread.is_starred ? "Unstar" : "Star"
                        } ${thread.subject}`}
                        onClick={() => onToggleStarThread(thread)}
                      >
                        <Icon name="star" />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="row-line-2">
                  <span className="row-subject">
                    {thread.subject || "(No subject)"}
                  </span>
                  {thread.message_count > 1 && (
                    <span className="row-msg-count tabular">
                      [{thread.message_count}]
                    </span>
                  )}
                </div>

                <div className="row-line-3">
                  <span className="row-snippet">{thread.snippet}</span>
                  <div className="row-pills">
                    {cat && (
                      <span className="cat-pill" title={`Category: ${cat.name}`}>
                        <span
                          className="cat-pill-dot"
                          style={{ background: cat.color ?? "var(--accent)" }}
                        />
                        <span>{cat.name}</span>
                      </span>
                    )}
                    {confidencePct !== null && (
                      <span
                        className="ai-conf-pill tabular"
                        title={
                          thread.ai_provider_id
                            ? `Classified by ${thread.ai_provider_id}`
                            : "AI confidence"
                        }
                      >
                        {confidencePct}%
                      </span>
                    )}
                    {showAccountChips && acctMeta && (
                      <span
                        className="acct-tag"
                        style={{ borderLeft: `2px solid ${acctMeta.color}` }}
                      >
                        {(acctMeta.account.display_name ?? acctMeta.account.email).split(" ")[0]}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
