import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
  type SetStateAction,
} from "react";
import { matchesPlatformModAltKey } from "../shared/platform";
import type { PaneLayoutMode } from "../../contracts";

type SidebarMode = "expanded" | "rail";
type Layout = { sidebar: SidebarMode; listHidden: boolean; sidebarWidth: number; listWidth: number };
const defaults: Layout = { sidebar: "expanded", listHidden: false, sidebarWidth: 224, listWidth: 410 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const storageKey = () => `hearth-pane-layout:${"__TAURI_INTERNALS__" in window ? getCurrentWindow().label : window.name || "main"}`;

type LayoutStoreEntry = {
  layout: Layout;
  raw: string | null;
  hasStorage: boolean;
  listeners: Set<() => void>;
};

const layoutStores = new Map<string, LayoutStoreEntry>();

function parseLayoutRaw(raw: string | null): Layout {
  if (!raw) return defaults;
  try {
    const saved = JSON.parse(raw);
    return {
      sidebar: saved.sidebar === "rail" || saved.sidebar === "hidden" ? "rail" : defaults.sidebar,
      listHidden: saved.listHidden === true,
      sidebarWidth: Number.isFinite(saved.sidebarWidth) ? clamp(saved.sidebarWidth, 180, 320) : defaults.sidebarWidth,
      listWidth: Number.isFinite(saved.listWidth) ? clamp(saved.listWidth, 260, 600) : defaults.listWidth,
    };
  } catch {
    return defaults;
  }
}

function getLayoutStore(key: string): LayoutStoreEntry {
  let entry = layoutStores.get(key);
  if (!entry) {
    let raw: string | null = null;
    let hasStorage = false;
    if (typeof window !== "undefined") {
      try {
        raw = window.localStorage.getItem(key);
        hasStorage = true;
      } catch {
        hasStorage = false;
      }
    }
    entry = { layout: parseLayoutRaw(raw), raw, hasStorage, listeners: new Set() };
    layoutStores.set(key, entry);
  }
  return entry;
}

function getLayoutSnapshot(key: string): Layout {
  const entry = getLayoutStore(key);
  if (typeof window !== "undefined" && entry.hasStorage) {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw !== entry.raw) {
        entry.raw = raw;
        entry.layout = parseLayoutRaw(raw);
      }
    } catch {
      entry.hasStorage = false;
    }
  }
  return entry.layout;
}

function subscribeLayout(key: string, listener: () => void): () => void {
  const entry = getLayoutStore(key);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size === 0 && layoutStores.get(key) === entry) {
      layoutStores.delete(key);
    }
  };
}

function updateLayoutStore(key: string, updater: SetStateAction<Layout>) {
  const current = getLayoutSnapshot(key);
  const next = typeof updater === "function" ? updater(current) : updater;
  if (
    next.sidebar === current.sidebar &&
    next.listHidden === current.listHidden &&
    next.sidebarWidth === current.sidebarWidth &&
    next.listWidth === current.listWidth
  ) {
    return;
  }
  const entry = getLayoutStore(key);
  entry.layout = next;
  if (typeof window !== "undefined") {
    try {
      const serialized = JSON.stringify(next);
      window.localStorage.setItem(key, serialized);
      entry.raw = serialized;
      entry.hasStorage = true;
    } catch {
      entry.hasStorage = false;
    }
  }
  for (const listener of entry.listeners) {
    listener();
  }
}

export function usePaneLayout() {
  const key = typeof window === "undefined" ? "hearth-pane-layout:main" : storageKey();
  const layout = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeLayout(key, listener), [key]),
    useCallback(() => getLayoutSnapshot(key), [key]),
    () => defaults,
  );
  const setLayout = useCallback(
    (updater: SetStateAction<Layout>) => updateLayoutStore(key, updater),
    [key],
  );
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 1440 : window.innerWidth);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const narrow = width <= 760;
  const sidebar = layout.sidebar === "expanded" && width <= 1100 ? "rail" : layout.sidebar;
  const listMax = Math.max(260, Math.min(600, Math.floor((width - (sidebar === "expanded" ? layout.sidebarWidth + 5 : 52)) * 0.55)));
  return { layout, setLayout, sidebar, narrow, reading, setReading, listMax };
}

