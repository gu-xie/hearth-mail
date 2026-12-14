// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AppConfig } from "../../../contracts";
import { DEFAULT_APP_CONFIG, stripSecretsFromConfig } from "../../settings";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  aiModeOptions,
  applyAiMode,
  applyClassifierChoice,
  applyDraftingChoice,
  browserGmailSetupApi,
  currentAiMode,
  defaultClassifierChoice,
  markOnboardingCompleted,
  normalizeFirstRunStep,
  preflightPassed,
  profileForMode,
  runPreflight,
  shouldShowFirstRun,
  type PreflightApi,
  type PreflightCheck,
  type SecretApi,
} from "../index";

const account: Account = {
  id: "acc-1",
  provider: "gmail",
  email: "someone@example.test",
  display_name: null,
  created_at: "2026-12-14T00:00:00Z",
  updated_at: "2026-12-14T00:00:00Z",
};

const noop = () => {};
const saveEcho = async (cfg: AppConfig) => cfg;

function api(overrides: Partial<PreflightApi> = {}): PreflightApi {
  return {
    listAccounts: async () => [account],
    triggerSync: async () => ({ threads_upserted: 42 }),
    checkClassifierHealth: async () => ({ status: "healthy", latency_ms: 30 }),
    hasProviderSecret: async () => true,
    ...overrides,
  };
}

function makeSecretApi(overrides: Partial<SecretApi> = {}): SecretApi {
  return {
    hasProviderSecret: async () => false,
    setProviderSecret: async () => {},
    ...overrides,
  };
}

describe("first-run wizard: when to show it", () => {
  it("shows only on a fresh install with no accounts", () => {
    expect(shouldShowFirstRun(DEFAULT_APP_CONFIG, [])).toBe(true);
    expect(shouldShowFirstRun(DEFAULT_APP_CONFIG, [account])).toBe(false);
    expect(shouldShowFirstRun(markOnboardingCompleted(DEFAULT_APP_CONFIG), [])).toBe(false);
  });

  it("treats configs from older builds (no [onboarding]) as not completed", () => {
    const legacy = { ...DEFAULT_APP_CONFIG } as Partial<AppConfig>;
    delete legacy.onboarding;
    expect(shouldShowFirstRun(legacy as AppConfig, [])).toBe(true);
    expect(stripSecretsFromConfig(legacy as AppConfig).onboarding).toEqual({
      completed: false,
    });
  });

  it("normalizes legacy initialStep='ai' to 'classifier' and defaults to 'mail'", () => {
    expect(normalizeFirstRunStep()).toBe("mail");
    expect(normalizeFirstRunStep("ai")).toBe("classifier");
    expect(normalizeFirstRunStep("classifier")).toBe("classifier");
    expect(normalizeFirstRunStep("general")).toBe("general");
    expect(normalizeFirstRunStep("check")).toBe("check");
  });
});

