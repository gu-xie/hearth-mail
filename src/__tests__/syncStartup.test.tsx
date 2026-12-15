// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hearthApi, HEARTH_EVENTS } from "../contracts";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_CONFIG, BROWSER_DEMO_THREADS } from "../demoFallback";
import { App } from "../App";

const handlers = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }) }));

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
  vi.spyOn(hearthApi, "listNetworkLog").mockRejectedValue(new Error("log unavailable"));
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
});
afterEach(() => { act(() => root.unmount()); delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("loads mail despite a failed network log and preserves successful accounts when another sync fails", async () => {
  const trigger = vi.spyOn(hearthApi, "triggerSync").mockImplementation(async (id) => {
    if (id === BROWSER_DEMO_ACCOUNTS[0].id) throw new Error("offline");
    return { account_id: id, threads_upserted: 1, messages_upserted: 1, synced_at: "2026-12-14T12:00:00Z" };
  });
  await act(async () => { root.render(<App />); });
  expect(document.body.textContent).toContain(BROWSER_DEMO_ACCOUNTS[0].display_name!);
  expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="Sync now"]')!.click(); });
  expect(trigger).toHaveBeenCalledTimes(BROWSER_DEMO_ACCOUNTS.length);
  expect(document.body.textContent).toContain("Sync failed · showing cached mail");
  expect(document.body.textContent).toContain("Q4 Architecture Review — Sync Latency Budget");
});

it("clears a failed background sync without dropping mail and recovers on success", async () => {
  await act(async () => { root.render(<App />); });
  const progress = handlers.get(HEARTH_EVENTS.SYNC_PROGRESS)!;
  const emit = (phase: string) => act(async () => {
    progress({ payload: {
      account_id: BROWSER_DEMO_ACCOUNTS[0].id, phase, processed: 0,
      done: phase !== "syncing", updated_at: "2026-12-14T12:00:00Z",
    } });
  });
  await emit("syncing");
  expect(document.documentElement.dataset.tauri).toBe("true");
  expect(document.querySelector('[data-testid="list-sync-footer"]')?.textContent).toBe("Syncing 1 account…");
  expect(document.querySelector(".sync-feedback")).toBeNull();
  await emit("failed");
  expect(document.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
  expect(document.body.textContent).toContain("Sync failed · showing cached mail");
  expect(document.querySelector("[data-thread-id]")).not.toBeNull();
  await emit("syncing");
  await emit("complete");
  expect(document.querySelector('[data-testid="list-sync-footer"]')).toBeNull();
  expect(document.body.textContent).not.toContain("Sync failed");
});
