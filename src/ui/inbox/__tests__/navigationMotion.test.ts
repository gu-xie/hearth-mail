// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SELECTION_BAR_LEADING_OMEGA,
  SELECTION_BAR_MAX_STRETCH_RATIO,
  SELECTION_BAR_SPRING_CONFIG,
  SELECTION_BAR_SPRING_ZETA,
  SELECTION_BAR_TRAILING_OMEGA,
  computeSelectionBarFrame,
  createSelectionBarController,
  createSelectionBarState,
  formatSelectionBarTransform,
  noteNavigation,
  retargetSelectionBar,
  stepCriticallyDampedSpring,
  stepSelectionBar,
  takeNavigationHint,
  type SelectionBarFrame,
} from "../navigationMotion";

const ROW_H = 76;
const COMPACT_H = 60;
const FRAME_DT = 1 / 60;
const MAX_OVERSHOOT_PX = 2.0;

function simulateMove(
  fromTop: number,
  toTop: number,
  height = ROW_H,
  dt = FRAME_DT,
  maxSteps = 120,
): { frames: SelectionBarFrame[]; settleMs: number } {
  const state = createSelectionBarState();
  retargetSelectionBar(state, { top: fromTop, height }, { snap: true });
  retargetSelectionBar(state, { top: toTop, height });

  const frames: SelectionBarFrame[] = [computeSelectionBarFrame(state, height)];
  let elapsedMs = 0;

  for (let i = 0; i < maxSteps; i++) {
    elapsedMs += dt * 1000;
    const frame = stepSelectionBar(state, dt, true, height);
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

describe("accent-bar spring configuration & 1D analytical integrator", () => {
  it("exports critically damped spring parameters with leading faster than trailing and 1.5x max stretch", () => {
    expect(SELECTION_BAR_SPRING_ZETA).toBe(1.0);
    expect(SELECTION_BAR_SPRING_CONFIG.zeta).toBe(1.0);
    expect(SELECTION_BAR_LEADING_OMEGA).toBeGreaterThan(SELECTION_BAR_TRAILING_OMEGA);
    expect(SELECTION_BAR_MAX_STRETCH_RATIO).toBe(1.5);
    expect(SELECTION_BAR_SPRING_CONFIG.maxStretchRatio).toBe(1.5);

    for (const spring of [
      SELECTION_BAR_SPRING_CONFIG.leading,
      SELECTION_BAR_SPRING_CONFIG.trailing,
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
        const next = stepCriticallyDampedSpring(
          value,
          velocity,
          target,
          SELECTION_BAR_TRAILING_OMEGA,
          dt,
        );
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

describe("light spring settle time (~160-200 ms) & strict overshoot bound (<= 2 px)", () => {
  it("settles single-step downward and upward moves (default & compact) in 160-200 ms with <= 2 px overshoot", () => {
    for (const h of [ROW_H, COMPACT_H]) {
      const down = simulateMove(0, h, h);
      expect(down.settleMs).toBeGreaterThanOrEqual(160);
      expect(down.settleMs).toBeLessThanOrEqual(200);
      for (const frame of down.frames) {
        expect(frame.top).toBeGreaterThanOrEqual(-MAX_OVERSHOOT_PX);
        expect(frame.top).toBeLessThanOrEqual(h + MAX_OVERSHOOT_PX);
        expect(frame.bottom).toBeLessThanOrEqual(h * 2);
      }
      const lastDown = down.frames[down.frames.length - 1];
      expect(lastDown.top).toBe(h);
      expect(lastDown.height).toBe(h);
      expect(lastDown.scaleY).toBe(1);
      expect(lastDown.settled).toBe(true);

      const up = simulateMove(h * 3, h * 2, h);
      expect(up.settleMs).toBeGreaterThanOrEqual(160);
      expect(up.settleMs).toBeLessThanOrEqual(200);
      for (const frame of up.frames) {
        expect(frame.top).toBeGreaterThanOrEqual(h * 2);
        expect(frame.bottom).toBeLessThanOrEqual(h * 4 + MAX_OVERSHOOT_PX);
      }
      const lastUp = up.frames[up.frames.length - 1];
      expect(lastUp.top).toBe(h * 2);
      expect(lastUp.height).toBe(h);
      expect(lastUp.scaleY).toBe(1);
      expect(lastUp.settled).toBe(true);
    }
  });

  it("settles multi-row jumps (2, 3, 5 rows) in 160-200 ms and never overshoots > 2 px even on 20-row jumps", () => {
    for (const rows of [2, 3, 5, 20]) {
      const targetTop = rows * ROW_H;
      const down = simulateMove(0, targetTop, ROW_H);
      if (rows <= 5) {
        expect(down.settleMs).toBeGreaterThanOrEqual(160);
        expect(down.settleMs).toBeLessThanOrEqual(200);
      }
      for (const frame of down.frames) {
        expect(frame.bottom - (targetTop + ROW_H)).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
        expect(frame.bottom).toBeLessThanOrEqual(targetTop + ROW_H + 1e-9);
        expect(frame.top).toBeLessThanOrEqual(targetTop + 1e-9);
      }

      const up = simulateMove(targetTop, 0, ROW_H);
      if (rows <= 5) {
        expect(up.settleMs).toBeGreaterThanOrEqual(160);
        expect(up.settleMs).toBeLessThanOrEqual(200);
      }
      for (const frame of up.frames) {
        expect(0 - frame.top).toBeLessThanOrEqual(MAX_OVERSHOOT_PX);
        expect(frame.top).toBeGreaterThanOrEqual(-1e-9);
        expect(frame.bottom).toBeGreaterThanOrEqual(ROW_H - 1e-9);
      }
    }
  });
});

describe("water stretch on accent bar (<= 1.5x height toward destination, contracts back to 1.0x)", () => {
  it("stretches visibly toward destination on 1-row steps and caps smoothly at <= 1.5x on large jumps", () => {
    const peakScale = (rows: number, rowHeight = ROW_H) => {
      const { frames } = simulateMove(0, rows * rowHeight, rowHeight, 1 / 120, 200);
      return Math.max(...frames.map((f) => f.scaleY));
    };

    const s1 = peakScale(1, ROW_H);
    const s1Compact = peakScale(1, COMPACT_H);
    const s2 = peakScale(2, ROW_H);
    const s5 = peakScale(5, ROW_H);
    const s20 = peakScale(20, ROW_H);

    // Visibly elongates on single-row steps (~1.26x)
    expect(s1).toBeGreaterThanOrEqual(1.2);
    expect(s1Compact).toBeGreaterThanOrEqual(1.2);
    // Monotonically approaches 1.5x via smooth tanh saturation, strictly <= 1.5x
    expect(s2).toBeGreaterThan(s1);
    expect(s5).toBeGreaterThan(s2);
    expect(s5).toBeLessThanOrEqual(1.5);
    expect(s20).toBeLessThanOrEqual(1.5);
    expect(s20).toBeGreaterThan(1.48);
  });

  it("enforces scaleY <= 1.5 across every 16.67 ms frame on 10+ row jumps (0 <-> 12, 0 <-> 15, 0 <-> 50) including controller auto-scroll", () => {
    const parseScaleY = (transform: string): number => {
      const m = /scaleY\(([0-9.]+)\)/.exec(transform);
      expect(m).not.toBeNull();
      return Number(m![1]);
    };

    for (const h of [ROW_H, COMPACT_H]) {
      for (const rows of [12, 15, 50]) {
        const down = simulateMove(0, rows * h, h, FRAME_DT, 120);
        const up = simulateMove(rows * h, 0, h, FRAME_DT, 120);

        for (const run of [down, up]) {
          let maxScaleY = 0;
          for (const frame of run.frames) {
            expect(frame.scaleY).toBeLessThanOrEqual(1.5);
            const renderedScale = parseScaleY(formatSelectionBarTransform(frame, h));
            expect(renderedScale).toBeLessThanOrEqual(1.5);
            if (renderedScale > maxScaleY) maxScaleY = renderedScale;
          }
          expect(maxScaleY).toBeGreaterThan(1.49);
          expect(maxScaleY).toBeLessThanOrEqual(1.5);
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

    // Jump down 14 rows with viewport scrolled to bottom
    const scrollBottom = 14 * ROW_H + ROW_H - 600;
    controller.updateViewport(scrollBottom, scrollBottom + 600);
    controller.setTarget({ top: 14 * ROW_H, height: ROW_H });

    let maxDownScale = 0;
    for (let i = 0; i < 40 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const scale = parseScaleY(marker.style.transform);
      expect(scale).toBeLessThanOrEqual(1.5);
      if (scale > maxDownScale) maxDownScale = scale;
    }
    expect(maxDownScale).toBeLessThanOrEqual(1.5);
    expect(marker.style.transform).toBe(`translateY(${14 * ROW_H}px) scaleY(1)`);

    // Jump back up 14 rows to top
    controller.updateViewport(0, 600);
    controller.setTarget({ top: 0, height: ROW_H });

    let maxUpScale = 0;
    for (let i = 0; i < 40 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      const scale = parseScaleY(marker.style.transform);
      expect(scale).toBeLessThanOrEqual(1.5);
      if (scale > maxUpScale) maxUpScale = scale;
    }
    expect(maxUpScale).toBeLessThanOrEqual(1.5);
    expect(marker.style.transform).toBe("translateY(0px) scaleY(1)");

    controller.destroy();
  });

  it("anchors stretch at leading edge in both downward and upward moves and contracts to 1.0x on settle", () => {
    const down = simulateMove(0, ROW_H * 2, ROW_H);
    const midDown = down.frames[2]; // ~33 ms
    const downBottomProgress = (midDown.bottom - ROW_H) / (ROW_H * 2);
    const downTopProgress = midDown.top / (ROW_H * 2);
    expect(downBottomProgress).toBeGreaterThan(downTopProgress);
    expect(midDown.scaleY).toBeGreaterThan(1.2);
    expect(midDown.scaleY).toBeLessThanOrEqual(1.5);
    expect(down.frames[down.frames.length - 1].scaleY).toBe(1);

    const up = simulateMove(ROW_H * 2, 0, ROW_H);
    const midUp = up.frames[2];
    const upTopProgress = (ROW_H * 2 - midUp.top) / (ROW_H * 2);
    const upBottomProgress = (ROW_H * 3 - midUp.bottom) / (ROW_H * 2);
    expect(upTopProgress).toBeGreaterThan(upBottomProgress);
    expect(midUp.scaleY).toBeGreaterThan(1.2);
    expect(midUp.scaleY).toBeLessThanOrEqual(1.5);
    expect(up.frames[up.frames.length - 1].scaleY).toBe(1);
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

describe("mid-flight retargeting, key mashing, auto-repeat snap & WKWebView guard", () => {
  it("retargets mid-flight in the same direction with velocity continuity and single rAF loop", () => {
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

    for (let i = 0; i < 30 && controller.isAnimating(); i++) {
      raf.stepFrame(16.67);
      expect(controller.getFrame().bottom).toBeLessThanOrEqual(ROW_H * 9 + 1e-6);
    }
    expect(controller.isAnimating()).toBe(false);
    expect(raf.pendingCount()).toBe(0);
    expect(controller.getFrame().top).toBe(ROW_H * 8);
    expect(controller.getFrame().scaleY).toBe(1);

    controller.destroy();
  });

  it("reverses smoothly mid-flight with 0 px visual discontinuity even when tanh-saturated", () => {
    const state = createSelectionBarState();
    retargetSelectionBar(state, { top: 0, height: ROW_H }, { snap: true });
    // Large jump so tanh saturation is strongly engaged mid-flight
    retargetSelectionBar(state, { top: ROW_H * 6, height: ROW_H });

    stepSelectionBar(state, FRAME_DT, true, ROW_H);
    const frameBeforeFlip = stepSelectionBar(state, FRAME_DT, true, ROW_H);
    expect(frameBeforeFlip.scaleY).toBeGreaterThan(1.45);
    expect(frameBeforeFlip.scaleY).toBeLessThanOrEqual(1.5);

    // Reverse back up to row 0 mid-flight
    retargetSelectionBar(state, { top: 0, height: ROW_H });
    const frameAfterFlip = computeSelectionBarFrame(state, ROW_H);

    // Zero visual discontinuity across the leading-edge anchor flip
    expect(frameAfterFlip.top).toBeCloseTo(frameBeforeFlip.top, 2);
    expect(frameAfterFlip.bottom).toBeCloseTo(frameBeforeFlip.bottom, 2);
    expect(frameAfterFlip.direction).toBe(-1);

    let frame = frameAfterFlip;
    for (let i = 0; i < 60 && !frame.settled; i++) {
      frame = stepSelectionBar(state, FRAME_DT, true, ROW_H);
      expect(frame.top).toBeGreaterThanOrEqual(-1e-9);
      expect(frame.scaleY).toBeLessThanOrEqual(1.5 + 1e-6);
    }
    expect(frame.settled).toBe(true);
    expect(frame.top).toBe(0);
    expect(frame.scaleY).toBe(1);
  });

  it("prevents overshoot (> 2 px) on mid-flight shortening retargets (0 -> 10 -> 8 and 10 -> 0 -> 2)", () => {
    const downState = createSelectionBarState();
    retargetSelectionBar(downState, { top: 0, height: ROW_H }, { snap: true });
    retargetSelectionBar(downState, { top: ROW_H * 10, height: ROW_H });
    stepSelectionBar(downState, FRAME_DT, true, ROW_H);
    stepSelectionBar(downState, FRAME_DT, true, ROW_H);

    const shortDownTop = ROW_H * 8;
    retargetSelectionBar(downState, { top: shortDownTop, height: ROW_H });
    let downFrame = computeSelectionBarFrame(downState, ROW_H);
    for (let i = 0; i < 60 && !downFrame.settled; i++) {
      downFrame = stepSelectionBar(downState, FRAME_DT, true, ROW_H);
      expect(downFrame.bottom).toBeLessThanOrEqual(shortDownTop + ROW_H + 1e-9);
    }
    expect(downFrame.settled).toBe(true);
    expect(downFrame.top).toBe(shortDownTop);

    const upState = createSelectionBarState();
    retargetSelectionBar(upState, { top: ROW_H * 10, height: ROW_H }, { snap: true });
    retargetSelectionBar(upState, { top: 0, height: ROW_H });
    stepSelectionBar(upState, FRAME_DT, true, ROW_H);
    stepSelectionBar(upState, FRAME_DT, true, ROW_H);

    const shortUpTop = ROW_H * 2;
    retargetSelectionBar(upState, { top: shortUpTop, height: ROW_H });
    let upFrame = computeSelectionBarFrame(upState, ROW_H);
    for (let i = 0; i < 60 && !upFrame.settled; i++) {
      upFrame = stepSelectionBar(upState, FRAME_DT, true, ROW_H);
      expect(upFrame.top).toBeGreaterThanOrEqual(shortUpTop - 1e-9);
    }
    expect(upFrame.settled).toBe(true);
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

    // Start an animated move, then auto-repeat takes over with snap: true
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

    const marker = document.createElement("span");
    const controller = createSelectionBarController({
      now: () => nowMs,
      requestFrame,
      cancelFrame,
      isForcedColors: () => false,
    });
    controller.attach(marker, ROW_H);
    controller.setTarget({ top: 0, height: ROW_H }, { snap: true });
    controller.setTarget({ top: ROW_H, height: ROW_H });

    nowMs = 116;
    const cb1 = scheduledCb!;
    scheduledCb = null;
    cb1(116);

    nowMs = 126;
    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    const frameAtRetarget = controller.getFrame();

    // Behind vsync timestamp (124 <= 126): must NOT inject a fake 16.67 ms lurch
    const cb2 = scheduledCb!;
    scheduledCb = null;
    cb2(124);
    expect(controller.getFrame().top).toBe(frameAtRetarget.top);
    expect(controller.getFrame().bottom).toBe(frameAtRetarget.bottom);
    expect(scheduledCb).not.toBeNull();

    // Next normal vsync at 142 ms advances smoothly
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
    expect(syncRaf.mock.calls.length).toBeLessThan(20);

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

    // Spy on visibility setter during animation frames — must not even be rewritten per frame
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
    for (let i = 0; i < 20 && controller.isAnimating(); i++) {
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

    // Clearing selection toggles visibility to hidden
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

    raf.stepFrame(16.67);
    raf.stepFrame(16.67);
    const mid = controller.getFrame();
    expect(mid.top).toBeGreaterThan(0);
    expect(mid.top).toBeLessThan(ROW_H * 2);
    expect(mid.scaleY).toBeGreaterThan(1.2);
    expect(mid.scaleY).toBeLessThanOrEqual(1.5);

    for (let i = 0; i < 20 && controller.isAnimating(); i++) {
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

    // Bar MUST remain visible (for system Highlight CSS) and snapped with zero rAF
    expect(controller.isAnimating()).toBe(false);
    expect(raf.requestFrame).not.toHaveBeenCalled();
    expect(marker.style.visibility).toBe("visible");
    expect(marker.style.transform).toBe(`translateY(${ROW_H * 2}px) scaleY(1)`);
    expect(controller.getFrame().visible).toBe(true);
    expect(controller.getFrame().scaleY).toBe(1);

    // Null target still hides the bar under forced-colors
    controller.setTarget(null);
    expect(marker.style.visibility).toBe("hidden");

    controller.setTarget({ top: ROW_H * 2, height: ROW_H });
    expect(marker.style.visibility).toBe("visible");

    // Toggling forced-colors off resumes normal animated glides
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

    // Density switch updates base height cleanly
    controller.updateBaseHeight(COMPACT_H);
    controller.setTarget({ top: COMPACT_H, height: COMPACT_H }, { snap: true });
    expect(marker.style.transform).toBe(`translateY(${COMPACT_H}px) scaleY(1)`);

    // Detach cancels active rAF and re-attach restores current state cleanly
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
