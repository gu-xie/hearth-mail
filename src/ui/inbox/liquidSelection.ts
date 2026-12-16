/**
 * Liquid selection highlight physics engine & single-rAF DOM controller.
 *
 * Models the selection highlight as two coupled critically damped springs
 * (zeta = 1.0, exact closed-form analytical integration):
 * - Leading edge advances faster (LIQUID_LEADING_OMEGA)
 * - Trailing edge follows slightly behind (LIQUID_TRAILING_OMEGA)
 *
 * This yields organic liquid elongation proportional to travel distance,
 * zero overshoot from rest, ~160-200 ms total settle time, smooth mid-flight
 * retargeting with velocity continuity, and a direction-aware leading-edge
 * colour flow driven exclusively via GPU-composited `transform` and `opacity`.
 *
 * Deliberately ignores `prefers-reduced-motion` per design spec; disables and
 * hides cleanly under `forced-colors: active` so system Highlight/HighlightText
 * takes over.
 */

/** Critically damped ratio (zeta = 1.0): zero overshoot from rest. */
export const LIQUID_SPRING_ZETA = 1.0;

/** Leading-edge natural angular frequency (rad/s); stiffness k = omega^2, damping c = 2 * omega (mass = 1). */
export const LIQUID_LEADING_OMEGA = 82;

/** Trailing-edge natural angular frequency (rad/s); settles 1-5 row moves within ~160-200 ms with ~29% 1-row stretch. */
export const LIQUID_TRAILING_OMEGA = 47;

/** Opacity spring angular frequency (rad/s) for empty-selection hide transitions. */
export const LIQUID_OPACITY_OMEGA = 58;

/** Fixed CSS reference height (px) for the shared highlight element so scaleY preserves sharp gradients. */
export const LIQUID_BASE_HEIGHT_PX = 100;

/** Sub-pixel settle threshold for edge positions (px). */
export const LIQUID_SETTLE_EPSILON_PX = 0.4;

/** Sub-pixel settle threshold for edge velocities (px/s; ~0.4 px per 60 Hz frame). */
export const LIQUID_SETTLE_VELOCITY_EPSILON = 25;

/** Opacity settle threshold. */
export const LIQUID_OPACITY_EPSILON = 0.005;

/** Maximum frame timestep (seconds) to guard against background-tab timer jumps. */
export const LIQUID_MAX_DT_SECONDS = 1 / 20;

export interface CriticallyDampedSpringParams {
  readonly zeta: 1;
  readonly omega: number;
  readonly mass: 1;
  readonly stiffness: number;
  readonly damping: number;
}

export const LIQUID_SPRING_CONFIG = {
  zeta: LIQUID_SPRING_ZETA,
  leading: {
    zeta: 1 as const,
    omega: LIQUID_LEADING_OMEGA,
    mass: 1 as const,
    stiffness: LIQUID_LEADING_OMEGA * LIQUID_LEADING_OMEGA,
    damping: 2 * LIQUID_LEADING_OMEGA,
  } satisfies CriticallyDampedSpringParams,
  trailing: {
    zeta: 1 as const,
    omega: LIQUID_TRAILING_OMEGA,
    mass: 1 as const,
    stiffness: LIQUID_TRAILING_OMEGA * LIQUID_TRAILING_OMEGA,
    damping: 2 * LIQUID_TRAILING_OMEGA,
  } satisfies CriticallyDampedSpringParams,
  opacity: {
    zeta: 1 as const,
    omega: LIQUID_OPACITY_OMEGA,
    mass: 1 as const,
    stiffness: LIQUID_OPACITY_OMEGA * LIQUID_OPACITY_OMEGA,
    damping: 2 * LIQUID_OPACITY_OMEGA,
  } satisfies CriticallyDampedSpringParams,
  baseHeightPx: LIQUID_BASE_HEIGHT_PX,
  settleEpsilonPx: LIQUID_SETTLE_EPSILON_PX,
  settleVelocityEpsilon: LIQUID_SETTLE_VELOCITY_EPSILON,
  opacityEpsilon: LIQUID_OPACITY_EPSILON,
  maxDeltaTimeSeconds: LIQUID_MAX_DT_SECONDS,
} as const;

