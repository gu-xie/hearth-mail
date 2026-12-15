import { useEffect, useId, useRef } from "react";

/**
 * Priority tiers for top-level modal layers.
 * Higher priority always handles Escape before lower priority; ties are broken
 * by registration order (most recently opened layer wins).
 */
export const MODAL_LAYER_PRIORITY = {
  /** Standard modal sheets such as What's new and Update sheets. */
  SHEET: 10,
  /** Blocking confirmation alerts such as QuitWithQueuedDialog. */
  ALERT: 20,
} as const;

export interface ModalLayerEntry {
  id: string;
  name?: string;
  priority: number;
  order: number;
  onEscape?: () => void;
}

let nextOrder = 0;
const layers = new Map<string, ModalLayerEntry>();
let listenerAttached = false;

function compareLayers(a: ModalLayerEntry, b: ModalLayerEntry): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  return a.order - b.order;
}

/** Returns the currently topmost open modal layer, or null if none are open. */
export function getTopModalLayer(): ModalLayerEntry | null {
  let top: ModalLayerEntry | null = null;
  for (const entry of layers.values()) {
    if (!top || compareLayers(top, entry) < 0) {
      top = entry;
    }
  }
  return top;
}

/** True while any top-level modal layer is open. */
export function hasOpenModalLayer(): boolean {
  return layers.size > 0;
}

/** Returns open modal layer entries sorted from bottommost to topmost. */
export function getOpenModalLayers(): ModalLayerEntry[] {
  return [...layers.values()].sort(compareLayers);
}

function handleWindowKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) {
    return;
  }
  const top = getTopModalLayer();
  if (!top) return;
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
  top.onEscape?.();
}

function syncListener() {
  if (typeof window === "undefined") return;
  if (layers.size > 0 && !listenerAttached) {
    window.addEventListener("keydown", handleWindowKeyDown, true);
    listenerAttached = true;
  } else if (layers.size === 0 && listenerAttached) {
    window.removeEventListener("keydown", handleWindowKeyDown, true);
    listenerAttached = false;
  }
}

export function registerModalLayer(entry: {
  id: string;
  name?: string;
  priority?: number;
  onEscape?: () => void;
}): () => void {
  const existing = layers.get(entry.id);
  const record: ModalLayerEntry = {
    id: entry.id,
    name: entry.name,
    priority: entry.priority ?? MODAL_LAYER_PRIORITY.SHEET,
    order: existing ? existing.order : ++nextOrder,
    onEscape: entry.onEscape,
  };
  layers.set(entry.id, record);
  syncListener();
  return () => {
    if (layers.get(entry.id) === record) {
      layers.delete(entry.id);
      syncListener();
    }
  };
}

/**
 * Registers an open modal overlay in the shared top-level layer stack so that
 * Escape always closes only the topmost layer and background views (such as
 * Settings) know a modal layer is active above them.
 */
export function useModalLayer(options: {
  open: boolean;
  name?: string;
  priority?: number;
  onEscape?: () => void;
}) {
  const layerId = useId();
  const priority = options.priority ?? MODAL_LAYER_PRIORITY.SHEET;
  const onEscapeRef = useRef(options.onEscape);
  onEscapeRef.current = options.onEscape;

  useEffect(() => {
    if (!options.open) return;
    return registerModalLayer({
      id: layerId,
      name: options.name,
      priority,
      onEscape: () => onEscapeRef.current?.(),
    });
  }, [options.open, layerId, options.name, priority]);
}
