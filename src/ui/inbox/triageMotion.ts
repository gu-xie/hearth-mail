import "./triageMotion.css";
import { stepCriticallyDampedSpring } from "./navigationMotion";

export const RAPID_BURST_WINDOW_MS = 150;
export const EXIT_DURATION_NORMAL_MS = 160;
export const EXIT_DURATION_BURST_MS = 95;
export const EXIT_DURATION_REDUCED_MS = 90;
export const GLIDE_DURATION_NORMAL_MS = 160;
export const GLIDE_DURATION_BURST_MS = 95;
export const RETURN_DURATION_MS = 165;
export const RETURN_DURATION_REDUCED_MS = 100;

/** Critically damped natural frequency (rad/s): ~155ms settle at normal speed, ~95ms in rapid burst. */
export const GLIDE_OMEGA_NORMAL = 36;
export const GLIDE_OMEGA_BURST = 58;
const GLIDE_SETTLE_EPSILON_PX = 0.25;
const GLIDE_SETTLE_VELOCITY_PX_S = 8;
const GLIDE_MAX_DT_SECONDS = 1 / 20;
const POINTER_MOVE_UNLOCK_PX = 2;

export type TriageInputSource = "keyboard" | "pointer";

export interface TriageBurstState {
  rapid: boolean;
  count: number;
  exitDurationMs: number;
  glideDurationMs: number;
}

export interface AnimateArchiveOptions {
  source?: TriageInputSource;
  burst?: TriageBurstState;
}

interface ActiveRowGlide {
  id: string;
  el: HTMLElement;
  offsetY: number;
  velocity: number;
  omega: number;
}

interface ActiveRowGhost {
  id: string;
  list: HTMLElement;
  clip: HTMLElement;
  ghost: HTMLElement;
  leftOffsetFromList: number;
  topOffsetFromList: number;
  initialScrollTop: number;
  width: number;
  initialHeight: number;
  remainingHeight: number;
  velocity: number;
  omega: number;
  cleanup: () => void;
}

const SHIFTABLE_SELECTOR =
  "[data-thread-id], [data-bundle-id], .thread-list-end, .thread-list-loading-more, .thread-list-load-more, .thread-list-load-error";

