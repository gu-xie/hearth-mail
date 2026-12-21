import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import { hearthApi, type ReleaseNotesResult } from "../../contracts";
import {
  formatReleaseDate,
  formatVersion,
  isSafeHttpUrl,
  mightHaveSkippedVersions,
  normalizeVersion,
  openReleaseNotesLink,
  releaseTagUrl,
  trimReleaseNotesFooter,
  type ReleaseNotesLinkHandlers,
} from "./updateUtils";

export type ReleaseNotesFetcher = (
  fromVersion: string | null | undefined,
  toVersion: string,
) => Promise<ReleaseNotesResult>;

export interface UseReleaseNotesOptions {
  enabled: boolean;
  fromVersion?: string | null;
  toVersion?: string | null;
  fallbackNotes?: string | null;
  fallbackPubDate?: string | null;
  localOnly?: boolean;
  fetchReleaseNotes?: ReleaseNotesFetcher;
}

export interface UseReleaseNotesState {
  loading: boolean;
  result: ReleaseNotesResult | null;
}

function buildClientFallback(
  fromVersion: string | null | undefined,
  toVersion: string,
  fallbackNotes: string | null | undefined,
  fallbackPubDate: string | null | undefined,
  localOnly: boolean,
  error?: string | null,
): ReleaseNotesResult {
  const cleanTo = normalizeVersion(toVersion);
  const url = releaseTagUrl(cleanTo);
  if (localOnly) {
    return {
      entries: [],
      source: "local_only",
      release_url: url,
      skipped_earlier_versions: false,
      rate_limited: false,
      error: null,
    };
  }
  const trimmedFallback = fallbackNotes?.trim() ?? "";
  if (trimmedFallback) {
    return {
      entries: [
        {
          version: cleanTo,
          tag_name: formatVersion(cleanTo),
          name: null,
          published_at: fallbackPubDate ?? null,
          body: trimmedFallback,
          html_url: url,
        },
      ],
      source: "latest_manifest",
      release_url: url,
      skipped_earlier_versions: mightHaveSkippedVersions(fromVersion, cleanTo),
      rate_limited: false,
      error: error ?? null,
    };
  }
  return {
    entries: [],
    source: "fallback_link",
    release_url: url,
    skipped_earlier_versions: mightHaveSkippedVersions(fromVersion, cleanTo),
    rate_limited: false,
    error: error ?? null,
  };
}

/**
 * Loads release notes on demand when a release-notes view is shown.
 * Failures never throw or affect installing updates.
 */
export function useReleaseNotes({
  enabled,
  fromVersion = null,
  toVersion = null,
  fallbackNotes = null,
  fallbackPubDate = null,
  localOnly = false,
  fetchReleaseNotes = hearthApi.getReleaseNotes,
}: UseReleaseNotesOptions): UseReleaseNotesState {
  const cleanTo = toVersion ? normalizeVersion(toVersion) : "";
  const cleanFrom = fromVersion ? normalizeVersion(fromVersion) : null;

  const [state, setState] = useState<UseReleaseNotesState>(() => {
    if (!enabled || !cleanTo) return { loading: false, result: null };
    if (localOnly) {
      return {
        loading: false,
        result: buildClientFallback(cleanFrom, cleanTo, null, null, true),
      };
    }
    return { loading: true, result: null };
  });

  useEffect(() => {
    if (!enabled || !cleanTo) {
      setState({ loading: false, result: null });
      return;
    }
    if (localOnly) {
      setState({
        loading: false,
        result: buildClientFallback(cleanFrom, cleanTo, null, null, true),
      });
      return;
    }

    let active = true;
    setState({ loading: true, result: null });

    void fetchReleaseNotes(cleanFrom, cleanTo)
      .then((res) => {
        if (!active) return;
        // If backend returned no entries (e.g. fallback link, browser demo, or GitHub API
        // replication lag right after a release) and caller already holds `latest.json` notes,
        // display them instead of an empty state.
        if (
          res.entries.length === 0 &&
          (res.source === "fallback_link" || res.source === "github_api") &&
          fallbackNotes?.trim()
        ) {
          setState({
            loading: false,
            result: buildClientFallback(
              cleanFrom,
              cleanTo,
              fallbackNotes,
              fallbackPubDate,
              false,
              res.error,
            ),
          });
          return;
        }
        setState({ loading: false, result: res });
      })
      .catch((err) => {
        if (!active) return;
        setState({
          loading: false,
          result: buildClientFallback(
            cleanFrom,
            cleanTo,
            fallbackNotes,
            fallbackPubDate,
            false,
            err instanceof Error ? err.message : String(err),
          ),
        });
      });

    return () => {
      active = false;
    };
  }, [
    enabled,
    cleanFrom,
    cleanTo,
    fallbackNotes,
    fallbackPubDate,
    localOnly,
    fetchReleaseNotes,
  ]);

  return state;
}

