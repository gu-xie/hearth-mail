// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LIQUID_BASE_HEIGHT_PX,
  LIQUID_FLOW_SWEEP_END_PCT,
  LIQUID_FLOW_SWEEP_START_PCT,
  LIQUID_LEADING_OMEGA,
  LIQUID_SPRING_CONFIG,
  LIQUID_SPRING_ZETA,
  LIQUID_TRAILING_OMEGA,
  computeLiquidSelectionFrame,
  computeLiquidSelectionStyles,
  createLiquidSelectionController,
  createLiquidSelectionState,
  formatFlowTransform,
  formatHighlightTransform,
  retargetLiquidSelection,
  stepCriticallyDampedSpring,
  stepLiquidSelection,
  type LiquidSelectionFrame,
} from "../liquidSelection";

const ROW_H = 76;
const COMPACT_H = 60;
const FRAME_DT = 1 / 60;

function simulateMove(
  fromTop: number,
  toTop: number,
  height = ROW_H,
  dt = FRAME_DT,
  maxSteps = 120,
): { frames: LiquidSelectionFrame[]; settleMs: number } {
  const state = createLiquidSelectionState();
  retargetLiquidSelection(state, { top: fromTop, height }, { snap: true });
  retargetLiquidSelection(state, { top: toTop, height });

  const frames: LiquidSelectionFrame[] = [computeLiquidSelectionFrame(state)];
  let elapsedMs = 0;

  for (let i = 0; i < maxSteps; i++) {
    elapsedMs += dt * 1000;
    const frame = stepLiquidSelection(state, dt);
    frames.push(frame);
    if (frame.settled) {
      return { frames, settleMs: elapsedMs };
    }
  }
  return { frames, settleMs: elapsedMs };
}

function createFakeRaf() {
  let nextId = 1;
  let nowMs = 0;
  const pending = new Map<number, FrameRequestCallback>();

  const requestFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  });

  const cancelFrame = vi.fn((id: number) => {
    pending.delete(id);
  });

  const stepFrame = (deltaMs = 1000 / 60) => {
    nowMs += deltaMs;
    const batch = Array.from(pending.entries());
    pending.clear();
    for (const [, cb] of batch) {
      cb(nowMs);
    }
  };

  return {
    now: () => nowMs,
    requestFrame,
    cancelFrame,
    pendingCount: () => pending.size,
    stepFrame,
    setNow: (ms: number) => {
      nowMs = ms;
    },
  };
}

