// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { hearthApi } from "../contracts";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_CONFIG } from "../demoFallback";

vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => {} }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }) }));

let root: ReturnType<typeof createRoot>;
const completed = { ...BROWSER_DEMO_CONFIG, onboarding: { completed: true } };
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue([]);
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(completed);
  vi.spyOn(hearthApi, "saveConfig").mockImplementation(async (config) => config);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
});
afterEach(() => { act(() => root.unmount()); delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__; vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find((el) => el.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  await act(async () => { button!.click(); });
}
async function openReset() {
  await act(async () => { root.render(<App />); });
  await act(async () => { document.querySelector<HTMLButtonElement>('.settings-launch-btn')!.click(); });
  await click("Re-run first-run setup");
}

it("requires confirmation, persists the reset, and opens setup with no accounts", async () => {
  await openReset();
  expect(hearthApi.saveConfig).not.toHaveBeenCalled();
  await click("Cancel");
  expect(hearthApi.saveConfig).not.toHaveBeenCalled();
  await click("Re-run first-run setup");
  await click("Confirm reset");
  expect(hearthApi.saveConfig).toHaveBeenCalledWith({ ...completed, onboarding: { completed: false } });
  expect(document.querySelector(".hearth-first-run")).not.toBeNull();
});

it("refreshes accounts, warns and does not open setup or create an account", async () => {
  const add = vi.spyOn(hearthApi, "startOAuthLogin");
  const remove = vi.spyOn(hearthApi, "removeAccount");
  await openReset();
  vi.mocked(hearthApi.listAccounts).mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  await click("Confirm reset");
  expect(hearthApi.saveConfig).toHaveBeenCalledWith({ ...completed, onboarding: { completed: false } });
  expect(document.body.textContent).toContain("Remove your existing accounts in Accounts & Connections");
  expect(document.querySelector(".hearth-first-run")).toBeNull();
  expect(add).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each(["accounts", "save"])("shows %s failure and stays in settings", async (failure) => {
  await openReset();
  if (failure === "accounts") vi.mocked(hearthApi.listAccounts).mockRejectedValue(new Error("accounts unavailable"));
  else vi.mocked(hearthApi.saveConfig).mockRejectedValue(new Error("disk unavailable"));
  await click("Confirm reset");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(failure === "accounts" ? "accounts unavailable" : "disk unavailable");
  expect(document.querySelector(".hearth-first-run")).toBeNull();
  if (failure === "accounts") expect(hearthApi.saveConfig).not.toHaveBeenCalled();
});
