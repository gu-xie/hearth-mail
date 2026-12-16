// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hearthApi, HEARTH_EVENTS } from "../contracts";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_CONFIG, BROWSER_DEMO_FETCHED, BROWSER_DEMO_THREADS } from "../demoFallback";
import { defaultInboxApi } from "../ui/inbox/inboxState";
import { App } from "../App";

const handlers = vi.hoisted(() => new Map<string, (event: { payload: unknown }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }),
}));

let root: ReturnType<typeof createRoot>;
let origGetThread: typeof defaultInboxApi.getThread;
let getThreadMock: ReturnType<typeof vi.fn<NonNullable<typeof defaultInboxApi.getThread>>>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  origGetThread = defaultInboxApi.getThread;
  getThreadMock = vi.fn(async (threadId: string) => {
    const found = BROWSER_DEMO_FETCHED[threadId];
    if (found) return found;
    const thread = BROWSER_DEMO_THREADS.find((t) => t.id === threadId) ?? BROWSER_DEMO_THREADS[0];
    return { thread, messages: [], labels: [] };
  });
  defaultInboxApi.getThread = getThreadMock;
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
});

afterEach(() => {
  defaultInboxApi.getThread = origGetThread;
  act(() => root.unmount());
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("navigates to inbox and opens the clicked notification thread", async () => {
  await act(async () => {
    root.render(<App />);
  });

  const target = BROWSER_DEMO_THREADS[2];
  expect(target).toBeDefined();

  const openHandler = handlers.get(HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD);
  expect(openHandler).toBeDefined();

  await act(async () => {
    openHandler!({
      payload: {
        thread_id: target.id,
        account_id: target.account_id,
      },
    });
  });

  expect(getThreadMock).toHaveBeenCalledWith(target.id);
  const selectedRow = document.querySelector(`[data-thread-id="${target.id}"]`);
  expect(selectedRow).not.toBeNull();
  expect(selectedRow?.getAttribute("aria-selected")).toBe("true");
});
