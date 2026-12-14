import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./ambientMotion.css";

/** Wrap the existing tab buttons; their selection and event handling stay with the caller. */
export function SplitTabIndicator({ children, activeId }: { children: ReactNode; activeId: string }) {
  const tabsRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLSpanElement>(null);
  const geometry = useRef<{ left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const tabs = tabsRef.current;
    const indicator = indicatorRef.current;
    if (!tabs || !indicator) return;
    const update = (animate: boolean) => {
      const active = tabs.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!active || active.offsetWidth === 0) {
        indicator.style.visibility = "hidden";
        delete tabs.dataset.motionReady;
        geometry.current = null;
        return;
      }
      const next = { left: active.offsetLeft, width: active.offsetWidth };
      if (geometry.current?.left === next.left && geometry.current.width === next.width) return;
      indicator.style.transition = animate && geometry.current ? "" : "none";
      indicator.style.width = `${next.width}px`;
      indicator.style.transform = `translateX(${next.left}px)`;
      indicator.style.visibility = "visible";
      tabs.dataset.motionReady = "true";
      geometry.current = next;
    };
    update(true);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => update(false));
    observer.observe(tabs);
    tabs.querySelectorAll<HTMLElement>('[role="tab"]').forEach((tab) => observer.observe(tab));
    return () => observer.disconnect();
  }, [activeId, children]);

  return (
    <div ref={tabsRef} className="split-tabs" role="tablist" aria-label="Split Inbox Categories">
      <span ref={indicatorRef} className="split-tab-indicator" aria-hidden="true" />
      {children}
    </div>
  );
}

export function SplitCount({ count }: { count: number }) {
  const [shown, setShown] = useState(count);
  const [changing, setChanging] = useState(false);
  useLayoutEffect(() => {
    if (count === shown) { setChanging(false); return; }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setShown(count);
      setChanging(false);
      return;
    }
    if (count) setShown(count);
    setChanging(true);
    // A hidden tab can lose its animationend when the pane collapses.
    const timer = window.setTimeout(() => {
      setShown(count);
      setChanging(false);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [count]);

  if (!shown && !count) return null;
  return (
    <span key={count} aria-hidden={!count || undefined}
      className={`tab-cnt tabular ${!count ? "ambient-count-exit" : changing ? "ambient-count-change" : ""}`}
      onAnimationEnd={() => { setShown(count); setChanging(false); }}>
      {count || shown}
    </span>
  );
}
