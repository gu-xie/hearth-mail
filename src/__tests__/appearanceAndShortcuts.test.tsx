// @vitest-environment jsdom
// @ts-expect-error Vite supplies the raw source for this startup script.
import appearanceScript from "../../public/appearance.js?raw";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CONFIG } from "../demoFallback";
import { App } from "../App";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const data = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
    clear: () => data.clear(),
  });
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("applies cached appearance synchronously and resolves system mode at startup", () => {
  const run = (preference: string | null, systemLight: boolean) => {
    if (preference === null) localStorage.removeItem("hearth.appearance");
    else localStorage.setItem("hearth.appearance", preference);
    vi.stubGlobal("matchMedia", () => ({ matches: systemLight }));
    window.eval(appearanceScript);
    return { ...document.documentElement.dataset };
  };
  expect(run(JSON.stringify({ theme: "system", palette: "pine" }), true)).toMatchObject({ theme: "light", palette: "pine" });
  expect(run(JSON.stringify({ theme: "dark", palette: "hearth" }), true)).toMatchObject({ theme: "dark", palette: "hearth" });
  expect(run("broken", false)).toMatchObject({ theme: "dark", palette: "indigo" });
});

it("persists the L shortcut and handles sync once in the inbox and when compose is open", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  const sync = vi.fn(() => ({ synced_at: "2026-12-14T10:00:00Z" }));
  const press = async (key: string, metaKey = false) => {
    const event = new KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true });
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
    return event;
  };
  try {
    await act(async () => root.render(<App />));
    const initial = document.documentElement.dataset.theme;
    await press("l");
    const next = initial === "dark" ? "light" : "dark";
    expect(document.documentElement.dataset.theme).toBe(next);
    expect(JSON.parse(localStorage.getItem("hearth.appearance")!).theme).toBe(next);
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(document.documentElement.dataset.theme).toBe(next);

    await act(async () => root.unmount());
    mockWindows("main");
    mockIPC((cmd) => {
      if (cmd === "list_accounts") return BROWSER_DEMO_ACCOUNTS.slice(0, 1);
      if (cmd === "get_config") return BROWSER_DEMO_CONFIG;
      if (cmd === "trigger_sync") return sync();
      if (cmd === "plugin:window|scale_factor") return 1;
      if (cmd.startsWith("list_")) return [];
      return null;
    }, { shouldMockEvents: true });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect((await press("r", true)).defaultPrevented).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    await press("c");
    expect(host.querySelector(".compose-modal")).not.toBeNull();
    sync.mockClear();
    expect((await press("r", true)).defaultPrevented).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    host.remove();
  }
});