function stubMatchMedia(matcher: (query: string) => boolean) {
  const listeners = new Map<string, Set<(event: MediaQueryListEvent) => void>>();

  const impl = vi.fn((query: string): MediaQueryList => {
    const queryListeners = listeners.get(query) ?? new Set();
    listeners.set(query, queryListeners);
    return {
      get matches() {
        return matcher(query);
      },
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          queryListeners.add(cb as (event: MediaQueryListEvent) => void);
        }
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          queryListeners.delete(cb as (event: MediaQueryListEvent) => void);
        }
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    } as unknown as MediaQueryList;
  });

  vi.stubGlobal("matchMedia", impl);

  return {
    triggerChange(query: string) {
      const set = listeners.get(query);
      if (!set) return;
      const event = { matches: matcher(query), media: query } as MediaQueryListEvent;
      for (const cb of set) cb(event);
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("liquidSelection spring configuration & 1D analytical integrator", () => {
  it("exports critically damped (zeta = 1.0) spring constants with leading faster than trailing", () => {
    expect(LIQUID_SPRING_ZETA).toBe(1.0);
    expect(LIQUID_SPRING_CONFIG.zeta).toBe(1.0);
    expect(LIQUID_LEADING_OMEGA).toBeGreaterThan(LIQUID_TRAILING_OMEGA);

    for (const spring of [
      LIQUID_SPRING_CONFIG.leading,
      LIQUID_SPRING_CONFIG.trailing,
      LIQUID_SPRING_CONFIG.opacity,
    ]) {
      expect(spring.zeta).toBe(1);
      expect(spring.mass).toBe(1);
      expect(spring.stiffness).toBeCloseTo(spring.omega * spring.omega, 6);
      expect(spring.damping).toBeCloseTo(2 * Math.sqrt(spring.stiffness * spring.mass), 6);
    }
  });

  it("converges strictly monotonically from rest with zero overshoot across frame rates", () => {
    for (const dt of [1 / 240, 1 / 120, 1 / 60, 1 / 30, 0.25]) {
      let value = 0;
      let velocity = 0;
      const target = 304;
      let prev = value;

      for (let i = 0; i < 120; i++) {
        const next = stepCriticallyDampedSpring(value, velocity, target, LIQUID_TRAILING_OMEGA, dt);
        expect(next.value).toBeGreaterThanOrEqual(prev - 1e-9);
        expect(next.value).toBeLessThanOrEqual(target + 1e-9);
        prev = next.value;
        value = next.value;
        velocity = next.velocity;
      }
      expect(value).toBeCloseTo(target, 2);
    }
  });
});

describe("critically damped settling time & zero overshoot", () => {
  it("settles single-step downward and upward moves within 160-200 ms with zero overshoot", () => {
    const down = simulateMove(0, ROW_H, ROW_H);
    expect(down.settleMs).toBeGreaterThanOrEqual(155);
    expect(down.settleMs).toBeLessThanOrEqual(200);

    for (const frame of down.frames) {
      expect(frame.top).toBeGreaterThanOrEqual(0);
      expect(frame.top).toBeLessThanOrEqual(ROW_H);
      expect(frame.bottom).toBeGreaterThanOrEqual(ROW_H);
      expect(frame.bottom).toBeLessThanOrEqual(ROW_H * 2);
    }
    const lastDown = down.frames[down.frames.length - 1];
    expect(lastDown.top).toBe(ROW_H);
    expect(lastDown.bottom).toBe(ROW_H * 2);
    expect(lastDown.height).toBe(ROW_H);
    expect(lastDown.settled).toBe(true);

    const up = simulateMove(ROW_H * 3, ROW_H * 2, ROW_H);
    expect(up.settleMs).toBeGreaterThanOrEqual(155);
    expect(up.settleMs).toBeLessThanOrEqual(200);

    for (const frame of up.frames) {
      expect(frame.top).toBeLessThanOrEqual(ROW_H * 3);
      expect(frame.top).toBeGreaterThanOrEqual(ROW_H * 2);
      expect(frame.bottom).toBeLessThanOrEqual(ROW_H * 4);
      expect(frame.bottom).toBeGreaterThanOrEqual(ROW_H * 3);
    }
    const lastUp = up.frames[up.frames.length - 1];
    expect(lastUp.top).toBe(ROW_H * 2);
    expect(lastUp.height).toBe(ROW_H);
    expect(lastUp.settled).toBe(true);
  });

  it("settles compact rows and multi-row jumps cleanly within ~160-200 ms with zero overshoot", () => {
    const compact = simulateMove(0, COMPACT_H, COMPACT_H);
    expect(compact.settleMs).toBeGreaterThanOrEqual(150);
    expect(compact.settleMs).toBeLessThanOrEqual(200);

    for (const rows of [2, 3, 5]) {
      const targetTop = rows * ROW_H;
      const jumpDown = simulateMove(0, targetTop, ROW_H);
      expect(jumpDown.settleMs).toBeGreaterThanOrEqual(160);
      expect(jumpDown.settleMs).toBeLessThanOrEqual(200);
      for (const frame of jumpDown.frames) {
        expect(frame.top).toBeLessThanOrEqual(targetTop);
        expect(frame.bottom).toBeLessThanOrEqual(targetTop + ROW_H);
      }

      const jumpUp = simulateMove(targetTop, 0, ROW_H);
      expect(jumpUp.settleMs).toBeGreaterThanOrEqual(160);
      expect(jumpUp.settleMs).toBeLessThanOrEqual(200);
      for (const frame of jumpUp.frames) {
        expect(frame.top).toBeGreaterThanOrEqual(0);
        expect(frame.bottom).toBeGreaterThanOrEqual(ROW_H);
      }
    }
  });
});

describe("liquid stretch kinematics & leading-edge colour flow", () => {
  it("elongates during travel with leading edge ahead of trailing edge and returns to exact row height", () => {
    const down = simulateMove(0, ROW_H * 2, ROW_H);
    const midDown = down.frames[2]; // ~33 ms (near peak stretch)

    // Bottom edge leads downward travel more than top edge has followed
    const bottomProgress = (midDown.bottom - ROW_H) / (ROW_H * 2);
    const topProgress = midDown.top / (ROW_H * 2);
    expect(bottomProgress).toBeGreaterThan(topProgress);
    expect(midDown.height).toBeGreaterThan(ROW_H + 10);
    expect(down.frames[down.frames.length - 1].height).toBe(ROW_H);

    const up = simulateMove(ROW_H * 2, 0, ROW_H);
    const midUp = up.frames[2];
    const upTopProgress = (ROW_H * 2 - midUp.top) / (ROW_H * 2);
    const upBottomProgress = (ROW_H * 3 - midUp.bottom) / (ROW_H * 2);
    expect(upTopProgress).toBeGreaterThan(upBottomProgress);
    expect(midUp.height).toBeGreaterThan(ROW_H + 10);
    expect(up.frames[up.frames.length - 1].height).toBe(ROW_H);
  });

  it("scales peak liquid stretch proportionally with travel distance and delivers >= 20% 1-row stretch", () => {
    const peakStretch = (rows: number, rowHeight = ROW_H) => {
      const { frames } = simulateMove(0, rows * rowHeight, rowHeight, 1 / 120, 200);
      return Math.max(...frames.map((f) => f.height - rowHeight));
    };

    const s1 = peakStretch(1, ROW_H);
    const s1Compact = peakStretch(1, COMPACT_H);
    const s2 = peakStretch(2, ROW_H);
    const s5 = peakStretch(5, ROW_H);

    // Clearly visible >= 25% liquid elongation even on single-row moves
    expect(s1 / ROW_H).toBeGreaterThanOrEqual(0.25);
    expect(s1Compact / COMPACT_H).toBeGreaterThanOrEqual(0.25);
    expect(s2).toBeGreaterThan(s1 * 1.85);
    expect(s2).toBeLessThan(s1 * 2.15);
    expect(s5).toBeGreaterThan(s1 * 4.7);
    expect(s5).toBeLessThan(s1 * 5.3);
  });

  it("drives direction-aware leading-edge colour flow with unclipped bounded sweep and rich persistence", () => {
    const oneRowDown = simulateMove(0, ROW_H, ROW_H);
    for (const frame of oneRowDown.frames) {
      expect(frame.opacity).toBe(1);
      if (frame.animating) {
        expect(frame.flowOffsetPct).toBeGreaterThanOrEqual(LIQUID_FLOW_SWEEP_START_PCT);
        expect(frame.flowOffsetPct).toBeLessThanOrEqual(LIQUID_FLOW_SWEEP_END_PCT);
      }
    }
    // Vivid during travel (~33 ms) and still clearly visible around 100 ms (frame 6)
    expect(oneRowDown.frames[2].flowOpacity).toBeGreaterThanOrEqual(0.85);
    expect(oneRowDown.frames[6].flowOpacity).toBeGreaterThanOrEqual(0.3);

    const down = simulateMove(0, ROW_H * 2, ROW_H);
    const activeDown = down.frames[2];
    expect(activeDown.direction).toBe(1);
    expect(activeDown.flowOpacity).toBeGreaterThanOrEqual(0.85);
    expect(formatFlowTransform(activeDown)).toMatch(/^scaleY\(1\) translate3d\(0, -?\d+(\.\d+)?%, 0\)$/);

    // Sweep advances forward along the travel axis without clipping past LIQUID_FLOW_SWEEP_END_PCT
    expect(down.frames[5].flowOffsetPct).toBeGreaterThan(down.frames[1].flowOffsetPct);
    expect(down.frames[5].flowOffsetPct).toBeLessThanOrEqual(LIQUID_FLOW_SWEEP_END_PCT);

    const settledDown = down.frames[down.frames.length - 1];
    expect(settledDown.flowOpacity).toBe(0);
    expect(settledDown.direction).toBe(0);

    const up = simulateMove(ROW_H * 2, 0, ROW_H);
    const activeUp = up.frames[2];
    expect(activeUp.direction).toBe(-1);
    expect(activeUp.flowOpacity).toBeGreaterThanOrEqual(0.85);
    expect(formatFlowTransform(activeUp)).toMatch(/^scaleY\(-1\) translate3d\(0, -?\d+(\.\d+)?%, 0\)$/);
    expect(up.frames[up.frames.length - 1].flowOpacity).toBe(0);
  });

  it("smoothly morphs between variable row heights", () => {
    const state = createLiquidSelectionState();
    retargetLiquidSelection(state, { top: 0, height: 76 }, { snap: true });
    retargetLiquidSelection(state, { top: 76, height: 96 });

    let frame = computeLiquidSelectionFrame(state);
    for (let i = 0; i < 40 && !frame.settled; i++) {
      frame = stepLiquidSelection(state, FRAME_DT);
    }
    expect(frame.settled).toBe(true);
    expect(frame.top).toBe(76);
    expect(frame.height).toBe(96);
    expect(frame.bottom).toBe(172);
  });
});

describe("mid-flight retargeting with velocity continuity & zero queued animations", () => {
  it("retargets in the same direction from current visual position preserving velocity", () => {
    const state = createLiquidSelectionState();
    retargetLiquidSelection(state, { top: 0, height: ROW_H }, { snap: true });
    retargetLiquidSelection(state, { top: ROW_H, height: ROW_H });

    // Advance 2 frames (~33 ms) mid-flight
    stepLiquidSelection(state, FRAME_DT);
    const mid = stepLiquidSelection(state, FRAME_DT);
    const posTopBefore = state.top;
    const posBottomBefore = state.bottom;
    const velTopBefore = state.topVelocity;
    const velBottomBefore = state.bottomVelocity;

    expect(mid.top).toBeGreaterThan(0);
    expect(mid.top).toBeLessThan(ROW_H);
    expect(velTopBefore).toBeGreaterThan(0);
    expect(velBottomBefore).toBeGreaterThan(0);

    // Retarget further down to row 3
    retargetLiquidSelection(state, { top: ROW_H * 3, height: ROW_H });
    expect(state.top).toBe(posTopBefore);
    expect(state.bottom).toBe(posBottomBefore);
    expect(state.topVelocity).toBe(velTopBefore);
    expect(state.bottomVelocity).toBe(velBottomBefore);
    expect(state.direction).toBe(1);

    // Step to settle and confirm zero overshoot past row 3
    let frame = computeLiquidSelectionFrame(state);
    for (let i = 0; i < 60 && !frame.settled; i++) {
      frame = stepLiquidSelection(state, FRAME_DT);
      expect(frame.top).toBeLessThanOrEqual(ROW_H * 3);
      expect(frame.bottom).toBeLessThanOrEqual(ROW_H * 4);
    }
    expect(frame.settled).toBe(true);
    expect(frame.top).toBe(ROW_H * 3);
    expect(frame.height).toBe(ROW_H);
  });

  it("reverses smoothly mid-flight with velocity continuity and zero overshoot past origin", () => {
    const state = createLiquidSelectionState();
    retargetLiquidSelection(state, { top: 0, height: ROW_H }, { snap: true });
    retargetLiquidSelection(state, { top: ROW_H * 3, height: ROW_H });

    // Advance 3 frames (~50 ms) moving downward
    stepLiquidSelection(state, FRAME_DT);
    stepLiquidSelection(state, FRAME_DT);
    stepLiquidSelection(state, FRAME_DT);

    const posTopBefore = state.top;
    const posBottomBefore = state.bottom;
    const velTopBefore = state.topVelocity;
    const velBottomBefore = state.bottomVelocity;
    expect(velTopBefore).toBeGreaterThan(0);

    // Reverse back up to row 0 mid-flight
    retargetLiquidSelection(state, { top: 0, height: ROW_H });
    expect(state.top).toBe(posTopBefore);
    expect(state.bottom).toBe(posBottomBefore);
    expect(state.topVelocity).toBe(velTopBefore);
    expect(state.bottomVelocity).toBe(velBottomBefore);
    expect(state.direction).toBe(-1);

    let frame = computeLiquidSelectionFrame(state);
    for (let i = 0; i < 60 && !frame.settled; i++) {
      frame = stepLiquidSelection(state, FRAME_DT);
      expect(frame.top).toBeGreaterThanOrEqual(0);
      expect(frame.bottom).toBeGreaterThanOrEqual(ROW_H);
    }
    expect(frame.settled).toBe(true);
    expect(frame.top).toBe(0);
    expect(frame.height).toBe(ROW_H);
  });

  it("prevents overshoot on mid-flight shortening retargets (e.g. row 0 -> 10 -> 8 and 10 -> 0 -> 2)", () => {
    // Downward jump: row 0 -> row 10, then after 2 frames (~33 ms) retarget to row 8 just ahead of leading edge
    const downState = createLiquidSelectionState();
    retargetLiquidSelection(downState, { top: 0, height: ROW_H }, { snap: true });
    retargetLiquidSelection(downState, { top: ROW_H * 10, height: ROW_H });

    stepLiquidSelection(downState, FRAME_DT);
    stepLiquidSelection(downState, FRAME_DT);
    expect(downState.bottom).toBeLessThan(ROW_H * 9);

    const shortenedDownTop = ROW_H * 8;
    const shortenedDownBottom = shortenedDownTop + ROW_H;
    // Incoming velocity exceeds critically damped braking bound before clamp
    expect(downState.bottomVelocity).toBeGreaterThan(
      LIQUID_LEADING_OMEGA * (shortenedDownBottom - downState.bottom),
    );
    retargetLiquidSelection(downState, { top: shortenedDownTop, height: ROW_H });

    // Velocity remains positive (continuous forward motion), capped to no-overshoot braking bound
    expect(downState.bottomVelocity).toBeGreaterThan(0);

    let downFrame = computeLiquidSelectionFrame(downState);
    for (let i = 0; i < 60 && !downFrame.settled; i++) {
      downFrame = stepLiquidSelection(downState, FRAME_DT);
      expect(downFrame.top).toBeLessThanOrEqual(shortenedDownTop + 1e-9);
      expect(downFrame.bottom).toBeLessThanOrEqual(shortenedDownBottom + 1e-9);
    }
    expect(downFrame.settled).toBe(true);
    expect(downFrame.top).toBe(shortenedDownTop);
    expect(downFrame.bottom).toBe(shortenedDownBottom);

    // Upward jump: row 10 -> row 0, then after 2 frames (~33 ms) retarget to row 2 just ahead of leading edge
    const upState = createLiquidSelectionState();
    retargetLiquidSelection(upState, { top: ROW_H * 10, height: ROW_H }, { snap: true });
    retargetLiquidSelection(upState, { top: 0, height: ROW_H });

    stepLiquidSelection(upState, FRAME_DT);
    stepLiquidSelection(upState, FRAME_DT);
    expect(upState.top).toBeGreaterThan(ROW_H * 2);

    const shortenedUpTop = ROW_H * 2;
    const shortenedUpBottom = shortenedUpTop + ROW_H;
    expect(Math.abs(upState.topVelocity)).toBeGreaterThan(
      LIQUID_LEADING_OMEGA * (upState.top - shortenedUpTop),
    );
    retargetLiquidSelection(upState, { top: shortenedUpTop, height: ROW_H });
    expect(upState.topVelocity).toBeLessThan(0);

    let upFrame = computeLiquidSelectionFrame(upState);
    for (let i = 0; i < 60 && !upFrame.settled; i++) {
      upFrame = stepLiquidSelection(upState, FRAME_DT);
      expect(upFrame.top).toBeGreaterThanOrEqual(shortenedUpTop - 1e-9);
      expect(upFrame.bottom).toBeGreaterThanOrEqual(shortenedUpBottom - 1e-9);
    }
    expect(upFrame.settled).toBe(true);
    expect(upFrame.top).toBe(shortenedUpTop);
    expect(upFrame.bottom).toBe(shortenedUpBottom);
  });

  it("schedules only a single rAF loop across rapid retargeting (no queued animations)", () => {
    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const marker = document.createElement("span");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow, marker }, { highlightBaseHeight: 100, markerBaseHeight: ROW_H });
    controller.setTarget({ top: 0, height: ROW_H, accentColor: "#0891b2" }, { snap: true });

    // Rapid j, j, j, k retargets without waiting for prior animations to finish
    controller.setTarget({ top: ROW_H, height: ROW_H, accentColor: "#7c3aed" });
    expect(raf.pendingCount()).toBe(1);

    raf.stepFrame(16);
    controller.setTarget({ top: ROW_H * 2, height: ROW_H, accentColor: "#db2777" });
    expect(raf.pendingCount()).toBe(1);

    raf.stepFrame(16);
    controller.setTarget({ top: ROW_H * 3, height: ROW_H, accentColor: "#65a30d" });
    expect(raf.pendingCount()).toBe(1);

    raf.stepFrame(16);
    controller.setTarget({ top: ROW_H * 2, height: ROW_H, accentColor: "#db2777" });
    expect(raf.pendingCount()).toBe(1);

    // Let single loop settle cleanly
    for (let i = 0; i < 30 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
    }
    expect(controller.isAnimating()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(controller.getFrame().top).toBe(ROW_H * 2);
    expect(controller.getFrame().height).toBe(ROW_H);

    controller.destroy();
  });

  it("sustains 16+ rapid held-key repeats with auto-scroll and reversal: continuous motion, opacity = 1, single rAF, zero snaps", () => {
    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const marker = document.createElement("span");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow, marker }, { highlightBaseHeight: 100, markerBaseHeight: ROW_H });
    controller.updateViewport(0, 600);
    controller.setTarget({ top: 0, height: ROW_H, accentColor: "#0891b2" }, { snap: true });

    let prevTop = 0;
    // 16 rapid downward repeats (~50 ms apart = 3 x 16.67 ms frames each) with viewport auto-scroll
    for (let row = 1; row <= 16; row++) {
      const targetTop = row * ROW_H;
      const scrollTop = Math.max(0, targetTop + ROW_H - 600);
      controller.updateViewport(scrollTop, scrollTop + 600);
      controller.setTarget(
        { top: targetTop, height: ROW_H, accentColor: row % 2 === 0 ? "#0891b2" : "#7c3aed" },
        { viewportTop: scrollTop, viewportBottom: scrollTop + 600 },
      );

      expect(raf.pendingCount()).toBe(1);
      expect(controller.getFrame().opacity).toBe(1);
      expect(highlight.style.opacity).toBe("1");

      for (let f = 0; f < 3; f++) {
        raf.stepFrame(16.67);
        const frame = controller.getFrame();
        expect(frame.opacity).toBe(1);
        expect(highlight.style.opacity).toBe("1");
        // Strictly advancing continuously without snapping/restarting from old row
        expect(frame.top).toBeGreaterThanOrEqual(prevTop);
        expect(frame.top).toBeLessThanOrEqual(targetTop + 1e-6);
        prevTop = frame.top;
      }
    }

    // Mid-flight reversal: 6 rapid upward repeats (~50 ms apart)
    for (let row = 15; row >= 10; row--) {
      const targetTop = row * ROW_H;
      const scrollTop = Math.max(0, targetTop - 100);
      controller.updateViewport(scrollTop, scrollTop + 600);
      controller.setTarget(
        { top: targetTop, height: ROW_H, accentColor: "#db2777" },
        { viewportTop: scrollTop, viewportBottom: scrollTop + 600 },
      );
      expect(raf.pendingCount()).toBe(1);
      for (let f = 0; f < 3; f++) {
        raf.stepFrame(16.67);
        const frame = controller.getFrame();
        expect(frame.opacity).toBe(1);
        expect(highlight.style.opacity).toBe("1");
      }
    }

    // Release key -> settles cleanly at row 10 with zero overshoot past row 10
    for (let i = 0; i < 30 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const frame = controller.getFrame();
      expect(frame.opacity).toBe(1);
      expect(frame.top).toBeGreaterThanOrEqual(ROW_H * 10 - 1e-6);
    }
    expect(controller.isAnimating()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(controller.getFrame().top).toBe(ROW_H * 10);
    expect(controller.getFrame().height).toBe(ROW_H);
    expect(controller.getFrame().flowOpacity).toBe(0);

    controller.destroy();
  });

  it("skips physics step instead of lurching when WKWebView rAF timestampMs <= performance.now() stamp", () => {
    let nowMs = 100;
    let scheduledCb: FrameRequestCallback | null = null;
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      scheduledCb = cb;
      return 1;
    });
    const cancelFrame = vi.fn(() => {
      scheduledCb = null;
    });

    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const controller = createLiquidSelectionController({
      now: () => nowMs,
      requestFrame,
      cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow });
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H, height: ROW_H });

    // Frame 1 at vsync t = 116 ms
    nowMs = 116;
    const cb1 = scheduledCb!;
    scheduledCb = null;
    cb1(116);

    // Mid-frame retarget at performance.now() = 126 ms (advances 10 ms and stamps lastFrameTimeMs = 126)
    nowMs = 126;
    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    const frameAtRetarget = controller.getFrame();

    // Next WKWebView rAF fires with vsync timestamp 124 ms (<= 126 ms stamp): must NOT inject a fake 16.67 ms lurch
    const cb2 = scheduledCb!;
    scheduledCb = null;
    cb2(124);
    const frameAfterBehindVsync = controller.getFrame();
    expect(frameAfterBehindVsync.top).toBe(frameAtRetarget.top);
    expect(frameAfterBehindVsync.bottom).toBe(frameAtRetarget.bottom);
    expect(scheduledCb).not.toBeNull();

    // Subsequent normal vsync at 142 ms advances smoothly by 16 ms (142 - 126)
    nowMs = 142;
    const cb3 = scheduledCb!;
    scheduledCb = null;
    cb3(142);
    expect(controller.getFrame().top).toBeGreaterThan(frameAtRetarget.top);

    controller.destroy();
  });

  it("converges cleanly without stack overflow under synchronous constant-0 rAF stubs", () => {
    const syncRaf = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const controller = createLiquidSelectionController({
      requestFrame: syncRaf,
      cancelFrame: vi.fn(),
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow });
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H * 3, height: ROW_H });

    expect(controller.isAnimating()).toBe(false);
    expect(controller.getFrame().top).toBe(ROW_H * 3);
    expect(controller.getFrame().height).toBe(ROW_H);
    expect(syncRaf.mock.calls.length).toBeLessThan(20);

    controller.destroy();
  });
});

