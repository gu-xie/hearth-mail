// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Account, AppConfig, GmailOAuthClientStatus } from "../../../contracts";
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

const configuredClientStatus: GmailOAuthClientStatus = {
  configured: true,
  source: "keychain",
  client_id_hint: "0000…apps.googleusercontent.com",
  has_client_secret: true,
  project_id: "hearth-test",
};

const noop = () => {};
const saveEcho = async (cfg: AppConfig) => cfg;

function api(overrides: Partial<PreflightApi> = {}): PreflightApi {
  return {
    listAccounts: async () => [account],
    triggerSync: async () => ({ threads_upserted: 42 }),
    checkAccountConnection: async () => ({ email: "someone@example.test", latency_ms: 140 }),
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

  it("normalizes initialStep with no-setup IMAP mail picker as default", () => {
    expect(normalizeFirstRunStep()).toBe("mail");
    expect(normalizeFirstRunStep("mail")).toBe("mail");
    expect(normalizeFirstRunStep("mail", EMPTY_GMAIL_CLIENT_STATUS)).toBe("mail");
    expect(normalizeFirstRunStep("mail", configuredClientStatus)).toBe("mail");
    expect(normalizeFirstRunStep("oauth", configuredClientStatus)).toBe("oauth");
    expect(normalizeFirstRunStep("gmail")).toBe("gmail");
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

  it("defaults to local on fresh installs and preserves existing saved cloud configs", () => {
    expect(defaultClassifierChoice(DEFAULT_APP_CONFIG)).toBe("local");
    expect(
      defaultClassifierChoice({
        ...DEFAULT_APP_CONFIG,
        privacy: { ...DEFAULT_APP_CONFIG.privacy, local_only_mode: true },
      }),
    ).toBe("local");
    // Existing saved install using Jev Cloud keeps its choice
    expect(
      defaultClassifierChoice({
        ...DEFAULT_APP_CONFIG,
        onboarding: { completed: true },
        classifier: { ...DEFAULT_APP_CONFIG.classifier, active: "jev" },
      }),
    ).toBe("cloud");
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
    expect(checks[1].detail).toBe("Mailbox reachable in 140 ms · syncing in the background.");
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

  it("never waits on the full sync: probes Gmail and starts the sync in the background", async () => {
    const started: string[] = [];
    const checks = await runPreflight(
      api({
        listAccounts: async () => [account, { ...account, id: "acct-2", email: "two@example.test" }],
        // A sync that never settles must not hold the preflight.
        triggerSync: (id) => {
          started.push(id);
          return new Promise(() => {});
        },
        checkAccountConnection: async (id) => ({
          email: null,
          latency_ms: id === "acct-2" ? 300 : 90,
        }),
      }),
      DEFAULT_APP_CONFIG,
      noop,
    );
    expect(started).toEqual([account.id, "acct-2"]);
    expect(checks[1]).toMatchObject({
      status: "ok",
      detail: "2 mailboxes reachable in 300 ms · syncing in the background.",
    });
    expect(preflightPassed(checks)).toBe(true);
  });

  it("ignores background sync errors", async () => {
    const checks = await runPreflight(
      api({ triggerSync: async () => Promise.reject(new Error("quota")) }),
      DEFAULT_APP_CONFIG,
      noop,
    );
    await Promise.resolve();
    expect(checks[1].status).toBe("ok");
  });

  it("fails when Gmail does not answer the probe but only warns when the AI server is down", async () => {
    const syncFails = await runPreflight(
      api({ checkAccountConnection: async () => Promise.reject(new Error("token expired")) }),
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

  it("starts on Step 1 (Mail account provider picker) with 4-step stepper and 0 Cloud Console steps", () => {
    const html = render();
    expect(html).toContain("Connect your mail");
    expect(html).toContain("hearth-emblem");
    expect(html).toContain("Gmail");
    expect(html).toContain("Google Workspace");
    expect(html).toContain("iCloud");
    expect(html).toContain("Fastmail");
    expect(html).toContain("Yahoo");
    expect(html).toContain("Other IMAP");
    expect(html).toContain("Use Google sign-in (Advanced)");
    expect(html).not.toContain("client_secret_….json");
    expect(html).not.toContain("Google Cloud checklist");
    expect(html).toContain("Skip mail for now");
    expect(html).toContain("Explore demo inbox");
    expect(html).toContain("Explore the demo inbox");
    expect(html).toContain("Skip setup");
    expect(html).toContain("data-tauri-drag-region");
    expect(html).toContain('aria-current="step"');
    expect(html).not.toContain("data-palette=");

    // Default step order: Mail account -> Classifier -> Intelligence -> Ready
    const mailPos = html.indexOf(">Mail account<");
    const classifierPos = html.indexOf(">Classifier<");
    const intelPos = html.indexOf(">Intelligence<");
    const readyPos = html.indexOf(">Ready<");
    expect(mailPos).toBeGreaterThan(-1);
    expect(classifierPos).toBeGreaterThan(mailPos);
    expect(intelPos).toBeGreaterThan(classifierPos);
    expect(readyPos).toBeGreaterThan(intelPos);
  });

  it("renders Advanced Google OAuth step with collapsed checklist and Workspace Internal guidance when entered", () => {
    const html = render({ initialStep: "oauth" });
    expect(html).toContain("Set up Google OAuth");
    expect(html).toContain("client_secret_….json");
    expect(html).toContain("Show the Google Cloud checklist (about 5 minutes)");
    expect(html).toContain("Bring-your-own Internal client");
    expect(html).not.toContain("hearth-checklist-steps");
    expect(html).not.toContain("Connect Gmail");
    expect(html).toMatch(/disabled="">Continue to Gmail sign-in/);
    expect(html).toContain("Back to providers");
  });

  it("shows green ready state on Step 1 (oauth) when client is configured", () => {
    const html = render({
      initialStep: "oauth",
      initialClientStatus: configuredClientStatus,
    });
    expect(html).toContain("Set up Google OAuth");
    expect(html).toContain("Google OAuth client ready in Keychain");
    expect(html).not.toMatch(/disabled="">Continue to Gmail sign-in/);
  });

  it("renders Step 2 (Sign in to Gmail) with OAuth pill, Manage link, and Connect Gmail", () => {
    const html = render({
      initialStep: "gmail",
      initialClientStatus: configuredClientStatus,
    });
    expect(html).toContain("Sign in to Gmail");
    expect(html).toContain("Google OAuth client in Keychain");
    expect(html).toContain("Manage");
    expect(html).not.toMatch(/disabled="">Connect Gmail/);
    expect(html).toContain("Skip for now");
    expect(html).toMatch(/disabled="">Continue to Classifier/);
    expect(html).not.toContain("hearth-dropzone");
  });

  it("lists connected accounts on Step 2 (gmail) with Add another account and enables Continue to Classifier", () => {
    const html = render({
      initialStep: "gmail",
      initialClientStatus: configuredClientStatus,
      accounts: [account],
    });
    expect(html).toContain("someone@example.test");
    expect(html).toContain("Add another account");
    expect(html).not.toContain("Skip for now");
    expect(html).not.toContain("hearth-dropzone");
    expect(html).not.toMatch(/disabled="">Continue to Classifier/);
  });

  it("starts on Mail account provider picker for initialStep='mail' even if an OAuth client exists", () => {
    const html = render({
      initialStep: "mail",
      initialClientStatus: configuredClientStatus,
    });
    expect(html).toContain("Connect your mail");
    expect(html).toContain("Use Google sign-in (Advanced)");
  });

  it("renders AI Classifier with Local first, never preselects or labels Jev Cloud Recommended, and states Hearth hosts no classifier", () => {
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
    expect(html).toContain("Hearth hosts no classifier");
    expect(html).not.toContain("Add one in Settings");
    expect(html).not.toContain("Recommended");
    expect(html).toContain("TypeSafe Jev Cloud");
    expect(html).toContain("On this Mac / Local Network");
    expect(html).toContain("No AI sorting");

    const localPos = html.indexOf("On this Mac / Local Network");
    const jevPos = html.indexOf("TypeSafe Jev Cloud");
    const offPos = html.indexOf("No AI sorting");
    expect(localPos).toBeGreaterThan(-1);
    expect(jevPos).toBeGreaterThan(localPos);
    expect(offPos).toBeGreaterThan(jevPos);

    // On a fresh DEFAULT_APP_CONFIG, Local is preselected and Jev Cloud is NOT preselected
    const freshHtml = render({ initialStep: "classifier", config: DEFAULT_APP_CONFIG });
    expect(freshHtml).not.toContain("Recommended");
    expect(freshHtml).toContain("Hearth hosts no classifier");
    expect(freshHtml).toContain('aria-checked="true" class="hearth-wizard-option-trigger"><span class="hearth-first-run-option-head"><span class="hearth-first-run-option-title">On this Mac / Local Network</span>');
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
    expect(html).toContain("Sends email text");
    expect(html).not.toContain("Sends email text to ");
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

describe("first-run wizard: interactive 5-step flow", () => {
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("walks Google OAuth -> Sign in -> Classifier (Jev Keychain) -> General Intelligence -> Health Check without leaking secrets", async () => {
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
          initialStep="oauth"
          onSaveConfig={async (cfg) => {
            savedConfigs.push(cfg);
            return cfg;
          }}
          onFinish={onFinish}
          onExploreDemo={noop}
          gmailSetupApi={{
            ...browserGmailSetupApi,
            getStatus: async () => configuredClientStatus,
          }}
          preflightApi={api()}
          secretApi={makeSecretApi({
            hasProviderSecret: async () => true,
            setProviderSecret,
          })}
        />,
      );
    });

    // Step 1: Google OAuth -> no step animation yet, checklist collapsed, ready banner shown
    expect(document.querySelector(".hearth-step-enter")).toBeNull();
    expect(document.querySelector(".hearth-checklist-steps")).toBeNull();
    expect(document.body.textContent).toContain("Google OAuth client ready in Keychain");

    const toSignIn = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Continue to Gmail sign-in"),
    )!;
    expect(toSignIn.disabled).toBe(false);
    await act(async () => {
      toSignIn.click();
    });

    // Step 2: Sign in to Gmail
    let stepEl = document.querySelector(".hearth-step-enter");
    expect(stepEl?.getAttribute("data-direction")).toBe("forward");
    expect(document.querySelector("h1")?.textContent).toContain("Sign in to Gmail");
    expect(document.body.textContent).toContain("Google OAuth client in Keychain");
    expect(document.body.textContent).toContain("someone@example.test");

    // Manage link returns to Step 1 (oauth) with direction='back' and doesn't auto-yank away
    const manageBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Manage",
    )!;
    await act(async () => {
      manageBtn.click();
    });
    expect(document.querySelector(".hearth-step-enter")?.getAttribute("data-direction")).toBe("back");
    expect(document.querySelector("h1")?.textContent).toContain("Set up Google OAuth");

    // Continue forward back to Step 2 (gmail) and then Step 3 (classifier)
    await act(async () => {
      [...document.querySelectorAll("button")]
        .find((b) => b.textContent?.includes("Continue to Gmail sign-in"))!
        .click();
    });
    const toClassifier = [...document.querySelectorAll("button")].find((b) =>
      b.textContent?.includes("Continue to Classifier"),
    )!;
    await act(async () => {
      toClassifier.click();
    });

    // Step 3: Classifier defaults to Local on fresh install; user explicitly opts into TypeSafe Jev Cloud
    stepEl = document.querySelector(".hearth-step-enter");
    expect(stepEl?.getAttribute("data-direction")).toBe("forward");
    const localRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("On this Mac / Local Network"),
    ) as HTMLButtonElement;
    expect(localRadio.getAttribute("aria-checked")).toBe("true");

    const jevRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("TypeSafe Jev Cloud"),
    ) as HTMLButtonElement;
    expect(jevRadio.getAttribute("aria-checked")).toBe("false");
    await act(async () => {
      jevRadio.click();
    });

    const disclosure = document.querySelector<HTMLElement>(
      '[data-testid="cloud-classifier-disclosure"]',
    )!;
    expect(disclosure).not.toBeNull();
    expect(disclosure.textContent).toContain("TypeSafe Jev Cloud");
    expect(disclosure.textContent).toContain("Hearth hosts no classifier");
    expect(disclosure.textContent).toContain("straight from your Mac");
    expect(disclosure.textContent).toContain("subject");
    expect(disclosure.textContent).toContain("1,200");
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

    // Step 4: General Intelligence -> select Cloud OpenAI-Compatible API and save secret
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

    // Step 5: Health Check passes -> Open Hearth Mail completes onboarding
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

  it("enables Open Hearth Mail when an account is connected even if Gmail does not answer the probe", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const onFinish = vi.fn();

    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          initialStep="check"
          onSaveConfig={saveEcho}
          onFinish={onFinish}
          onExploreDemo={noop}
          gmailSetupApi={browserGmailSetupApi}
          preflightApi={api({
            checkAccountConnection: async () => {
              throw new Error(
                "provider error (gmail): Gmail API returned HTTP 403: Quota exceeded",
              );
            },
          })}
          secretApi={makeSecretApi()}
        />,
      );
    });

    expect(document.body.textContent).toContain("sync keeps retrying");
    expect(document.body.textContent).toContain("Rate limited");
    expect(document.body.textContent).not.toContain("Your mail server didn't answer just now");
    expect(document.querySelector('[data-testid="preflight-reconnect-btn"]')).toBeNull();
    const openBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Open Hearth Mail",
    ) as HTMLButtonElement;
    expect(openBtn).toBeTruthy();
    expect(openBtn.disabled).toBe(false);
    await act(async () => {
      openBtn.click();
    });
    expect(onFinish).toHaveBeenCalledTimes(1);
  });

  it("shows 'Your mail server didn't answer just now' only for real timeouts, and Reconnect for dead tokens", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    // 1. Real timeout -> shows "Your mail server didn't answer just now", no Reconnect button
    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          initialStep="check"
          onSaveConfig={saveEcho}
          onFinish={noop}
          onExploreDemo={noop}
          gmailSetupApi={browserGmailSetupApi}
          preflightApi={api({
            checkAccountConnection: async () => {
              throw new Error("request timed out after 10s");
            },
          })}
          secretApi={makeSecretApi()}
        />,
      );
    });
    expect(document.body.textContent).toContain("Your mail server didn't answer just now");
    expect(document.querySelector('[data-testid="preflight-reconnect-btn"]')).toBeNull();

    // 2. Dead token -> shows Reconnect button opening Hearth Google sign-in #103, no timeout copy
    const startGmailLogin = vi.fn(async () => ({
      provider: "gmail" as const,
      authorize_url: "https://accounts.google.com/o/oauth2/v2/auth?login_hint=someone%40example.test",
      loopback_redirect_uri: "http://127.0.0.1:43123/oauth/callback",
      state: "s",
    }));
    const openUrl = vi.fn(async () => {});
    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          initialStep="check"
          initialClientStatus={{ ...EMPTY_GMAIL_CLIENT_STATUS, hearth_oauth_available: true }}
          onSaveConfig={saveEcho}
          onFinish={noop}
          onExploreDemo={noop}
          gmailSetupApi={{ ...browserGmailSetupApi, startGmailLogin, openUrl }}
          preflightApi={api({
            checkAccountConnection: async () => ({
              email: account.email,
              latency_ms: 0,
              error_kind: "auth_dead_token",
              reconnect_required: true,
            }),
          })}
          secretApi={makeSecretApi()}
        />,
      );
    });
    expect(document.body.textContent).not.toContain("Your mail server didn't answer just now");
    const reconnectBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="preflight-reconnect-btn"]',
    )!;
    expect(reconnectBtn).toBeTruthy();
    await act(async () => {
      reconnectBtn.click();
    });
    expect(startGmailLogin).toHaveBeenCalledWith("hearth", account.id);
    expect(openUrl).toHaveBeenCalled();
  });

  it("jumps from Step 1 (mail) to Classifier on Skip mail for now and returns to mail on Back", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    await act(async () => {
      root!.render(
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
        />,
      );
    });

    const skipMail = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Skip mail for now",
    )!;
    await act(async () => {
      skipMail.click();
    });

    expect(document.querySelector("h1")?.textContent).toContain("Choose your AI Classifier");
    expect(document.querySelector(".hearth-step-enter")?.getAttribute("data-direction")).toBe("forward");

    const backBtn = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Back",
    )!;
    await act(async () => {
      backBtn.click();
    });

    expect(document.querySelector("h1")?.textContent).toContain("Connect your mail");
    expect(document.querySelector(".hearth-step-enter")?.getAttribute("data-direction")).toBe("back");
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

  it("blocks activating Cloud AI in the wizard when no API key is entered and enables only after key entry", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="app"></div>';
    root = createRoot(document.getElementById("app")!);

    const onSaveConfig = vi.fn(saveEcho);
    const setProviderSecret = vi.fn(async () => {});

    await act(async () => {
      root!.render(
        <FirstRunWizard
          config={DEFAULT_APP_CONFIG}
          accounts={[account]}
          initialStep="classifier"
          onSaveConfig={onSaveConfig}
          onFinish={noop}
          onExploreDemo={noop}
          gmailSetupApi={browserGmailSetupApi}
          preflightApi={api()}
          secretApi={makeSecretApi({
            hasProviderSecret: async () => false,
            setProviderSecret,
          })}
        />,
      );
    });

    // Opt into TypeSafe Jev Cloud without any key stored in Keychain
    const jevRadio = [...document.querySelectorAll('[role="radio"]')].find((el) =>
      el.textContent?.includes("TypeSafe Jev Cloud"),
    ) as HTMLButtonElement;
    await act(async () => {
      jevRadio.click();
    });

    const disclosure = document.querySelector<HTMLElement>(
      '[data-testid="cloud-classifier-disclosure"]',
    )!;
    expect(disclosure.textContent).toContain("TypeSafe Jev Cloud");
    expect(disclosure.textContent).toContain("Hearth hosts no classifier");
    expect(disclosure.textContent).toContain("subject");
    expect(disclosure.textContent).toContain("1,200");

    // Continue button is disabled when no API key is entered -> cloud cannot activate
    const toGeneral = [...document.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Continue to General Intelligence",
    ) as HTMLButtonElement;
    expect(toGeneral.disabled).toBe(true);
    expect(onSaveConfig).not.toHaveBeenCalled();

    // Enter user's own API key -> Continue enables and saves key to Keychain
    const jevInput = document.querySelector<HTMLInputElement>(
      'input[aria-label="Jev API key"]',
    )!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(jevInput, "user-own-jev-key");
      jevInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(toGeneral.disabled).toBe(false);

    await act(async () => {
      toGeneral.click();
    });
    expect(setProviderSecret).toHaveBeenCalledWith("hearth.jev", "user-own-jev-key");
    expect(onSaveConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        classifier: expect.objectContaining({ active: "jev" }),
      }),
    );
  });
});