describe("first-run wizard: AI mode & config helpers", () => {
  it("maps each mode to the stock profile by its privacy scope", () => {
    expect(profileForMode(DEFAULT_APP_CONFIG, "this_mac")).toBe("local");
    expect(profileForMode(DEFAULT_APP_CONFIG, "network")).toBe("strix");
    expect(profileForMode(DEFAULT_APP_CONFIG, "cloud")).toBe("jev");
    expect(profileForMode(DEFAULT_APP_CONFIG, "off")).toBe("off");
    expect(currentAiMode(DEFAULT_APP_CONFIG)).toBe("this_mac");
  });

  it("finds a renamed profile and reports modes with no profile", () => {
    const { strix, ...rest } = DEFAULT_APP_CONFIG.classifier.profiles;
    const cfg: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        profiles: { ...rest, homelab: { ...strix, base_url: "http://192.168.1.20:8081" } },
      },
    };
    expect(profileForMode(cfg, "network")).toBe("homelab");

    const noLan: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: { ...DEFAULT_APP_CONFIG.classifier, profiles: rest },
    };
    const network = aiModeOptions(noLan).find((o) => o.mode === "network");
    expect(network?.profileId).toBeNull();
    expect(() => applyAiMode(noLan, "network", false)).toThrow(/No AI profile/);
  });

  it("switches the active classifier, falls back only to off and stores local-only", () => {
    const next = applyAiMode(
      {
        ...DEFAULT_APP_CONFIG,
        classifier: {
          ...DEFAULT_APP_CONFIG.classifier,
          fallback: ["jev", "off"],
          compare: { enabled: true, primary: "local", secondary: "jev" },
        },
      },
      "network",
      true,
    );
    expect(next.classifier.active).toBe("strix");
    expect(next.classifier.fallback).toEqual(["off"]);
    expect(next.classifier.compare?.enabled).toBe(false);
    expect(next.privacy.local_only_mode).toBe(true);

    expect(applyAiMode(DEFAULT_APP_CONFIG, "off", false).classifier.fallback).toEqual([]);
  });

  it("refuses cloud AI while local-only mode is on", () => {
    expect(() => applyAiMode(DEFAULT_APP_CONFIG, "cloud", true)).toThrow(/Local-only/);
    expect(applyAiMode(DEFAULT_APP_CONFIG, "cloud", false).classifier.active).toBe("jev");
  });

  it("recommends Jev Cloud by default when not in local-only mode", () => {
    expect(defaultClassifierChoice(DEFAULT_APP_CONFIG)).toBe("cloud");
    expect(
      defaultClassifierChoice({
        ...DEFAULT_APP_CONFIG,
        privacy: { ...DEFAULT_APP_CONFIG.privacy, local_only_mode: true },
      }),
    ).toBe("local");
  });

  it("applies Classifier choices cleanly without storing secrets in config", () => {
    const cloud = applyClassifierChoice(DEFAULT_APP_CONFIG, {
      choice: "cloud",
      localOnly: false,
    });
    expect(cloud.classifier.active).toBe("jev");
    expect(cloud.classifier.fallback).toEqual(["off"]);
    expect(cloud.privacy.local_only_mode).toBe(false);
    expect(JSON.stringify(cloud)).not.toContain("api_key");

    const local = applyClassifierChoice(DEFAULT_APP_CONFIG, {
      choice: "local",
      localOnly: true,
      localBaseUrl: "http://192.168.1.50:8081",
      localModel: "qwen2.5:7b",
    });
    expect(local.classifier.active).toBe("local");
    expect(local.classifier.profiles.local).toEqual({
      kind: "jev_compatible",
      base_url: "http://192.168.1.50:8081",
      model: "qwen2.5:7b",
      keychain_item: null,
    });
    expect(local.privacy.local_only_mode).toBe(true);

    const off = applyClassifierChoice(DEFAULT_APP_CONFIG, {
      choice: "off",
      localOnly: false,
    });
    expect(off.classifier.active).toBe("off");
    expect(off.classifier.fallback).toEqual([]);
  });

  it("applies General Intelligence (drafting) choices cleanly without secrets in config", () => {
    const local = applyDraftingChoice(DEFAULT_APP_CONFIG, {
      choice: "local",
      localBaseUrl: "http://127.0.0.1:1234/v1",
      localModel: "llama3.2:8b",
    });
    expect(local.drafting.active).toBe("local");
    expect(local.drafting.profiles.local).toEqual({
      kind: "openai_compatible",
      base_url: "http://127.0.0.1:1234/v1",
      model: "llama3.2:8b",
      keychain_item: null,
    });

    const cloud = applyDraftingChoice(DEFAULT_APP_CONFIG, {
      choice: "cloud",
      cloudBaseUrl: "https://api.openai.com/v1",
      cloudModel: "gpt-4o-mini",
      cloudKeychainItem: "hearth.draft.cloud",
    });
    expect(cloud.drafting.active).toBe("cloud");
    expect(cloud.drafting.profiles.cloud).toEqual({
      kind: "openai_compatible",
      base_url: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      keychain_item: "hearth.draft.cloud",
    });
    expect(JSON.stringify(cloud)).not.toContain("sk-");

    const localOnly = {
      ...DEFAULT_APP_CONFIG,
      privacy: { ...DEFAULT_APP_CONFIG.privacy, local_only_mode: true },
    };
    expect(() =>
      applyDraftingChoice(localOnly, {
        choice: "cloud",
        cloudBaseUrl: "https://api.openai.com/v1",
        cloudModel: "gpt-4o-mini",
      }),
    ).toThrow(/Local-only/);

    const off = applyDraftingChoice(cloud, { choice: "off" });
    expect(off.drafting.active).toBe("off");
    expect(off.drafting.fallback).toEqual([]);
  });

  it("marks setup completed without touching anything else", () => {
    const done = markOnboardingCompleted(DEFAULT_APP_CONFIG);
    expect(done.onboarding.completed).toBe(true);
    expect(done.classifier).toBe(DEFAULT_APP_CONFIG.classifier);
  });
});