// ---------------------------------------------------------------------------
// Safe Markdown → React renderer
//
// Emits ONLY: h1-h4, p, ul, ol, li, strong, em, code, pre, blockquote, a, hr, br.
// Never uses `dangerouslySetInnerHTML`, never renders `<img>` or raw HTML tags,
// and only makes `http(s)` URLs clickable.
// ---------------------------------------------------------------------------

/** Strips HTML comments and dangerous `<script>`/`<style>` blocks outside fenced code blocks. */
function stripUnsafeHtmlBlocks(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let inComment = false;
  let inDangerousBlock: "script" | "style" | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!inFence && !inComment && !inDangerousBlock) {
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        inFence = true;
        fenceChar = trimmed.slice(0, 3);
        out.push(rawLine);
        continue;
      }
    } else if (inFence) {
      out.push(rawLine);
      if (trimmed.startsWith(fenceChar)) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }

    let line = rawLine;
    // Handle multi-line comments or script/style tags spanning lines.
    while (line.length > 0) {
      if (inComment) {
        const end = line.indexOf("-->");
        if (end === -1) {
          line = "";
          break;
        }
        line = line.slice(end + 3);
        inComment = false;
        continue;
      }
      if (inDangerousBlock) {
        const closeRe = new RegExp(`</${inDangerousBlock}\\s*>`, "i");
        const m = closeRe.exec(line);
        if (!m) {
          line = "";
          break;
        }
        line = line.slice(m.index + m[0].length);
        inDangerousBlock = null;
        continue;
      }
      break;
    }

    if (!inComment && !inDangerousBlock && line.length > 0) {
      // Remove inline HTML comments, `<script>...</script>`, and `<style>...</style>` on this line
      // while preserving inline backtick code spans untouched.
      line = stripInlineHtmlCommentsAndScripts(line, (kind) => {
        if (kind === "comment") inComment = true;
        else inDangerousBlock = kind;
      });
      out.push(line);
    } else if (rawLine.trim() === "") {
      out.push("");
    }
  }

  return out.join("\n");
}

function stripInlineHtmlCommentsAndScripts(
  line: string,
  onUnclosed: (kind: "comment" | "script" | "style") => void,
): string {
  let result = "";
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      // Preserve backtick code spans verbatim.
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const close = line.indexOf(delim, i + ticks);
      if (close !== -1) {
        result += line.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
      result += delim;
      i += ticks;
      continue;
    }
    if (line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end === -1) {
        onUnclosed("comment");
        return result;
      }
      i = end + 3;
      continue;
    }
    const rest = line.slice(i);
    const scriptOpen = /^<script\b[^>]*>/i.exec(rest);
    if (scriptOpen) {
      const afterOpen = i + scriptOpen[0].length;
      const closeMatch = /<\/script\s*>/i.exec(line.slice(afterOpen));
      if (!closeMatch) {
        onUnclosed("script");
        return result;
      }
      i = afterOpen + closeMatch.index + closeMatch[0].length;
      continue;
    }
    const styleOpen = /^<style\b[^>]*>/i.exec(rest);
    if (styleOpen) {
      const afterOpen = i + styleOpen[0].length;
      const closeMatch = /<\/style\s*>/i.exec(line.slice(afterOpen));
      if (!closeMatch) {
        onUnclosed("style");
        return result;
      }
      i = afterOpen + closeMatch.index + closeMatch[0].length;
      continue;
    }
    result += line[i];
    i += 1;
  }
  return result;
}

