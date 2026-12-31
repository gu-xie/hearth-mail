// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSyncWakeTriggers } from "../useSyncWakeTriggers";
import type { SyncTriggerReason } from "../../contracts";

function Harness({
  enabled,
  throttleMs,
  onlineThrottleMs,
  notify,
}: {
  enabled: boolean;
  throttleMs?: number;
  onlineThrottleMs?: number;
  notify: (reason: SyncTriggerReason) => Promise<void>;
}) {
  useSyncWakeTriggers({ enabled, throttleMs, onlineThrottleMs, notify });
  return null;
}

describe("useSyncWakeTriggers", () => {
  let root: ReturnType<typeof createRoot>;
  let visibilityState: DocumentVisibilityState = "visible";

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T12:00:00Z"));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);
    visibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibilityState,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("triggers notify_sync_trigger on online, focus, and visible visibilitychange with throttling", async () => {
    const notify = vi.fn(async (_reason: SyncTriggerReason) => {});
    await act(async () => {
      root.render(<Harness enabled={true} notify={notify} />);
    });

    // Focus fires immediately
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith("focus");

    // Immediate visibilitychange -> visible within 2s throttle is coalesced
    await act(async () => {
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(notify).toHaveBeenCalledTimes(1);

    // Online is throttled independently so network restoration always fires immediately
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith("online");

    // Hidden visibilitychange never triggers
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
      visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(notify).toHaveBeenCalledTimes(2);

    // Visible visibilitychange after throttle window triggers "visible"
    await act(async () => {
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify).toHaveBeenLastCalledWith("visible");
  });

  it("does nothing when disabled and safely swallows rejected notifications", async () => {
    const notify = vi.fn(async () => {
      throw new Error("bridge unavailable");
    });

    await act(async () => {
      root.render(<Harness enabled={false} notify={notify} />);
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(notify).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<Harness enabled={true} notify={notify} />);
    });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    expect(notify).toHaveBeenCalledWith("online");
  });
});
