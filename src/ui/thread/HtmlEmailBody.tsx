import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hearthApi, type EmailPaper, type ReadingFont, type ReadingSpacing } from "../../contracts";
import { Icon } from "../shared/Icon";
import { resolveEmailPaper } from "../shared/atmospheres";
import { isAltGraph, isWindows } from "../shared/platform";
import {
  LARGE_EMAIL_THRESHOLD,
  applyDarkEmail,
  applyDarkEmailAsync,
  setOriginalView,
  type DarkEmailMode,
  type DarkEmailResult,
} from "./darkEmail";
import { prepareEmailHtml } from "./htmlEmail";

export interface HtmlEmailBodyProps {
  html: string;
  /** Thread ID owning this message (used to resolve `cid:` inline parts). */
  threadId?: string;
  /** Message ID owning this HTML body (used to resolve `cid:` inline parts from this message only). */
  messageId?: string;
  /** Pre-resolved `cid:` -> `data:image/...;base64,...` map (primarily for fixtures/tests). */
  inlineImages?: Record<string, string>;
  /** Optional custom resolver for `cid:` parts; defaults to `hearthApi.resolveMessageInlineImages`. */
  resolveInlineImages?: (contentIds: string[]) => Promise<Record<string, string>>;
  /** Whether remote images load automatically (default `true`). Set `false` to block until clicked. */
  loadRemoteImagesByDefault?: boolean;
  /** Opens a clicked link outside the app; defaults to the system browser via the backend. */
  openLink?: (url: string) => void;
  /** Resolved UI theme (`"dark" | "light"`). When omitted, observes `document.documentElement[data-theme]`. */
  theme?: "dark" | "light";
  /** Dark-mode email body darkening setting (`"always" | "needed" | "off"`, default `"needed"`). */
  darkEmailMode?: DarkEmailMode;
  /** Slightly dim images (`brightness(0.92)`) in darkened emails (default `false`). */
  darkEmailDimImages?: boolean;
  /** Per-message/per-sender override: `true` shows the sender's original colors in place without reloading. */
  darkEmailShowOriginal?: boolean;
  /** Reports the dark-email adaptation result whenever it changes. */
  onDarkEmailStatusChange?: (status: DarkEmailResult) => void;
  /** Reader-only zoom factor (e.g. `1` in 3-panel, `1.15` in 2-panel focus mode). */
  emailZoom?: number;
}

const MIN_HEIGHT = 48;
const LOADING_MIN_HEIGHT = 180;
const NATIVE_CLIPBOARD_KEYS = new Set(["c", "a", "x", "v", "z"]);
const NATIVE_CLIPBOARD_FIND_KEYS = new Set(["c", "a", "x", "v", "z", "f"]);

function isIframeEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as HTMLElement;
  const tag = typeof el.tagName === "string" ? el.tagName.toLowerCase() : "";
  if (tag === "input" || tag === "textarea" || tag === "select") {
    return true;
  }
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === "function") {
    const ce = el.getAttribute("contenteditable");
    if (ce === "" || ce === "true" || ce === "plaintext-only") {
      return true;
    }
  }
  if (typeof el.closest === "function") {
    try {
      if (
        el.closest(
          'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
        )
      ) {
        return true;
      }
    } catch {
      // Ignore invalid selector in non-DOM mocks.
    }
  }
  return false;
}

function shouldForwardIframeKeyDown(event: KeyboardEvent, doc: Document): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (isAltGraph(event)) {
    return false;
  }
  if (isIframeEditableTarget(event.target) || isIframeEditableTarget(doc.activeElement)) {
    return false;
  }
  const nativeKeys = isWindows() ? NATIVE_CLIPBOARD_KEYS : NATIVE_CLIPBOARD_FIND_KEYS;
  if ((event.metaKey || event.ctrlKey) && nativeKeys.has(event.key.toLowerCase())) {
    return false;
  }
  if (
    event.shiftKey &&
    (event.key === "ArrowLeft" ||
      event.key === "ArrowRight" ||
      event.key === "ArrowUp" ||
      event.key === "ArrowDown")
  ) {
    return false;
  }
  return true;
}

