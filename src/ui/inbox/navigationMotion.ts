/**
 * Accent-bar water-glide & underdamped bounce selection motion engine + single-rAF DOM controller.
 *
 * Drives the single shared `.thread-selection-marker` accent bar along Y using:
 * - An exact closed-form underdamped position spring (`zeta = 0.65`, `omega = 41 rad/s`,
 *   `stiffness = 1681`, `damping = 53.3`, `mass = 1`), giving a crisp 4-6 px overshoot
 *   strictly capped `<= 6.0 px` via analytical crossing-velocity bounding, followed by a
 *   single smooth rebound (`<= 2.0 px`) and clean settle in `220-260 ms` at both 60 Hz
 *   and 120 Hz.
 * - A leading-edge-anchored velocity-coupled water stretch (critically damped follower,
 *   `omega = 175 rad/s`) smoothly capped `<= 1.5x` row height via `tanh` saturation during
 *   travel, contracting cleanly back to `~1.0x` by peak overshoot so the bounce reads as
 *   a full-size bar landing cleanly.
 *
 * Per-frame DOM writes touch strictly `transform: translateY(...) scaleY(...)`
 * (`visibility` toggles only when selection appears or clears). Deliberately ignores
 * `prefers-reduced-motion`; under `forced-colors: active` keeps the bar visible and snaps
 * cleanly with no animation.
 */

/** Underdamped damping ratio (`zeta` in `[0.65, 0.70]`): crisp 4-6 px bounce with a single <= 2 px rebound. */
export const SELECTION_BAR_SPRING_ZETA = 0.65;

/** Natural angular frequency (rad/s); stiffness k = omega^2 (1681), damping c = 2 * zeta * omega (53.3), mass = 1. */
export const SELECTION_BAR_SPRING_OMEGA = 41;

/** Critically damped angular frequency (rad/s) for the velocity-coupled water-stretch follower. */
export const SELECTION_BAR_STRETCH_OMEGA = 175;

/** Critically damped angular frequency (rad/s) for variable row-height morphing. */
export const SELECTION_BAR_HEIGHT_OMEGA = 65;

/** Maximum rendered height multiple during travel (smoothly approached via tanh saturation). */
export const SELECTION_BAR_MAX_STRETCH_RATIO = 1.5;

/** Strict analytical overshoot cap (px) on jumps of any length and mid-flight retargets (always <= 6.0 px). */
export const SELECTION_BAR_MAX_OVERSHOOT_PX = 5.75;

/** Sub-pixel settle threshold for position (px), allowing the single rebound to complete cleanly. */
export const SELECTION_BAR_SETTLE_EPSILON_PX = 0.22;

/** Sub-pixel settle threshold for velocity (px/s). */
export const SELECTION_BAR_SETTLE_VELOCITY_EPSILON = 10;

/** Maximum frame timestep (seconds) to guard against background-tab timer jumps. */
export const SELECTION_BAR_MAX_DT_SECONDS = 1 / 20;

const DAMPED_OMEGA =
  SELECTION_BAR_SPRING_OMEGA *
  Math.sqrt(1 - SELECTION_BAR_SPRING_ZETA * SELECTION_BAR_SPRING_ZETA);

/** Dimensionless peak-overshoot gain K(zeta) = exp(-zeta * arccos(zeta) / sqrt(1 - zeta^2)). */
const OVERSHOOT_VELOCITY_GAIN = Math.exp(
  (-SELECTION_BAR_SPRING_ZETA * Math.acos(SELECTION_BAR_SPRING_ZETA)) /
    Math.sqrt(1 - SELECTION_BAR_SPRING_ZETA * SELECTION_BAR_SPRING_ZETA),
);

/** Maximum target-crossing velocity (px/s) whose natural underdamped arc peaks at SELECTION_BAR_MAX_OVERSHOOT_PX. */
const MAX_CROSSING_VELOCITY =
  (SELECTION_BAR_SPRING_OMEGA * SELECTION_BAR_MAX_OVERSHOOT_PX) /
  OVERSHOOT_VELOCITY_GAIN;