describe("reduced motion, forced-colors & transform/opacity-only guarantees", () => {
  it("always animates identically even when prefers-reduced-motion: reduce matches", () => {
    stubMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");

    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    controller.attach({ highlight, flow });
    controller.setTarget({ top: 0, height: ROW_H, accentColor: "#0891b2" }, { snap: true });
    controller.setTarget({ top: ROW_H * 2, height: ROW_H, accentColor: "#7c3aed" });

    // Must actively animate rather than snapping immediately
    expect(controller.isAnimating()).toBe(true);
    expect(raf.pendingCount()).toBe(1);

    raf.stepFrame(16.67);
    raf.stepFrame(16.67);
    const midFrame = controller.getFrame();
    expect(midFrame.top).toBeGreaterThan(0);
    expect(midFrame.top).toBeLessThan(ROW_H * 2);
    expect(midFrame.height).toBeGreaterThan(ROW_H);
    expect(midFrame.flowOpacity).toBeGreaterThan(0);

    for (let i = 0; i < 20 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
    }
    expect(controller.isAnimating()).toBe(false);
    expect(controller.getFrame().top).toBe(ROW_H * 2);

    controller.destroy();
  });

  it("disables animation and hides custom layers when forced-colors: active matches, and restores if disabled", () => {
    let forced = true;
    const mq = stubMatchMedia((query) => query === "(forced-colors: active)" && forced);

    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const marker = document.createElement("span");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    controller.attach({ highlight, flow, marker });
    controller.setTarget({ top: 0, height: ROW_H, accentColor: "#0891b2" });
    controller.setTarget({ top: ROW_H * 2, height: ROW_H, accentColor: "#7c3aed" });

    expect(controller.isAnimating()).toBe(false);
    expect(raf.requestFrame).not.toHaveBeenCalled();
    expect(highlight.style.opacity).toBe("0");
    expect(flow.style.opacity).toBe("0");
    expect(marker.style.opacity).toBe("0");
    expect(controller.getFrame().opacity).toBe(0);

    // Runtime toggle off restores cleanly at the latest selected row
    forced = false;
    mq.triggerChange("(forced-colors: active)");
    expect(highlight.style.opacity).toBe("1");
    expect(marker.style.opacity).toBe("1");
    expect(controller.getFrame().top).toBe(ROW_H * 2);

    controller.destroy();
  });

  it("touches ONLY transform and opacity per frame (never top/left/height/width/background-position)", () => {
    const frame: LiquidSelectionFrame = {
      top: 112.5,
      bottom: 204.5,
      height: 92,
      opacity: 1,
      direction: 1,
      flowOffsetPct: 12.5,
      flowOpacity: 0.72,
      animating: true,
      settled: false,
    };

    const styles = computeLiquidSelectionStyles(frame, {
      highlightBaseHeight: LIQUID_BASE_HEIGHT_PX,
      markerBaseHeight: ROW_H,
    });

    expect(Object.keys(styles.highlight).sort()).toEqual(["opacity", "transform"]);
    expect(Object.keys(styles.flow).sort()).toEqual(["opacity", "transform"]);
    expect(Object.keys(styles.marker).sort()).toEqual(["opacity", "transform"]);
    expect(formatHighlightTransform(frame, 100)).toBe("translate3d(0, 112.5px, 0) scaleY(0.92)");

    // Audit actual DOM writes during rAF animation frames
    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");
    const marker = document.createElement("span");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow, marker }, { highlightBaseHeight: 100, markerBaseHeight: ROW_H });
    controller.setTarget({ top: 0, height: ROW_H, accentColor: "#0891b2" }, { snap: true });
    controller.setTarget({ top: ROW_H * 2, height: ROW_H, accentColor: "#7c3aed" });

    const setPropSpy = vi.spyOn(highlight.style, "setProperty");

    // Step entire animation
    for (let i = 0; i < 20 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
    }

    // Accent CSS custom property was NOT touched during rAF frames
    expect(setPropSpy).not.toHaveBeenCalled();

    const forbidden = ["top", "left", "right", "bottom", "height", "width", "backgroundPosition", "background", "transition"] as const;
    for (const el of [highlight, flow, marker]) {
      for (const prop of forbidden) {
        expect(el.style[prop]).toBe("");
      }
      expect(el.style.transform).not.toBe("");
      expect(el.style.opacity).not.toBe("");
    }
    expect(highlight.style.getPropertyValue("--liquid-accent")).toBe("#7c3aed");

    controller.destroy();
  });
});

