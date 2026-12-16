// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SELECTION_BAR_MAX_OVERSHOOT_PX,
  SELECTION_BAR_MAX_STRETCH_RATIO,
  SELECTION_BAR_SPRING_CONFIG,
  SELECTION_BAR_SPRING_OMEGA,
  SELECTION_BAR_SPRING_ZETA,
  computeSelectionBarFrame,
  createSelectionBarController,
  createSelectionBarState,
  formatSelectionBarTransform,
  noteNavigation,
  retargetSelectionBar,
  stepSelectionBar,
  stepUnderdampedSpring,
  takeNavigationHint,
  type SelectionBarFrame,
} from "../navigationMotion";

const ROW_H = 76;
const COMPACT_H = 60;
const FRAME_DT = 1 / 60;
const MIN_OVERSHOOT_PX = 4.0;
const MAX_OVERSHOOT_PX = 6.0;
const MAX_REBOUND_PX = 2.0;

interface MoveMetrics {
  frames: SelectionBarFrame[];
  settleMs: number;
  maxOvershootPx: number;
  maxReboundPx: number;
  secondOvershootPx: number;
  maxScaleY: number;
  scaleYAtPeakOvershoot: number;
}

function simulateMove(
  fromTop: number,
  toTop: number,
  height = ROW_H,
  dt = FRAME_DT,
  maxSteps = 120,
): MoveMetrics {
  const state = createSelectionBarState();
  retargetSelectionBar(state, { top: fromTop, height }, { snap: true });
  retargetSelectionBar(state, { top: toTop, height });

  const dir = toTop >= fromTop ? 1 : -1;
  const frames: SelectionBarFrame[] = [computeSelectionBarFrame(state, height)];
  let elapsedMs = 0;
  let maxOvershootPx = 0;
  let maxReboundPx = 0;
  let secondOvershootPx = 0;
  let maxScaleY = 1;
  let scaleYAtPeakOvershoot = 1;
  let enteredOvershoot = false;
  let enteredRebound = false;

  for (let i = 0; i < maxSteps; i++) {
    elapsedMs += dt * 1000;
    const frame = stepSelectionBar(state, dt, true, height);
    frames.push(frame);

    if (frame.scaleY > maxScaleY) maxScaleY = frame.scaleY;

    const signedPastTarget = dir > 0 ? frame.bottom - (toTop + height) : toTop - frame.top;
    if (!enteredRebound && signedPastTarget > maxOvershootPx) {
      maxOvershootPx = signedPastTarget;
      scaleYAtPeakOvershoot = frame.scaleY;
    }
    if (signedPastTarget > 0.5) enteredOvershoot = true;
    if (enteredOvershoot && signedPastTarget < 0) {
      enteredRebound = true;
      if (-signedPastTarget > maxReboundPx) {
        maxReboundPx = -signedPastTarget;
      }
    }
    if (enteredRebound && signedPastTarget > 0 && signedPastTarget > secondOvershootPx) {
      secondOvershootPx = signedPastTarget;
    }

    if (frame.settled) {
      return {
        frames,
        settleMs: elapsedMs,
        maxOvershootPx,
        maxReboundPx,
        secondOvershootPx,
        maxScaleY,
        scaleYAtPeakOvershoot,
      };
    }
  }
  return {
    frames,
    settleMs: elapsedMs,
    maxOvershootPx,
    maxReboundPx,
    secondOvershootPx,
    maxScaleY,
    scaleYAtPeakOvershoot,
  };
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

function parseTransform(transform: string): { y: number; scaleY: number } {
  const m = /^translateY\((-?\d+(?:\.\d+)?)px\) scaleY\((\d+(?:\.\d+)?)\)$/.exec(transform);
  expect(m).not.toBeNull();
  return { y: Number(m![1]), scaleY: Number(m![2]) };
}

afterEach(() => {
  takeNavigationHint();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("navigation hint helper", () => {
  it("consumes a key hint once and expires a boundary keypress", () => {
    vi.useFakeTimers();
    noteNavigation(-1, true);
    expect(takeNavigationHint()).toEqual({ delta: -1, repeat: true });
    expect(takeNavigationHint()).toBeNull();
    noteNavigation(1, false);
    vi.runAllTimers();
    expect(takeNavigationHint()).toBeNull();
  });
});

describe("underdamped spring configuration & 1D analytical integrator", () => {
  it("exports underdamped spring constants with zeta in [0.65, 0.70], 1.5x max stretch, and <= 6 px overshoot cap", () => {
    expect(SELECTION_BAR_SPRING_ZETA).toBeGreaterThanOrEqual(0.65);
    expect(SELECTION_BAR_SPRING_ZETA).toBeLessThanOrEqual(0.7);
    expect(SELECTION_BAR_SPRING_CONFIG.zeta).toBe(SELECTION_BAR_SPRING_ZETA);
    expect(SELECTION_BAR_SPRING_CONFIG.omega).toBe(SELECTION_BAR_SPRING_OMEGA);
    expect(SELECTION_BAR_SPRING_CONFIG.mass).toBe(1);
    expect(SELECTION_BAR_SPRING_CONFIG.stiffness).toBeCloseTo(
      SELECTION_BAR_SPRING_OMEGA * SELECTION_BAR_SPRING_OMEGA,
      6,
    );
    expect(SELECTION_BAR_SPRING_CONFIG.damping).toBeCloseTo(
      2 * SELECTION_BAR_SPRING_ZETA * SELECTION_BAR_SPRING_OMEGA,
      6,
    );
    expect(SELECTION_BAR_MAX_STRETCH_RATIO).toBe(1.5);
    expect(SELECTION_BAR_MAX_OVERSHOOT_PX).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
  });

  it("produces exact frame-rate-invariant underdamped trajectories across 240/120/60/30 Hz", () => {
    const target = 76;
    const totalTime = 0.2;
    const exact = stepUnderdampedSpring(
      0,
      0,
      target,
      SELECTION_BAR_SPRING_OMEGA,
      SELECTION_BAR_SPRING_ZETA,
      totalTime,
    );

    for (const hz of [240, 120, 60, 30]) {
      let value = 0;
      let velocity = 0;
      const steps = Math.round(totalTime * hz);
      const dt = totalTime / steps;
      for (let i = 0; i < steps; i++) {
        const next = stepUnderdampedSpring(
          value,
          velocity,
          target,
          SELECTION_BAR_SPRING_OMEGA,
          SELECTION_BAR_SPRING_ZETA,
          dt,
        );
        value = next.value;
        velocity = next.velocity;
      }
      expect(value).toBeCloseTo(exact.value, 6);
      expect(velocity).toBeCloseTo(exact.velocity, 5);
    }
  });
});

describe("underdamped bounce (4-6 px overshoot, single <= 2 px rebound, 220-260 ms settle)", () => {
  it("produces 4-6 px overshoot, single <= 2 px rebound, zero second bounce, and 220-260 ms settle on 1-row default & compact moves", () => {
    for (const h of [ROW_H, COMPACT_H]) {
      const down = simulateMove(0, h, h);
      expect(down.maxOvershootPx).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
      expect(down.maxOvershootPx).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
      expect(down.maxReboundPx).toBeGreaterThan(0);
      expect(down.maxReboundPx).toBeLessThanOrEqual(MAX_REBOUND_PX);
      expect(down.secondOvershootPx).toBe(0);
      expect(down.settleMs).toBeGreaterThanOrEqual(220);
      expect(down.settleMs).toBeLessThanOrEqual(260);
      expect(down.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);

      const lastDown = down.frames[down.frames.length - 1];
      expect(lastDown.top).toBe(h);
      expect(lastDown.height).toBe(h);
      expect(lastDown.scaleY).toBe(1);
      expect(lastDown.settled).toBe(true);

      const up = simulateMove(h * 3, h * 2, h);
      expect(up.maxOvershootPx).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
      expect(up.maxOvershootPx).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
      expect(up.maxReboundPx).toBeGreaterThan(0);
      expect(up.maxReboundPx).toBeLessThanOrEqual(MAX_REBOUND_PX);
      expect(up.secondOvershootPx).toBe(0);
      expect(up.settleMs).toBeGreaterThanOrEqual(220);
      expect(up.settleMs).toBeLessThanOrEqual(260);
      expect(up.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);

      const lastUp = up.frames[up.frames.length - 1];
      expect(lastUp.top).toBe(h * 2);
      expect(lastUp.height).toBe(h);
      expect(lastUp.scaleY).toBe(1);
      expect(lastUp.settled).toBe(true);
    }
  });

  it("caps overshoot strictly in [4, 6] px with single <= 2 px rebound and 220-260 ms settle on 2, 5, 12, 14, 15, and 50 row jumps", () => {
    for (const rows of [2, 5, 12, 14, 15, 50]) {
      const targetTop = rows * ROW_H;
      for (const run of [
        simulateMove(0, targetTop, ROW_H),
        simulateMove(targetTop, 0, ROW_H),
      ]) {
        expect(run.maxOvershootPx).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
        expect(run.maxOvershootPx).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
        expect(run.maxReboundPx).toBeGreaterThan(0);
        expect(run.maxReboundPx).toBeLessThanOrEqual(MAX_REBOUND_PX);
        expect(run.secondOvershootPx).toBe(0);
        expect(run.settleMs).toBeGreaterThanOrEqual(220);
        expect(run.settleMs).toBeLessThanOrEqual(260);
        expect(run.maxScaleY).toBeLessThanOrEqual(1.5);
        expect(run.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);
        expect(run.frames[run.frames.length - 1].scaleY).toBe(1);
      }
    }
  });
});

describe("water stretch during travel (<= 1.5x) & back near 1.0x at peak overshoot", () => {
  it("stretches visibly (> 1.15x) on 1-row steps, caps <= 1.5x on long jumps, never creeps backward, and returns near 1.0x at peak overshoot", () => {
    const oneDown = simulateMove(0, ROW_H, ROW_H);
    const oneCompact = simulateMove(0, COMPACT_H, COMPACT_H);
    const fiveDown = simulateMove(0, ROW_H * 5, ROW_H);
    const twentyDown = simulateMove(0, ROW_H * 20, ROW_H);

    // Visibly elongates in flight (> 1.15x) and saturates smoothly <= 1.5x
    expect(oneDown.maxScaleY).toBeGreaterThan(1.15);
    expect(oneCompact.maxScaleY).toBeGreaterThan(1.15);
    expect(fiveDown.maxScaleY).toBeGreaterThan(oneDown.maxScaleY);
    expect(fiveDown.maxScaleY).toBeLessThanOrEqual(1.5);
    expect(twentyDown.maxScaleY).toBeLessThanOrEqual(1.5);
    expect(twentyDown.maxScaleY).toBeGreaterThan(1.48);

    // Back near 1.0x (<= 1.05) when landing at peak overshoot
    expect(oneDown.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);
    expect(fiveDown.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);
    expect(twentyDown.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);

    // Trailing edge never creeps backward behind starting row
    for (const frame of oneDown.frames) {
      expect(frame.top).toBeGreaterThanOrEqual(-1e-6);
    }

    const oneUp = simulateMove(ROW_H * 3, ROW_H * 2, ROW_H);
    for (const frame of oneUp.frames) {
      expect(frame.bottom).toBeLessThanOrEqual(ROW_H * 4 + 1e-6);
    }
  });

  it("enforces scaleY <= 1.5 and overshoot <= 6 px across every 16.67 ms frame on 10+ row jumps (0 <-> 12, 0 <-> 15, 0 <-> 50) including controller auto-scroll", () => {
    for (const h of [ROW_H, COMPACT_H]) {
      for (const rows of [12, 15, 50]) {
        for (const run of [
          simulateMove(0, rows * h, h, FRAME_DT, 120),
          simulateMove(rows * h, 0, h, FRAME_DT, 120),
        ]) {
          let maxRenderedScale = 0;
          for (const frame of run.frames) {
            expect(frame.scaleY).toBeLessThanOrEqual(1.5);
            const { scaleY } = parseTransform(formatSelectionBarTransform(frame, h));
            expect(scaleY).toBeLessThanOrEqual(1.5);
            if (scaleY > maxRenderedScale) maxRenderedScale = scaleY;
          }
          expect(maxRenderedScale).toBeGreaterThan(1.49);
          expect(maxRenderedScale).toBeLessThanOrEqual(1.5);
          expect(run.maxOvershootPx).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
          expect(run.maxOvershootPx).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
          expect(run.scaleYAtPeakOvershoot).toBeLessThanOrEqual(1.05);
          expect(run.frames[run.frames.length - 1].scaleY).toBe(1);
        }
      }
    }

    // Controller + auto-scroll jump (row 0 -> row 14 -> row 0)
    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.updateViewport(0, 600);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });

    const scrollBottom = 14 * ROW_H + ROW_H - 600;
    controller.updateViewport(scrollBottom, scrollBottom + 600);
    controller.setTarget({ top: 14 * ROW_H, height: ROW_H });

    let maxDownScale = 0;
    let maxDownOver = 0;
    let downPeakScale = 1;
    for (let i = 0; i < 40 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const { y, scaleY } = parseTransform(marker.style.transform);
      expect(scaleY).toBeLessThanOrEqual(1.5);
      if (scaleY > maxDownScale) maxDownScale = scaleY;
      const over = y + scaleY * ROW_H - (14 * ROW_H + ROW_H);
      if (over > maxDownOver) {
        maxDownOver = over;
        downPeakScale = scaleY;
      }
    }
    expect(maxDownScale).toBeLessThanOrEqual(1.5);
    expect(maxDownOver).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
    expect(maxDownOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(downPeakScale).toBeLessThanOrEqual(1.05);
    expect(marker.style.transform).toBe(`translateY(${14 * ROW_H}px) scaleY(1)`);

    // Jump back up 14 rows to top
    controller.updateViewport(0, 600);
    controller.setTarget({ top: 0, height: ROW_H });

    let maxUpScale = 0;
    let maxUpOver = 0;
    let upPeakScale = 1;
    for (let i = 0; i < 40 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const { y, scaleY } = parseTransform(marker.style.transform);
      expect(scaleY).toBeLessThanOrEqual(1.5);
      if (scaleY > maxUpScale) maxUpScale = scaleY;
      const over = 0 - y;
      if (over > maxUpOver) {
        maxUpOver = over;
        upPeakScale = scaleY;
      }
    }
    expect(maxUpScale).toBeLessThanOrEqual(1.5);
    expect(maxUpOver).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
    expect(maxUpOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(upPeakScale).toBeLessThanOrEqual(1.05);
    expect(marker.style.transform).toBe("translateY(0px) scaleY(1)");

    controller.destroy();
  });

  it("morphs smoothly between variable row heights", () => {
    const state = createSelectionBarState();
    retargetSelectionBar(state, { top: 0, height: 76 }, { snap: true });
    retargetSelectionBar(state, { top: 76, height: 96 });

    let frame = computeSelectionBarFrame(state, 76);
    for (let i = 0; i < 40 && !frame.settled; i++) {
      frame = stepSelectionBar(state, FRAME_DT, true, 76);
    }
    expect(frame.settled).toBe(true);
    expect(frame.top).toBe(76);
    expect(frame.height).toBe(96);
    expect(frame.bottom).toBe(172);
  });
});

describe("mid-flight retargeting, no overshoot stacking, auto-repeat snap & WKWebView guard", () => {
  it("carries velocity across rapid same-direction taps in a single rAF loop and NEVER stacks overshoot > 6 px", () => {
    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });

    let prevTop = 0;
    for (let row = 1; row <= 8; row++) {
      controller.setTarget({ top: row * ROW_H, height: ROW_H });
      expect(raf.pendingCount()).toBe(1);
      for (let f = 0; f < 3; f++) {
        raf.stepFrame(16.67);
        const frame = controller.getFrame();
        expect(frame.visible).toBe(true);
        expect(frame.scaleY).toBeLessThanOrEqual(1.5);
        expect(frame.top).toBeGreaterThanOrEqual(prevTop - 1e-6);
        prevTop = frame.top;
      }
    }

    let maxOver = 0;
    let peakOverScale = 1;
    for (let i = 0; i < 40 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const frame = controller.getFrame();
      expect(frame.scaleY).toBeLessThanOrEqual(1.5);
      const over = frame.bottom - (ROW_H * 8 + ROW_H);
      if (over > maxOver) {
        maxOver = over;
        peakOverScale = frame.scaleY;
      }
    }
    expect(controller.isAnimating()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(maxOver).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
    expect(maxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(peakOverScale).toBeLessThanOrEqual(1.05);
    expect(controller.getFrame().top).toBe(ROW_H * 8);
    expect(controller.getFrame().scaleY).toBe(1);

    controller.destroy();
  });

  it("never stacks overshoot > 6 px when retargeting right at peak overshoot", () => {
    const state = createSelectionBarState();
    retargetSelectionBar(state, { top: 0, height: ROW_H }, { snap: true });
    retargetSelectionBar(state, { top: ROW_H, height: ROW_H });

    // Step to peak overshoot (~100 ms = 6 frames)
    for (let i = 0; i < 6; i++) {
      stepSelectionBar(state, FRAME_DT, true, ROW_H);
    }
    expect(state.pos).toBeGreaterThan(ROW_H + 3);

    // Retarget onward to row 2 right from the overshoot apex
    retargetSelectionBar(state, { top: ROW_H * 2, height: ROW_H });
    let maxOver = 0;
    let frame = computeSelectionBarFrame(state, ROW_H);
    for (let i = 0; i < 40 && !frame.settled; i++) {
      frame = stepSelectionBar(state, FRAME_DT, true, ROW_H);
      const over = frame.bottom - (ROW_H * 2 + ROW_H);
      if (over > maxOver) maxOver = over;
    }
    expect(frame.settled).toBe(true);
    expect(maxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(frame.top).toBe(ROW_H * 2);
  });

  it("reverses smoothly mid-flight with 0 px visual discontinuity and overshoot <= 6 px past origin", () => {
    const state = createSelectionBarState();
    retargetSelectionBar(state, { top: 0, height: ROW_H }, { snap: true });
    retargetSelectionBar(state, { top: ROW_H * 6, height: ROW_H });

    stepSelectionBar(state, FRAME_DT, true, ROW_H);
    const frameBeforeFlip = stepSelectionBar(state, FRAME_DT, true, ROW_H);
    expect(frameBeforeFlip.scaleY).toBeGreaterThan(1.4);
    expect(frameBeforeFlip.scaleY).toBeLessThanOrEqual(1.5);

    // Reverse back up to row 0 mid-flight
    retargetSelectionBar(state, { top: 0, height: ROW_H });
    const frameAfterFlip = computeSelectionBarFrame(state, ROW_H);

    // Exact 0 px visual continuity across anchor flip
    expect(frameAfterFlip.top).toBeCloseTo(frameBeforeFlip.top, 2);
    expect(frameAfterFlip.bottom).toBeCloseTo(frameBeforeFlip.bottom, 2);
    expect(frameAfterFlip.direction).toBe(-1);

    let maxOver = 0;
    let frame = frameAfterFlip;
    for (let i = 0; i < 60 && !frame.settled; i++) {
      frame = stepSelectionBar(state, FRAME_DT, true, ROW_H);
      expect(frame.scaleY).toBeLessThanOrEqual(1.5 + 1e-6);
      if (0 - frame.top > maxOver) maxOver = 0 - frame.top;
    }
    expect(frame.settled).toBe(true);
    expect(maxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(frame.top).toBe(0);
    expect(frame.scaleY).toBe(1);
  });

  it("caps overshoot <= 6 px on mid-flight shortening retargets (0 -> 10 -> 8 and 10 -> 0 -> 2)", () => {
    const downState = createSelectionBarState();
    retargetSelectionBar(downState, { top: 0, height: ROW_H }, { snap: true });
    retargetSelectionBar(downState, { top: ROW_H * 10, height: ROW_H });
    stepSelectionBar(downState, FRAME_DT, true, ROW_H);
    stepSelectionBar(downState, FRAME_DT, true, ROW_H);

    const shortDownTop = ROW_H * 8;
    retargetSelectionBar(downState, { top: shortDownTop, height: ROW_H });
    let downMaxOver = 0;
    let downFrame = computeSelectionBarFrame(downState, ROW_H);
    for (let i = 0; i < 60 && !downFrame.settled; i++) {
      downFrame = stepSelectionBar(downState, FRAME_DT, true, ROW_H);
      const over = downFrame.bottom - (shortDownTop + ROW_H);
      if (over > downMaxOver) downMaxOver = over;
    }
    expect(downFrame.settled).toBe(true);
    expect(downMaxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(downFrame.top).toBe(shortDownTop);

    const upState = createSelectionBarState();
    retargetSelectionBar(upState, { top: ROW_H * 10, height: ROW_H }, { snap: true });
    retargetSelectionBar(upState, { top: 0, height: ROW_H });
    stepSelectionBar(upState, FRAME_DT, true, ROW_H);
    stepSelectionBar(upState, FRAME_DT, true, ROW_H);

    const shortUpTop = ROW_H * 2;
    retargetSelectionBar(upState, { top: shortUpTop, height: ROW_H });
    let upMaxOver = 0;
    let upFrame = computeSelectionBarFrame(upState, ROW_H);
    for (let i = 0; i < 60 && !upFrame.settled; i++) {
      upFrame = stepSelectionBar(upState, FRAME_DT, true, ROW_H);
      const over = shortUpTop - upFrame.top;
      if (over > upMaxOver) upMaxOver = over;
    }
    expect(upFrame.settled).toBe(true);
    expect(upMaxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(upFrame.top).toBe(shortUpTop);
  });

  it("snaps cleanly with scaleY(1) and zero queued rAF on key auto-repeat (snap: true)", () => {
    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });

    controller.setTarget({ top: ROW_H, height: ROW_H });
    expect(raf.pendingCount()).toBe(1);
    raf.stepFrame(16.67);

    controller.setTarget({ top: ROW_H * 2, height: ROW_H }, { snap: true });
    expect(raf.pendingCount()).toBe(0);
    expect(controller.isAnimating()).toBe(false);
    expect(marker.style.transform).toBe(`translateY(${ROW_H * 2}px) scaleY(1)`);
    expect(marker.style.visibility).toBe("visible");

    controller.destroy();
  });

  it("seeds rAF clock on frame 1 (dt = 0) and tracks exact 120 Hz cadence (8.333 ms) within all bounce & settle bands", () => {
    const stepMs = 1000 / 120; // 8.3333 ms
    let scheduledCb: FrameRequestCallback | null = null;
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      scheduledCb = cb;
      return 1;
    });
    const cancelFrame = vi.fn(() => {
      scheduledCb = null;
    });

    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      requestFrame,
      cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H, height: ROW_H });

    // Frame 1 at arbitrary rAF timestamp 1000 ms: seeds clock with dt = 0 (NO fabricated 1/60 jump!)
    const seedCb = scheduledCb!;
    scheduledCb = null;
    seedCb(1000);
    expect(controller.getFrame().top).toBe(0);
    expect(controller.getFrame().scaleY).toBe(1);
    expect(marker.style.transform).toBe("translateY(0px) scaleY(1)");
    expect(scheduledCb).not.toBeNull();

    // Frame 2 at 1000 + 8.3333 ms: advances by exact 120 Hz step (NOT 16.67 ms!)
    const expectedAfter120Hz = stepUnderdampedSpring(
      0,
      0,
      ROW_H,
      SELECTION_BAR_SPRING_OMEGA,
      SELECTION_BAR_SPRING_ZETA,
      1 / 120,
    ).value;
    const expectedAfter60Hz = stepUnderdampedSpring(
      0,
      0,
      ROW_H,
      SELECTION_BAR_SPRING_OMEGA,
      SELECTION_BAR_SPRING_ZETA,
      1 / 60,
    ).value;

    const cb2 = scheduledCb!;
    scheduledCb = null;
    cb2(1000 + stepMs);
    const frame2 = controller.getFrame();
    expect(frame2.bottom - ROW_H).toBeCloseTo(expectedAfter120Hz, 3);
    expect(frame2.bottom - ROW_H).toBeLessThan(expectedAfter60Hz * 0.5);

    // Run remaining 120 Hz frames to settle and verify overshoot, rebound, settle, and scaleY bands
    let t = 1000 + stepMs;
    let frames = 2;
    let maxOver = 0;
    let maxOverScale = 1;
    let maxScale = frame2.scaleY;
    let maxRebound = 0;
    let secondOver = 0;
    let enteredOver = false;
    let enteredRebound = false;

    while (controller.isAnimating() && frames < 60) {
      t += stepMs;
      frames++;
      const cb = scheduledCb!;
      scheduledCb = null;
      cb(t);
      const f = controller.getFrame();
      if (f.scaleY > maxScale) maxScale = f.scaleY;
      const signed = f.bottom - ROW_H * 2;
      if (!enteredRebound && signed > maxOver) {
        maxOver = signed;
        maxOverScale = f.scaleY;
      }
      if (signed > 0.5) enteredOver = true;
      if (enteredOver && signed < 0) {
        enteredRebound = true;
        if (-signed > maxRebound) maxRebound = -signed;
      }
      if (enteredRebound && signed > 0 && signed > secondOver) secondOver = signed;
    }

    const physicsMs = (frames - 1) * stepMs;
    const wallMs = frames * stepMs;
    expect(controller.isAnimating()).toBe(false);
    expect(maxOver).toBeGreaterThanOrEqual(MIN_OVERSHOOT_PX);
    expect(maxOver).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
    expect(maxRebound).toBeGreaterThan(0);
    expect(maxRebound).toBeLessThanOrEqual(MAX_REBOUND_PX);
    expect(secondOver).toBe(0);
    expect(physicsMs).toBeGreaterThanOrEqual(220);
    expect(physicsMs).toBeLessThanOrEqual(260);
    expect(wallMs).toBeGreaterThanOrEqual(220);
    expect(wallMs).toBeLessThanOrEqual(260);
    expect(maxScale).toBeGreaterThan(1.15);
    expect(maxScale).toBeLessThanOrEqual(1.5);
    expect(maxOverScale).toBeLessThanOrEqual(1.05);
    expect(marker.style.transform).toBe(`translateY(${ROW_H}px) scaleY(1)`);

    controller.destroy();
  });

  it("ignores skewed nowFn() on mid-flight setTarget() and clamps backward/negative rAF dt to 0 without rewinding clock", () => {
    let skewedNowMs = 5000;
    let scheduledCb: FrameRequestCallback | null = null;
    const requestFrame = vi.fn((cb: FrameRequestCallback) => {
      scheduledCb = cb;
      return 1;
    });
    const cancelFrame = vi.fn(() => {
      scheduledCb = null;
    });

    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: () => skewedNowMs,
      requestFrame,
      cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H, height: ROW_H });

    // Seed frame at rAF t = 1000 ms (dt = 0)
    let cb = scheduledCb!;
    scheduledCb = null;
    cb(1000);
    expect(controller.getFrame().top).toBe(0);

    // Advance 1 frame at rAF t = 1016.67 ms
    cb = scheduledCb!;
    scheduledCb = null;
    cb(1016.67);
    const frameBeforeRetarget = controller.getFrame();
    expect(frameBeforeRetarget.top).toBeGreaterThan(0);

    // Mid-flight setTarget with wildly skewed nowFn() (5050 ms ahead of rAF 1016.67 ms):
    // must add ZERO extra step and must NOT write nowFn() into lastFrameTimeMs!
    skewedNowMs = 5050;
    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    const frameRightAfterRetarget = controller.getFrame();
    expect(frameRightAfterRetarget.top).toBe(frameBeforeRetarget.top);
    expect(frameRightAfterRetarget.bottom).toBe(frameBeforeRetarget.bottom);

    // Backward/non-monotonic rAF timestamp (1012 < 1016.67): dt clamps to 0, zero movement,
    // and lastFrameTimeMs stays at 1016.67 (does NOT rewind to 1012).
    cb = scheduledCb!;
    scheduledCb = null;
    cb(1012);
    expect(controller.getFrame().top).toBe(frameBeforeRetarget.top);
    expect(controller.getFrame().bottom).toBe(frameBeforeRetarget.bottom);
    expect(scheduledCb).not.toBeNull();

    // Next normal rAF at 1033.34 ms advances smoothly by exact 16.67 ms from 1016.67 ms
    const stateCheck = createSelectionBarState();
    retargetSelectionBar(stateCheck, { top: 0, height: ROW_H }, { snap: true });
    retargetSelectionBar(stateCheck, { top: ROW_H, height: ROW_H });
    stepSelectionBar(stateCheck, 16.67 / 1000, true, ROW_H);
    retargetSelectionBar(stateCheck, { top: ROW_H * 2, height: ROW_H });
    const expectedNext = stepSelectionBar(stateCheck, 16.67 / 1000, true, ROW_H);

    cb = scheduledCb!;
    scheduledCb = null;
    cb(1033.34);
    expect(controller.getFrame().top).toBeCloseTo(expectedNext.top, 4);
    expect(controller.getFrame().bottom).toBeCloseTo(expectedNext.bottom, 4);

    controller.destroy();
  });

  it("converges cleanly without stack overflow under synchronous constant-0 rAF stubs without substituting 1/60", () => {
    const syncRaf = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      requestFrame: syncRaf,
      cancelFrame: vi.fn(),
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H * 3, height: ROW_H });

    expect(controller.isAnimating()).toBe(false);
    expect(controller.getFrame().top).toBe(ROW_H * 3);
    expect(controller.getFrame().scaleY).toBe(1);
    // Frame 1 seeds at t=0, frame 2 detects synchronous re-entry with dt=0 and snaps cleanly
    expect(syncRaf.mock.calls.length).toBeLessThanOrEqual(2);

    controller.destroy();
  });
});