const MAX_STRETCH_EXTRA_RATIO = SELECTION_BAR_MAX_STRETCH_RATIO - 1;
const STRETCH_VELOCITY_GAIN_SEC = 0.021;
const STRETCH_TRAVEL_CLAMP_RATIO = 0.85;
const STRETCH_SETTLE_EPSILON_PX = 0.15;

export const SELECTION_BAR_SPRING_CONFIG = {
  zeta: SELECTION_BAR_SPRING_ZETA,
  omega: SELECTION_BAR_SPRING_OMEGA,
  mass: 1 as const,
  stiffness: SELECTION_BAR_SPRING_OMEGA * SELECTION_BAR_SPRING_OMEGA,
  damping: 2 * SELECTION_BAR_SPRING_ZETA * SELECTION_BAR_SPRING_OMEGA,
  dampedOmega: DAMPED_OMEGA,
  stretchOmega: SELECTION_BAR_STRETCH_OMEGA,
  maxStretchRatio: SELECTION_BAR_MAX_STRETCH_RATIO,
  maxOvershootPx: SELECTION_BAR_MAX_OVERSHOOT_PX,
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
  /** `true` while the spring is actively gliding or bouncing. */
  animating: boolean;
  /** `true` when position, stretch, and height have settled cleanly on target. */
  settled: boolean;
}