describe("first-run wizard: pre-flight check", () => {
  it("passes with an account, a sync, a healthy classifier, and drafting status", async () => {
    const seen: PreflightCheck[][] = [];
    const checks = await runPreflight(api(), DEFAULT_APP_CONFIG, (c) => seen.push(c));
    expect(checks.map((c) => c.status)).toEqual(["ok", "ok", "ok", "ok"]);
    expect(checks[0].detail).toBe("someone@example.test");
    expect(checks[1].detail).toBe("42 threads synced");
    expect(checks[2].detail).toContain("30 ms");
    expect(checks[3].detail).toContain("Drafting manually");
    expect(preflightPassed(checks)).toBe(true);
    expect(seen.length).toBeGreaterThan(2);
  });

  it("fails without an account and skips the sync", async () => {
    let synced = false;
    const checks = await runPreflight(
      api({
        listAccounts: async () => [],
        triggerSync: async () => {
          synced = true;
          return { threads_upserted: 0 };
        },
      }),
      DEFAULT_APP_CONFIG,
      noop,
    );
    expect(synced).toBe(false);
    expect(checks[0].status).toBe("fail");
    expect(checks[1].status).toBe("fail");
    expect(preflightPassed(checks)).toBe(false);
  });

  it("fails on a sync error but only warns when the AI server is down", async () => {
    const syncFails = await runPreflight(
      api({ triggerSync: async () => Promise.reject(new Error("token expired")) }),
      DEFAULT_APP_CONFIG,
      noop,
    );
    expect(syncFails[1]).toMatchObject({ status: "fail", detail: "token expired" });
    expect(preflightPassed(syncFails)).toBe(false);

    const aiDown = await runPreflight(
      api({
        checkClassifierHealth: async () => ({
          status: "unavailable",
          message: "connection refused",
        }),
      }),
      DEFAULT_APP_CONFIG,
      noop,
    );
    expect(aiDown[2]).toMatchObject({ status: "warn", detail: "connection refused" });
    expect(preflightPassed(aiDown)).toBe(true);
  });

  it("does not contact any AI server when sorting is off", async () => {
    let contacted = false;
    const checks = await runPreflight(
      api({
        checkClassifierHealth: async () => {
          contacted = true;
          return { status: "healthy" };
        },
      }),
      applyAiMode(DEFAULT_APP_CONFIG, "off", false),
      noop,
    );
    expect(contacted).toBe(false);
    expect(checks[2]).toMatchObject({ status: "ok", detail: "AI sorting is off." });
  });
});