export type LiquidDirection = -1 | 0 | 1;

export interface Spring1DState {
  value: number;
  velocity: number;
}

export interface LiquidSelectionTarget {
  /** Top offset of the target row inside the scrolled list content container (px). */
  top: number;
  /** Height of the target row (px). */
  height: number;
  /** Optional account accent color for the leading-edge colour flow. */
  accentColor?: string | null;
  /** Optional metadata flag retained for caller compatibility; valid targets stay opaque (`opacity: 1`) and rely on native scroll clipping. */
  visible?: boolean;
}

export interface LiquidSelectionFrame {
  /** Current visual top edge (px). */
  top: number;
  /** Current visual bottom edge (px). */
  bottom: number;
  /** Current visual height (`bottom - top`, px). */
  height: number;
  /** Overall highlight opacity in [0, 1]. */
  opacity: number;
  /** Active travel direction: `1` downward, `-1` upward, `0` at rest. */
  direction: LiquidDirection;
  /** Leading-edge colour-flow sweep translation percentage along travel axis. */
  flowOffsetPct: number;
  /** Leading-edge colour-flow gradient opacity in [0, 1] (`0` at rest). */
  flowOpacity: number;
  /** `true` while any edge or opacity spring is actively moving. */
  animating: boolean;
  /** `true` when all springs have settled exactly on target. */
  settled: boolean;
}

export interface LiquidLayerStyle {
  readonly transform: string;
  readonly opacity: string;
}

export interface LiquidSelectionStyles {
  readonly highlight: LiquidLayerStyle;
  readonly flow: LiquidLayerStyle;
  readonly marker: LiquidLayerStyle;
}

export interface LiquidViewportBounds {
  top: number;
  bottom: number;
}

export interface LiquidSelectionState {
  hasPosition: boolean;
  hasTarget: boolean;
  targetVisible: boolean;
  top: number;
  topVelocity: number;
  bottom: number;
  bottomVelocity: number;
  targetTop: number;
  targetBottom: number;
  opacity: number;
  opacityVelocity: number;
  targetOpacity: number;
  direction: LiquidDirection;
  travelRefPx: number;
  startLeadEdge: number;
  startTrailEdge: number;
  accentColor: string | null;
  animating: boolean;
  settled: boolean;
}

export interface SetTargetOptions {
  /** Immediately snap geometry and opacity to target without animating. */
  snap?: boolean;
  /** Optional current scroll viewport top in content coordinates (px). */
  viewportTop?: number;
  /** Optional current scroll viewport bottom in content coordinates (px). */
  viewportBottom?: number;
}

export interface LiquidSelectionElements {
  highlight: HTMLElement | null;
  flow: HTMLElement | null;
  marker?: HTMLElement | null;
}

export interface LiquidBaseHeightConfig {
  highlightBaseHeight?: number;
  markerBaseHeight?: number;
}

export interface LiquidSelectionControllerOptions {
  /** Optional custom clock (ms), defaults to `performance.now()`. */
  now?: () => number;
  /** Optional custom rAF scheduler, defaults to `window.requestAnimationFrame`. */
  requestFrame?: (cb: FrameRequestCallback) => number;
  /** Optional custom rAF canceller, defaults to `window.cancelAnimationFrame`. */
  cancelFrame?: (id: number) => void;
  /** Optional forced-colors override; defaults to querying `(forced-colors: active)`. */
  isForcedColors?: () => boolean;
}

export interface LiquidSelectionController {
  attach(elements: LiquidSelectionElements, config?: LiquidBaseHeightConfig): void;
  detach(): void;
  setTarget(target: LiquidSelectionTarget | null, options?: SetTargetOptions): void;
  updateViewport(viewportTop: number, viewportBottom: number): void;
  updateBaseHeights(highlightBaseHeight: number, markerBaseHeight?: number): void;
  getFrame(): LiquidSelectionFrame;
  isAnimating(): boolean;
  destroy(): void;
}

/**
 * Bounded sweep range for the symmetrically oversized (150% height) flow layer:
 * sweeps from -14% at launch to +4% on arrival so the vivid accent leading edge
 * rides inside the highlight boundary without clipping or gaps in either direction.
 */
