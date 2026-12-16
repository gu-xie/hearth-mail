/**
 * Accent-bar water-glide selection motion engine & single-rAF DOM controller.
 *
 * Drives the single shared `.thread-selection-marker` accent bar along Y using
 * two coupled critically damped springs (zeta = 1.0, exact closed-form
 * analytical integration):
 * - Leading edge advances faster (SELECTION_BAR_LEADING_OMEGA)
 * - Trailing edge follows slightly behind (SELECTION_BAR_TRAILING_OMEGA)
 *
 * Elongation toward the destination is smoothly capped at <= 1.5x the target
 * row height via leading-edge-anchored `tanh` saturation, settling back to
 * `scaleY(1)` within ~160-200 ms with zero overshoot.
 *
 * Per-frame DOM writes touch strictly `transform: translateY(...) scaleY(...)`
 * (`visibility` toggles only when selection appears or clears). Deliberately
 * ignores `prefers-reduced-motion`; under `forced-colors: active` keeps the
 * bar visible and snaps cleanly with no animation.
 */

/** Critically damped ratio (zeta = 1.0): zero overshoot from rest. */
export const SELECTION_BAR_SPRING_ZETA = 1.0;

/** Leading-edge natural angular frequency (rad/s); stiffness k = omega^2, damping c = 2 * omega (mass = 1). */
export const SELECTION_BAR_LEADING_OMEGA = 82;

/** Trailing-edge natural angular frequency (rad/s); settles 1-5 row moves within ~160-200 ms. */
export const SELECTION_BAR_TRAILING_OMEGA = 47;

/** Maximum rendered height multiple during travel (smoothly approached via tanh saturation). */
export const SELECTION_BAR_MAX_STRETCH_RATIO = 1.5;

/** Sub-pixel settle threshold for edge positions (px). */
export const SELECTION_BAR_SETTLE_EPSILON_PX = 0.4;

/** Sub-pixel settle threshold for edge velocities (px/s; ~0.4 px per 60 Hz frame). */
export const SELECTION_BAR_SETTLE_VELOCITY_EPSILON = 25;

/** Maximum frame timestep (seconds) to guard against background-tab timer jumps. */
export const SELECTION_BAR_MAX_DT_SECONDS = 1 / 20;

export interface CriticallyDampedSpringParams {
  readonly zeta: 1;
  readonly omega: number;
  readonly mass: 1;
  readonly stiffness: number;
  readonly damping: number;
}

export const SELECTION_BAR_SPRING_CONFIG = {
  zeta: SELECTION_BAR_SPRING_ZETA,
  leading: {
    zeta: 1 as const,
    omega: SELECTION_BAR_LEADING_OMEGA,
    mass: 1 as const,
    stiffness: SELECTION_BAR_LEADING_OMEGA * SELECTION_BAR_LEADING_OMEGA,
    damping: 2 * SELECTION_BAR_LEADING_OMEGA,
  } satisfies CriticallyDampedSpringParams,
  trailing: {
    zeta: 1 as const,
    omega: SELECTION_BAR_TRAILING_OMEGA,
    mass: 1 as const,
    stiffness: SELECTION_BAR_TRAILING_OMEGA * SELECTION_BAR_TRAILING_OMEGA,
    damping: 2 * SELECTION_BAR_TRAILING_OMEGA,
  } satisfies CriticallyDampedSpringParams,
  maxStretchRatio: SELECTION_BAR_MAX_STRETCH_RATIO,
  settleEpsilonPx: SELECTION_BAR_SETTLE_EPSILON_PX,
  settleVelocityEpsilon: SELECTION_BAR_SETTLE_VELOCITY_EPSILON,
  maxDeltaTimeSeconds: SELECTION_BAR_MAX_DT_SECONDS,
} as const;

// ---------------------------------------------------------------------------
// Auto-repeat keyboard navigation hint (visual only; selection is caller-owned)
// ---------------------------------------------------------------------------

export interface NavigationHint {
  repeat: boolean;
  delta: 1 | -1;
}

let navigationHint: NavigationHint | null = null;

export function noteNavigation(delta: 1 | -1, repeat: boolean): void {
  const hint: NavigationHint = { delta, repeat };
  navigationHint = hint;
  // A boundary keypress may not change selection. Do not let it affect a
  // later, unrelated selection.
  setTimeout(() => {
    if (navigationHint === hint) navigationHint = null;
  }, 0);
}