export function useSidebarToggleShortcuts(
  toggleSidebar: () => void,
  options: {
    enabled: boolean;
    nativeWindow: boolean;
    onToggleList?: () => void;
    onSetPaneLayout?: (mode: PaneLayoutMode) => void;
  },
) {
  const { enabled, nativeWindow, onToggleList, onSetPaneLayout } = options;
  const lastMenuToggleAtRef = useRef<number | null>(null);
  const lastKeyToggleAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        matchesPlatformModAltKey(event, { key: "s", code: "KeyS" })
      ) {
        event.preventDefault();
        if (event.repeat) return;
        if (nativeWindow) {
          const now = Date.now();
          const lastMenuAt = lastMenuToggleAtRef.current;
          if (lastMenuAt !== null && now - lastMenuAt < 300) {
            lastMenuToggleAtRef.current = null;
            return;
          }
          lastKeyToggleAtRef.current = now;
        }
        toggleSidebar();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar, enabled, nativeWindow]);

  useEffect(() => {
    if (!nativeWindow || !enabled) return;
    let active = true;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow().listen<string>("hearth://pane", ({ payload }) => {
      if (payload === "sidebar") {
        const now = Date.now();
        const lastKeyAt = lastKeyToggleAtRef.current;
        if (lastKeyAt !== null && now - lastKeyAt < 300) {
          lastKeyToggleAtRef.current = null;
          return;
        }
        lastMenuToggleAtRef.current = now;
        toggleSidebar();
      }
      if (payload === "list") onToggleList?.();
      if (payload === "layout_three_pane") onSetPaneLayout?.("three_pane");
      if (payload === "layout_two_pane") onSetPaneLayout?.("two_pane");
    }).then((stop) => { if (active) unlisten = stop; else stop(); });
    return () => { active = false; unlisten?.(); };
  }, [nativeWindow, enabled, toggleSidebar, onToggleList, onSetPaneLayout]);
}

interface DividerProps {
  label: string; controls: string; cssVar?: "--sidebar-width" | "--list-width";
  value: number; min: number; max: number; reset: number;
  onChange: (width: number) => void;
}

export function PaneDivider({ label, controls, cssVar: explicitCssVar, value, min, max, reset, onChange }: DividerProps) {
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    let next: number;
    if (event.key === "ArrowLeft") next = value - (event.shiftKey ? 40 : 10);
    else if (event.key === "ArrowRight") next = value + (event.shiftKey ? 40 : 10);
    else if (event.key === "Home") next = min;
    else if (event.key === "End") next = max;
    else return;
    event.preventDefault();
    event.stopPropagation();
    onChange(clamp(next, min, max));
  }
  function pointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startValue = value;
    const target = event.currentTarget;
    const shell = target.closest<HTMLElement>(".app-shell");
    const cssVar = explicitCssVar ?? (controls === "inbox-sidebar" ? "--sidebar-width" : "--list-width");
    let latest = startValue;
    let rafId = 0;
    let rafPending = false;
    let finished = false;

    target.setPointerCapture(event.pointerId);
    target.dataset.dragging = "true";
    if (shell) shell.dataset.resizing = "true";

    const applyVisualWidth = () => {
      rafPending = false;
      rafId = 0;
      if (shell) shell.style.setProperty(cssVar, `${latest}px`);
      target.setAttribute("aria-valuenow", String(latest));
    };

    const move = (e: globalThis.PointerEvent) => {
      latest = clamp(Math.round(startValue + e.clientX - startX), min, max);
      if (!rafPending) {
        rafPending = true;
        rafId = requestAnimationFrame(applyVisualWidth);
      }
    };

    const finish = () => {
      if (finished) return;
      finished = true;
      if (rafPending && rafId) {
        cancelAnimationFrame(rafId);
      }
      rafPending = false;
      rafId = 0;
      applyVisualWidth();
      delete target.dataset.dragging;
      if (shell) delete shell.dataset.resizing;
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", finish);
      target.removeEventListener("pointercancel", finish);
      target.removeEventListener("lostpointercapture", finish);
      if (latest !== startValue) {
        onChange(latest);
      }
    };

    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", finish);
    target.addEventListener("pointercancel", finish);
    target.addEventListener("lostpointercapture", finish);
  }
  return <div className="pane-divider" role="separator" aria-label={label} aria-orientation="vertical"
    aria-controls={controls} aria-valuemin={min} aria-valuemax={max} aria-valuenow={value} tabIndex={0}
    onKeyDown={keyDown} onPointerDown={pointerDown} onDoubleClick={() => onChange(reset)} />;
}