describe("first-run wizard: rendering", () => {
  const render = (props: Partial<Parameters<typeof FirstRunWizard>[0]> = {}) =>
    renderToStaticMarkup(
      <FirstRunWizard
        config={DEFAULT_APP_CONFIG}
        accounts={[]}
        onSaveConfig={saveEcho}
        onFinish={noop}
        onExploreDemo={noop}
        gmailSetupApi={browserGmailSetupApi}
        preflightApi={api()}
        secretApi={makeSecretApi()}
        initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        {...props}
      />,
    );

  it("starts on Mail Connectivity with hero emblem, 4-step stepper, and skip routes", () => {
    const html = render();
    expect(html).toContain("Connect your inbox");
    expect(html).toContain("hearth-emblem");
    expect(html).toContain("client_secret_….json");
    expect(html).toMatch(/disabled="">Connect Gmail/);
    expect(html).toContain("Continue to AI Classifier");
    expect(html).toContain("Skip for now");
    expect(html).toContain("Explore demo inbox");
    expect(html).toContain("Explore the demo inbox");
    expect(html).toContain("Skip setup");
    expect(html).toContain("data-tauri-drag-region");
    expect(html).toContain('aria-current="step"');

    // Step order: Mail -> Classifier -> Intelligence -> Ready
    const mailPos = html.indexOf(">Mail<");
    const classifierPos = html.indexOf(">Classifier<");
    const intelPos = html.indexOf(">Intelligence<");
    const readyPos = html.indexOf(">Ready<");
    expect(mailPos).toBeGreaterThan(-1);
    expect(classifierPos).toBeGreaterThan(mailPos);
    expect(intelPos).toBeGreaterThan(classifierPos);
    expect(readyPos).toBeGreaterThan(intelPos);
  });

  it("lists connected accounts and enables Continue to AI Classifier", () => {
    const html = render({ accounts: [account] });
    expect(html).toContain("someone@example.test");
    expect(html).not.toContain("hearth-dropzone");
    expect(html).not.toMatch(/disabled="">Continue to AI Classifier/);
  });

  it("renders AI Classifier with Jev Cloud first and zero dead Settings-only cards", () => {
    const bareConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: {
        ...DEFAULT_APP_CONFIG.classifier,
        active: "off",
        profiles: {
          off: { kind: "off", base_url: null, model: null, keychain_item: null },
        },
      },
    };
    const html = render({ initialStep: "classifier", config: bareConfig });
    expect(html).toContain("Choose your AI Classifier");
    expect(html).not.toContain("Add one in Settings");
    expect(html).toContain("Jev Cloud");
    expect(html).toContain("Recommended");
    expect(html).toContain("Sends email text to api.jev.ai");
    expect(html).toContain("On this Mac / Local Network");
    expect(html).toContain("No AI sorting");

    const jevPos = html.indexOf("Jev Cloud");
    const localPos = html.indexOf("On this Mac / Local Network");
    const offPos = html.indexOf("No AI sorting");
    expect(jevPos).toBeGreaterThan(-1);
    expect(localPos).toBeGreaterThan(jevPos);
    expect(offPos).toBeGreaterThan(localPos);
  });

  it("supports backwards-compatible initialStep='ai' by showing Classifier step", () => {
    const html = render({ initialStep: "ai" });
    expect(html).toContain("Choose your AI Classifier");
    expect(html).toContain("Jev Cloud");
  });

  it("renders General Intelligence options with URL-computed privacy badges", () => {
    const html = render({ initialStep: "general" });
    expect(html).toContain("Set up General Intelligence");
    expect(html).toContain("Local / LAN Server");
    expect(html).toContain("Cloud OpenAI-Compatible API");
    expect(html).toContain("Sends email text to api.openai.com");
    expect(html).toContain("Off — draft manually");
  });

  it("keeps Open Hearth Mail disabled while the health check runs", () => {
    const html = render({ initialStep: "check", accounts: [account] });
    expect(html).toContain("Ready &amp; Health Check");
    expect(html).toContain("someone@example.test");
    expect(html).toContain("AI Classifier");
    expect(html).toContain("General Intelligence");
    expect(html).toMatch(/disabled="">Open Hearth Mail/);
  });
});