export function takeNavigationHint(): NavigationHint | null {
  const hint = navigationHint;
  navigationHint = null;
  return hint;
}

// ---------------------------------------------------------------------------
// Physics types & pure state engine
// ---------------------------------------------------------------------------

export type SelectionBarDirection = -1 | 0 | 1;

export interface Spring1DState {
  value: number;
  velocity: number;
}

export interface SelectionBarTarget {
  /** Top offset of the target row inside the scrolled list content container (px). */
  top: number;
  /** Height of the target row (px). */
  height: number;
}

export interface SelectionBarViewportBounds {
  top: number;
  bottom: number;
}

export interface SelectionBarFrame {
  /** Rendered top edge of the accent bar (px). */
  top: number;
  /** Rendered bottom edge of the accent bar (px). */
  bottom: number;
  /** Rendered height of the accent bar (`bottom - top`, capped <= 1.5x target height, px). */
  height: number;
  /** Scale factor relative to the element's static CSS base height (`1` at rest). */
  scaleY: number;
  /** Whether a valid row is selected (`true` -> `visibility: visible`, `false` -> `hidden`). */
  visible: boolean;
  /** Active travel direction: `1` downward, `-1` upward, `0` at rest. */
  direction: SelectionBarDirection;
  /** `true` while the spring is actively gliding. */
  animating: boolean;
  /** `true` when both edges have settled exactly on target. */
  settled: boolean;
}

export interface SelectionBarState {
  hasPosition: boolean;
  visible: boolean;
  top: number;
  topVelocity: number;
  bottom: number;
  bottomVelocity: number;
  targetTop: number;
  targetBottom: number;
  direction: SelectionBarDirection;
  animating: boolean;
  settled: boolean;
}

export interface SelectionBarSetTargetOptions {
  /** Snap immediately to target with `scaleY(1)` (e.g. initial mount, view/density change, key auto-repeat). */
  snap?: boolean;
  /** Optional current scroll viewport top in content coordinates (px). */
  viewportTop?: number;
  /** Optional current scroll viewport bottom in content coordinates (px). */
  viewportBottom?: number;
}

export interface SelectionBarControllerOptions {
  /** Optional custom clock (ms), defaults to `performance.now()`. */
  now?: () => number;
  /** Optional custom rAF scheduler, defaults to `window.requestAnimationFrame`. */
  requestFrame?: (cb: FrameRequestCallback) => number;
  /** Optional custom rAF canceller, defaults to `window.cancelAnimationFrame`. */
  cancelFrame?: (id: number) => void;
  /** Optional forced-colors override; defaults to querying `(forced-colors: active)`. */
  isForcedColors?: () => boolean;
}

export interface SelectionBarController {
  attach(marker: HTMLElement | null, baseHeight?: number): void;
  detach(): void;
  setTarget(target: SelectionBarTarget | null, options?: SelectionBarSetTargetOptions): void;
  updateViewport(viewportTop: number, viewportBottom: number): void;
  updateBaseHeight(baseHeight: number): void;
  getFrame(): SelectionBarFrame;
  isAnimating(): boolean;
  destroy(): void;
}