export const LIQUID_FLOW_SWEEP_START_PCT = -14;
export const LIQUID_FLOW_SWEEP_END_PCT = 4;
const FLOW_SWEEP_SPAN_PCT = LIQUID_FLOW_SWEEP_END_PCT - LIQUID_FLOW_SWEEP_START_PCT;
const OPACITY_VELOCITY_EPSILON = 0.05;
const PEAK_VEL_FACTOR = Math.exp(-1);

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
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

function roundStyleNumber(value: number, decimals = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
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
 * Never checks `prefers-reduced-motion` (selection animation always runs).
 */
export function isForcedColorsActive(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return Boolean(window.matchMedia("(forced-colors: active)").matches);
}

/** Creates an idle initial physics state before any selection is active. */
export function createLiquidSelectionState(): LiquidSelectionState {
  return {
    hasPosition: false,
    hasTarget: false,
    targetVisible: false,
    top: 0,
    topVelocity: 0,
    bottom: 0,
    bottomVelocity: 0,
    targetTop: 0,
    targetBottom: 0,
    opacity: 0,
    opacityVelocity: 0,
    targetOpacity: 0,
    direction: 0,
    travelRefPx: LIQUID_BASE_HEIGHT_PX,
    startLeadEdge: 0,
    startTrailEdge: 0,
    accentColor: null,
    animating: false,
    settled: true,
  };
}

function isRectNearViewport(
  top: number,
  bottom: number,
  viewport: LiquidViewportBounds | null,
  marginPx: number,
): boolean {
  if (!viewport || viewport.bottom <= viewport.top) return true;
  return bottom >= viewport.top - marginPx && top <= viewport.bottom + marginPx;
}

/**
 * Computes the visual frame snapshot from the internal physics state.
 * Pure and allocation-light; does not mutate `state`.
 */
export function computeLiquidSelectionFrame(
  state: Readonly<LiquidSelectionState>,
): LiquidSelectionFrame {
  if (!state.hasPosition && state.opacity <= 0) {
    return {
      top: state.targetTop,
      bottom: state.targetBottom,
      height: Math.max(0, state.targetBottom - state.targetTop),
      opacity: 0,
      direction: 0,
      flowOffsetPct: 0,
      flowOpacity: 0,
      animating: state.animating,
      settled: state.settled,
    };
  }

  const top = state.top;
  const bottom = Math.max(top, state.bottom);
  const height = bottom - top;
  const opacity = clamp(state.opacity, 0, 1);

  if (!state.animating || state.direction === 0 || state.targetOpacity <= 0) {
    return {
      top,
      bottom,
      height,
      opacity,
      direction: 0,
      flowOffsetPct: 0,
      flowOpacity: 0,
      animating: state.animating,
      settled: state.settled,
    };
  }

  const targetHeight = Math.max(1, state.targetBottom - state.targetTop);
  const travelRef = Math.max(state.travelRefPx, targetHeight * 0.5, 1);
  const movingDown = state.direction > 0;

  const leadEdge = movingDown ? bottom : top;
  const trailEdge = movingDown ? top : bottom;
  const leadTarget = movingDown ? state.targetBottom : state.targetTop;
  const trailTarget = movingDown ? state.targetTop : state.targetBottom;
  const leadVelocity = movingDown ? state.bottomVelocity : state.topVelocity;
  const trailVelocity = movingDown ? state.topVelocity : state.bottomVelocity;

  const leadSpan = leadTarget - state.startLeadEdge;
  const trailSpan = trailTarget - state.startTrailEdge;
  const leadProgress =
    Math.abs(leadSpan) > 0.5
      ? clamp((leadEdge - state.startLeadEdge) / leadSpan, 0, 1)
      : 1;
  const trailProgress =
    Math.abs(trailSpan) > 0.5
      ? clamp((trailEdge - state.startTrailEdge) / trailSpan, 0, 1)
      : 1;

  const waveProgress = clamp(0.6 * leadProgress + 0.4 * trailProgress, 0, 1);
  const flowOffsetPct = LIQUID_FLOW_SWEEP_START_PCT + waveProgress * FLOW_SWEEP_SPAN_PCT;

  const peakLeadVel = LIQUID_LEADING_OMEGA * travelRef * PEAK_VEL_FACTOR;
  const peakTrailVel = LIQUID_TRAILING_OMEGA * travelRef * PEAK_VEL_FACTOR;
  const leadSpeedNorm = clamp(Math.abs(leadVelocity) / Math.max(1, peakLeadVel), 0, 1);
  const trailSpeedNorm = clamp(Math.abs(trailVelocity) / Math.max(1, peakTrailVel), 0, 1);
  const stretchPx = Math.max(0, height - targetHeight);
  const stretchNorm = clamp(stretchPx / Math.max(8, targetHeight * 0.16), 0, 1);

  const leadRemaining = Math.abs(leadTarget - leadEdge);
  const trailRemaining = Math.abs(trailTarget - trailEdge);
  const maxRemaining = Math.max(leadRemaining, trailRemaining);
  const geometricActive =
    leadRemaining > LIQUID_SETTLE_EPSILON_PX ||
    trailRemaining > LIQUID_SETTLE_EPSILON_PX ||
    Math.abs(leadVelocity) > LIQUID_SETTLE_VELOCITY_EPSILON ||
    Math.abs(trailVelocity) > LIQUID_SETTLE_VELOCITY_EPSILON;

  const settleRamp = clamp(
    (maxRemaining - LIQUID_SETTLE_EPSILON_PX) / Math.max(4, targetHeight * 0.06),
    0,
    1,
  );
  const remainingEnergy = Math.pow(clamp(maxRemaining / travelRef, 0, 1), 0.25);

  const flowOpacity = geometricActive
    ? clamp(
        Math.max(
          leadSpeedNorm,
          trailSpeedNorm * 0.95,
          stretchNorm * 0.95,
          remainingEnergy * 0.9,
        ) * Math.sqrt(settleRamp),
        0,
        1,
      )
    : 0;

  return {
    top,
    bottom,
    height,
    opacity,
    direction: geometricActive ? state.direction : 0,
    flowOffsetPct: geometricActive ? flowOffsetPct : 0,
    flowOpacity,
    animating: state.animating,
    settled: state.settled,
  };
}

/**
 * Updates the physics state for a new selection target (or `null` when cleared).
 * Supports smooth mid-flight retargeting with velocity continuity, instant snaps,
 * and viewport-clamped origin handling for far off-screen jumps.
 */
export function retargetLiquidSelection(
  state: LiquidSelectionState,
  target: LiquidSelectionTarget | null,
  options: SetTargetOptions = {},
  viewport: LiquidViewportBounds | null = null,
): LiquidSelectionState {
  const effectiveViewport: LiquidViewportBounds | null =
    options.viewportTop !== undefined && options.viewportBottom !== undefined
      ? { top: options.viewportTop, bottom: options.viewportBottom }
      : viewport;

  if (!target || target.height <= 0 || !Number.isFinite(target.top) || !Number.isFinite(target.height)) {
    state.hasTarget = false;
    state.targetVisible = false;
    state.targetOpacity = 0;

    if (options.snap || !state.hasPosition || state.opacity <= LIQUID_OPACITY_EPSILON) {
      state.hasPosition = false;
      state.opacity = 0;
      state.opacityVelocity = 0;
      state.topVelocity = 0;
      state.bottomVelocity = 0;
      state.direction = 0;
      state.animating = false;
      state.settled = true;
    } else {
      state.animating = true;
      state.settled = false;
    }
    return state;
  }

  const nextTop = target.top;
  const nextHeight = target.height;
  const nextBottom = nextTop + nextHeight;

  if (target.accentColor !== undefined) {
    state.accentColor = target.accentColor;
  }

  // Keep opacity strictly at 1 whenever a valid row is selected; native scroll
  // clipping on `.thread-list` handles off-screen clipping at 60 fps with zero
  // fade or pop between rows.
  state.hasTarget = true;
  state.targetVisible = true;

  // Snap only when explicitly requested, on first mount, or when currently hidden.
  const shouldSnap =
    Boolean(options.snap) || !state.hasPosition || state.opacity <= LIQUID_OPACITY_EPSILON;

  if (shouldSnap) {
    state.hasPosition = true;
    state.top = nextTop;
    state.bottom = nextBottom;
    state.topVelocity = 0;
    state.bottomVelocity = 0;
    state.targetTop = nextTop;
    state.targetBottom = nextBottom;
    state.opacity = 1;
    state.opacityVelocity = 0;
    state.targetOpacity = 1;
    state.direction = 0;
    state.travelRefPx = nextHeight;
    state.startLeadEdge = nextBottom;
    state.startTrailEdge = nextTop;
    state.animating = false;
    state.settled = true;
    return state;
  }

  // Ensure no opacity dip persists if returning from a partial clear-selection fade.
  state.opacity = 1;
  state.opacityVelocity = 0;
  state.targetOpacity = 1;

  // Only clamp starting origin near the viewport edge when starting from REST
  // far off-screen (> 1 viewport away) into a visible target. Never teleport
  // or zero velocity mid-flight during rapid held keys or scrolling.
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

  const currentMid = (state.top + state.bottom) * 0.5;
  const nextMid = (nextTop + nextBottom) * 0.5;
  const midDelta = nextMid - currentMid;
  const topDelta = nextTop - state.top;
  const bottomDelta = nextBottom - state.bottom;

  let nextDirection: LiquidDirection = state.direction;
  if (midDelta > 0.001 || (Math.abs(midDelta) <= 0.001 && topDelta > 0.001)) {
    nextDirection = 1;
  } else if (midDelta < -0.001 || (Math.abs(midDelta) <= 0.001 && topDelta < -0.001)) {
    nextDirection = -1;
  }

  state.targetTop = nextTop;
  state.targetBottom = nextBottom;
  state.targetOpacity = 1;

  const alreadyAtTarget =
    Math.abs(topDelta) <= LIQUID_SETTLE_EPSILON_PX &&
    Math.abs(bottomDelta) <= LIQUID_SETTLE_EPSILON_PX &&
    Math.abs(state.topVelocity) <= LIQUID_SETTLE_VELOCITY_EPSILON &&
    Math.abs(state.bottomVelocity) <= LIQUID_SETTLE_VELOCITY_EPSILON &&
    Math.abs(state.opacity - 1) <= LIQUID_OPACITY_EPSILON &&
    Math.abs(state.opacityVelocity) <= OPACITY_VELOCITY_EPSILON;

  if (alreadyAtTarget) {
    state.top = nextTop;
    state.bottom = nextBottom;
    state.topVelocity = 0;
    state.bottomVelocity = 0;
    state.opacity = 1;
    state.opacityVelocity = 0;
    state.direction = 0;
    state.animating = false;
    state.settled = true;
    return state;
  }

  state.direction = nextDirection === 0 ? 1 : nextDirection;
  const movingDown = state.direction >= 0;
  const topOmega = movingDown ? LIQUID_TRAILING_OMEGA : LIQUID_LEADING_OMEGA;
  const bottomOmega = movingDown ? LIQUID_LEADING_OMEGA : LIQUID_TRAILING_OMEGA;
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

  const leadDelta = state.direction > 0 ? Math.abs(bottomDelta) : Math.abs(topDelta);
  const trailDelta = state.direction > 0 ? Math.abs(topDelta) : Math.abs(bottomDelta);
  state.travelRefPx = Math.max(leadDelta, trailDelta, nextHeight * 0.5);
  state.startLeadEdge = state.direction > 0 ? state.bottom : state.top;
  state.startTrailEdge = state.direction > 0 ? state.top : state.bottom;
  state.animating = true;
  state.settled = false;
  return state;
}

/**
 * Advances the liquid selection physics state by `dtSeconds` (clamped to
 * `LIQUID_MAX_DT_SECONDS` when `clampDt` is true, which is the default).
 */
export function stepLiquidSelection(
  state: LiquidSelectionState,
  dtSeconds: number,
  clampDt = true,
): LiquidSelectionFrame {
  if (!state.animating) {
    return computeLiquidSelectionFrame(state);
  }

  const dt = clampDt
    ? clamp(dtSeconds, 0, LIQUID_MAX_DT_SECONDS)
    : Math.max(0, dtSeconds);

  if (dt <= 0) {
    return computeLiquidSelectionFrame(state);
  }

  // Step opacity spring first
  const nextOpacity = stepCriticallyDampedSpring(
    state.opacity,
    state.opacityVelocity,
    state.targetOpacity,
    LIQUID_OPACITY_OMEGA,
    dt,
  );
  state.opacity = clamp(nextOpacity.value, 0, 1);
  state.opacityVelocity = nextOpacity.velocity;

  const opacitySettled =
    Math.abs(state.opacity - state.targetOpacity) <= LIQUID_OPACITY_EPSILON &&
    Math.abs(state.opacityVelocity) <= OPACITY_VELOCITY_EPSILON;

  if (opacitySettled) {
    state.opacity = state.targetOpacity;
    state.opacityVelocity = 0;
  }

  // When fading out (null target or off-screen target), keep geometry stationary
  // while fading, then park or clear once opacity reaches 0.
  if (state.targetOpacity <= 0) {
    if (opacitySettled) {
      if (state.hasTarget) {
        state.top = state.targetTop;
        state.bottom = state.targetBottom;
        state.hasPosition = true;
      } else {
        state.hasPosition = false;
      }
      state.topVelocity = 0;
      state.bottomVelocity = 0;
      state.direction = 0;
      state.animating = false;
      state.settled = true;
    }
    return computeLiquidSelectionFrame(state);
  }

  // Advance leading edge faster than trailing edge along travel direction.
  const movingDown = state.direction >= 0;
  const topOmega = movingDown ? LIQUID_TRAILING_OMEGA : LIQUID_LEADING_OMEGA;
  const bottomOmega = movingDown ? LIQUID_LEADING_OMEGA : LIQUID_TRAILING_OMEGA;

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
    Math.abs(state.top - state.targetTop) <= LIQUID_SETTLE_EPSILON_PX &&
    Math.abs(state.topVelocity) <= LIQUID_SETTLE_VELOCITY_EPSILON;
  const bottomSettled =
    Math.abs(state.bottom - state.targetBottom) <= LIQUID_SETTLE_EPSILON_PX &&
    Math.abs(state.bottomVelocity) <= LIQUID_SETTLE_VELOCITY_EPSILON;

  if (topSettled) {
    state.top = state.targetTop;
    state.topVelocity = 0;
  }
  if (bottomSettled) {
    state.bottom = state.targetBottom;
    state.bottomVelocity = 0;
  }

  if (topSettled && bottomSettled && opacitySettled) {
    state.direction = 0;
    state.animating = false;
    state.settled = true;
  } else {
    state.animating = true;
    state.settled = false;
  }

  return computeLiquidSelectionFrame(state);
}

/**
 * Formats the GPU-composited `transform` string for the shared highlight layer
 * (or left selection marker) from a frame and its fixed CSS base height.
 */
export function formatHighlightTransform(
  frame: Pick<LiquidSelectionFrame, "top" | "height">,
  baseHeight: number = LIQUID_BASE_HEIGHT_PX,
): string {
  const safeBase = baseHeight > 0 ? baseHeight : LIQUID_BASE_HEIGHT_PX;
  const scaleY = Math.max(0, frame.height) / safeBase;
  return `translate3d(0, ${roundStyleNumber(frame.top, 3)}px, 0) scaleY(${roundStyleNumber(scaleY, 5)})`;
}

/**
 * Formats the GPU-composited `transform` string for the leading-edge colour-flow
 * gradient layer (`scaleY(dir) translate3d(0, pct%, 0)`), flipping cleanly for
 * downward (`1`) vs upward (`-1`) motion with `transform-origin: 50% 50%`.
 */
export function formatFlowTransform(
  frame: Pick<LiquidSelectionFrame, "direction" | "flowOffsetPct">,
): string {
  const dir = frame.direction < 0 ? -1 : 1;
  return `scaleY(${dir}) translate3d(0, ${roundStyleNumber(frame.flowOffsetPct, 3)}%, 0)`;
}

/**
 * Computes strictly `transform` and `opacity` inline style objects for every
 * animated layer (no layout or paint properties).
 */
export function computeLiquidSelectionStyles(
  frame: LiquidSelectionFrame,
  config: LiquidBaseHeightConfig & { forcedColors?: boolean } = {},
): LiquidSelectionStyles {
  const highlightBase = config.highlightBaseHeight ?? LIQUID_BASE_HEIGHT_PX;
  const markerBase = config.markerBaseHeight ?? highlightBase;
  const hidden = Boolean(config.forcedColors);
  const opacity = hidden ? "0" : String(roundStyleNumber(clamp(frame.opacity, 0, 1), 4));
  const flowOpacity = hidden
    ? "0"
    : String(roundStyleNumber(clamp(frame.flowOpacity * frame.opacity, 0, 1), 4));

  return {
    highlight: {
      transform: formatHighlightTransform(frame, highlightBase),
      opacity,
    },
    flow: {
      transform: formatFlowTransform(frame),
      opacity: flowOpacity,
    },
    marker: {
      transform: formatHighlightTransform(frame, markerBase),
      opacity,
    },
  };
}

/**
 * Creates a single-rAF controller that drives the shared highlight DOM layer,
 * leading-edge colour-flow layer, and optional left marker with zero React
 * re-renders per frame.
 */
export function createLiquidSelectionController(
  options: LiquidSelectionControllerOptions = {},
): LiquidSelectionController {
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

  const state = createLiquidSelectionState();
  let elements: LiquidSelectionElements = { highlight: null, flow: null, marker: null };
  let highlightBaseHeight = LIQUID_BASE_HEIGHT_PX;
  let markerBaseHeight = LIQUID_BASE_HEIGHT_PX;
  let viewport: LiquidViewportBounds | null = null;
  let latestTarget: LiquidSelectionTarget | null = null;
  let rafId: number | null = null;
  let lastFrameTimeMs: number | null = null;
  let inTick = false;
  let lastAppliedAccentElement: HTMLElement | null = null;
  let lastAppliedAccentValue: string | null | undefined = undefined;
  let destroyed = false;

  const stopLoop = () => {
    if (rafId !== null) {
      cancelFrameFn(rafId);
      rafId = null;
    }
    lastFrameTimeMs = null;
  };

  const syncAccentProperty = () => {
    const el = elements.highlight;
    if (!el) return;
    if (el === lastAppliedAccentElement && state.accentColor === lastAppliedAccentValue) {
      return;
    }
    if (state.accentColor) {
      el.style.setProperty("--liquid-accent", state.accentColor);
    } else {
      el.style.removeProperty("--liquid-accent");
    }
    lastAppliedAccentElement = el;
    lastAppliedAccentValue = state.accentColor;
  };

  const applyFrameToDom = (frame: LiquidSelectionFrame, forcedColors: boolean) => {
    const styles = computeLiquidSelectionStyles(frame, {
      highlightBaseHeight,
      markerBaseHeight,
      forcedColors,
    });
    if (elements.highlight) {
      elements.highlight.style.transform = styles.highlight.transform;
      elements.highlight.style.opacity = styles.highlight.opacity;
    }
    if (elements.flow) {
      elements.flow.style.transform = styles.flow.transform;
      elements.flow.style.opacity = styles.flow.opacity;
    }
    if (elements.marker) {
      elements.marker.style.transform = styles.marker.transform;
      elements.marker.style.opacity = styles.marker.opacity;
    }
  };

  const hasAttachedElements = () =>
    Boolean(elements.highlight || elements.flow || elements.marker);

  const tick = (timestampMs: number) => {
    rafId = null;
    if (destroyed) return;

    const isReentrant = inTick;
    inTick = true;
    try {
      const forcedColors = forcedColorsFn();
      if (forcedColors) {
        if (state.hasTarget) {
          state.top = state.targetTop;
          state.bottom = state.targetBottom;
          state.topVelocity = 0;
          state.bottomVelocity = 0;
          state.direction = 0;
        }
        state.animating = false;
        state.settled = true;
        applyFrameToDom(computeLiquidSelectionFrame(state), true);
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
          ? stepLiquidSelection(state, dtSeconds)
          : computeLiquidSelectionFrame(state);
      applyFrameToDom(frame, false);

      if (state.animating && hasAttachedElements()) {
        rafId = requestFrameFn(tick);
      } else {
        lastFrameTimeMs = null;
      }
    } finally {
      inTick = isReentrant;
    }
  };

  const ensureLoopRunning = () => {
    if (destroyed || !state.animating || !hasAttachedElements()) return;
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
    const forced = forcedColorsFn();
    if (forced) {
      stopLoop();
      state.animating = false;
      state.settled = true;
      applyFrameToDom(computeLiquidSelectionFrame(state), true);
    } else if (latestTarget) {
      retargetLiquidSelection(state, latestTarget, { snap: true }, viewport);
      syncAccentProperty();
      applyFrameToDom(computeLiquidSelectionFrame(state), false);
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
    attach(nextElements: LiquidSelectionElements, config?: LiquidBaseHeightConfig) {
      if (destroyed) return;
      elements = {
        highlight: nextElements.highlight,
        flow: nextElements.flow,
        marker: nextElements.marker ?? null,
      };
      if (config?.highlightBaseHeight && config.highlightBaseHeight > 0) {
        highlightBaseHeight = config.highlightBaseHeight;
      }
      if (config?.markerBaseHeight && config.markerBaseHeight > 0) {
        markerBaseHeight = config.markerBaseHeight;
      }
      lastAppliedAccentElement = null;
      lastAppliedAccentValue = undefined;

      syncAccentProperty();
      const forced = forcedColorsFn();
      applyFrameToDom(computeLiquidSelectionFrame(state), forced);
      if (state.animating && !forced) {
        ensureLoopRunning();
      } else {
        stopLoop();
      }
    },

    detach() {
      stopLoop();
      elements = { highlight: null, flow: null, marker: null };
      lastAppliedAccentElement = null;
      lastAppliedAccentValue = undefined;
    },

    setTarget(target: LiquidSelectionTarget | null, setOptions: SetTargetOptions = {}) {
      if (destroyed) return;
      if (setOptions.viewportTop !== undefined && setOptions.viewportBottom !== undefined) {
        viewport = { top: setOptions.viewportTop, bottom: setOptions.viewportBottom };
      }
      latestTarget = target ? { ...target } : null;

      const forced = forcedColorsFn();
      if (forced) {
        stopLoop();
        retargetLiquidSelection(state, target, { ...setOptions, snap: true }, viewport);
        state.animating = false;
        state.settled = true;
        syncAccentProperty();
        applyFrameToDom(computeLiquidSelectionFrame(state), true);
        return;
      }

      // If mid-flight in the same clock domain, advance up to `now` before
      // retargeting so rapid retargets start from the exact sub-frame visual
      // position & velocity.
      if (state.animating && lastFrameTimeMs !== null) {
        const now = nowFn();
        const deltaMs = now - lastFrameTimeMs;
        if (deltaMs > 0 && deltaMs < 100) {
          stepLiquidSelection(state, deltaMs / 1000);
          lastFrameTimeMs = now;
        }
      }

      retargetLiquidSelection(state, target, setOptions, viewport);
      syncAccentProperty();
      applyFrameToDom(computeLiquidSelectionFrame(state), false);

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

    updateBaseHeights(nextHighlightBaseHeight: number, nextMarkerBaseHeight?: number) {
      if (destroyed) return;
      if (nextHighlightBaseHeight > 0) {
        highlightBaseHeight = nextHighlightBaseHeight;
      }
      if (nextMarkerBaseHeight !== undefined && nextMarkerBaseHeight > 0) {
        markerBaseHeight = nextMarkerBaseHeight;
      }
      if (hasAttachedElements()) {
        applyFrameToDom(computeLiquidSelectionFrame(state), forcedColorsFn());
      }
    },

    getFrame(): LiquidSelectionFrame {
      const frame = computeLiquidSelectionFrame(state);
      if (forcedColorsFn()) {
        return {
          ...frame,
          opacity: 0,
          flowOpacity: 0,
          animating: false,
          settled: true,
        };
      }
      return frame;
    },

    isAnimating(): boolean {
      return !destroyed && !forcedColorsFn() && state.animating;
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopLoop();
      elements = { highlight: null, flow: null, marker: null };
      lastAppliedAccentElement = null;
      lastAppliedAccentValue = undefined;
      if (forcedColorsMql && typeof forcedColorsMql.removeEventListener === "function") {
        forcedColorsMql.removeEventListener("change", onForcedColorsChange);
      }
      forcedColorsMql = null;
    },
  };
}