describe("virtualization, scroll stability & lifecycle handling", () => {
  it("keeps opacity strictly 1 across row moves and scrolling (no fade/pop between rows)", () => {
    const raf = createFakeRaf();
    const highlight = document.createElement("div");
    const flow = document.createElement("div");

    const controller = createLiquidSelectionController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach({ highlight, flow });
    controller.updateViewport(0, 600);
    controller.setTarget({ top: ROW_H, height: ROW_H, accentColor: "#0891b2" }, { snap: true });
    expect(controller.getFrame().opacity).toBe(1);

    // Scrolling far away keeps opacity = 1 (native scrollport clips highlight cleanly without fading)
    controller.updateViewport(2400, 3000);
    expect(controller.isAnimating()).toBe(false);
    expect(controller.getFrame().opacity).toBe(1);
    expect(highlight.style.opacity).toBe("1");

    // Scrolling back keeps opacity = 1 with zero pop or animation restart
    controller.updateViewport(0, 600);
    expect(controller.getFrame().opacity).toBe(1);
    expect(controller.getFrame().top).toBe(ROW_H);

    // Detach during loading skeleton, then re-attach to fresh DOM nodes
    controller.setTarget({ top: ROW_H * 3, height: ROW_H });
    expect(raf.pendingCount()).toBe(1);
    controller.detach();
    expect(raf.pendingCount()).toBe(0);

    const newHighlight = document.createElement("div");
    const newFlow = document.createElement("div");
    controller.attach({ highlight: newHighlight, flow: newFlow });
    expect(newHighlight.style.transform).not.toBe("");
    expect(newHighlight.style.opacity).toBe("1");
    expect(newHighlight.style.getPropertyValue("--liquid-accent")).toBe("#0891b2");

    // Only clearing selection (null) hides the highlight cleanly
    controller.setTarget(null);
    for (let i = 0; i < 20 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
    }
    expect(controller.getFrame().opacity).toBe(0);
    expect(newHighlight.style.opacity).toBe("0");

    controller.destroy();
  });

  it("clamps far off-screen starting origin only from rest, never killing mid-flight velocity", () => {
    // From REST far off-screen (> 1 viewport away): clamps near entering viewport edge
    const fromRest = createLiquidSelectionState();
    retargetLiquidSelection(fromRest, { top: 0, height: ROW_H }, { snap: true });

    const viewport = { top: 7600, bottom: 8200 };
    retargetLiquidSelection(fromRest, { top: 7752, height: ROW_H }, {}, viewport);

    expect(fromRest.top).toBeGreaterThanOrEqual(viewport.top - ROW_H);
    expect(fromRest.top).toBeLessThan(7752);

    let maxHeight = ROW_H;
    let steps = 0;
    while (fromRest.animating && steps < 40) {
      const f = stepLiquidSelection(fromRest, FRAME_DT);
      if (f.height > maxHeight) maxHeight = f.height;
      steps++;
    }
    expect(fromRest.settled).toBe(true);
    expect(steps * FRAME_DT * 1000).toBeLessThanOrEqual(210);
    expect(maxHeight).toBeLessThan(ROW_H * 3);

    // MID-FLIGHT: never teleports or zeroes velocity even if trailing edge lags outside viewport
    const midFlight = createLiquidSelectionState();
    retargetLiquidSelection(midFlight, { top: 0, height: ROW_H }, { snap: true });
    retargetLiquidSelection(midFlight, { top: ROW_H * 2, height: ROW_H });
    stepLiquidSelection(midFlight, FRAME_DT);

    const posBefore = midFlight.top;
    const velBefore = midFlight.topVelocity;
    expect(velBefore).toBeGreaterThan(0);

    // Even with a far-ahead viewport, mid-flight retarget preserves exact position & velocity
    retargetLiquidSelection(midFlight, { top: ROW_H * 3, height: ROW_H }, {}, { top: 2000, bottom: 2600 });
    expect(midFlight.top).toBe(posBefore);
    expect(midFlight.topVelocity).toBe(velBefore);
  });
});