function shiftableKey(el: HTMLElement): string | null {
  const threadId = el.dataset.threadId;
  if (threadId) return `thread:${threadId}`;
  const bundleId = el.dataset.bundleId;
  if (bundleId) return `bundle:${bundleId}`;
  if (el.classList.contains("thread-list-end")) return "footer:end";
  if (el.classList.contains("thread-list-loading-more")) return "footer:loading-more";
  if (el.classList.contains("thread-list-load-more")) return "footer:load-more";
  if (el.classList.contains("thread-list-load-error")) return "footer:load-error";
  return null;
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function roundPx(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function reducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function rowFor(id: string): HTMLElement | undefined {
  if (typeof document === "undefined") return undefined;
  return Array.from(document.querySelectorAll<HTMLElement>(".thread-list [data-thread-id]"))
    .find((row) => row.dataset.threadId === id);
}

// ---------------------------------------------------------------------------
// Rapid-burst cadence tracker (< 150ms between consecutive removals)
// ---------------------------------------------------------------------------

let lastBurstTimestampMs: number | null = null;
let currentBurstCount = 0;

export function noteTriageBurst(options: { batch?: boolean; now?: number } = {}): TriageBurstState {
  const ts = options.now ?? nowMs();
  const isRapid =
    !options.batch &&
    lastBurstTimestampMs !== null &&
    ts - lastBurstTimestampMs < RAPID_BURST_WINDOW_MS;

  if (options.batch) {
    // A multi-select bulk archive is a single gesture; don't force burst mode
    // unless it itself immediately followed another removal gesture.
    const followsQuickly =
      lastBurstTimestampMs !== null && ts - lastBurstTimestampMs < RAPID_BURST_WINDOW_MS;
    currentBurstCount = followsQuickly ? currentBurstCount + 1 : 1;
    lastBurstTimestampMs = ts;
    return {
      rapid: followsQuickly,
      count: currentBurstCount,
      exitDurationMs: followsQuickly ? EXIT_DURATION_BURST_MS : EXIT_DURATION_NORMAL_MS,
      glideDurationMs: followsQuickly ? GLIDE_DURATION_BURST_MS : GLIDE_DURATION_NORMAL_MS,
    };
  }

  currentBurstCount = isRapid ? currentBurstCount + 1 : 1;
  lastBurstTimestampMs = ts;

  return {
    rapid: isRapid,
    count: currentBurstCount,
    exitDurationMs: isRapid ? EXIT_DURATION_BURST_MS : EXIT_DURATION_NORMAL_MS,
    glideDurationMs: isRapid ? GLIDE_DURATION_BURST_MS : GLIDE_DURATION_NORMAL_MS,
  };
}

export function isRapidTriageBurst(atMs?: number): boolean {
  if (lastBurstTimestampMs === null || currentBurstCount < 2) return false;
  return (atMs ?? nowMs()) - lastBurstTimestampMs < RAPID_BURST_WINDOW_MS;
}

export function resetTriageBurst(): void {
  lastBurstTimestampMs = null;
  currentBurstCount = 0;
}

// ---------------------------------------------------------------------------
// Stationary-pointer hover suppression during list shifts
// ---------------------------------------------------------------------------

let hoverLockedList: HTMLElement | null = null;
let hoverLockMode: "keyboard" | "shifting" | null = null;
let hoverLockAnchor: { x: number; y: number } | null = null;
let hoverLockFallbackTimer: number | null = null;
let hoverLockListenersAttached = false;
let lastObservedPointer: { x: number; y: number } | null = null;

export function noteThreadListPointerPosition(x: number, y: number): void {
  lastObservedPointer = { x, y };
}

function clearHoverLockTimer(): void {
  if (hoverLockFallbackTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(hoverLockFallbackTimer);
    hoverLockFallbackTimer = null;
  }
}

function detachHoverLockListeners(): void {
  if (!hoverLockListenersAttached || typeof document === "undefined") return;
  document.removeEventListener("pointermove", onHoverLockPointerMove, true);
  document.removeEventListener("pointerdown", onHoverLockPointerDown, true);
  hoverLockListenersAttached = false;
}

export function releaseTriageHoverLock(list?: HTMLElement | null): void {
  if (list && hoverLockedList && hoverLockedList !== list) return;
  clearHoverLockTimer();
  detachHoverLockListeners();
  if (hoverLockedList) {
    delete hoverLockedList.dataset.triageHoverLock;
  }
  hoverLockedList = null;
  hoverLockMode = null;
  hoverLockAnchor = null;
}

function onHoverLockPointerMove(event: PointerEvent): void {
  const x = event.clientX;
  const y = event.clientY;
  lastObservedPointer = { x, y };
  if (!hoverLockedList || !hoverLockMode) return;
  if (!hoverLockAnchor) {
    hoverLockAnchor = { x, y };
    return;
  }
  if (Math.hypot(x - hoverLockAnchor.x, y - hoverLockAnchor.y) > POINTER_MOVE_UNLOCK_PX) {
    // Only unlock keyboard lock immediately on real pointer travel; keep "shifting"
    // active until the glide finishes unless the pointer moves well outside.
    if (hoverLockMode === "keyboard") {
      releaseTriageHoverLock();
    }
  }
}

function onHoverLockPointerDown(): void {
  if (hoverLockMode === "keyboard") {
    releaseTriageHoverLock();
  }
}

function engageHoverLock(list: HTMLElement, source: TriageInputSource): void {
  if (hoverLockedList && hoverLockedList !== list) {
    releaseTriageHoverLock();
  }
  clearHoverLockTimer();
  hoverLockedList = list;

  // Keyboard lock wins over shifting lock so a parked cursor stays calm until moved.
  const nextMode: "keyboard" | "shifting" =
    source === "keyboard" || hoverLockMode === "keyboard" ? "keyboard" : "shifting";
  hoverLockMode = nextMode;
  list.dataset.triageHoverLock = nextMode;

  if (nextMode === "keyboard") {
    hoverLockAnchor = lastObservedPointer ? { ...lastObservedPointer } : null;
    if (!hoverLockListenersAttached && typeof document !== "undefined") {
      document.addEventListener("pointermove", onHoverLockPointerMove, { capture: true, passive: true });
      document.addEventListener("pointerdown", onHoverLockPointerDown, { capture: true, passive: true });
      hoverLockListenersAttached = true;
    }
  } else if (typeof window !== "undefined") {
    // Safety fallback so pointer-triggered shift lock always releases even if no rows glide.
    hoverLockFallbackTimer = window.setTimeout(() => {
      hoverLockFallbackTimer = null;
      for (const el of Array.from(activeGlides.keys())) {
        if (!el.isConnected) activeGlides.delete(el);
      }
      if (
        hoverLockMode === "shifting" &&
        (activeGlides.size === 0 || (glideRafId === null && pendingFlipFrame === null))
      ) {
        releaseTriageHoverLock();
      }
    }, GLIDE_DURATION_NORMAL_MS + 60);
  }
}

// ---------------------------------------------------------------------------
// Continuous single-rAF critically-damped FLIP sibling glide controller
// ---------------------------------------------------------------------------

const activeGlides = new Map<HTMLElement, ActiveRowGlide>();
const activeGhosts = new Set<ActiveRowGhost>();
const returnCleanupTimers = new WeakMap<HTMLElement, number>();
let glideRafId: number | null = null;
let lastGlideTimestampMs: number | null = null;
let inGlideTick = false;

let pendingFlipList: HTMLElement | null = null;
let pendingFlipBefore: Map<string, number> | null = null;
let pendingFlipFrame: number | null = null;
let pendingFlipOmega = GLIDE_OMEGA_NORMAL;
let pendingUndoFrame: number | null = null;

function stopGlideLoop(): void {
  if (glideRafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(glideRafId);
  }
  glideRafId = null;
  lastGlideTimestampMs = null;
}

function finishGlideForElement(el: HTMLElement): void {
  activeGlides.delete(el);
  el.classList.remove("triage-shift");
  el.style.removeProperty("transform");
  el.style.removeProperty("--triage-offset");
}

function layoutGhostClip(g: ActiveRowGhost, bounds: DOMRect): void {
  const scrollDelta = g.list.scrollTop - g.initialScrollTop;
  const slotTop = bounds.top + g.topOffsetFromList - scrollDelta;
  const slotBottom = slotTop + Math.max(0, g.remainingHeight);
  const visibleTop = Math.max(bounds.top, slotTop);
  const visibleBottom = Math.min(bounds.bottom, slotBottom);
  const visibleHeight = Math.max(0, visibleBottom - visibleTop);
  g.clip.style.left = `${roundPx(bounds.left)}px`;
  g.clip.style.top = `${roundPx(visibleTop)}px`;
  g.clip.style.width = `${roundPx(bounds.width)}px`;
  g.clip.style.height = `${roundPx(visibleHeight)}px`;
  g.ghost.style.left = `${roundPx(g.leftOffsetFromList)}px`;
  g.ghost.style.top = `${roundPx(slotTop - visibleTop)}px`;
}

function tickGlides(timestampMs: number): void {
  glideRafId = null;
  if (activeGlides.size === 0 && activeGhosts.size === 0) {
    lastGlideTimestampMs = null;
    if (hoverLockMode === "shifting") {
      releaseTriageHoverLock();
    }
    return;
  }

  const isReentrant = inGlideTick;
  inGlideTick = true;
  try {
    let dtSeconds = 0;
    if (lastGlideTimestampMs === null) {
      lastGlideTimestampMs = timestampMs;
    } else if (timestampMs > lastGlideTimestampMs) {
      dtSeconds = Math.min((timestampMs - lastGlideTimestampMs) / 1000, GLIDE_MAX_DT_SECONDS);
      lastGlideTimestampMs = timestampMs;
    }

    // Guard synchronous constant-timestamp rAF test stubs (`(fn) => { fn(0); return 1; }`)
    // against infinite recursion while still settling rows cleanly.
    if (isReentrant && dtSeconds === 0) {
      for (const el of Array.from(activeGlides.keys())) {
        finishGlideForElement(el);
      }
      for (const ghost of Array.from(activeGhosts)) {
        ghost.cleanup();
      }
      lastGlideTimestampMs = null;
      if (hoverLockMode === "shifting") {
        releaseTriageHoverLock();
      }
      return;
    }

    for (const [el, glide] of Array.from(activeGlides.entries())) {
      if (!el.isConnected) {
        activeGlides.delete(el);
        continue;
      }
      if (dtSeconds > 0) {
        const next = stepCriticallyDampedSpring(
          glide.offsetY,
          glide.velocity,
          0,
          glide.omega,
          dtSeconds,
        );
        glide.offsetY = next.value;
        glide.velocity = next.velocity;
      }
      if (
        Math.abs(glide.offsetY) <= GLIDE_SETTLE_EPSILON_PX &&
        Math.abs(glide.velocity) <= GLIDE_SETTLE_VELOCITY_PX_S
      ) {
        finishGlideForElement(el);
      } else {
        const rounded = roundPx(glide.offsetY);
        el.style.transform = `translateY(${rounded}px)`;
      }
    }

    if (activeGhosts.size > 0) {
      const sortedGhosts = Array.from(activeGhosts).sort(
        (a, b) => a.topOffsetFromList - b.topOffsetFromList,
      );
      const collapseAboveByList = new Map<HTMLElement, number>();
      const boundsByList = new Map<HTMLElement, DOMRect>();
      for (const ghost of sortedGhosts) {
        if (!ghost.clip.isConnected || !ghost.list.isConnected) {
          ghost.cleanup();
          continue;
        }
        const collapseAbove = collapseAboveByList.get(ghost.list) ?? 0;
        if (collapseAbove > 0) {
          ghost.topOffsetFromList -= collapseAbove;
        }
        const prevHeight = ghost.remainingHeight;
        if (dtSeconds > 0) {
          const next = stepCriticallyDampedSpring(
            ghost.remainingHeight,
            ghost.velocity,
            0,
            ghost.omega,
            dtSeconds,
          );
          ghost.remainingHeight = Math.max(0, next.value);
          ghost.velocity = next.velocity;
        }
        const deltaCollapse = Math.max(0, prevHeight - ghost.remainingHeight);
        if (deltaCollapse > 0) {
          collapseAboveByList.set(ghost.list, collapseAbove + deltaCollapse);
        }
        if (
          ghost.remainingHeight <= GLIDE_SETTLE_EPSILON_PX &&
          Math.abs(ghost.velocity) <= GLIDE_SETTLE_VELOCITY_PX_S
        ) {
          ghost.cleanup();
        } else {
          let bounds = boundsByList.get(ghost.list);
          if (!bounds) {
            bounds = ghost.list.getBoundingClientRect();
            boundsByList.set(ghost.list, bounds);
          }
          layoutGhostClip(ghost, bounds);
        }
      }
    }

    if (
      (activeGlides.size > 0 || activeGhosts.size > 0) &&
      typeof window !== "undefined" &&
      typeof window.requestAnimationFrame === "function"
    ) {
      glideRafId = window.requestAnimationFrame(tickGlides);
    } else {
      lastGlideTimestampMs = null;
      if (hoverLockMode === "shifting") {
        releaseTriageHoverLock();
      }
    }
  } finally {
    inGlideTick = isReentrant;
  }
}

function ensureGlideLoop(): void {
  if (activeGlides.size === 0 && activeGhosts.size === 0) return;
  if (glideRafId === null && typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
    glideRafId = window.requestAnimationFrame(tickGlides);
  }
}

export function isTriageMotionActive(): boolean {
  return activeGlides.size > 0 || activeGhosts.size > 0 || pendingFlipFrame !== null;
}

function captureLayoutTops(list: HTMLElement): Map<string, number> {
  const tops = new Map<string, number>();
  for (const el of list.querySelectorAll<HTMLElement>(SHIFTABLE_SELECTOR)) {
    const key = shiftableKey(el);
    if (!key) continue;
    const trackedOffset = activeGlides.get(el)?.offsetY ?? 0;
    tops.set(key, el.getBoundingClientRect().top - trackedOffset);
  }
  return tops;
}

function applyPendingRowShift(): void {
  const targetList = pendingFlipList;
  const before = pendingFlipBefore;
  const targetOmega = pendingFlipOmega;
  pendingFlipList = null;
  pendingFlipBefore = null;
  pendingFlipFrame = null;
  pendingFlipOmega = GLIDE_OMEGA_NORMAL;

  if (!targetList || !before || !targetList.isConnected) return;

  // Prune any disconnected elements from activeGlides.
  for (const el of Array.from(activeGlides.keys())) {
    if (!el.isConnected) activeGlides.delete(el);
  }

  const rows = Array.from(targetList.querySelectorAll<HTMLElement>(SHIFTABLE_SELECTOR));
  const measurements: Array<{
    el: HTMLElement;
    id: string;
    newLayoutTop: number;
    oldLayoutTop: number | undefined;
    layoutDelta: number;
  }> = [];

  let firstPositiveMovedTop = Number.POSITIVE_INFINITY;
  let inferredTailDelta = 0;

  for (const el of rows) {
    const key = shiftableKey(el);
    if (!key) continue;
    const existing = activeGlides.get(el);
    const currentOffset = existing?.offsetY ?? 0;
    const newLayoutTop = el.getBoundingClientRect().top - currentOffset;
    const oldLayoutTop = before.get(key);
    const layoutDelta = oldLayoutTop === undefined ? 0 : oldLayoutTop - newLayoutTop;
    if (layoutDelta > 0.5) {
      if (newLayoutTop < firstPositiveMovedTop) {
        firstPositiveMovedTop = newLayoutTop;
      }
      inferredTailDelta = layoutDelta;
    }
    measurements.push({ el, id: key, newLayoutTop, oldLayoutTop, layoutDelta });
  }

  let anyGliding = false;
  for (const m of measurements) {
    let effectiveDelta = m.layoutDelta;
    // Newly virtualized rows or footers entering at the bottom of the list during upward shift
    // inherit the sibling column's delta so they glide smoothly without overlapping.
    if (
      m.oldLayoutTop === undefined &&
      inferredTailDelta > 0.5 &&
      m.newLayoutTop > firstPositiveMovedTop
    ) {
      effectiveDelta = inferredTailDelta;
    }

    if (Math.abs(effectiveDelta) < 0.5) continue;

    const existing = activeGlides.get(m.el);
    const nextOffset = (existing?.offsetY ?? 0) + effectiveDelta;
    const nextVelocity = existing?.velocity ?? 0;
    activeGlides.set(m.el, {
      id: m.id,
      el: m.el,
      offsetY: nextOffset,
      velocity: nextVelocity,
      omega: targetOmega,
    });
    m.el.classList.add("triage-shift");
    m.el.style.transform = `translateY(${roundPx(nextOffset)}px)`;
    anyGliding = true;
  }

  if (anyGliding) {
    ensureGlideLoop();
  } else if (hoverLockMode === "shifting" && activeGlides.size === 0 && activeGhosts.size === 0) {
    releaseTriageHoverLock(targetList);
  }
}

/**
 * Applies any queued FLIP row-shift measurement immediately (intended to run
 * from `useLayoutEffect` right after React commits so rows never snap for one
 * frame before `requestAnimationFrame`).
 */
export function flushPendingRowShift(list?: HTMLElement | null): void {
  if (!pendingFlipBefore || !pendingFlipList) return;
  if (list && pendingFlipList !== list) return;
  if (pendingFlipFrame !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(pendingFlipFrame);
  }
  applyPendingRowShift();
}

function scheduleRowShift(list: HTMLElement, omega: number, source: TriageInputSource): void {
  engageHoverLock(list, source);
  if (reducedMotion()) return;

  if (!pendingFlipBefore || pendingFlipList !== list) {
    pendingFlipList = list;
    pendingFlipBefore = captureLayoutTops(list);
    pendingFlipOmega = omega;
  } else {
    pendingFlipOmega = Math.max(pendingFlipOmega, omega);
  }

  if (pendingFlipFrame !== null || typeof window === "undefined") return;
  pendingFlipFrame = window.requestAnimationFrame(applyPendingRowShift);
}

export function getActiveRowGlideOffset(id: string): number {
  const row = rowFor(id);
  if (!row) return 0;
  return activeGlides.get(row)?.offsetY ?? 0;
}

export function clearTriageMotion(list?: HTMLElement | null): void {
  if (pendingFlipFrame !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(pendingFlipFrame);
    pendingFlipFrame = null;
  }
  if (pendingUndoFrame !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(pendingUndoFrame);
    pendingUndoFrame = null;
  }
  pendingFlipList = null;
  pendingFlipBefore = null;
  pendingFlipOmega = GLIDE_OMEGA_NORMAL;

  stopGlideLoop();
  resetTriageBurst();

  const target =
    list === undefined ? (typeof document !== "undefined" ? document : null) : list;

  // Always clear all tracked glides (including rows already detached by React before
  // useLayoutEffect runs) because stopGlideLoop() stops the single global rAF loop.
  for (const el of Array.from(activeGlides.keys())) {
    finishGlideForElement(el);
  }
  activeGlides.clear();
  for (const ghost of Array.from(activeGhosts)) {
    ghost.cleanup();
  }
  activeGhosts.clear();

  if (target) {
    if (target instanceof HTMLElement) {
      releaseTriageHoverLock(target);
    } else {
      releaseTriageHoverLock();
    }
    for (const el of target.querySelectorAll<HTMLElement>(SHIFTABLE_SELECTOR)) {
      const timer = returnCleanupTimers.get(el);
      if (timer !== undefined && typeof window !== "undefined") {
        window.clearTimeout(timer);
        returnCleanupTimers.delete(el);
      }
      el.classList.remove("triage-shift", "triage-return", "triage-return-reduced");
      el.style.removeProperty("transform");
      el.style.removeProperty("--triage-offset");
      el.style.removeProperty("--return-transform");
      el.style.removeProperty("--return-opacity");
    }
  } else {
    releaseTriageHoverLock();
  }

  if (typeof document !== "undefined") {
    for (const clip of document.body.querySelectorAll(".triage-ghost-clip")) {
      clip.remove();
    }
  }
}

/** Capture row layout tops before an Undo dispatch so siblings glide down smoothly. */
export function prepareUndoShift(): void {
  if (typeof document === "undefined") return;
  const list = document.querySelector<HTMLElement>(".thread-list");
  if (!list) return;
  scheduleRowShift(list, GLIDE_OMEGA_NORMAL, "keyboard");
}

/** Capture before dispatch: the virtualized row itself disappears immediately. */
export function animateArchive(id: string, options: AnimateArchiveOptions = {}): void {
  const row = rowFor(id);
  const list = row?.closest<HTMLElement>(".thread-list");
  if (!row || !list) return;

  const source: TriageInputSource = options.source ?? "keyboard";

  // Prevent `:focus-within` from lingering when a row's inline action button triggered archive.
  if (
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    row.contains(document.activeElement)
  ) {
    document.activeElement.blur();
  }

  const bounds = list.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
    engageHoverLock(list, source);
    return;
  }

  const isReduced = reducedMotion();
  const burst = options.burst ?? noteTriageBurst();
  const omega = burst.rapid ? GLIDE_OMEGA_BURST : GLIDE_OMEGA_NORMAL;

  if (isReduced) {
    // Under reduced motion no rows glide, so only suppress hover for keyboard triage
    // where a parked cursor sits over rows jumping upward into its slot.
    if (source === "keyboard") {
      engageHoverLock(list, source);
    }
  } else {
    scheduleRowShift(list, omega, source);
  }

  // Departing row is leaving the DOM; stop tracking it in activeGlides.
  activeGlides.delete(row);

  const clip = document.createElement("div");
  clip.className = "triage-ghost-clip";
  clip.dataset.archiveId = id;
  const scopedTheme = row.closest<HTMLElement>("[data-theme]")?.dataset.theme;
  if (scopedTheme) {
    clip.dataset.theme = scopedTheme;
  }
  clip.setAttribute("aria-hidden", "true");
  clip.setAttribute("inert", "");

  const ghost = row.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("data-thread-id");
  ghost.classList.remove("triage-return", "triage-return-reduced", "triage-shift", "mail-arrival");
  // Clear any inline translateY inherited from a mid-flight glide so `top` isn't double-offset.
  ghost.style.removeProperty("transform");
  ghost.style.removeProperty("will-change");
  ghost.classList.add(isReduced ? "triage-ghost-reduced" : "triage-ghost");

  const exitDurationMs = isReduced ? EXIT_DURATION_REDUCED_MS : burst.exitDurationMs;
  ghost.style.setProperty("--triage-exit-duration", `${exitDurationMs}ms`);
  Object.assign(ghost.style, {
    position: "absolute",
    left: `${roundPx(rect.left - bounds.left)}px`,
    width: `${roundPx(rect.width)}px`,
    height: `${roundPx(rect.height)}px`,
  });

  if (isReduced) {
    const visibleTop = Math.max(bounds.top, rect.top);
    const visibleBottom = Math.min(bounds.bottom, rect.bottom);
    Object.assign(clip.style, {
      left: `${roundPx(bounds.left)}px`,
      top: `${roundPx(visibleTop)}px`,
      width: `${roundPx(bounds.width)}px`,
      height: `${roundPx(Math.max(0, visibleBottom - visibleTop))}px`,
    });
    ghost.style.top = `${roundPx(rect.top - visibleTop)}px`;
  }

  clip.appendChild(ghost);
  document.body.appendChild(clip);

  let cleaned = false;
  let fallbackTimer: number | null = null;
  let activeGhost: ActiveRowGhost | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (fallbackTimer !== null && typeof window !== "undefined") {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    if (activeGhost) {
      activeGhosts.delete(activeGhost);
      activeGhost = null;
    }
    clip.remove();
    if (hoverLockMode === "shifting" && activeGlides.size === 0 && activeGhosts.size === 0) {
      releaseTriageHoverLock();
    }
  };

  if (!isReduced) {
    for (const existing of activeGhosts) {
      if (existing.list === list) {
        existing.omega = Math.max(existing.omega, omega);
      }
    }
    activeGhost = {
      id,
      list,
      clip,
      ghost,
      leftOffsetFromList: rect.left - bounds.left,
      topOffsetFromList: rect.top - bounds.top,
      initialScrollTop: list.scrollTop,
      width: rect.width,
      initialHeight: rect.height,
      remainingHeight: rect.height,
      velocity: 0,
      omega,
      cleanup,
    };
    layoutGhostClip(activeGhost, bounds);
    activeGhosts.add(activeGhost);
    ensureGlideLoop();
  }

  ghost.addEventListener("animationend", cleanup, { once: true });
  ghost.addEventListener("animationcancel", cleanup, { once: true });
  fallbackTimer = window.setTimeout(cleanup, exitDurationMs + 140);
}

export function animateUndo(id: string): void {
  if (typeof document === "undefined") return;
  resetTriageBurst();

  const clip = Array.from(document.querySelectorAll<HTMLElement>(".triage-ghost-clip"))
    .find((el) => el.dataset.archiveId === id);
  const ghost = clip?.firstElementChild;
  const style = ghost && typeof getComputedStyle === "function" ? getComputedStyle(ghost) : null;
  const transform = style?.transform;
  const opacity = style?.opacity;
  for (const active of Array.from(activeGhosts)) {
    if (active.id === id) active.cleanup();
  }
  clip?.remove();

  const isReduced = reducedMotion();

  if (pendingUndoFrame !== null && typeof window !== "undefined") {
    window.cancelAnimationFrame(pendingUndoFrame);
    pendingUndoFrame = null;
  }

  pendingUndoFrame = window.requestAnimationFrame(() => {
    pendingUndoFrame = null;
    const row = rowFor(id);
    if (!row) return;

    finishGlideForElement(row);
    const prevTimer = returnCleanupTimers.get(row);
    if (prevTimer !== undefined) {
      window.clearTimeout(prevTimer);
      returnCleanupTimers.delete(row);
    }

    row.classList.remove("triage-return", "triage-return-reduced", "triage-shift");
    if (!isReduced && transform && opacity) {
      row.style.setProperty("--return-transform", transform);
      row.style.setProperty("--return-opacity", opacity);
    } else {
      row.style.removeProperty("--return-transform");
      row.style.removeProperty("--return-opacity");
    }

    const returnClass = isReduced ? "triage-return-reduced" : "triage-return";
    const expectedAnimName = isReduced ? "triage-return-reduced" : "triage-return";
    const durationMs = isReduced ? RETURN_DURATION_REDUCED_MS : RETURN_DURATION_MS;

    row.classList.add(returnClass);

    let done = false;
    const cleanup = (event?: AnimationEvent) => {
      if (done) return;
      if (event && event.animationName !== expectedAnimName) return;
      done = true;
      const activeTimer = returnCleanupTimers.get(row);
      if (activeTimer !== undefined) {
        window.clearTimeout(activeTimer);
        returnCleanupTimers.delete(row);
      }
      row.classList.remove(returnClass);
      row.style.removeProperty("--return-transform");
      row.style.removeProperty("--return-opacity");
      row.removeEventListener("animationend", cleanup);
      row.removeEventListener("animationcancel", cleanup);
    };
    row.addEventListener("animationend", cleanup);
    row.addEventListener("animationcancel", cleanup);
    const timer = window.setTimeout(() => cleanup(), durationMs + 100);
    returnCleanupTimers.set(row, timer);
  });
}