describe("first-run wizard: interactive 4-step flow", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("walks Mail -> Classifier (Jev Keychain) -> General Intelligence -> Health Check without leaking secrets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const savedConfigs: AppConfig[] = [];
    const setProviderSecret = vi.fn(async () => {});
    const onFinish = vi.fn();

    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          onSaveConfig={async (cfg) => {
            savedConfigs.push(cfg);
            return cfg;
          }}
          onFinish={onFinish}
          onExploreDemo={noop}
          gmailSetupApi={browserGmailSetupApi}
          preflightApi={api()}
          secretApi={makeSecretApi({
            hasProviderSecret: async () => true,
            setProviderSecret,
          })}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        />,
      );
    });

    // Step 1: Mail -> no step animation yet
    expect(document.querySelector(".hearth-step-enter")).toBeNull();
    const toClassifier = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue to AI Classifier",
    )!;
    await act(async () => {
      toClassifier.click();
    });

    // Step 2: Classifier (Jev Cloud default + Stored in Keychain)
    const stepEl = document.querySelector(".hearth-step-enter");
    expect(stepEl?.getAttribute("data-direction")).toBe("forward");
    expect(document.body.textContent).toContain("Stored in Keychain");

    const jevInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Jev API key"]',
    )!;
    expect(jevInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(jevInput, "jev-secret-xyz");
      jevInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const toGeneral = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue to General Intelligence",
    )!;
    await act(async () => {
      toGeneral.click();
    });

    expect(setProviderSecret).toHaveBeenCalledWith("hearth.jev", "jev-secret-xyz");
    expect(savedConfigs[0].classifier.active).toBe("jev");
    expect(JSON.stringify(savedConfigs[0])).not.toContain("jev-secret-xyz");

    // Step 3: General Intelligence -> select Cloud OpenAI-Compatible API and save secret
    const cloudDraftRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Cloud OpenAI-Compatible API"),
    ) as HTMLButtonElement;
    await act(async () => {
      cloudDraftRadio.click();
    });

    const cloudKeyInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Cloud drafting API key"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(cloudKeyInput, "sk-test-secret-999");
      cloudKeyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const toCheck = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue to Health Check",
    )!;
    await act(async () => {
      toCheck.click();
    });

    expect(setProviderSecret).toHaveBeenCalledWith("hearth.draft.cloud", "sk-test-secret-999");
    expect(savedConfigs[1].drafting.active).toBe("cloud");
    expect(JSON.stringify(savedConfigs[1])).not.toContain("sk-test-secret-999");

    // Step 4: Health Check passes -> Open Hearth Mail completes onboarding
    const openBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Open Hearth Mail",
    ) as HTMLButtonElement;
    expect(openBtn.disabled).toBe(false);
    await act(async () => {
      openBtn.click();
    });

    expect(savedConfigs[2].onboarding.completed).toBe(true);
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("navigates back with data-direction='back' and enforces local-only mode", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          initialStep="classifier"
          onSaveConfig={saveEcho}
          onFinish={noop}
          onExploreDemo={noop}
          gmailSetupApi={browserGmailSetupApi}
          preflightApi={api()}
          secretApi={makeSecretApi()}
          initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        />,
      );
    });

    // Enable local-only mode -> Jev Cloud radio becomes disabled and selection moves to Local
    const localOnlySwitch = document.querySelector<HTMLButtonElement>(
      'button[aria-label="Local-only mode"]',
    )!;
    await act(async () => {
      localOnlySwitch.click();
    });

    const jevRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Jev Cloud"),
    ) as HTMLButtonElement;
    expect(jevRadio.disabled).toBe(true);

    // Go forward to General Intelligence -> Cloud OpenAI-Compatible API is disabled
    const toGeneral = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue to General Intelligence",
    )!;
    await act(async () => {
      toGeneral.click();
    });

    const cloudDraftRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("Cloud OpenAI-Compatible API"),
    ) as HTMLButtonElement;
    expect(cloudDraftRadio.disabled).toBe(true);

    // Navigate back -> direction='back'
    const backBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Back",
    )!;
    await act(async () => {
      backBtn.click();
    });
    expect(document.querySelector(".hearth-step-enter")?.getAttribute("data-direction")).toBe("back");
    expect(document.querySelector("h1")?.textContent).toContain("Choose your AI Classifier");
  });
});
