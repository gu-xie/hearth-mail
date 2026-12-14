import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState, type KeyboardEvent, type PointerEvent } from "react";

type SidebarMode = "expanded" | "rail" | "hidden";
type Layout = { sidebar: SidebarMode; listHidden: boolean; sidebarWidth: number; listWidth: number };
const defaults: Layout = { sidebar: "expanded", listHidden: false, sidebarWidth: 224, listWidth: 410 };
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
const storageKey = () => `hearth-pane-layout:${"__TAURI_INTERNALS__" in window ? getCurrentWindow().label : window.name || "main"}`;

function readLayout(): Layout {
  if (typeof window === "undefined") return defaults;
  try {
    const saved = JSON.parse(window.localStorage.getItem(storageKey()) || "{}");
    return {
      sidebar: ["expanded", "rail", "hidden"].includes(saved.sidebar) ? saved.sidebar : defaults.sidebar,
      listHidden: saved.listHidden === true,
      sidebarWidth: Number.isFinite(saved.sidebarWidth) ? clamp(saved.sidebarWidth, 180, 320) : defaults.sidebarWidth,
      listWidth: Number.isFinite(saved.listWidth) ? clamp(saved.listWidth, 260, 600) : defaults.listWidth,
    };
  } catch { return defaults; }
}

export function usePaneLayout() {
  const [layout, setLayout] = useState<Layout>(readLayout);
  const [width, setWidth] = useState(() => typeof window === "undefined" ? 1440 : window.innerWidth);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    try { window.localStorage.setItem(storageKey(), JSON.stringify(layout)); } catch { /* Storage can be unavailable. */ }
  }, [layout]);
  useEffect(() => {
    const resize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const narrow = width <= 760;
  const sidebar = layout.sidebar === "expanded" && width <= 1100 ? "rail" : layout.sidebar;
  const listMax = Math.max(260, Math.min(600, Math.floor((width - (sidebar === "expanded" ? layout.sidebarWidth + 5 : sidebar === "rail" ? 52 : 0)) * 0.55)));
  return { layout, setLayout, sidebar, narrow, reading, setReading, listMax };
}

interface DividerProps {
  label: string; controls: string; value: number; min: number; max: number; reset: number;
  onChange: (width: number) => void;
}

export function PaneDivider({ label, controls, value, min, max, reset, onChange }: DividerProps) {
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
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    target.dataset.dragging = "true";
    const move = (e: globalThis.PointerEvent) => onChange(clamp(value + e.clientX - startX, min, max));
    const finish = () => {
      delete target.dataset.dragging;
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", finish);
      target.removeEventListener("pointercancel", finish);
      target.removeEventListener("lostpointercapture", finish);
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
