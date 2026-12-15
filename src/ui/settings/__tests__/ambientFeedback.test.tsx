// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AiClassifierSettings, type ClassifierConnectionTestResult } from "../AiClassifierSettings";
import { DEFAULT_APP_CONFIG } from "../configUtils";
import { FirstRunWizard } from "../../onboarding/FirstRunWizard";
import { browserGmailSetupApi } from "../../onboarding/gmailSetup";

let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it("shows real connection progress and failure before animating its result", async () => {
  let finish!: (result: ClassifierConnectionTestResult) => void;
  const test = vi.fn(() => new Promise<ClassifierConnectionTestResult>((resolve) => { finish = resolve; }));
  act(() => root.render(<AiClassifierSettings config={DEFAULT_APP_CONFIG} onChange={vi.fn()} onTestConnection={test} />));
  const button = Array.from(document.querySelectorAll("button")).find((item) => item.textContent === "Test connection")!;
  act(() => button.click());
  expect(button.textContent).toBe("Testing...");
  expect(document.querySelector(".hearth-connection-result")).toBeNull();
  await act(async () => finish({ profileId: "local", health: { provider_id: "local", status: "unavailable", checked_at: "2026-12-14", message: "offline" } }));
  expect(document.querySelector('[role="status"].hearth-connection-result')?.textContent).toContain("offline");
});

it("animates a setup step only after navigation", async () => {
  act(() => root.render(<FirstRunWizard config={DEFAULT_APP_CONFIG} accounts={[]} initialStep="classifier"
    gmailSetupApi={browserGmailSetupApi} onSaveConfig={async (config) => config} onFinish={vi.fn()} onExploreDemo={vi.fn()} />));
  expect(document.querySelector(".hearth-step-enter")).toBeNull();
  const back = Array.from(document.querySelectorAll("button")).find((button) => button.textContent === "Back")!;
  await act(async () => back.click());
  expect(document.querySelector(".hearth-step-enter h1")?.textContent).toContain("Connect your mail");
  expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("Mail account");
});