export interface SelectionBarState {
  hasPosition: boolean;
  visible: boolean;
  /** Unstretched bar top coordinate driven by the underdamped spring (px). */
  pos: number;
  /** Bar vertical velocity (px/s). */
  velocity: number;
  /** Starting unstretched top coordinate for the active move (prevents backward trailing creep). */
  startPos: number;
  /** Target unstretched top coordinate (px). */
  targetTop: number;
  /** Current base row height (px). */
  height: number;
  /** Variable-height morph velocity (px/s). */
  heightVelocity: number;
  /** Target row height (px). */
  targetHeight: number;
  /** Current water-stretch elongation beyond `height` (px, strictly <= 0.5 * targetHeight). */
  stretch: number;
  /** Water-stretch follower velocity (px/s). */
  stretchVelocity: number;
  /** Active travel direction (`1` down, `-1` up, `0` at rest). */
  direction: SelectionBarDirection;
  /** `true` once the bar has crossed `targetTop` along the travel direction. */
  hasCrossedTarget: boolean;
  /** `true` once the bar has entered the overshoot arc past `targetTop`. */
  hasEnteredOvershoot: boolean;
  /** `true` once the bar has crossed back through `targetTop` into the single rebound. */
  hasRebounded: boolean;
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
 * Advances a 1D underdamped spring (`0 < zeta < 1`, mass = 1,
 * stiffness = omega^2, damping = 2 * zeta * omega) toward `target` over `dtSeconds`
 * using the exact closed-form analytical solution.
 */
export function stepUnderdampedSpring(
  value: number,
  velocity: number,
  target: number,
  omega: number,
  zeta: number,
  dtSeconds: number,
): Spring1DState {
  if (dtSeconds <= 0 || omega <= 0) {
    return { value, velocity };
  }
  if (zeta >= 1) {
    return stepCriticallyDampedSpring(value, velocity, target, omega, dtSeconds);
  }
  const displacement = value - target;
  const omegaD = omega * Math.sqrt(1 - zeta * zeta);
  const decay = Math.exp(-zeta * omega * dtSeconds);
  const cos = Math.cos(omegaD * dtSeconds);
  const sin = Math.sin(omegaD * dtSeconds);
  const nextDisplacement =
    decay * (displacement * cos + ((velocity + zeta * omega * displacement) / omegaD) * sin);
  const nextVelocity =
    decay *
    (velocity * cos - ((omega * omega * displacement + zeta * omega * velocity) / omegaD) * sin);
  return {
    value: target + nextDisplacement,
    velocity: nextVelocity,
  };
}

/**
 * Advances a 1D critically damped spring (`zeta = 1.0`, mass = 1,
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
 * Computes the exact displacement at the next turning point (`v(t*) = 0`) of the
 * default underdamped bar spring from `(displacement, velocity)`.
 */
function projectNextPeakDisplacement(displacement: number, velocity: number): number {
  const omega = SELECTION_BAR_SPRING_OMEGA;
  const zeta = SELECTION_BAR_SPRING_ZETA;
  let theta = Math.atan2(
    DAMPED_OMEGA * velocity,
    omega * omega * displacement + zeta * omega * velocity,
  );
  if (theta <= 1e-9) theta += Math.PI;
  const tStar = theta / DAMPED_OMEGA;
  const decay = Math.exp(-zeta * omega * tStar);
  return (
    decay *
    (displacement * Math.cos(theta) +
      ((velocity + zeta * omega * displacement) / DAMPED_OMEGA) * Math.sin(theta))
  );
}

/**
 * When already past target and still moving away (`displacement * velocity > 0`),
 * caps outgoing velocity analytically so the natural underdamped arc peaks at
 * `<= SELECTION_BAR_MAX_OVERSHOOT_PX` without flat wall clipping.
 */
function clampOutgoingOvershootVelocity(displacement: number, velocity: number): number {
  if (displacement === 0 || displacement * velocity <= 0) return velocity;
  if (Math.abs(displacement) >= SELECTION_BAR_MAX_OVERSHOOT_PX) return 0;
  const projected = projectNextPeakDisplacement(displacement, velocity);
  if (Math.abs(projected) <= SELECTION_BAR_MAX_OVERSHOOT_PX) return velocity;

  const sign = velocity > 0 ? 1 : -1;
  let lo = 0;
  let hi = Math.abs(velocity);
  for (let i = 0; i < 16; i++) {
    const mid = (lo + hi) * 0.5;
    if (Math.abs(projectNextPeakDisplacement(displacement, sign * mid)) <= SELECTION_BAR_MAX_OVERSHOOT_PX) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return sign * lo;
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
    pos: 0,
    velocity: 0,
    startPos: 0,
    targetTop: 0,
    height: 0,
    heightVelocity: 0,
    targetHeight: 0,
    stretch: 0,
    stretchVelocity: 0,
    direction: 0,
    hasCrossedTarget: false,
    hasEnteredOvershoot: false,
    hasRebounded: false,
    animating: false,
    settled: true,
  };
}

/**
 * Computes the rendered visual frame from the internal underdamped position +
 * velocity-coupled stretch state. Guarantees `scaleY <= 1.5` during travel
 * whenever `targetHeight <= effectiveBase` and contracts back near `1.0x` by
 * peak overshoot.
 */
export function computeSelectionBarFrame(
  state: Readonly<SelectionBarState>,
  baseHeight?: number,
): SelectionBarFrame {
  const targetHeight = Math.max(0, state.targetHeight);
  const currentHeight = Math.max(0, state.height);
  const effectiveBase =
    baseHeight !== undefined && baseHeight > 0
      ? baseHeight
      : targetHeight > 0
        ? targetHeight
        : 1;

  if (!state.visible || !state.hasPosition) {
    return {
      top: state.targetTop,
      bottom: state.targetTop + targetHeight,
      height: targetHeight,
      scaleY: targetHeight > 0 ? targetHeight / effectiveBase : 1,
      visible: false,
      direction: 0,
      animating: false,
      settled: true,
    };
  }

  if (!state.animating || state.direction === 0) {
    return {
      top: state.pos,
      bottom: state.pos + currentHeight,
      height: currentHeight,
      scaleY: currentHeight / effectiveBase,
      visible: true,
      direction: 0,
      animating: false,
      settled: state.settled,
    };
  }

  const maxExtra = targetHeight * MAX_STRETCH_EXTRA_RATIO;
  const safeStretch = clamp(state.stretch, 0, maxExtra);
  const uncappedHeight = currentHeight + safeStretch;
  const maxHeight =
    targetHeight <= effectiveBase
      ? effectiveBase * SELECTION_BAR_MAX_STRETCH_RATIO
      : targetHeight * SELECTION_BAR_MAX_STRETCH_RATIO;
  const renderedHeight = Math.min(uncappedHeight, maxHeight);
  const appliedStretch = Math.max(0, renderedHeight - currentHeight);

  let renderedTop: number;
  let renderedBottom: number;
  if (state.direction > 0) {
    // Moving down: anchor at leading bottom edge so trailing top lags behind.
    renderedBottom = state.pos + currentHeight;
    renderedTop = renderedBottom - renderedHeight;
  } else {
    // Moving up: anchor at leading top edge so trailing bottom lags behind.
    renderedTop = state.pos;
    renderedBottom = state.pos + currentHeight + appliedStretch;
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
 * continuity, seamless direction reversals, non-stacking overshoot caps, and
 * clean snaps.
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
    state.velocity = 0;
    state.heightVelocity = 0;
    state.stretch = 0;
    state.stretchVelocity = 0;
    state.direction = 0;
    state.hasCrossedTarget = false;
    state.hasEnteredOvershoot = false;
    state.hasRebounded = false;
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
    state.pos = nextTop;
    state.velocity = 0;
    state.startPos = nextTop;
    state.targetTop = nextTop;
    state.height = nextHeight;
    state.heightVelocity = 0;
    state.targetHeight = nextHeight;
    state.stretch = 0;
    state.stretchVelocity = 0;
    state.direction = 0;
    state.hasCrossedTarget = false;
    state.hasEnteredOvershoot = false;
    state.hasRebounded = false;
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
      state.pos,
      state.pos + state.height,
      effectiveViewport,
      viewportHeight,
    );
    if (targetInViewport && startFarOffscreen) {
      const maxApproachSpan = Math.max(viewportHeight, nextHeight * 6);
      const comingFromAbove = state.pos + state.height < effectiveViewport.top;
      const clampedTop = comingFromAbove
        ? Math.max(effectiveViewport.top - nextHeight, nextTop - maxApproachSpan)
        : Math.min(effectiveViewport.bottom, nextTop + maxApproachSpan);
      state.pos = clampedTop;
      state.startPos = clampedTop;
      state.velocity = 0;
      state.stretch = 0;
      state.stretchVelocity = 0;
    }
  }