describe("transform-only writes, reduced motion & forced-colors behavior", () => {
  it("formats strictly translateY(...) scaleY(...) and writes ONLY transform per frame", () => {
    expect(formatSelectionBarTransform({ top: 152, height: 76 }, 76)).toBe(
      "translateY(152px) scaleY(1)",
    );
    expect(formatSelectionBarTransform({ top: 91.25, height: 95 }, 76)).toBe(
      "translateY(91.25px) scaleY(1.25)",
    );

    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    expect(marker.style.visibility).toBe("visible");
    expect(marker.style.transform).toBe("translateY(0px) scaleY(1)");

    const visibilitySetter = vi.fn();
    const origVisDesc = Object.getOwnPropertyDescriptor(CSSStyleDeclaration.prototype, "visibility");
    Object.defineProperty(marker.style, "visibility", {
      configurable: true,
      get: () => origVisDesc?.get?.call(marker.style) ?? "visible",
      set: (val: string) => {
        visibilitySetter(val);
        origVisDesc?.set?.call(marker.style, val);
      },
    });

    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    for (let i = 0; i < 30 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      expect(marker.style.transform).toMatch(/^translateY\(-?\d+(\.\d+)?px\) scaleY\(\d+(\.\d+)?\)$/);
    }

    expect(visibilitySetter).not.toHaveBeenCalled();

    const forbidden = [
      "top",
      "left",
      "right",
      "bottom",
      "height",
      "width",
      "background",
      "backgroundColor",
      "opacity",
      "transition",
    ] as const;
    for (const prop of forbidden) {
      expect(marker.style[prop]).toBe("");
    }
    expect(marker.style.transform).toBe(`translateY(${ROW_H * 2}px) scaleY(1)`);

    controller.setTarget(null);
    expect(marker.style.visibility).toBe("hidden");

    controller.destroy();
  });

  it("always animates identically even when prefers-reduced-motion: reduce matches", () => {
    stubMatchMedia((query) => query === "(prefers-reduced-motion: reduce)");

    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H * 2, height: ROW_H });

    expect(controller.isAnimating()).toBe(true);
    expect(raf.pendingCount()).toBe(1);

    // Frame 1 seeds rAF clock (dt = 0); frames 2-3 advance ~33 ms mid-flight
    raf.stepFrame(16.67);
    raf.stepFrame(16.67);
    raf.stepFrame(16.67);
    const mid = controller.getFrame();
    expect(mid.top).toBeGreaterThan(0);
    expect(mid.top).toBeLessThan(ROW_H * 2);
    expect(mid.scaleY).toBeGreaterThan(1.2);
    expect(mid.scaleY).toBeLessThanOrEqual(1.5);

    for (let i = 0; i < 30 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
    }
    expect(controller.isAnimating()).toBe(false);
    expect(marker.style.transform).toBe(`translateY(${ROW_H * 2}px) scaleY(1)`);

    controller.destroy();
  });

  it("keeps bar visible and snaps without animation under forced-colors: active, and resumes animating when disabled", () => {
    let forced = true;
    const mq = stubMatchMedia((query) => query === "(forced-colors: active)" && forced);

    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H });
    controller.setTarget({ top: ROW_H * 2, height: ROW_H });

    expect(controller.isAnimating()).toBe(false);
    expect(raf.requestFrame).not.toHaveBeenCalled();
    expect(marker.style.visibility).toBe("visible");
    expect(marker.style.transform).toBe(`translateY(${ROW_H * 2}px) scaleY(1)`);
    expect(controller.getFrame().visible).toBe(true);
    expect(controller.getFrame().scaleY).toBe(1);

    controller.setTarget(null);
    expect(marker.style.visibility).toBe("hidden");

    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    expect(marker.style.visibility).toBe("visible");

    forced = false;
    mq.triggerChange("(forced-colors: active)");
    controller.setTarget({ top: ROW_H * 4, height: ROW_H });
    expect(controller.isAnimating()).toBe(true);
    expect(raf.pendingCount()).toBe(1);

    controller.destroy();
  });

  it("handles detach/re-attach, updateBaseHeight, and rest-only viewport origin clamping", () => {
    const raf = createFakeRaf();
    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: raf.now,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: ROW_H, height: ROW_H }, { snap: true });

    controller.updateBaseHeight(COMPACT_H);
    controller.setTarget({ top: COMPACT_H, height: COMPACT_H }, { snap: true });
    expect(marker.style.transform).toBe(`translateY(${COMPACT_H}px) scaleY(1)`);

    controller.setTarget({ top: COMPACT_H * 3, height: COMPACT_H });
    expect(raf.pendingCount()).toBe(1);
    controller.detach();
    expect(raf.pendingCount()).toBe(0);

    const freshMarker = document.createElement("span");
    controller.attach(freshMarker, COMPACT_H);
    expect(freshMarker.style.visibility).toBe("visible");
    expect(freshMarker.style.transform).toMatch(/^translateY\(-?\d+(\.\d+)?px\) scaleY\(\d+(\.\d+)?\)$/);

    controller.destroy();
  });
});
