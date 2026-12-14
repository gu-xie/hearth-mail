import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Account, AppConfig } from "../../../contracts";
import { DEFAULT_APP_CONFIG, stripSecretsFromConfig } from "../../settings";
import {
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  aiModeOptions,
  applyAiMode,
  browserGmailSetupApi,
  currentAiMode,
  markOnboardingCompleted,
  preflightPassed,
  profileForMode,
  runPreflight,
  shouldShowFirstRun,
  type PreflightApi,
  type PreflightCheck,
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
});

describe("first-run wizard: AI mode", () => {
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

  it("marks setup completed without touching anything else", () => {
    const done = markOnboardingCompleted(DEFAULT_APP_CONFIG);
    expect(done.onboarding.completed).toBe(true);
    expect(done.classifier).toBe(DEFAULT_APP_CONFIG.classifier);
  });
});

describe("first-run wizard: pre-flight check", () => {
  it("passes with an account, a sync and a healthy classifier", async () => {
    const seen: PreflightCheck[][] = [];
    const checks = await runPreflight(api(), DEFAULT_APP_CONFIG, (c) => seen.push(c));
    expect(checks.map((c) => c.status)).toEqual(["ok", "ok", "ok"]);
    expect(checks[0].detail).toBe("someone@example.test");
    expect(checks[1].detail).toBe("42 threads synced");
    expect(checks[2].detail).toContain("30 ms");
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
        initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        {...props}
      />,
    );

  it("starts on the AI step with privacy badges and both skip routes", () => {
    const html = render();
    expect(html).toContain("Where should AI sorting run?");
    expect(html).toContain('aria-current="step"');
    expect(html).toContain("Stays on this Mac");
    expect(html).toContain("Stays on your network");
    expect(html).toContain("Explore the demo inbox");
    expect(html).toContain("Skip setup");
    expect(html).toContain("data-tauri-drag-region");
  });

  it("asks for the OAuth client before Gmail sign-in", () => {
    const html = render({ initialStep: "mail" });
    expect(html).toContain("Connect your Gmail");
    expect(html).toContain("client_secret_….json");
    expect(html).toMatch(/disabled="">Connect Gmail/);
    expect(html).toContain("Not now — explore the demo inbox");
  });

  it("lists connected accounts and lets the user continue", () => {
    const html = render({ initialStep: "mail", accounts: [account] });
    expect(html).toContain("someone@example.test");
    expect(html).not.toContain("hearth-dropzone");
    expect(html).not.toMatch(/disabled="">Continue/);
  });

  it("keeps Open my inbox disabled while the check runs", () => {
    const html = render({ initialStep: "check", accounts: [account] });
    expect(html).toContain("Pre-flight check");
    expect(html).toMatch(/disabled="">Open my inbox/);
  });
});