  // Compute current visual bar rect BEFORE changing direction so a mid-flight
  // reversal keeps 0.000 px visual continuity across the leading-edge anchor flip.
  const visualBefore = computeSelectionBarFrame(state, nextHeight);
  const currentMid = (visualBefore.top + visualBefore.bottom) * 0.5;
  const nextMid = (nextTop + nextBottom) * 0.5;
  const midDelta = nextMid - currentMid;
  const posDelta = nextTop - state.pos;

  let nextDirection: SelectionBarDirection = state.direction;
  if (midDelta > 0.001 || (Math.abs(midDelta) <= 0.001 && posDelta > 0.001)) {
    nextDirection = 1;
  } else if (midDelta < -0.001 || (Math.abs(midDelta) <= 0.001 && posDelta < -0.001)) {
    nextDirection = -1;
  }

  if (
    state.animating &&
    state.direction !== 0 &&
    nextDirection !== 0 &&
    nextDirection !== state.direction
  ) {
    state.pos = nextDirection > 0 ? visualBefore.bottom - state.height : visualBefore.top;
  }

  const alreadyAtTarget =
    !state.animating &&
    Math.abs(state.pos - nextTop) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.velocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON &&
    Math.abs(state.height - nextHeight) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.heightVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON &&
    state.stretch <= STRETCH_SETTLE_EPSILON_PX;

  if (alreadyAtTarget) {
    state.pos = nextTop;
    state.velocity = 0;
    state.startPos = nextTop;
    state.targetTop = nextTop;
    state.height = nextHeight;
    state.heightVelocity = 0;
    state.targetHeight = nextHeight;
    state.stretch = 0;
    state.stretchVelocity = 0;
    state.direction = 0;
    state.hasCrossedTarget = false;
    state.hasEnteredOvershoot = false;
    state.hasRebounded = false;
    state.animating = false;
    state.settled = true;
    return state;
  }

