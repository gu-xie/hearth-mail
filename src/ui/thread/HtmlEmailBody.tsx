import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hearthApi } from "../../contracts";
import { prepareEmailHtml } from "./htmlEmail";

export interface HtmlEmailBodyProps {
  html: string;
  /** Opens a clicked link outside the app; defaults to the system browser via the backend. */
  openLink?: (url: string) => void;
}

const MIN_HEIGHT = 48;

const XLINK_NS = "http://www.w3.org/1999/xlink";

export type LinkClick =
  /** Not on a link: leave the click alone. */
  | null
  /** A `#fragment` link: let the frame scroll to it. */
  | { kind: "in-page" }
  /** Any other link: cancel the frame's own navigation, and open `url` outside if present. */
  | { kind: "external"; url: string | null };

function linkHref(el: Element): string | null {
  const tag = el.localName;
  if (tag !== "a" && tag !== "area") return null;
  return el.getAttribute("href") ?? el.getAttributeNS(XLINK_NS, "href");
}

/**
 * Decides what a click inside the email does. Walks up to the nearest `<a>`/`<area>` (HTML or
 * SVG) that actually has an `href`/`xlink:href`, so an inner link without one can't hand the
 * click to an outer link that would navigate the frame. Every link except a non-empty
 * `#fragment` is cancelled in the frame; only real URLs are handed to the system browser.
 */
export function linkTargetForClick(target: Element | null): LinkClick {
  for (let el: Element | null = target; el; el = el.parentElement) {
    const raw = linkHref(el);
    if (raw === null) continue;
    const href = raw.trim();
    if (href.startsWith("#") && href.length > 1) return { kind: "in-page" };
    return { kind: "external", url: href && !href.startsWith("#") ? href : null };
  }
  return null;
}

function defaultOpenLink(url: string) {
  void hearthApi.openEmailLink(url).catch(() => {});
}

/**
 * Renders a sanitized HTML email inside a sandboxed iframe (no scripts, forms or navigation),
 * sized to its content. Remote images stay blocked until the user asks for them.
 */
export function HtmlEmailBody({ html, openLink = defaultOpenLink }: HtmlEmailBodyProps) {
  const [allowRemoteImages, setAllowRemoteImages] = useState(false);
  const prepared = useMemo(
    () => prepareEmailHtml(html, { allowRemoteImages }),
    [html, allowRemoteImages],
  );
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(MIN_HEIGHT);
  const cleanupRef = useRef<(() => void) | null>(null);
  const openLinkRef = useRef(openLink);
  openLinkRef.current = openLink;

  const handleLoad = useCallback(() => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    const frame = frameRef.current;
    const doc = frame?.contentDocument;
    if (!frame || !doc) return;

    const measure = () => {
      const root = doc.documentElement;
      const next = Math.max(MIN_HEIGHT, root?.scrollHeight ?? 0, doc.body?.scrollHeight ?? 0);
      setHeight((prev) => (Math.abs(prev - next) > 1 ? next : prev));
    };
    measure();

    const onClick = (event: MouseEvent) => {
      const click = linkTargetForClick(event.target as Element | null);
      if (!click || click.kind === "in-page") return;
      event.preventDefault();
      if (click.url) openLinkRef.current(click.url);
    };
    doc.addEventListener("click", onClick);

    // Images and web fonts reflow the message after load; keep the frame sized to fit.
    const RO = (frame.ownerDocument.defaultView as (Window & typeof globalThis) | null)
      ?.ResizeObserver;
    const observer = RO && doc.body ? new RO(measure) : null;
    if (observer && doc.body) observer.observe(doc.body);
    const imgs = [...doc.images];
    imgs.forEach((img) => img.addEventListener("load", measure));

    cleanupRef.current = () => {
      doc.removeEventListener("click", onClick);
      observer?.disconnect();
      imgs.forEach((img) => img.removeEventListener("load", measure));
    };
  }, []);

  useEffect(() => () => cleanupRef.current?.(), []);

  return (
    <div className="msg-html">
      {prepared.blockedRemoteImages > 0 && !allowRemoteImages && (
        <div className="msg-images-banner" role="note">
          <span>
            Remote images are hidden so the sender can&apos;t see when you open this email.
          </span>
          <button type="button" className="btn-triage" onClick={() => setAllowRemoteImages(true)}>
            Load images
          </button>
        </div>
      )}
      <iframe
        ref={frameRef}
        className="msg-html-frame"
        title="Email content"
        sandbox="allow-same-origin"
        referrerPolicy="no-referrer"
        srcDoc={prepared.document}
        onLoad={handleLoad}
        style={{ height }}
      />
    </div>
  );
}