function readDocumentTheme(): "dark" | "light" {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function isElementHiddenByAncestor(el: HTMLElement | null): boolean {
  let cur: HTMLElement | null = el;
  while (cur) {
    if (cur.hidden || cur.style?.display === "none") return true;
    cur = cur.parentElement;
  }
  return false;
}

function useObservedTheme(explicitTheme?: "dark" | "light"): "dark" | "light" {
  const [docTheme, setDocTheme] = useState<"dark" | "light">(readDocumentTheme);

  useEffect(() => {
    if (explicitTheme !== undefined) return;
    setDocTheme(readDocumentTheme());
    if (typeof document === "undefined" || typeof MutationObserver !== "function") {
      return;
    }
    const observer = new MutationObserver(() => {
      setDocTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, [explicitTheme]);

  return explicitTheme ?? docTheme;
}

const PAPER_STYLE_ID = "hearth-paper-style";

interface ObservedPaperPrefs {
  paper: EmailPaper;
  font: ReadingFont;
  spacing: ReadingSpacing;
  presetId: string;
}

function readDocumentPaperPrefs(): ObservedPaperPrefs {
  if (typeof document === "undefined") {
    return { paper: "auto", font: "sans", spacing: "cozy", presetId: "default" };
  }
  const ds = document.documentElement.dataset;
  const rawPaper = ds.emailPaper;
  const paper: EmailPaper =
    rawPaper === "white" ||
    rawPaper === "newsprint" ||
    rawPaper === "slate" ||
    rawPaper === "match" ||
    rawPaper === "frosted"
      ? rawPaper
      : "auto";
  const rawFont = ds.readingFont;
  const font: ReadingFont = rawFont === "serif" || rawFont === "mono" ? rawFont : "sans";
  const rawSpacing = ds.readingSpacing;
  const spacing: ReadingSpacing =
    rawSpacing === "compact" || rawSpacing === "book" ? rawSpacing : "cozy";
  const presetId = ds.atmosphere || "default";
  return { paper, font, spacing, presetId };
}

function useObservedPaperPrefs(): ObservedPaperPrefs {
  const [prefs, setPrefs] = useState<ObservedPaperPrefs>(readDocumentPaperPrefs);

  useEffect(() => {
    setPrefs(readDocumentPaperPrefs());
    if (typeof document === "undefined" || typeof MutationObserver !== "function") {
      return;
    }
    const observer = new MutationObserver(() => {
      const next = readDocumentPaperPrefs();
      setPrefs((prev) =>
        prev.paper === next.paper &&
        prev.font === next.font &&
        prev.spacing === next.spacing &&
        prev.presetId === next.presetId
          ? prev
          : next,
      );
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "data-email-paper",
        "data-reading-font",
        "data-reading-spacing",
        "data-atmosphere",
      ],
    });
    return () => observer.disconnect();
  }, []);

  return prefs;
}

function applyPaperStyleToDocument(
  doc: Document,
  prefs: ObservedPaperPrefs,
  uiTheme: "dark" | "light",
  showOriginal: boolean,
  emailZoom = 1,
): void {
  const existing = doc.getElementById(PAPER_STYLE_ID);
  const resolved = resolveEmailPaper(prefs.paper, prefs.presetId, uiTheme);
  const wantsLightPaper = !showOriginal && !resolved.isDarkCanvas && Boolean(resolved.lightPalette);
  const wantsFont = prefs.font !== "sans";
  const wantsSpacing = prefs.spacing !== "cozy";
  const normalizedZoom =
    Number.isFinite(emailZoom) && emailZoom > 0.5 && emailZoom <= 2 ? emailZoom : 1;
  const wantsZoom = Math.abs(normalizedZoom - 1) > 0.001;

  if (!wantsLightPaper && !wantsFont && !wantsSpacing && !wantsZoom) {
    existing?.remove();
    return;
  }

  const rules: string[] = [];
  if (wantsZoom) {
    rules.push(`html { zoom: ${normalizedZoom}; }`);
  }
  if (wantsLightPaper && resolved.lightPalette) {
    const p = resolved.lightPalette;
    rules.push(
      `html, body { background-color: ${p.canvas} !important; color: ${p.text}; color-scheme: light; }`,
      `a { color: ${p.link}; }`,
      `blockquote { border-color: ${p.border} !important; }`,
      `hr { border-color: ${p.border} !important; }`,
    );
  }
  const bodyDecls: string[] = [];
  if (prefs.font === "serif") {
    bodyDecls.push(
      `font-family: "New York", "Iowan Old Style", Charter, Georgia, Cambria, "Times New Roman", serif`,
    );
  } else if (prefs.font === "mono") {
    bodyDecls.push(
      `font-family: "SF Mono", "Cascadia Mono", ui-monospace, Menlo, Consolas, monospace`,
    );
  }
  if (prefs.spacing === "compact") {
    bodyDecls.push("line-height: 1.42");
  } else if (prefs.spacing === "book") {
    bodyDecls.push("line-height: 1.76");
  }
  if (bodyDecls.length > 0) {
    rules.push(`body { ${bodyDecls.join("; ")}; }`);
  }

  const css = rules.join("\n");
  if (existing) {
    if (existing.textContent !== css) existing.textContent = css;
    return;
  }
  const styleEl = doc.createElement("style");
  styleEl.id = PAPER_STYLE_ID;
  styleEl.textContent = css;
  (doc.head ?? doc.documentElement)?.appendChild(styleEl);
}

function darkResultsEqual(a: DarkEmailResult | null, b: DarkEmailResult | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.state === b.state &&
    a.canvas === b.canvas &&
    a.canToggle === b.canToggle &&
    a.authoredDark === b.authoredDark
  );
}

function syncCanvasDataAttr(
  canvasEl: HTMLDivElement | null,
  canvas: DarkEmailResult["canvas"],
): void {
  if (!canvasEl) return;
  if (canvas === "dark" || canvas === "sender-dark") {
    canvasEl.setAttribute("data-canvas", canvas);
  } else {
    canvasEl.removeAttribute("data-canvas");
  }
}

/** Measures an email document's content height so the frame expands fully and shrinks cleanly. */
export function measureEmailDocumentHeight(
  doc: Document,
  frameClientHeight = 0,
  emailZoom = 1,
): number {
  const zoom =
    Number.isFinite(emailZoom) && emailZoom > 0.5 && emailZoom <= 2 ? emailZoom : 1;
  const rootEl = doc.documentElement;
  const rootClientHeight = rootEl?.clientHeight ?? 0;
  // Infer whether layout metrics (scrollHeight/offsetHeight/clientHeight) are in unzoomed CSS px
  // or already viewport-scaled px so zoomed iframes never enter a runaway growth loop.
  const coordScale =
    frameClientHeight > 0 && rootClientHeight > 0
      ? Math.min(zoom, Math.max(1, frameClientHeight / rootClientHeight))
      : zoom;

  const body = doc.body;
  let bodyHeight = 0;
  let scaledRectHeight = 0;

  if (body) {
    bodyHeight = Math.max(body.scrollHeight || 0, body.offsetHeight || 0);
    if (typeof body.getBoundingClientRect === "function") {
      const bodyRect = body.getBoundingClientRect();
      const rectScale =
        body.offsetHeight > 0 && Number.isFinite(bodyRect.height) && bodyRect.height > 0
          ? Math.min(zoom, Math.max(1, bodyRect.height / body.offsetHeight))
          : zoom;
      const getStyle =
        doc.defaultView?.getComputedStyle?.bind(doc.defaultView) ??
        (typeof getComputedStyle === "function" ? getComputedStyle : null);
      let bodyPaddingBottom = 0;
      if (getStyle) {
        try {
          const parsed = Number.parseFloat(getStyle(body).paddingBottom || "0");
          if (Number.isFinite(parsed)) bodyPaddingBottom = parsed * rectScale;
        } catch {
          // Ignore synthetic or cross-realm documents without computed styles.
        }
      }

      if (Number.isFinite(bodyRect.height) && bodyRect.height > 0) {
        scaledRectHeight = bodyRect.height;
      }

      for (let i = 0; i < body.children.length; i += 1) {
        const child = body.children[i];
        if (typeof child.getBoundingClientRect !== "function") continue;
        let childPos = "";
        let childBottomCss = "";
        if (getStyle) {
          try {
            const cs = getStyle(child);
            childPos = cs.position || "";
            childBottomCss = cs.bottom || "";
          } catch {
            // Ignore synthetic or cross-realm documents without computed styles.
          }
        }
        // Viewport-fixed or bottom-pinned absolute overlays track the iframe's own height
        // and would otherwise add `bodyPaddingBottom` on every frame in an infinite loop.
        if (childPos === "fixed") continue;
        if (childPos === "absolute" && childBottomCss && childBottomCss !== "auto") continue;
        const rect = child.getBoundingClientRect();
        if (
          rect.width === 0 &&
          rect.height === 0 &&
          rect.top === 0 &&
          rect.bottom === 0
        ) {
          continue;
        }
        const bottom = rect.bottom - bodyRect.top + bodyPaddingBottom;
        if (Number.isFinite(bottom) && bottom > scaledRectHeight) {
          scaledRectHeight = bottom;
        }
      }
    }
  }

  const rootScroll = rootEl?.scrollHeight ?? 0;
  const rootViewportLimit =
    rootClientHeight > 0 ? rootClientHeight : frameClientHeight;
  const effectiveRoot =
    bodyHeight === 0 ||
    rootViewportLimit === 0 ||
    rootScroll > rootViewportLimit + 1
      ? rootScroll
      : 0;

  const layoutHeight = Math.max(bodyHeight, effectiveRoot) * coordScale;
  return Math.max(MIN_HEIGHT, Math.ceil(Math.max(layoutHeight, scaledRectHeight)));
}

export type LinkClick =
  /** Not on a link: leave the click alone. */
  | null
  /** A `#fragment` link: scroll to the anchor inside the email. */
  | { kind: "in-page"; fragment: string }
  /** Any other link: open `url` outside the app if present. */
  | { kind: "external"; url: string | null };

/**
 * Decides what a click inside the email does. The sanitizer moved every link target to
 * `data-hearth-href` (nothing in the frame can navigate), so walk up to the nearest element
 * carrying one. Only real URLs are handed to the system browser.
 */
export function linkTargetForClick(target: Element | null): LinkClick {
  for (let el: Element | null = target; el; el = el.parentElement) {
    const raw = el.getAttribute("data-hearth-href");
    if (raw === null) continue;
    const href = raw.trim();
    if (href.startsWith("#")) {
      return href.length > 1 ? { kind: "in-page", fragment: href.slice(1) } : { kind: "external", url: null };
    }
    return { kind: "external", url: href || null };
  }
  return null;
}

function defaultOpenLink(url: string) {
  void hearthApi.openEmailLink(url).catch(() => {});
}

/**
 * Renders a sanitized HTML email inside a sandboxed iframe (no scripts, forms or navigation),
 * sized to its content. Remote images load automatically unless `loadRemoteImagesByDefault`
 * is `false`, in which case they stay blocked until the user asks for them.
 */
export const HtmlEmailBody = memo(function HtmlEmailBody({
  html,
  threadId,
  messageId,
  inlineImages,
  resolveInlineImages,
  loadRemoteImagesByDefault = true,
  openLink = defaultOpenLink,
  theme,
  darkEmailMode = "needed",
  darkEmailDimImages = false,
  darkEmailShowOriginal = false,
  onDarkEmailStatusChange,
  emailZoom = 1,
}: HtmlEmailBodyProps) {
  const effectiveTheme = useObservedTheme(theme);
  const paperPrefs = useObservedPaperPrefs();
  const [allowRemoteImages, setAllowRemoteImages] = useState(loadRemoteImagesByDefault);
  const [resolvedInlineImages, setResolvedInlineImages] = useState<Record<string, string>>({});
  const [darkResult, setDarkResult] = useState<DarkEmailResult | null>(null);
  useEffect(() => {
    setAllowRemoteImages(loadRemoteImagesByDefault);
  }, [loadRemoteImagesByDefault, html]);

  const mergedInlineImages = useMemo(() => {
    if (!inlineImages && Object.keys(resolvedInlineImages).length === 0) {
      return undefined;
    }
    return { ...resolvedInlineImages, ...inlineImages };
  }, [inlineImages, resolvedInlineImages]);

  // Single-pass DOMPurify sanitization + cid discovery (replaces separate extractCidReferences pass).
  const prepared = useMemo(
    () => prepareEmailHtml(html, { allowRemoteImages, inlineImages: mergedInlineImages }),
    [html, allowRemoteImages, mergedInlineImages],
  );

  // Reset per-message fetched inline images whenever the underlying email body changes.
  useEffect(() => {
    setResolvedInlineImages((prev) => (Object.keys(prev).length === 0 ? prev : {}));
  }, [html, threadId, messageId]);

  const missingCidsKey = useMemo(
    () => (prepared.unresolvedCids.length > 0 ? prepared.unresolvedCids.join("\0") : ""),
    [prepared.unresolvedCids],
  );

  useEffect(() => {
    if (!missingCidsKey) return;
    const missingCids = missingCidsKey.split("\0");
    const fetchCids =
      resolveInlineImages ??
      (threadId && messageId
        ? (ids: string[]) => hearthApi.resolveMessageInlineImages(threadId, messageId, ids)
        : null);
    if (!fetchCids) return;

    let active = true;
    void fetchCids(missingCids)
      .then((resolved) => {
        if (!active || !resolved || typeof resolved !== "object") return;
        if (Object.keys(resolved).length > 0) {
          setResolvedInlineImages((prev) => ({ ...prev, ...resolved }));
        }
      })
      .catch(() => {
        // Unresolved cid: parts stay cleanly hidden without blocking the email body.
      });

    return () => {
      active = false;
    };
  }, [html, threadId, messageId, missingCidsKey, resolveInlineImages]);
  const canvasRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [height, setHeight] = useState(LOADING_MIN_HEIGHT);
  const [measured, setMeasured] = useState(false);
  const attachedDocRef = useRef<Document | null>(null);
  const attachedPreparedRef = useRef<string | null>(null);
  const staleDocRef = useRef<Document | null>(null);
  const pendingDarkReapplyRef = useRef(false);
  const bypassCacheNextRef = useRef(false);
  const wasHiddenRef = useRef(false);
  const latestPreparedRef = useRef(prepared.document);
  latestPreparedRef.current = prepared.document;
  const currentHeightRef = useRef(LOADING_MIN_HEIGHT);
  const cleanupRef = useRef<(() => void) | null>(null);
  const settleRef = useRef<(() => void) | null>(null);
  const reapplyDarkRef = useRef<(() => void) | null>(null);
  const measureCurrentDocRef = useRef<(() => void) | null>(null);
  const darkResultRef = useRef<DarkEmailResult | null>(null);
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;
  const rawHtmlRef = useRef(html);
  rawHtmlRef.current = html;
  const messageIdRef = useRef(messageId);
  messageIdRef.current = messageId;
  const allowRemoteImagesRef = useRef(allowRemoteImages);
  allowRemoteImagesRef.current = allowRemoteImages;
  const effectiveThemeRef = useRef(effectiveTheme);
  const emailZoomRef = useRef(emailZoom);
  emailZoomRef.current = emailZoom;
  effectiveThemeRef.current = effectiveTheme;
  const paperPrefsRef = useRef(paperPrefs);
  paperPrefsRef.current = paperPrefs;
  const darkEmailModeRef = useRef(darkEmailMode);
  darkEmailModeRef.current = darkEmailMode;
  const darkEmailDimImagesRef = useRef(darkEmailDimImages);
  darkEmailDimImagesRef.current = darkEmailDimImages;
  const darkEmailShowOriginalRef = useRef(darkEmailShowOriginal);
  darkEmailShowOriginalRef.current = darkEmailShowOriginal;
  const onDarkEmailStatusChangeRef = useRef(onDarkEmailStatusChange);
  onDarkEmailStatusChangeRef.current = onDarkEmailStatusChange;

  const commitDarkResult = useCallback((next: DarkEmailResult) => {
    syncCanvasDataAttr(canvasRef.current, next.canvas);
    const changed = !darkResultsEqual(darkResultRef.current, next);
    darkResultRef.current = next;
    if (changed) {
      setDarkResult(next);
      onDarkEmailStatusChangeRef.current?.(next);
    }
  }, []);

  const attachToDocument = useCallback((doc: Document, fromLoadEvent: boolean, preparedDoc: string) => {
    cleanupRef.current?.();
    cleanupRef.current = null;

    const frame = frameRef.current;
    if (!frame) return;

    attachedDocRef.current = doc;
    attachedPreparedRef.current = preparedDoc;
    staleDocRef.current = null;
    let disposed = false;
    let rafId: number | null = null;
    let imageReAdaptRafId: number | null = null;
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    let hasMarkedMeasured = false;
    let hasAppliedDarkEmail = false;
    let hasEverModifiedDocForDark = false;
    let darkAsyncAbort: AbortController | null = null;
    const trackedImgs = new Set<HTMLImageElement>();

    type MeasureReason = "initial" | "resize" | "mutation" | "media" | "width" | "settle";
    const MAX_CONSECUTIVE_RESIZE_GROWTH = 4;
    const RESIZE_LOOP_WINDOW_MS = 300;
    let pendingReason: MeasureReason = "initial";
    let consecutiveResizeGrowth = 0;
    let lastResizeGrowthAt = 0;

    const measure = (reason: MeasureReason = "initial") => {
      if (disposed) return;
      const currentFrame = frameRef.current;
      if (!currentFrame || currentFrame.contentDocument !== doc) return;
      const next = measureEmailDocumentHeight(
        doc,
        currentFrame.clientHeight,
        emailZoomRef.current,
      );
      const prev = currentHeightRef.current;
      if (Math.abs(prev - next) <= 1) {
        if (reason !== "resize") {
          consecutiveResizeGrowth = 0;
          lastResizeGrowthAt = 0;
        }
        return;
      }
      if (reason === "resize" && next > prev) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (lastResizeGrowthAt > 0 && now - lastResizeGrowthAt < RESIZE_LOOP_WINDOW_MS) {
          consecutiveResizeGrowth += 1;
        } else {
          consecutiveResizeGrowth = 1;
        }
        lastResizeGrowthAt = now;
        if (consecutiveResizeGrowth > MAX_CONSECUTIVE_RESIZE_GROWTH) {
          return;
        }
      } else {
        consecutiveResizeGrowth = 0;
        lastResizeGrowthAt = 0;
      }
      currentHeightRef.current = next;
      setHeight(next);
    };

    const scheduleMeasure = (reason: MeasureReason = "resize") => {
      if (disposed) return;
      if (rafId !== null) {
        // Non-resize events (image/font loads, DOM edits, width changes) override resize-only reason.
        if (pendingReason === "resize" && reason !== "resize") {
          pendingReason = reason;
        }
        return;
      }
      pendingReason = reason;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const nextReason = pendingReason;
        pendingReason = "resize";
        measure(nextReason);
      });
    };
    const scheduleMediaMeasure = () => scheduleMeasure("media");
    const scheduleResizeMeasure = () => scheduleMeasure("resize");

    const markMeasured = () => {
      if (disposed || hasMarkedMeasured) return;
      hasMarkedMeasured = true;
      if (safetyTimer !== null) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      setMeasured(true);
    };

    const runDarkEmail = (runOpts?: { bypassCache?: boolean }): boolean => {
      if (disposed) return false;
      darkAsyncAbort?.abort();
      darkAsyncAbort = null;

      // Defer adaptation while an ancestor hides the inbox (e.g. Settings/Onboarding/Calendar)
      // so layout-based logo plates never run on a 0x0 iframe or pollute the dark-email cache.
      if (isElementHiddenByAncestor(canvasRef.current ?? frameRef.current)) {
        pendingDarkReapplyRef.current = true;
        return false;
      }
      const shouldBypassCache = Boolean(runOpts?.bypassCache || bypassCacheNextRef.current);
      bypassCacheNextRef.current = false;
      pendingDarkReapplyRef.current = false;

      const uiTheme = effectiveThemeRef.current;
      const curPaper = paperPrefsRef.current;
      const curDim = darkEmailDimImagesRef.current;
      const curShowOriginal = darkEmailShowOriginalRef.current;
      const resolvedPaper = resolveEmailPaper(curPaper.paper, curPaper.presetId, uiTheme);

      // Apply local Paper & Ink light tint, reading voice, and 2-panel reader zoom (never touches stored HTML).
      applyPaperStyleToDocument(doc, curPaper, uiTheme, curShowOriginal, emailZoomRef.current);

      // Determine effective polarity/mode for dark-email adaptation.
      // When email_paper === "auto", preserve existing behavior verbatim.
      const curTheme: "dark" | "light" =
        curPaper.paper === "auto"
          ? uiTheme
          : resolvedPaper.isDarkCanvas
            ? "dark"
            : "light";
      const curMode: DarkEmailMode =
        curPaper.paper === "slate"
          ? darkEmailModeRef.current === "off"
            ? "needed"
            : darkEmailModeRef.current
          : curPaper.paper === "white" || curPaper.paper === "newsprint"
            ? "off"
            : darkEmailModeRef.current;
      const paperTargets = curPaper.paper === "auto" ? undefined : resolvedPaper.darkTargets;

      // In light mode on an untouched document, leave the DOM 100% identical to today.
      if (curTheme === "light" && !hasEverModifiedDocForDark) {
        commitDarkResult({
          state: "light",
          canvas: "light",
          canToggle: false,
          authoredDark: false,
        });
        return false;
      }

      if (curMode === "off" && !hasEverModifiedDocForDark) {
        commitDarkResult({
          state: "off",
          canvas: "light",
          canToggle: false,
          authoredDark: false,
        });
        return false;
      }

      const opts = {
        rawHtml: rawHtmlRef.current,
        theme: curTheme,
        mode: curMode,
        dimImages: curDim,
        showOriginal: curShowOriginal,
        messageId: messageIdRef.current,
        remoteImagesLoaded: allowRemoteImagesRef.current,
        targets: paperTargets,
        bypassCache: shouldBypassCache,
      };

      const elementCount = doc.body ? doc.body.getElementsByTagName("*").length : 0;
      if (curTheme === "dark" && curMode !== "off" && elementCount > LARGE_EMAIL_THRESHOLD) {
        const controller = new AbortController();
        darkAsyncAbort = controller;
        hasEverModifiedDocForDark = true;
        void applyDarkEmailAsync(doc, { ...opts, signal: controller.signal }).then((result) => {
          if (disposed || controller.signal.aborted) return;
          commitDarkResult(result);
          measure("settle");
          scheduleMeasure("settle");
          markMeasured();
        });
        return true;
      }

      if (curTheme === "dark" && curMode !== "off") {
        hasEverModifiedDocForDark = true;
      }
      const result = applyDarkEmail(doc, opts);
      commitDarkResult(result);
      return false;
    };

    const ensureDarkEmailApplied = (): boolean => {
      if (hasAppliedDarkEmail) return false;
      hasAppliedDarkEmail = true;
      return runDarkEmail();
    };

    const scheduleImageReAdapt = () => {
      if (disposed || imageReAdaptRafId !== null) return;
      if (effectiveThemeRef.current !== "dark" || darkEmailModeRef.current === "off") return;
      imageReAdaptRafId = requestAnimationFrame(() => {
        imageReAdaptRafId = null;
        if (disposed) return;
        runDarkEmail({ bypassCache: true });
        measure("media");
      });
    };

    const onImgLoad = (event: Event) => {
      scheduleMediaMeasure();
      const target = event.currentTarget as HTMLImageElement | null;
      const src = target?.currentSrc || target?.src || "";
      if (/^(?:data:image\/|https?:\/\/)/i.test(src)) {
        scheduleImageReAdapt();
      }
    };

    const bindImages = () => {
      if (disposed || !doc.images) return;
      for (let i = 0; i < doc.images.length; i += 1) {
        const img = doc.images[i];
        if (!img || trackedImgs.has(img)) continue;
        trackedImgs.add(img);
        img.addEventListener("load", onImgLoad);
        img.addEventListener("error", scheduleMediaMeasure);
      }
    };

    const ensureSafetyTimer = () => {
      if (disposed || hasMarkedMeasured || safetyTimer !== null) return;
      if (!doc.body || (doc.body.childNodes.length === 0 && doc.readyState === "loading")) {
        return;
      }
      safetyTimer = setTimeout(() => {
        safetyTimer = null;
        if (disposed) return;
        bindImages();
        const pendingAsync = ensureDarkEmailApplied();
        measure("settle");
        if (!pendingAsync) {
          markMeasured();
        }
      }, 120);
    };

    const activate = (event: Event) => {
      const click = linkTargetForClick(event.target as Element | null);
      if (!click) return;
      event.preventDefault();
      if (click.kind === "in-page") {
        const anchor =
          doc.getElementById(click.fragment) ?? doc.getElementsByName(click.fragment)[0] ?? null;
        anchor?.scrollIntoView({ block: "start" });
      } else if (click.url) {
        openLinkRef.current(click.url);
      }
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        activate(event);
      }
      if (!shouldForwardIframeKeyDown(event, doc)) {
        return;
      }
      const hostTarget = frame.isConnected
        ? frame
        : (frame.ownerDocument.body ?? frame.ownerDocument);
      const HostKeyboardEvent =
        (frame.ownerDocument.defaultView as (Window & typeof globalThis) | null)?.KeyboardEvent ??
        KeyboardEvent;
      const forwarded = new HostKeyboardEvent("keydown", {
        key: event.key,
        code: event.code,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        repeat: event.repeat,
        bubbles: true,
        cancelable: true,
      });
      const notCanceled = hostTarget.dispatchEvent(forwarded);
      if (!notCanceled || forwarded.defaultPrevented) {
        event.preventDefault();
      }
    };

    const onDomContentLoaded = () => {
      bindImages();
      const pendingAsync = ensureDarkEmailApplied();
      measure("settle");
      scheduleMeasure("settle");
      if (!pendingAsync) {
        markMeasured();
      }
    };

    doc.addEventListener("click", activate);
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("DOMContentLoaded", onDomContentLoaded);
    doc.addEventListener("load", scheduleMediaMeasure, true);
    doc.addEventListener("error", scheduleMediaMeasure, true);
    bindImages();

    // Images, fonts, DOM edits, and pane resizes reflow the message; keep the frame sized to fit.
    const parentWindow = frame.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    const DocResizeObserver =
      (doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ??
      parentWindow?.ResizeObserver ??
      globalThis.ResizeObserver;
    const docResizeObserver =
      typeof DocResizeObserver === "function" ? new DocResizeObserver(scheduleResizeMeasure) : null;
    if (docResizeObserver) {
      if (doc.body) docResizeObserver.observe(doc.body);
      if (doc.documentElement) docResizeObserver.observe(doc.documentElement);
    }

    const ParentResizeObserver = parentWindow?.ResizeObserver ?? globalThis.ResizeObserver;
    const containerEl = canvasRef.current;
    let lastContainerWidth = containerEl?.clientWidth ?? 0;
    const onContainerResize = (entries: ResizeObserverEntry[]) => {
      if (!containerEl) return;
      const entry = entries?.[0];
      if (entry?.contentRect && Number.isFinite(entry.contentRect.width)) {
        const nextWidth = Math.round(entry.contentRect.width);
        if (Math.abs(nextWidth - lastContainerWidth) < 1) return;
        lastContainerWidth = nextWidth;
      } else {
        const nextWidth = containerEl.clientWidth;
        if (nextWidth > 0 && lastContainerWidth > 0 && Math.abs(nextWidth - lastContainerWidth) < 1) {
          return;
        }
        lastContainerWidth = nextWidth;
      }
      scheduleMeasure("width");
    };
    const containerResizeObserver =
      typeof ParentResizeObserver === "function" && containerEl
        ? new ParentResizeObserver(onContainerResize)
        : null;
    if (containerResizeObserver && containerEl) {
      containerResizeObserver.observe(containerEl);
    }

    const MutationObs =
      (doc.defaultView as (Window & typeof globalThis) | null)?.MutationObserver ??
      parentWindow?.MutationObserver ??
      globalThis.MutationObserver;
    const mutationTarget = doc.body ?? doc.documentElement;
    const mutationObserver =
      typeof MutationObs === "function" && mutationTarget
        ? new MutationObs(() => {
            bindImages();
            ensureSafetyTimer();
            scheduleMeasure("mutation");
          })
        : null;
    if (mutationObserver && mutationTarget) {
      mutationObserver.observe(mutationTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    }

    doc.fonts?.ready?.then(
      () => {
        if (!disposed) scheduleMediaMeasure();
      },
      () => {},
    );

    reapplyDarkRef.current = () => {
      if (disposed) return;
      hasAppliedDarkEmail = true;
      const pendingAsync = runDarkEmail();
      if (!pendingAsync) {
        measure("settle");
        scheduleMeasure("settle");
      }
    };

    measureCurrentDocRef.current = () => {
      measure("settle");
      scheduleMeasure("settle");
    };

    settleRef.current = () => {
      bindImages();
      const pendingAsync = ensureDarkEmailApplied();
      if (!pendingAsync) {
        markMeasured();
      }
      measure("settle");
    };

    cleanupRef.current = () => {
      disposed = true;
      settleRef.current = null;
      reapplyDarkRef.current = null;
      measureCurrentDocRef.current = null;
      darkAsyncAbort?.abort();
      darkAsyncAbort = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (imageReAdaptRafId !== null) {
        cancelAnimationFrame(imageReAdaptRafId);
        imageReAdaptRafId = null;
      }
      if (safetyTimer !== null) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      doc.removeEventListener("click", activate);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("DOMContentLoaded", onDomContentLoaded);
      doc.removeEventListener("load", scheduleMediaMeasure, true);
      doc.removeEventListener("error", scheduleMediaMeasure, true);
      trackedImgs.forEach((img) => {
        img.removeEventListener("load", onImgLoad);
        img.removeEventListener("error", scheduleMediaMeasure);
      });
      trackedImgs.clear();
      docResizeObserver?.disconnect();
      containerResizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };

    if (fromLoadEvent || doc.readyState !== "loading") {
      const pendingAsync = ensureDarkEmailApplied();
      measure("initial");
      scheduleMeasure("settle");
      if (!pendingAsync) {
        markMeasured();
      }
    } else {
      measure("initial");
      scheduleMeasure("initial");
      ensureSafetyTimer();
    }
  }, [commitDarkResult]);

  useLayoutEffect(() => {
    const preparedDoc = prepared.document;
    const frameDoc = frameRef.current?.contentDocument ?? null;
    const alreadyAttachedToCurrent =
      attachedPreparedRef.current === preparedDoc &&
      attachedDocRef.current !== null &&
      attachedDocRef.current === frameDoc &&
      cleanupRef.current !== null;

    if (!alreadyAttachedToCurrent) {
      if (attachedPreparedRef.current !== null && attachedPreparedRef.current !== preparedDoc) {
        staleDocRef.current = attachedDocRef.current ?? staleDocRef.current;
      }
      cleanupRef.current?.();
      cleanupRef.current = null;
      attachedDocRef.current = null;
      attachedPreparedRef.current = null;

      if (
        frameDoc &&
        frameDoc !== staleDocRef.current &&
        frameDoc.body &&
        frameDoc.documentElement?.hasAttribute("data-hearth-frame")
      ) {
        attachToDocument(frameDoc, false, preparedDoc);
      } else {
        darkResultRef.current = null;
        setDarkResult(null);
        setMeasured(false);
        const preservedHeight =
          currentHeightRef.current > LOADING_MIN_HEIGHT
            ? currentHeightRef.current
            : LOADING_MIN_HEIGHT;
        currentHeightRef.current = preservedHeight;
        setHeight(preservedHeight);
      }
    }

    let cancelled = false;
    let pollRafId: number | null = null;

    const pollForDocument = () => {
      if (cancelled || attachedDocRef.current) return;
      const frame = frameRef.current;
      const doc = frame?.contentDocument ?? null;
      if (
        doc &&
        doc !== staleDocRef.current &&
        doc.body &&
        doc.documentElement?.hasAttribute("data-hearth-frame")
      ) {
        attachToDocument(doc, false, preparedDoc);
        return;
      }
      pollRafId = requestAnimationFrame(pollForDocument);
    };

    if (!attachedDocRef.current) {
      pollRafId = requestAnimationFrame(pollForDocument);
    }

    return () => {
      cancelled = true;
      if (pollRafId !== null) {
        cancelAnimationFrame(pollRafId);
      }
      // Only tear down listeners belonging to this preparedDoc so fast load events aren't clobbered.
      if (attachedPreparedRef.current === preparedDoc) {
        staleDocRef.current =
          latestPreparedRef.current !== preparedDoc ? attachedDocRef.current : null;
        cleanupRef.current?.();
        cleanupRef.current = null;
        attachedDocRef.current = null;
        attachedPreparedRef.current = null;
      }
    };
  }, [prepared.document, attachToDocument, frameKey]);

  const handleLoad = useCallback(() => {
    const frame = frameRef.current;
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;
    const expectedPrepared = latestPreparedRef.current;
    if (
      doc !== attachedDocRef.current ||
      attachedPreparedRef.current !== expectedPrepared ||
      cleanupRef.current === null
    ) {
      attachToDocument(doc, true, expectedPrepared);
      return;
    }
    settleRef.current?.();
  }, [attachToDocument]);

  // Re-run dark-email adaptation in place when theme, setting, image-dim, or Paper & Ink changes.
  useLayoutEffect(() => {
    if (isElementHiddenByAncestor(canvasRef.current ?? frameRef.current)) {
      pendingDarkReapplyRef.current = true;
      return;
    }
    if (!attachedDocRef.current) return;
    reapplyDarkRef.current?.();
  }, [
    effectiveTheme,
    darkEmailMode,
    darkEmailDimImages,
    paperPrefs.paper,
    paperPrefs.font,
    paperPrefs.spacing,
    paperPrefs.presetId,
    emailZoom,
  ]);

  // When the inbox returns from a hidden ancestor (e.g. closing Settings after changing theme or
  // Atmosphere), remount the iframe with a fresh backing store and bypass the dark-email cache so
  // WKWebView never leaves a stale scaled tile ("white L") or skips logo-plate layout checks.
  useEffect(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl || typeof MutationObserver !== "function") return;
    wasHiddenRef.current = isElementHiddenByAncestor(canvasEl);

    const handleVisibilityChange = () => {
      const nowHidden = isElementHiddenByAncestor(canvasEl);
      if (nowHidden) {
        wasHiddenRef.current = true;
        return;
      }
      if (!wasHiddenRef.current) return;
      wasHiddenRef.current = false;
      if (
        pendingDarkReapplyRef.current ||
        effectiveThemeRef.current === "dark" ||
        darkResultRef.current?.canvas === "dark" ||
        darkResultRef.current?.canvas === "sender-dark"
      ) {
        pendingDarkReapplyRef.current = false;
        bypassCacheNextRef.current = true;
        setFrameKey((prev) => prev + 1);
      } else {
        measureCurrentDocRef.current?.();
      }
    };

    const observer = new MutationObserver(handleVisibilityChange);
    for (let cur: HTMLElement | null = canvasEl; cur; cur = cur.parentElement) {
      observer.observe(cur, {
        attributes: true,
        attributeFilter: ["hidden", "style"],
      });
    }
    return () => observer.disconnect();
  }, []);

  // Toggle dark/paper vs. original colors in place without reloading srcdoc or losing scroll position (AC #23).
  useLayoutEffect(() => {
    const doc = attachedDocRef.current;
    if (!doc) return;
    applyPaperStyleToDocument(
      doc,
      paperPrefsRef.current,
      effectiveThemeRef.current,
      darkEmailShowOriginal,
      emailZoomRef.current,
    );
    const current = darkResultRef.current;
    if (!current || !current.canToggle) return;
    const isCurrentlyOriginal = current.state === "original";
    if (isCurrentlyOriginal === darkEmailShowOriginal) return;
    const next = setOriginalView(doc, darkEmailShowOriginal, current);
    commitDarkResult(next);
    measureCurrentDocRef.current?.();
  }, [darkEmailShowOriginal, commitDarkResult]);

  const canvasDataAttr =
    darkResult !== null
      ? darkResult.canvas === "light"
        ? undefined
        : darkResult.canvas
      : effectiveTheme === "dark" && darkEmailMode !== "off" && !darkEmailShowOriginal
        ? "dark"
        : undefined;

  return (
    <div className="msg-html">
      {prepared.blockedRemoteImages > 0 && !allowRemoteImages && (
        <div className="msg-images-banner" role="note">
          <span className="msg-images-copy">
            <Icon name="shield" />
            <span>
              Remote images are hidden so the sender can&apos;t see when you open this email.
            </span>
          </span>
          <button type="button" className="btn-triage" onClick={() => setAllowRemoteImages(true)}>
            Load images
          </button>
        </div>
      )}
      <div
        ref={canvasRef}
        className={`msg-html-canvas${measured ? "" : " is-loading"}`}
        data-canvas={canvasDataAttr}
      >
        {!measured && (
          <div
            className="msg-html-skeleton"
            data-testid="html-email-skeleton"
            aria-hidden="true"
          >
            <div className="msg-html-skeleton-line hearth-skeleton-bar w-40" />
            <div className="msg-html-skeleton-line hearth-skeleton-bar w-90" />
            <div className="msg-html-skeleton-line hearth-skeleton-bar w-75" />
            <div className="msg-html-skeleton-line hearth-skeleton-bar w-90" />
            <div className="msg-html-skeleton-line hearth-skeleton-bar w-40" />
          </div>
        )}
        <iframe
          key={frameKey}
          ref={frameRef}
          className={`msg-html-frame${measured ? "" : " is-measuring"}`}
          title="Email content"
          scrolling="no"
          // allow-scripts only so WebKit delivers clicks to the listeners attached above; the
          // document's CSP (`default-src 'none'`) and the sanitizer keep sender script out.
          sandbox="allow-same-origin allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={prepared.document}
          onLoad={handleLoad}
          style={{ height }}
        />
      </div>
    </div>
  );
});
