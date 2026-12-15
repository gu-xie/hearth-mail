import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hearthApi } from "../../contracts";
import { Icon } from "../shared/Icon";
import { prepareEmailHtml } from "./htmlEmail";

export interface HtmlEmailBodyProps {
  html: string;
  /** Whether remote images load automatically (default `true`). Set `false` to block until clicked. */
  loadRemoteImagesByDefault?: boolean;
  /** Opens a clicked link outside the app; defaults to the system browser via the backend. */
  openLink?: (url: string) => void;
}

const MIN_HEIGHT = 48;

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
  loadRemoteImagesByDefault = true,
  openLink = defaultOpenLink,
}: HtmlEmailBodyProps) {
  const [allowRemoteImages, setAllowRemoteImages] = useState(loadRemoteImagesByDefault);
  useEffect(() => {
    setAllowRemoteImages(loadRemoteImagesByDefault);
  }, [loadRemoteImagesByDefault, html]);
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
      if (event.key === "Enter") activate(event);
    };
    doc.addEventListener("click", activate);
    doc.addEventListener("keydown", onKeyDown);

    // Images and web fonts reflow the message after load; keep the frame sized to fit.
    const RO = (frame.ownerDocument.defaultView as (Window & typeof globalThis) | null)
      ?.ResizeObserver;
    const observer = RO && doc.body ? new RO(measure) : null;
    if (observer && doc.body) observer.observe(doc.body);
    const imgs = [...doc.images];
    imgs.forEach((img) => {
      img.addEventListener("load", measure);
      img.addEventListener("error", measure);
    });

    cleanupRef.current = () => {
      doc.removeEventListener("click", activate);
      doc.removeEventListener("keydown", onKeyDown);
      observer?.disconnect();
      imgs.forEach((img) => {
        img.removeEventListener("load", measure);
        img.removeEventListener("error", measure);
      });
    };
  }, []);

  useEffect(() => () => cleanupRef.current?.(), []);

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
      <div className="msg-html-canvas">
        <iframe
          ref={frameRef}
          className="msg-html-frame"
          title="Email content"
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