/** Finds matching closing `)` for a markdown link destination starting right after `(`. */
function findLinkCloseParen(text: string, startAfterOpenParen: number): number {
  let depth = 1;
  for (let i = startAfterOpenParen; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Finds matching closing `]` for a markdown link/image label starting right after `[`. */
function findCloseBracket(text: string, startAfterOpenBracket: number): number {
  let depth = 1;
  for (let i = startAfterOpenBracket; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseLinkDestination(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end !== -1) return trimmed.slice(1, end).trim();
  }
  // Drop optional Markdown link title: `url "title"` or `url 'title'`.
  const spaceIdx = trimmed.search(/\s/);
  return spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
}

function renderInline(
  text: string,
  linkHandlers: ReleaseNotesLinkHandlers | undefined,
  keyPrefix: string,
  insideLink = false,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let i = 0;
  let plain = "";
  let keyIdx = 0;

  const flushPlain = () => {
    if (plain) {
      nodes.push(plain);
      plain = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    // Backslash escape for ASCII punctuation.
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!<>]/.test(text[i + 1])) {
      plain += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span: `code` (or ``code``)
    if (ch === "`") {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === "`") ticks += 1;
      const delim = "`".repeat(ticks);
      const close = text.indexOf(delim, i + ticks);
      if (close !== -1) {
        flushPlain();
        const codeContent = text.slice(i + ticks, close);
        nodes.push(<code key={`${keyPrefix}-c-${keyIdx++}`}>{codeContent}</code>);
        i = close + ticks;
        continue;
      }
      plain += delim;
      i += ticks;
      continue;
    }

    // Image `![alt](url)` — never load images; show alt text only.
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findCloseBracket(text, i + 2);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findLinkCloseParen(text, closeBracket + 2);
        if (closeParen !== -1) {
          const alt = text.slice(i + 2, closeBracket);
          plain += alt;
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Link `[label](url)` — only http(s) links render as clickable <a>; other schemes render as plain text.
    if (ch === "[" && !insideLink) {
      const closeBracket = findCloseBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const closeParen = findLinkCloseParen(text, closeBracket + 2);
        if (closeParen !== -1) {
          const labelRaw = text.slice(i + 1, closeBracket);
          const destRaw = text.slice(closeBracket + 2, closeParen);
          const safeUrl = isSafeHttpUrl(parseLinkDestination(destRaw));
          const labelNodes = renderInline(
            labelRaw,
            linkHandlers,
            `${keyPrefix}-l-${keyIdx}`,
            true,
          );
          flushPlain();
          if (safeUrl) {
            nodes.push(
              <a
                key={`${keyPrefix}-a-${keyIdx++}`}
                href={safeUrl}
                rel="noopener noreferrer"
                className="hearth-release-notes-link"
                onClick={(event) => {
                  event.preventDefault();
                  void openReleaseNotesLink(safeUrl, linkHandlers).catch(() => {});
                }}
              >
                {labelNodes}
              </a>,
            );
          } else {
            nodes.push(
              <Fragment key={`${keyPrefix}-txt-${keyIdx++}`}>{labelNodes}</Fragment>,
            );
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // Angle-bracket autolinks `<https://...>` / `<http://...>` or raw HTML tags.
    if (ch === "<") {
      const rest = text.slice(i);
      const brMatch = /^<br\s*\/?>/i.exec(rest);
      if (brMatch) {
        flushPlain();
        nodes.push(<br key={`${keyPrefix}-br-${keyIdx++}`} />);
        i += brMatch[0].length;
        continue;
      }
      const autoLink = /^<(https?:\/\/[^\s<>]+)>/i.exec(rest);
      if (autoLink && !insideLink) {
        const safeUrl = isSafeHttpUrl(autoLink[1]);
        flushPlain();
        if (safeUrl) {
          nodes.push(
            <a
              key={`${keyPrefix}-al-${keyIdx++}`}
              href={safeUrl}
              rel="noopener noreferrer"
              className="hearth-release-notes-link"
              onClick={(event) => {
                event.preventDefault();
                void openReleaseNotesLink(safeUrl, linkHandlers).catch(() => {});
              }}
            >
              {autoLink[1]}
            </a>,
          );
        } else {
          plain += autoLink[1];
        }
        i += autoLink[0].length;
        continue;
      }
      // Drop any raw HTML tag (`<img ...>`, `<a ...>`, `</span>`, etc.) so raw HTML never executes.
      const htmlTag = /^<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/.exec(rest);
      if (htmlTag) {
        i += htmlTag[0].length;
        continue;
      }
    }

    // Bare `http://` or `https://` URLs (common in GitHub auto-generated PR lists).
    if (
      !insideLink &&
      (text.startsWith("https://", i) || text.startsWith("http://", i)) &&
      (i === 0 || /[\s([{-]/.test(text[i - 1]))
    ) {
      const match = /^https?:\/\/[^\s<>]+/.exec(text.slice(i));
      if (match) {
        let candidate = match[0];
        // Trim trailing punctuation not part of URLs.
        while (candidate.length > 0 && /[.,;:!?]/.test(candidate[candidate.length - 1])) {
          candidate = candidate.slice(0, -1);
        }
        while (
          candidate.endsWith(")") &&
          (candidate.match(/\(/g)?.length ?? 0) < (candidate.match(/\)/g)?.length ?? 0)
        ) {
          candidate = candidate.slice(0, -1);
        }
        const safeUrl = isSafeHttpUrl(candidate);
        if (safeUrl) {
          flushPlain();
          nodes.push(
            <a
              key={`${keyPrefix}-u-${keyIdx++}`}
              href={safeUrl}
              rel="noopener noreferrer"
              className="hearth-release-notes-link"
              onClick={(event) => {
                event.preventDefault();
                void openReleaseNotesLink(safeUrl, linkHandlers).catch(() => {});
              }}
            >
              {candidate}
            </a>,
          );
          i += candidate.length;
          continue;
        }
      }
    }

    // Bold `**...**` or `__...__`
    if ((text.startsWith("**", i) || text.startsWith("__", i)) && text[i + 2] !== " ") {
      const delim = text.slice(i, i + 2);
      const close = text.indexOf(delim, i + 2);
      if (close > i + 2 && text[close - 1] !== " ") {
        flushPlain();
        nodes.push(
          <strong key={`${keyPrefix}-b-${keyIdx++}`}>
            {renderInline(
              text.slice(i + 2, close),
              linkHandlers,
              `${keyPrefix}-bi-${keyIdx}`,
              insideLink,
            )}
          </strong>,
        );
        i = close + 2;
        continue;
      }
    }

    // Italic `*...*` or `_..._` (underscore only at word boundary so snake_case stays plain).
    if (
      (ch === "*" || (ch === "_" && (i === 0 || !/[A-Za-z0-9]/.test(text[i - 1])))) &&
      text[i + 1] !== ch &&
      text[i + 1] !== " "
    ) {
      let close = text.indexOf(ch, i + 1);
      while (
        close !== -1 &&
        ch === "_" &&
        close + 1 < text.length &&
        /[A-Za-z0-9]/.test(text[close + 1])
      ) {
        close = text.indexOf(ch, close + 1);
      }
      if (close > i + 1 && text[close - 1] !== " ") {
        flushPlain();
        nodes.push(
          <em key={`${keyPrefix}-e-${keyIdx++}`}>
            {renderInline(
              text.slice(i + 1, close),
              linkHandlers,
              `${keyPrefix}-ei-${keyIdx}`,
              insideLink,
            )}
          </em>,
        );
        i = close + 1;
        continue;
      }
    }

    plain += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const HR_RE = /^(?:---+|\*\*\*+|___+)\s*$/;
const UL_ITEM_RE = /^\s*[-*+]\s+(.*)$/;
const OL_ITEM_RE = /^\s*\d+[.)]\s+(.*)$/;
const BLOCKQUOTE_RE = /^>\s?(.*)$/;
const FENCE_RE = /^(`{3,}|~{3,})/;

function renderBlocks(
  markdown: string,
  linkHandlers: ReleaseNotesLinkHandlers | undefined,
  keyPrefix: string,
): ReactNode[] {
  const cleaned = stripUnsafeHtmlBlocks(markdown);
  const lines = cleaned.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const fenceChar = fence[0];
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const closeTrim = lines[i].trim();
        if (
          closeTrim.startsWith(fenceChar.repeat(fence.length)) &&
          closeTrim.replace(new RegExp(`\\${fenceChar}`, "g"), "") === ""
        ) {
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push(
        <pre key={`${keyPrefix}-pre-${blockIdx++}`}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(trimmed)) {
      blocks.push(<hr key={`${keyPrefix}-hr-${blockIdx++}`} />);
      i += 1;
      continue;
    }

    // Heading (h1-h4; h5/h6 clamped to h4)
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 4);
      const headingText = headingMatch[2].replace(/\s+#+\s*$/, "").trim();
      const children = renderInline(
        headingText,
        linkHandlers,
        `${keyPrefix}-h-${blockIdx}`,
      );
      const key = `${keyPrefix}-h-${blockIdx++}`;
      if (level === 1) blocks.push(<h1 key={key}>{children}</h1>);
      else if (level === 2) blocks.push(<h2 key={key}>{children}</h2>);
      else if (level === 3) blocks.push(<h3 key={key}>{children}</h3>);
      else blocks.push(<h4 key={key}>{children}</h4>);
      i += 1;
      continue;
    }

    // Blockquote
    if (BLOCKQUOTE_RE.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && BLOCKQUOTE_RE.test(lines[i].trim())) {
        const m = BLOCKQUOTE_RE.exec(lines[i].trim());
        quoteLines.push(m ? m[1] : "");
        i += 1;
      }
      blocks.push(
        <blockquote key={`${keyPrefix}-bq-${blockIdx++}`}>
          {renderBlocks(quoteLines.join("\n"), linkHandlers, `${keyPrefix}-bq-${blockIdx}`)}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (UL_ITEM_RE.test(line)) {
      const items: ReactNode[] = [];
      let itemIdx = 0;
      while (i < lines.length && UL_ITEM_RE.test(lines[i])) {
        const m = UL_ITEM_RE.exec(lines[i]);
        const parts: string[] = [m ? m[1].trim() : ""];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          /^\s{2,}/.test(lines[i]) &&
          !UL_ITEM_RE.test(lines[i]) &&
          !OL_ITEM_RE.test(lines[i])
        ) {
          parts.push(lines[i].trim());
          i += 1;
        }
        items.push(
          <li key={`${keyPrefix}-uli-${blockIdx}-${itemIdx++}`}>
            {renderInline(
              parts.join(" "),
              linkHandlers,
              `${keyPrefix}-uli-${blockIdx}-${itemIdx}`,
            )}
          </li>,
        );
      }
      blocks.push(<ul key={`${keyPrefix}-ul-${blockIdx++}`}>{items}</ul>);
      continue;
    }

    // Ordered list
    if (OL_ITEM_RE.test(line)) {
      const items: ReactNode[] = [];
      let itemIdx = 0;
      while (i < lines.length && OL_ITEM_RE.test(lines[i])) {
        const m = OL_ITEM_RE.exec(lines[i]);
        const parts: string[] = [m ? m[1].trim() : ""];
        i += 1;
        while (
          i < lines.length &&
          lines[i].trim() !== "" &&
          /^\s{2,}/.test(lines[i]) &&
          !UL_ITEM_RE.test(lines[i]) &&
          !OL_ITEM_RE.test(lines[i])
        ) {
          parts.push(lines[i].trim());
          i += 1;
        }
        items.push(
          <li key={`${keyPrefix}-oli-${blockIdx}-${itemIdx++}`}>
            {renderInline(
              parts.join(" "),
              linkHandlers,
              `${keyPrefix}-oli-${blockIdx}-${itemIdx}`,
            )}
          </li>,
        );
      }
      blocks.push(<ol key={`${keyPrefix}-ol-${blockIdx++}`}>{items}</ol>);
      continue;
    }

    // Paragraph: collect contiguous non-block lines
    const paraLines: string[] = [];
    while (i < lines.length) {
      const curr = lines[i];
      const currTrim = curr.trim();
      if (
        !currTrim ||
        FENCE_RE.test(currTrim) ||
        HR_RE.test(currTrim) ||
        HEADING_RE.test(currTrim) ||
        BLOCKQUOTE_RE.test(currTrim) ||
        UL_ITEM_RE.test(curr) ||
        OL_ITEM_RE.test(curr)
      ) {
        break;
      }
      paraLines.push(currTrim);
      i += 1;
    }
    if (paraLines.length > 0) {
      const pKey = `${keyPrefix}-p-${blockIdx++}`;
      blocks.push(
        <p key={pKey}>
          {paraLines.map((pl, idx) => (
            <Fragment key={`${pKey}-${idx}`}>
              {idx > 0 && <br />}
              {renderInline(pl, linkHandlers, `${pKey}-in-${idx}`)}
            </Fragment>
          ))}
        </p>,
      );
    }
  }

  return blocks;
}

export interface SafeReleaseNotesMarkdownProps {
  markdown: string;
  linkHandlers?: ReleaseNotesLinkHandlers;
}

/** Safe Markdown renderer for release notes (React elements only, no raw HTML execution). */
export function SafeReleaseNotesMarkdown({
  markdown,
  linkHandlers,
}: SafeReleaseNotesMarkdownProps) {
  const rendered = useMemo(
    () => renderBlocks(markdown, linkHandlers, "rn"),
    [markdown, linkHandlers],
  );
  return <div className="hearth-release-notes-md">{rendered}</div>;
}

export interface ReleaseNotesProps {
  toVersion: string;
  loading?: boolean;
  result: ReleaseNotesResult | null;
  linkHandlers?: ReleaseNotesLinkHandlers;
}

export function ReleaseNotes({
  toVersion,
  loading = false,
  result,
  linkHandlers,
}: ReleaseNotesProps) {
  const versionLabel = formatVersion(toVersion);
  const releaseUrl = result?.release_url ?? releaseTagUrl(toVersion);

  const handleOpenReleasePage = (url: string) => {
    void openReleaseNotesLink(url, linkHandlers).catch(() => {});
  };

  if (loading) {
    return (
      <div className="hearth-release-notes-loading" role="status" aria-live="polite">
        Loading release notes…
      </div>
    );
  }

  if (!result || result.entries.length === 0) {
    const emptyMessage =
      result?.source === "local_only"
        ? "Release notes are not fetched while local-only mode is on."
        : result?.source === "github_api"
          ? "No release notes for this version."
          : `Release notes for ${versionLabel} could not be loaded.`;

    return (
      <div className="hearth-release-notes-fallback">
        <div className="hearth-release-notes-entry-head">
          <span className="hearth-release-notes-version tabular">{versionLabel}</span>
        </div>
        <p className="hearth-release-notes-muted">{emptyMessage}</p>
        <a
          href={releaseUrl}
          rel="noopener noreferrer"
          className="hearth-release-notes-link"
          onClick={(event) => {
            event.preventDefault();
            handleOpenReleasePage(releaseUrl);
          }}
        >
          Release notes on GitHub
        </a>
      </div>
    );
  }

  return (
    <div className="hearth-release-notes">
      {result.entries.map((entry) => {
        const trimmed = trimReleaseNotesFooter(entry.body);
        const dateLabel = formatReleaseDate(entry.published_at);
        const entryVersion = formatVersion(entry.version);
        const entryUrl = entry.html_url || releaseTagUrl(entry.version);

        return (
          <article key={entry.version} className="hearth-release-notes-entry">
            <header className="hearth-release-notes-entry-head">
              <span className="hearth-release-notes-version tabular">{entryVersion}</span>
              {dateLabel && (
                <time
                  className="hearth-release-notes-date tabular"
                  dateTime={entry.published_at ?? undefined}
                >
                  {dateLabel}
                </time>
              )}
            </header>
            {trimmed ? (
              <SafeReleaseNotesMarkdown markdown={trimmed} linkHandlers={linkHandlers} />
            ) : (
              <div className="hearth-release-notes-empty-entry">
                <p className="hearth-release-notes-muted">
                  No release notes for this version.
                </p>
                <a
                  href={entryUrl}
                  rel="noopener noreferrer"
                  className="hearth-release-notes-link"
                  onClick={(event) => {
                    event.preventDefault();
                    handleOpenReleasePage(entryUrl);
                  }}
                >
                  Release notes on GitHub
                </a>
              </div>
            )}
          </article>
        );
      })}

      {result.source === "latest_manifest" && result.skipped_earlier_versions && (
        <p className="hearth-release-notes-earlier">
          Notes for earlier versions:{" "}
          <a
            href={releaseUrl}
            rel="noopener noreferrer"
            className="hearth-release-notes-link"
            onClick={(event) => {
              event.preventDefault();
              handleOpenReleasePage(releaseUrl);
            }}
          >
            see the release page
          </a>
          .
        </p>
      )}
    </div>
  );
}
