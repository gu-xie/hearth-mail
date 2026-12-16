import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hearthApi } from "../../contracts";
import { Icon } from "../shared/Icon";
import { isWindows } from "../shared/platform";
import { extractCidReferences, normalizeCid, prepareEmailHtml } from "./htmlEmail";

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

/** Measures an email document's content height so the frame expands fully and shrinks cleanly. */
export function measureEmailDocumentHeight(doc: Document, frameClientHeight = 0): number {
  const body = doc.body;
  let bodyHeight = 0;

  if (body) {
    bodyHeight = Math.max(body.scrollHeight || 0, body.offsetHeight || 0);
    if (typeof body.getBoundingClientRect === "function") {
      const bodyRect = body.getBoundingClientRect();
      const getStyle =
        doc.defaultView?.getComputedStyle?.bind(doc.defaultView) ??
        (typeof getComputedStyle === "function" ? getComputedStyle : null);
      let bodyPaddingBottom = 0;
      if (getStyle) {
        try {
          const parsed = Number.parseFloat(getStyle(body).paddingBottom || "0");
          if (Number.isFinite(parsed)) bodyPaddingBottom = parsed;
        } catch {
          // Ignore synthetic or cross-realm documents without computed styles.
        }
      }

      for (let i = 0; i < body.children.length; i += 1) {
        const child = body.children[i];
        if (typeof child.getBoundingClientRect !== "function") continue;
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
        if (Number.isFinite(bottom) && bottom > bodyHeight) {
          bodyHeight = bottom;
        }
      }
    }
  }

  const rootScroll = doc.documentElement?.scrollHeight ?? 0;
  const effectiveRoot =
    bodyHeight === 0 || frameClientHeight === 0 || rootScroll > frameClientHeight + 1
      ? rootScroll
      : 0;

  return Math.max(MIN_HEIGHT, Math.ceil(Math.max(bodyHeight, effectiveRoot)));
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
export function HtmlEmailBody({
  html,
  threadId,
  messageId,
  inlineImages,
  resolveInlineImages,
  loadRemoteImagesByDefault = true,
  openLink = defaultOpenLink,
}: HtmlEmailBodyProps) {
  const [allowRemoteImages, setAllowRemoteImages] = useState(loadRemoteImagesByDefault);
  const [resolvedInlineImages, setResolvedInlineImages] = useState<Record<string, string>>({});
  useEffect(() => {
    setAllowRemoteImages(loadRemoteImagesByDefault);
  }, [loadRemoteImagesByDefault, html]);

  const cidRefs = useMemo(() => extractCidReferences(html), [html]);
  const missingCidsKey = useMemo(() => {
    if (cidRefs.length === 0) return "";
    if (!inlineImages) return cidRefs.join("\0");
    const provided = new Set(
      Object.keys(inlineImages).map((key) => normalizeCid(key).toLowerCase()),
    );
    return cidRefs.filter((cid) => !provided.has(cid.toLowerCase())).join("\0");
  }, [cidRefs, inlineImages]);

  useEffect(() => {
    setResolvedInlineImages((prev) => (Object.keys(prev).length === 0 ? prev : {}));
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
          setResolvedInlineImages(resolved);
        }
      })
      .catch(() => {
        // Unresolved cid: parts stay cleanly hidden without blocking the email body.
      });

    return () => {
      active = false;
    };
  }, [threadId, messageId, missingCidsKey, resolveInlineImages]);

  const mergedInlineImages = useMemo(() => {
    if (!inlineImages && Object.keys(resolvedInlineImages).length === 0) {
      return undefined;
    }
    return { ...resolvedInlineImages, ...inlineImages };
  }, [inlineImages, resolvedInlineImages]);

  const prepared = useMemo(
    () => prepareEmailHtml(html, { allowRemoteImages, inlineImages: mergedInlineImages }),
    [html, allowRemoteImages, mergedInlineImages],
  );
  const canvasRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(LOADING_MIN_HEIGHT);
  const [measured, setMeasured] = useState(false);
  const attachedDocRef = useRef<Document | null>(null);
  const attachedPreparedRef = useRef<string | null>(null);
  const staleDocRef = useRef<Document | null>(null);
  const latestPreparedRef = useRef(prepared.document);
  latestPreparedRef.current = prepared.document;
  const currentHeightRef = useRef(LOADING_MIN_HEIGHT);
  const cleanupRef = useRef<(() => void) | null>(null);
  const settleRef = useRef<(() => void) | null>(null);
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;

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
    let safetyTimer: ReturnType<typeof setTimeout> | null = null;
    let hasMarkedMeasured = false;
    const trackedImgs = new Set<HTMLImageElement>();

    const measure = () => {
      if (disposed) return;
      const currentFrame = frameRef.current;
      if (!currentFrame || currentFrame.contentDocument !== doc) return;
      const next = measureEmailDocumentHeight(doc, currentFrame.clientHeight);
      if (Math.abs(currentHeightRef.current - next) > 1) {
        currentHeightRef.current = next;
        setHeight(next);
      }
    };

    const scheduleMeasure = () => {
      if (disposed || rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };

    const markMeasured = () => {
      if (disposed || hasMarkedMeasured) return;
      hasMarkedMeasured = true;
      if (safetyTimer !== null) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      setMeasured(true);
    };

    const bindImages = () => {
      if (disposed || !doc.images) return;
      for (let i = 0; i < doc.images.length; i += 1) {
        const img = doc.images[i];
        if (!img || trackedImgs.has(img)) continue;
        trackedImgs.add(img);
        img.addEventListener("load", scheduleMeasure);
        img.addEventListener("error", scheduleMeasure);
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
        measure();
        markMeasured();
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
      const hostTarget = frame.ownerDocument.body ?? frame.ownerDocument;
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
      measure();
      scheduleMeasure();
      markMeasured();
    };

    doc.addEventListener("click", activate);
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("DOMContentLoaded", onDomContentLoaded);
    doc.addEventListener("load", scheduleMeasure, true);
    doc.addEventListener("error", scheduleMeasure, true);
    bindImages();

    // Images, fonts, DOM edits, and pane resizes reflow the message; keep the frame sized to fit.
    const parentWindow = frame.ownerDocument.defaultView as (Window & typeof globalThis) | null;
    const DocResizeObserver =
      (doc.defaultView as (Window & typeof globalThis) | null)?.ResizeObserver ??
      parentWindow?.ResizeObserver ??
      globalThis.ResizeObserver;
    const docResizeObserver =
      typeof DocResizeObserver === "function" ? new DocResizeObserver(scheduleMeasure) : null;
    if (docResizeObserver) {
      if (doc.body) docResizeObserver.observe(doc.body);
      if (doc.documentElement) docResizeObserver.observe(doc.documentElement);
    }

    const ParentResizeObserver = parentWindow?.ResizeObserver ?? globalThis.ResizeObserver;
    const containerEl = canvasRef.current;
    const containerResizeObserver =
      typeof ParentResizeObserver === "function" && containerEl
        ? new ParentResizeObserver(scheduleMeasure)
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
            scheduleMeasure();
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
        if (!disposed) scheduleMeasure();
      },
      () => {},
    );

    settleRef.current = () => {
      bindImages();
      markMeasured();
      measure();
    };

    cleanupRef.current = () => {
      disposed = true;
      settleRef.current = null;
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (safetyTimer !== null) {
        clearTimeout(safetyTimer);
        safetyTimer = null;
      }
      doc.removeEventListener("click", activate);
      doc.removeEventListener("keydown", onKeyDown);
      doc.removeEventListener("DOMContentLoaded", onDomContentLoaded);
      doc.removeEventListener("load", scheduleMeasure, true);
      doc.removeEventListener("error", scheduleMeasure, true);
      trackedImgs.forEach((img) => {
        img.removeEventListener("load", scheduleMeasure);
        img.removeEventListener("error", scheduleMeasure);
      });
      trackedImgs.clear();
      docResizeObserver?.disconnect();
      containerResizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };

    measure();
    scheduleMeasure();
    if (fromLoadEvent || doc.readyState !== "loading") {
      markMeasured();
    } else {
      ensureSafetyTimer();
    }
  }, []);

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
        setMeasured(false);
        currentHeightRef.current = LOADING_MIN_HEIGHT;
        setHeight(LOADING_MIN_HEIGHT);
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
  }, [prepared.document, attachToDocument]);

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
}