  const resolvedDirection: SelectionBarDirection =
    nextDirection === 0 ? (posDelta < 0 ? -1 : 1) : nextDirection;

  // Preserve trailing origin on mid-flight same-direction retargets so stretch
  // never drops prematurely; reset to current pos when starting from rest.
  state.startPos = state.animating
    ? resolvedDirection > 0
      ? visualBefore.top
      : visualBefore.bottom - state.height
    : state.pos;

  state.targetTop = nextTop;
  state.targetHeight = nextHeight;
  state.direction = resolvedDirection;
  state.visible = true;
  state.hasCrossedTarget = false;
  state.hasEnteredOvershoot = false;
  state.hasRebounded = false;

  // Guard against overshoot stacking if already on the far side of the new target.
  const displacement = state.pos - state.targetTop;
  if (displacement * state.velocity > 0) {
    state.velocity = clampOutgoingOvershootVelocity(displacement, state.velocity);
  }

  state.animating = true;
  state.settled = false;
  return state;
}

/**
 * Advances the accent-bar underdamped spring + water-stretch follower by
 * `dtSeconds` (clamped to `SELECTION_BAR_MAX_DT_SECONDS` when `clampDt` is true).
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

  const omega = SELECTION_BAR_SPRING_OMEGA;
  const zeta = SELECTION_BAR_SPRING_ZETA;
  const prevD = state.pos - state.targetTop;

  let next = stepUnderdampedSpring(state.pos, state.velocity, state.targetTop, omega, zeta, dt);
  const nextD = next.value - state.targetTop;

  // Detect first crossing of target along travel direction: split at the exact
  // analytical crossing instant and cap crossing velocity so overshoot is always
  // a natural smooth underdamped arc strictly <= SELECTION_BAR_MAX_OVERSHOOT_PX.
  const crossedDown = state.direction > 0 && prevD < 0 && nextD >= 0;
  const crossedUp = state.direction < 0 && prevD > 0 && nextD <= 0;

  if (!state.hasCrossedTarget && (crossedDown || crossedUp)) {
    let lo = 0;
    let hi = dt;
    for (let i = 0; i < 14; i++) {
      const mid = (lo + hi) * 0.5;
      const midD =
        stepUnderdampedSpring(state.pos, state.velocity, state.targetTop, omega, zeta, mid).value -
        state.targetTop;
      if ((state.direction > 0 && midD < 0) || (state.direction < 0 && midD > 0)) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    const tCross = (lo + hi) * 0.5;
    const atCross = stepUnderdampedSpring(
      state.pos,
      state.velocity,
      state.targetTop,
      omega,
      zeta,
      tCross,
    );
    const cappedCrossV =
      state.direction > 0
        ? Math.min(atCross.velocity, MAX_CROSSING_VELOCITY)
        : Math.max(atCross.velocity, -MAX_CROSSING_VELOCITY);
    next = stepUnderdampedSpring(
      state.targetTop,
      cappedCrossV,
      state.targetTop,
      omega,
      zeta,
      dt - tCross,
    );
    state.hasCrossedTarget = true;
  } else if (state.hasCrossedTarget) {
    const dAfter = next.value - state.targetTop;
    if (dAfter * next.velocity > 0) {
      next.velocity = clampOutgoingOvershootVelocity(dAfter, next.velocity);
    }
  }

  state.pos = next.value;
  state.velocity = next.velocity;

  // Track bounce lifecycle: overshoot -> single rebound -> settle.
  const d = state.pos - state.targetTop;
  const signedOvershoot = state.direction > 0 ? d : -d;
  if (state.hasCrossedTarget && signedOvershoot > 0.5) {
    state.hasEnteredOvershoot = true;
  }
  if (state.hasEnteredOvershoot && signedOvershoot < 0) {
    state.hasRebounded = true;
  }

  // Step variable row-height morph (no-op when uniform).
  if (
    Math.abs(state.height - state.targetHeight) > 0.01 ||
    Math.abs(state.heightVelocity) > 0.1
  ) {
    const nextH = stepCriticallyDampedSpring(
      state.height,
      state.heightVelocity,
      state.targetHeight,
      SELECTION_BAR_HEIGHT_OMEGA,
      dt,
    );
    state.height = Math.max(1, nextH.value);
    state.heightVelocity = nextH.velocity;
    if (
      Math.abs(state.height - state.targetHeight) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
      Math.abs(state.heightVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON
    ) {
      state.height = state.targetHeight;
      state.heightVelocity = 0;
    }
  } else {
    state.height = state.targetHeight;
    state.heightVelocity = 0;
  }

  // Step velocity-coupled water stretch during travel; contract cleanly to 0 once
  // target is crossed so bar is back near 1.0x at peak overshoot.
  const maxExtra = state.targetHeight * MAX_STRETCH_EXTRA_RATIO;
  let stretchTarget = 0;
  if (!state.hasCrossedTarget && maxExtra > 0) {
    const velocityStretch =
      maxExtra * Math.tanh((STRETCH_VELOCITY_GAIN_SEC * Math.abs(state.velocity)) / maxExtra);
    const traveled = Math.abs(state.pos - state.startPos);
    stretchTarget = Math.min(velocityStretch, traveled * STRETCH_TRAVEL_CLAMP_RATIO);
  }
  const nextStretch = stepCriticallyDampedSpring(
    state.stretch,
    state.stretchVelocity,
    stretchTarget,
    SELECTION_BAR_STRETCH_OMEGA,
    dt,
  );
  state.stretch = clamp(nextStretch.value, 0, maxExtra);
  state.stretchVelocity = nextStretch.velocity;

  const positionSettled =
    (state.hasRebounded || Math.abs(d) <= 0.1) &&
    Math.abs(d) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.velocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON;
  const heightSettled =
    Math.abs(state.height - state.targetHeight) <= SELECTION_BAR_SETTLE_EPSILON_PX &&
    Math.abs(state.heightVelocity) <= SELECTION_BAR_SETTLE_VELOCITY_EPSILON;
  const stretchSettled = state.stretch <= STRETCH_SETTLE_EPSILON_PX;

  if (positionSettled && heightSettled && stretchSettled) {
    state.pos = state.targetTop;
    state.velocity = 0;
    state.height = state.targetHeight;
    state.heightVelocity = 0;
    state.stretch = 0;
    state.stretchVelocity = 0;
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
    return state.targetHeight > 0 ? state.targetHeight : 1;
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

      let dtSeconds = 0;
      if (lastFrameTimeMs === null) {
        // Seed rAF clock on the first frame without fabricating a 1/60 step.
        lastFrameTimeMs = timestampMs;
      } else if (timestampMs > lastFrameTimeMs) {
        dtSeconds = clamp(
          (timestampMs - lastFrameTimeMs) / 1000,
          0,
          SELECTION_BAR_MAX_DT_SECONDS,
        );
        lastFrameTimeMs = timestampMs;
      }
      // If timestampMs <= lastFrameTimeMs: dtSeconds stays 0 and lastFrameTimeMs
      // does not move backwards.

      // Guard synchronous constant-timestamp rAF stubs (e.g. `(fn) => { fn(0); return 1; }`):
      // re-entering tick synchronously with dt === 0 would otherwise recurse infinitely.
      if (isReentrant && dtSeconds === 0) {
        if (latestTarget) {
          retargetSelectionBar(state, latestTarget, { snap: true }, viewport);
        }
        applyFrameToDom(computeSelectionBarFrame(state, resolveBaseHeight()));
        lastFrameTimeMs = null;
        return;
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

      // Keep `lastFrameTimeMs` owned strictly by the rAF clock (`tick(timestampMs)`):
      // never advance or seed it from `nowFn()` so a skewed wall clock cannot inject
      // extra steps or produce negative `dt` on the next rAF callback.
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