const MAX_STRETCH_EXTRA_RATIO = SELECTION_BAR_MAX_STRETCH_RATIO - 1;
const MAX_ATANH_RATIO = 0.99999;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function roundStyleNumber(value: number, decimals = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Caps incoming velocity ONLY when an edge is already rushing toward its new
 * target faster than the critically damped no-overshoot braking bound
 * (`omega * |pos - target|`). Preserves exact velocity continuity on all
 * same-direction extensions and reversals while strictly preventing overshoot
 * on mid-flight shortening retargets.
 */
function clampVelocityForZeroOvershoot(
  position: number,
  velocity: number,
  target: number,
  omega: number,
): number {
  const displacement = position - target;
  if (displacement < 0) {
    const maxToward = -omega * displacement;
    return velocity > maxToward ? maxToward : velocity;
  }
  if (displacement > 0) {
    const minToward = -omega * displacement;
    return velocity < minToward ? minToward : velocity;
  }
  return 0;
}

function isRectNearViewport(
  top: number,
  bottom: number,
  viewport: SelectionBarViewportBounds | null,
  marginPx: number,
): boolean {
  if (!viewport || viewport.bottom <= viewport.top) return true;
  return bottom >= viewport.top - marginPx && top <= viewport.bottom + marginPx;
}

/**
 * Advances a 1D critically damped spring (zeta = 1.0, mass = 1,
 * stiffness = omega^2, damping = 2 * omega) toward `target` over `dtSeconds`
 * using the exact closed-form analytical solution.
 */
export function stepCriticallyDampedSpring(
  value: number,
  velocity: number,
  target: number,
  omega: number,
  dtSeconds: number,
): Spring1DState {
  if (dtSeconds <= 0 || omega <= 0) {
    return { value, velocity };
  }
  const displacement = value - target;
  const decay = Math.exp(-omega * dtSeconds);
  const coeff = velocity + omega * displacement;
  const nextDisplacement = decay * (displacement + coeff * dtSeconds);
  const nextVelocity = decay * (velocity - omega * coeff * dtSeconds);
  return {
    value: target + nextDisplacement,
    velocity: nextVelocity,
  };
}

/**
 * Returns `true` when CSS Forced Colors / Windows High Contrast Mode is active.
 * Never checks `prefers-reduced-motion` (accent bar animation always runs).
 */
export function isForcedColorsActive(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(forced-colors: active)").matches);
}

/** Creates an idle initial physics state before any row is selected. */
export function createSelectionBarState(): SelectionBarState {
  return {
    hasPosition: false,
    visible: false,
    top: 0,
    topVelocity: 0,
    bottom: 0,
    bottomVelocity: 0,
    targetTop: 0,
    targetBottom: 0,
    direction: 0,
    animating: false,
    settled: true,
  };
}

/**
 * Computes the rendered visual frame from the internal two-edge spring state,
 * applying smooth leading-edge-anchored `tanh` stretch saturation capped at
 * `<= 1.5x` target row height.
 */
export function computeSelectionBarFrame(
  state: Readonly<SelectionBarState>,
  baseHeight?: number,
): SelectionBarFrame {
  const targetHeight = Math.max(0, state.targetBottom - state.targetTop);
  const effectiveBase =
    baseHeight !== undefined && baseHeight > 0
      ? baseHeight
      : targetHeight > 0
        ? targetHeight
        : 1;

  if (!state.visible || !state.hasPosition) {
    return {
      top: state.targetTop,
      bottom: state.targetBottom,
      height: targetHeight,
      scaleY: targetHeight > 0 ? targetHeight / effectiveBase : 1,
      visible: false,
      direction: 0,
      animating: false,
      settled: true,
    };
  }

  if (!state.animating || state.direction === 0) {
    const height = Math.max(0, state.bottom - state.top);
    return {
      top: state.top,
      bottom: state.bottom,
      height,
      scaleY: height / effectiveBase,
      visible: true,
      direction: 0,
      animating: false,
      settled: state.settled,
    };
  }

  const rawHeight = Math.max(0, state.bottom - state.top);
  const maxExtra = targetHeight * MAX_STRETCH_EXTRA_RATIO;
  const rawExtra = Math.max(0, rawHeight - targetHeight);
  const cappedExtra =
    rawExtra > 0 && maxExtra > 0
      ? Math.min(maxExtra, maxExtra * Math.tanh(rawExtra / maxExtra))
      : 0;
  const maxHeight = Math.max(
    targetHeight * SELECTION_BAR_MAX_STRETCH_RATIO,
    effectiveBase * SELECTION_BAR_MAX_STRETCH_RATIO,
  );
  const cappedHeight =
    rawHeight < targetHeight
      ? rawHeight
      : Math.min(targetHeight + cappedExtra, maxHeight);
  const renderedHeight =
    targetHeight <= effectiveBase
      ? Math.min(cappedHeight, effectiveBase * SELECTION_BAR_MAX_STRETCH_RATIO)
      : cappedHeight;

  let renderedTop: number;
  let renderedBottom: number;
  if (state.direction > 0) {
    // Moving down: anchor at leading bottom edge so bar stretches toward destination.
    renderedBottom = state.bottom;
    renderedTop = renderedBottom - renderedHeight;
  } else {
    // Moving up: anchor at leading top edge so bar stretches toward destination.
    renderedTop = state.top;
    renderedBottom = renderedTop + renderedHeight;
  }

  return {
    top: renderedTop,
    bottom: renderedBottom,
    height: renderedHeight,
    scaleY: renderedHeight / effectiveBase,
    visible: true,
    direction: state.direction,
    animating: state.animating,
    settled: state.settled,
  };
}

/**
 * Updates the accent-bar physics state for a new selection target (or `null`
 * when selection clears). Supports smooth mid-flight retargeting with velocity
 * continuity, seamless direction reversals, and clean snaps.
 */
export function retargetSelectionBar(
  state: SelectionBarState,
  target: SelectionBarTarget | null,
  options: SelectionBarSetTargetOptions = {},
  viewport: SelectionBarViewportBounds | null = null,
): SelectionBarState {
  const effectiveViewport: SelectionBarViewportBounds | null =
    options.viewportTop !== undefined && options.viewportBottom !== undefined
      ? { top: options.viewportTop, bottom: options.viewportBottom }
      : viewport;

  if (
    !target ||
    target.height <= 0 ||
    !Number.isFinite(target.top) ||
    !Number.isFinite(target.height)
  ) {
    state.hasPosition = false;
    state.visible = false;
    state.topVelocity = 0;
    state.bottomVelocity = 0;
    state.direction = 0;
    state.animating = false;
    state.settled = true;
    return state;
  }

  const nextTop = target.top;
  const nextHeight = target.height;
  const nextBottom = nextTop + nextHeight;

  const shouldSnap = Boolean(options.snap) || !state.hasPosition || !state.visible;
  if (shouldSnap) {
    state.hasPosition = true;
    state.visible = true;
    state.top = nextTop;
    state.bottom = nextBottom;
    state.topVelocity = 0;
    state.bottomVelocity = 0;
    state.targetTop = nextTop;
    state.targetBottom = nextBottom;
    state.direction = 0;
    state.animating = false;
    state.settled = true;
    return state;
  }

  // Only clamp starting origin near the viewport edge when starting from REST
  // far off-screen (> 1 viewport away) into a visible target.
  if (
    !state.animating &&
    effectiveViewport &&
    effectiveViewport.bottom > effectiveViewport.top
  ) {
    const viewportHeight = effectiveViewport.bottom - effectiveViewport.top;
    const targetInViewport = isRectNearViewport(
      nextTop,
      nextBottom,
      effectiveViewport,
      nextHeight,
    );
    const startFarOffscreen = !isRectNearViewport(
      state.top,
      state.bottom,
      effectiveViewport,
      viewportHeight,
    );
    if (targetInViewport && startFarOffscreen) {
      const maxApproachSpan = Math.max(viewportHeight, nextHeight * 6);
      const comingFromAbove = state.bottom < effectiveViewport.top;
      const clampedTop = comingFromAbove
        ? Math.max(effectiveViewport.top - nextHeight, nextTop - maxApproachSpan)
        : Math.min(effectiveViewport.bottom, nextTop + maxApproachSpan);
      state.top = clampedTop;
      state.bottom = clampedTop + nextHeight;
      state.topVelocity = 0;
      state.bottomVelocity = 0;
    }
  }

  // Compute current visual bar rect BEFORE changing direction so any mid-flight
  // direction flip preserves exact visual top/bottom with zero discontinuity.
  const visualBefore = computeSelectionBarFrame(state, nextHeight);
  const currentMid = (visualBefore.top + visualBefore.bottom) * 0.5;
  const nextMid = (nextTop + nextBottom) * 0.5;
  const midDelta = nextMid - currentMid;
  const topDelta = nextTop - visualBefore.top;
  const bottomDelta = nextBottom - visualBefore.bottom;

  let nextDirection: SelectionBarDirection = state.direction;
  if (midDelta > 0.001 || (Math.abs(midDelta) <= 0.001 && topDelta > 0.001)) {
    nextDirection = 1;
  } else if (midDelta < -0.001 || (Math.abs(midDelta) <= 0.001 && topDelta < -0.001)) {
    nextDirection = -1;
  }

  // If flipping direction mid-flight while tanh-saturated, re-sync raw edge
  // separation via inverse tanh so visual top and bottom stay 0.000 px continuous.
  if (
    state.animating &&
    state.direction !== 0 &&
    nextDirection !== 0 &&
    nextDirection !== state.direction
  ) {
    const maxExtra = nextHeight * MAX_STRETCH_EXTRA_RATIO;
    const visualExtra = Math.max(0, visualBefore.height - nextHeight);
    const syncedRawExtra =
      visualExtra > 0 && maxExtra > 0
        ? maxExtra * Math.atanh(clamp(visualExtra / maxExtra, 0, MAX_ATANH_RATIO))
        : 0;
    if (nextDirection > 0) {
      state.bottom = visualBefore.bottom;
      state.top =
        visualBefore.height < nextHeight
          ? visualBefore.top
          : visualBefore.bottom - (nextHeight + syncedRawExtra);
    } else {
      state.top = visualBefore.top;
      state.bottom =
        visualBefore.height < nextHeight
          ? visualBefore.bottom
          : visualBefore.top + nextHeight + syncedRawExtra;
    }
  }

  state.targetTop = nextTop;
  state.targetBottom = nextBottom;
  state.visible = true;

  const alreadyAtTarget =
    Math.abs(state.top - nextTop) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.bottom - nextBottom) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.topVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON &&
    Math.abs(state.bottomVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON;

  if (alreadyAtTarget) {
    state.top = nextTop;
    state.bottom = nextBottom;
    state.topVelocity = 0;
    state.bottomVelocity = 0;
    state.direction = 0;
    state.animating = false;
    state.settled = true;
    return state;
  }

  state.direction = nextDirection === 0 ? (topDelta < 0 || bottomDelta < 0 ? -1 : 1) : nextDirection;
  const movingDown = state.direction >= 0;
  const topOmega = movingDown ? SELECTION_BAR_TRAILING_OMEGA : SELECTION_BAR_LEADING_OMEGA;
  const bottomOmega = movingDown ? SELECTION_BAR_LEADING_OMEGA : SELECTION_BAR_TRAILING_OMEGA;

  state.topVelocity = clampVelocityForZeroOvershoot(
    state.top,
    state.topVelocity,
    state.targetTop,
    topOmega,
  );
  state.bottomVelocity = clampVelocityForZeroOvershoot(
    state.bottom,
    state.bottomVelocity,
    state.targetBottom,
    bottomOmega,
  );

  state.animating = true;
  state.settled = false;
  return state;
}

/**
 * Advances the accent-bar physics state by `dtSeconds` (clamped to
 * `SELECTION_BAR_MAX_DT_SECONDS` when `clampDt` is true, which is the default).
 */
export function stepSelectionBar(
  state: SelectionBarState,
  dtSeconds: number,
  clampDt = true,
  baseHeight?: number,
): SelectionBarFrame {
  if (!state.animating) {
    return computeSelectionBarFrame(state, baseHeight);
  }

  const dt = clampDt
    ? clamp(dtSeconds, 0, SELECTION_BAR_MAX_DT_SECONDS)
    : Math.max(0, dtSeconds);

  if (dt <= 0) {
    return computeSelectionBarFrame(state, baseHeight);
  }

  const movingDown = state.direction >= 0;
  const topOmega = movingDown ? SELECTION_BAR_TRAILING_OMEGA : SELECTION_BAR_LEADING_OMEGA;
  const bottomOmega = movingDown ? SELECTION_BAR_LEADING_OMEGA : SELECTION_BAR_TRAILING_OMEGA;

  const nextTop = stepCriticallyDampedSpring(
    state.top,
    state.topVelocity,
    state.targetTop,
    topOmega,
    dt,
  );
  const nextBottom = stepCriticallyDampedSpring(
    state.bottom,
    state.bottomVelocity,
    state.targetBottom,
    bottomOmega,
    dt,
  );

  state.top = nextTop.value;
  state.topVelocity = nextTop.velocity;
  state.bottom = nextBottom.value;
  state.bottomVelocity = nextBottom.velocity;

  const topSettled =
    Math.abs(state.top - state.targetTop) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.topVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON;
  const bottomSettled =
    Math.abs(state.bottom - state.targetBottom) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.bottomVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON;

  if (topSettled) {
    state.top = state.targetTop;
    state.topVelocity = 0;
  }
  if (bottomSettled) {
    state.bottom = state.targetBottom;
    state.bottomVelocity = 0;
  }

  if (topSettled && bottomSettled) {
    state.direction = 0;
    state.animating = false;
    state.settled = true;
  } else {
    state.animating = true;
    state.settled = false;
  }

  return computeSelectionBarFrame(state, baseHeight);
}

/**
 * Formats the GPU-composited `transform` string strictly as
 * `translateY(${y}px) scaleY(${scaleY})` for `.thread-selection-marker`
 * (`transform-origin: 0 0` and static CSS height = `baseHeight`).
 */
export function formatSelectionBarTransform(
  frame: Pick<SelectionBarFrame, "top" | "height">,
  baseHeight: number,
): string {
  const safeBase = baseHeight > 0 ? baseHeight : Math.max(1, frame.height);
  const scaleY = Math.max(0, frame.height) / safeBase;
  return `translateY(${roundStyleNumber(frame.top, 3)}px) scaleY(${roundStyleNumber(scaleY, 5)})`;
}

/**
 * Creates a single-rAF controller that drives `.thread-selection-marker`
 * exclusively via `transform: translateY(...) scaleY(...)` per frame, toggling
 * `visibility` only when selection appears or clears.
 */
export function createSelectionBarController(
  options: SelectionBarControllerOptions = {},
): SelectionBarController {
  const nowFn =
    options.now ??
    (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const requestFrameFn =
    options.requestFrame ??
    ((cb: FrameRequestCallback) =>
      typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
        ? window.requestAnimationFrame(cb)
        : (setTimeout(() => cb(nowFn()), 16) as unknown as number));
  const cancelFrameFn =
    options.cancelFrame ??
    ((id: number) => {
      if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(id);
      } else {
        clearTimeout(id);
      }
    });
  const forcedColorsFn = options.isForcedColors ?? isForcedColorsActive;

  const state = createSelectionBarState();
  let markerEl: HTMLElement | null = null;
  let baseHeight = 0;
  let viewport: SelectionBarViewportBounds | null = null;
  let latestTarget: SelectionBarTarget | null = null;
  let rafId: number | null = null;
  let lastFrameTimeMs: number | null = null;
  let inTick = false;
  let lastAppliedVisibilityElement: HTMLElement | null = null;
  let lastAppliedVisibility: "visible" | "hidden" | null = null;
  let destroyed = false;

  const resolveBaseHeight = () => {
    if (baseHeight > 0) return baseHeight;
    const targetHeight = state.targetBottom - state.targetTop;
    return targetHeight > 0 ? targetHeight : 1;
  };

  const stopLoop = () => {
    if (rafId !== null) {
      cancelFrameFn(rafId);
      rafId = null;
    }
    lastFrameTimeMs = null;
  };

  const syncVisibility = (visible: boolean) => {
    if (!markerEl) return;
    const nextVis: "visible" | "hidden" = visible ? "visible" : "hidden";
    if (markerEl === lastAppliedVisibilityElement && lastAppliedVisibility === nextVis) {
      return;
    }
    markerEl.style.visibility = nextVis;
    lastAppliedVisibilityElement = markerEl;
    lastAppliedVisibility = nextVis;
  };

  const applyTransformOnly = (frame: SelectionBarFrame) => {
    if (!markerEl) return;
    markerEl.style.transform = formatSelectionBarTransform(frame, resolveBaseHeight());
  };

  const applyFrameToDom = (frame: SelectionBarFrame) => {
    if (!markerEl) return;
    syncVisibility(frame.visible);
    if (frame.visible) {
      applyTransformOnly(frame);
    }
  };

  const tick = (timestampMs: number) => {
    rafId = null;
    if (destroyed) return;

    const isReentrant = inTick;
    inTick = true;
    try {
      if (forcedColorsFn()) {
        if (latestTarget) {
          retargetSelectionBar(state, latestTarget, { snap: true }, viewport);
        } else {
          retargetSelectionBar(state, null, { snap: true }, viewport);
        }
        applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
        return;
      }

      let dtSeconds: number;
      if (lastFrameTimeMs === null) {
        dtSeconds = 1 / 60;
        lastFrameTimeMs = timestampMs;
      } else if (timestampMs <= lastFrameTimeMs) {
        // Real async WKWebView vsync arriving <= performance.now() stamp: skip
        // step to avoid lurching. Synchronous constant-timestamp rAF stubs
        // (re-entering tick directly) advance by 1/60 so they converge cleanly.
        dtSeconds = isReentrant ? 1 / 60 : 0;
      } else {
        dtSeconds = (timestampMs - lastFrameTimeMs) / 1000;
        lastFrameTimeMs = timestampMs;
      }

      const frame =
        dtSeconds > 0
          ? stepSelectionBar(state, dtSeconds, true, resolveBaseHeight())
          : computeSelectionBarFrame(state, resolveBaseHeight());
      applyTransformOnly(frame);

      if (state.animating && markerEl) {
        rafId = requestFrameFn(tick);
      } else {
        lastFrameTimeMs = null;
      }
    } finally {
      inTick = isReentrant;
    }
  };

  const ensureLoopRunning = () => {
    if (destroyed || !state.animating || !markerEl) return;
    if (forcedColorsFn()) {
      stopLoop();
      return;
    }
    if (rafId === null) {
      rafId = requestFrameFn(tick);
    }
  };

  // Listen for runtime Windows High Contrast / forced-colors toggles.
  let forcedColorsMql: MediaQueryList | null = null;
  const onForcedColorsChange = () => {
    if (destroyed) return;
    if (forcedColorsFn()) {
      stopLoop();
      retargetSelectionBar(state, latestTarget, { snap: true }, viewport);
      applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
    } else if (latestTarget) {
      retargetSelectionBar(state, latestTarget, { snap: true }, viewport);
      applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
    }
  };

  if (
    !options.isForcedColors &&
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    forcedColorsMql = window.matchMedia("(forced-colors: active)");
    if (typeof forcedColorsMql.addEventListener === "function") {
      forcedColorsMql.addEventListener("change", onForcedColorsChange);
    }
  }

  return {
    attach(nextMarker: HTMLElement | null, nextBaseHeight?: number) {
      if (destroyed) return;
      markerEl = nextMarker;
      if (nextBaseHeight !== undefined && nextBaseHeight > 0) {
        baseHeight = nextBaseHeight;
      }
      lastAppliedVisibilityElement = null;
      lastAppliedVisibility = null;

      if (forcedColorsFn()) {
        stopLoop();
        retargetSelectionBar(state, latestTarget, { snap: true }, viewport);
      }

      applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
      if (state.animating && !forcedColorsFn()) {
        ensureLoopRunning();
      } else {
        stopLoop();
      }
    },

    detach() {
      stopLoop();
      markerEl = null;
      lastAppliedVisibilityElement = null;
      lastAppliedVisibility = null;
    },

    setTarget(target: SelectionBarTarget | null, setOptions: SelectionBarSetTargetOptions = {}) {
      if (destroyed) return;
      if (setOptions.viewportTop !== undefined && setOptions.viewportBottom !== undefined) {
        viewport = { top: setOptions.viewportTop, bottom: setOptions.viewportBottom };
      }
      latestTarget = target ? { ...target } : null;

      if (forcedColorsFn()) {
        stopLoop();
        retargetSelectionBar(state, target, { ...setOptions, snap: true }, viewport);
        applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
        return;
      }

      // If mid-flight in the same clock domain, advance up to `now` before
      // retargeting so rapid taps start from the exact sub-frame position & velocity.
      if (state.animating && lastFrameTimeMs !== null) {
        const now = nowFn();
        const deltaMs = now - lastFrameTimeMs;
        if (deltaMs > 0 && deltaMs < 100) {
          stepSelectionBar(state, deltaMs / 1000, true, resolveBaseHeight());
          lastFrameTimeMs = now;
        }
      }

      retargetSelectionBar(state, target, setOptions, viewport);
      applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));

      if (state.animating) {
        ensureLoopRunning();
      } else {
        stopLoop();
      }
    },

    updateViewport(viewportTop: number, viewportBottom: number) {
      if (destroyed) return;
      viewport = { top: viewportTop, bottom: viewportBottom };
    },

    updateBaseHeight(nextBaseHeight: number) {
      if (destroyed) return;
      if (nextBaseHeight > 0) {
        baseHeight = nextBaseHeight;
      }
      if (markerEl) {
        applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
      }
    },

    getFrame(): SelectionBarFrame {
      return computeSelectionBarFrame(state, resolveBaseHeight());
    },

    isAnimating(): boolean {
      return !destroyed && !forcedColorsFn() && state.animating;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      markerEl = null;
      lastAppliedVisibilityElement = null;
      lastAppliedVisibility = null;
      if (forcedColorsMql && typeof forcedColorsMql.removeEventListener === "function") {
        forcedColorsMql.removeEventListener("change", onForcedColorsChange);
      }
      forcedColorsMql = null;
    },
  };
}
