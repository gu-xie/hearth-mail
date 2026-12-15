import type {
  DraftReplyMode,
  DraftSuggestionKind,
  DraftTone,
} from "../../contracts/types";
import type { ReplyMode } from "./helpers";

export const CONTINUATION_DEBOUNCE_MS = 400;
export const CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS = 200;
export const INITIAL_GHOST_RECIPIENT_DEBOUNCE_MS = 450;
export const MAX_TYPED_PREFIX_CHARS = 1000;
export const GHOST_CACHE_MAX_ENTRIES = 50;
export const CONTINUATION_RATE_CAP_MAX = 12;
export const CONTINUATION_RATE_CAP_WINDOW_MS = 60_000;

export const FORWARD_SEPARATOR_MARKER =
  "\n\n---------- Forwarded message ----------";

const WORD_BOUNDARY_END_PATTERN = /(?:\s|[.,;:!?)\]\'"—–-])$/;

export interface ForwardBodySplit {
  note: string;
  tail: string;
}

/**
 * Splits a compose body into the editable note above a forwarded message separator
 * and the trailing forwarded block. Non-forward modes return `{ note: bodyText, tail: "" }`.
 */
export function splitForwardBody(
  bodyText: string,
  defaultForwardBody: string,
  mode: ReplyMode,
): ForwardBodySplit {
  if (mode !== "forward") {
    return { note: bodyText, tail: "" };
  }
  if (defaultForwardBody.length > 0 && bodyText.endsWith(defaultForwardBody)) {
    return {
      note: bodyText.slice(0, bodyText.length - defaultForwardBody.length),
      tail: defaultForwardBody,
    };
  }
  const markerIndex = bodyText.indexOf(FORWARD_SEPARATOR_MARKER);
  if (markerIndex >= 0) {
    return {
      note: bodyText.slice(0, markerIndex),
      tail: bodyText.slice(markerIndex),
    };
  }
  return { note: bodyText, tail: "" };
}

export function isCaretAtEndOfNote(params: {
  isFocused: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  noteLength: number;
}): boolean {
  return (
    params.isFocused &&
    params.selectionStart !== null &&
    params.selectionEnd !== null &&
    params.selectionStart === params.selectionEnd &&
    params.selectionStart === params.noteLength
  );
}

export function isWordBoundaryEnd(note: string): boolean {
  return note.length > 0 && WORD_BOUNDARY_END_PATTERN.test(note);
}

export function getContinuationDebounceMs(note: string): number {
  return isWordBoundaryEnd(note)
    ? CONTINUATION_WORD_BOUNDARY_DEBOUNCE_MS
    : CONTINUATION_DEBOUNCE_MS;
}

export interface GhostPrefixMatchResult {
  matched: boolean;
  remainingGhost: string | null;
}

/**
 * Checks whether newly typed characters at the end of `note` match the prefix of
 * the currently visible `ghostText`, allowing zero-request incremental consumption.
 */
export function matchGhostPrefix(
  prevNote: string,
  nextNote: string,
  ghostText: string | null,
): GhostPrefixMatchResult {
  if (!ghostText || nextNote.length <= prevNote.length) {
    return { matched: false, remainingGhost: null };
  }
  if (!nextNote.startsWith(prevNote)) {
    return { matched: false, remainingGhost: null };
  }
  const added = nextNote.slice(prevNote.length);
  if (!ghostText.startsWith(added)) {
    return { matched: false, remainingGhost: null };
  }
  const remaining = ghostText.slice(added.length);
  return {
    matched: true,
    remainingGhost: remaining.length > 0 ? remaining : null,
  };
}

/**
 * Takes up to the last `maxChars` Unicode code points from `note`,
 * preserving trailing whitespace verbatim for inline continuations.
 */
export function sliceTypedPrefix(
  note: string,
  maxChars: number = MAX_TYPED_PREFIX_CHARS,
): string {
  if (note.length <= maxChars) {
    return note;
  }
  const chars = Array.from(note);
  if (chars.length <= maxChars) {
    return note;
  }
  return chars.slice(chars.length - maxChars).join("");
}

export function buildGhostCacheKey(params: {
  kind: DraftSuggestionKind;
  threadId?: string | null;
  replyMode: DraftReplyMode;
  recipientsSig: string;
  tone: DraftTone;
  subject: string;
  typedPrefix: string;
}): string {
  return JSON.stringify([
    params.kind,
    params.threadId ?? "",
    params.replyMode,
    params.recipientsSig,
    params.tone,
    params.subject.trim(),
    params.typedPrefix,
  ]);
}

export class BoundedGhostCache {
  private readonly maxEntries: number;
  private readonly store = new Map<string, string>();

  constructor(maxEntries: number = GHOST_CACHE_MAX_ENTRIES) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(key: string): string | undefined {
    const value = this.store.get(key);
    if (value !== undefined) {
      // Refresh recency for LRU eviction.
      this.store.delete(key);
      this.store.set(key, value);
    }
    return value;
  }

  set(key: string, value: string): void {
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) {
        this.store.delete(oldest);
      }
    }
    this.store.set(key, value);
  }

  clear(): void {
    this.store.clear();
  }

  get size(): number {
    return this.store.size;
  }
}

export class SlidingWindowRateLimiter {
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private timestamps: number[] = [];

  constructor(
    maxRequests: number = CONTINUATION_RATE_CAP_MAX,
    windowMs: number = CONTINUATION_RATE_CAP_WINDOW_MS,
  ) {
    this.maxRequests = Math.max(0, maxRequests);
    this.windowMs = Math.max(1, windowMs);
  }

  private prune(now: number): void {
    const cutoff = now - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
  }

  canConsume(now: number): boolean {
    this.prune(now);
    return this.timestamps.length < this.maxRequests;
  }

  record(now: number): void {
    this.prune(now);
    this.timestamps.push(now);
  }

  reset(): void {
    this.timestamps = [];
  }

  count(now: number): number {
    this.prune(now);
    return this.timestamps.length;
  }
}
