import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  HEARTH_COMMANDS,
  type AiDiscoveryResult,
  type AppConfig,
  type DiscoveredAiServer,
} from "../../../contracts";
import { AccountsConnectionsSettings, DEFAULT_APP_CONFIG } from "../../settings";
import { setPlatformOverrideForTest } from "../../shared/platform";
import {
  AiServerDiscovery,
  EMPTY_GMAIL_CLIENT_STATUS,
  FirstRunWizard,
  applyAiMode,
  applyDiscoveredServer,
  browserAiDiscoveryApi,
  browserGmailSetupApi,
  defaultModelFor,
  describeDiscovery,
  profileForMode,
} from "../index";

const macBadge = {
  scope: "on_this_mac" as const,
  host: "127.0.0.1",
  label: "Stays on this Mac",
  leaves_device: false,
  is_cloud: false,
};
const lanBadge = {
  scope: "on_your_network" as const,
  host: "192.0.2.10",
  label: "Stays on your network",
  leaves_device: true,
  is_cloud: false,
};

const ollama: DiscoveredAiServer = {
  base_url: "http://127.0.0.1:11434",
  kind: "ollama",
  label: "Ollama",
  models: ["llama3.2:3b", "qwen2.5:7b"],
  latency_ms: 4,
  badge: macBadge,
  classifier_url: "http://127.0.0.1:11434/v1/chat/completions",
  drafting_url: "http://127.0.0.1:11434/v1",
};

const lanLlama: DiscoveredAiServer = {
  base_url: "http://192.0.2.10:8081",
  kind: "llama_cpp",
  label: "llama.cpp",
  models: ["clef-flash"],
  latency_ms: 9,
  badge: lanBadge,
  classifier_url: "http://192.0.2.10:8081/v1/chat/completions",
  drafting_url: "http://192.0.2.10:8081/v1",
};

const emptyServer: DiscoveredAiServer = {
  ...ollama,
  base_url: "http://127.0.0.1:1234",
  kind: "lm_studio",
  label: "LM Studio",
  models: [],
  classifier_url: "http://127.0.0.1:1234/v1/chat/completions",
  drafting_url: "http://127.0.0.1:1234/v1",
};

const result: AiDiscoveryResult = {
  host: "127.0.0.1",
  badge: macBadge,
  probed: ["127.0.0.1:11434", "127.0.0.1:1234", "127.0.0.1:8080", "127.0.0.1:8081", "127.0.0.1:8000"],
  servers: [ollama, emptyServer],
};

describe("AI server discovery: applying a model", () => {
  it("exposes the discovery command", () => {
    expect(HEARTH_COMMANDS.DISCOVER_AI_SERVERS).toBe("discover_ai_servers");
  });

  it("adds a classifier profile for a new server and makes it active", () => {
    const base: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      classifier: { ...DEFAULT_APP_CONFIG.classifier, fallback: ["ollama-mac", "off"] },
    };
    const { config, profileId } = applyDiscoveredServer(base, ollama, "qwen2.5:7b", "classification");
    expect(profileId).toBe("ollama-mac");
    expect(config.classifier.active).toBe("ollama-mac");
    expect(config.classifier.fallback).toEqual(["off"]);
    expect(config.classifier.profiles["ollama-mac"]).toEqual({
      kind: "jev_compatible",
      base_url: "http://127.0.0.1:11434/v1/chat/completions",
      model: "qwen2.5:7b",
      keychain_item: null,
    });
    // Existing profiles are untouched.
    expect(config.classifier.profiles.local).toEqual(DEFAULT_APP_CONFIG.classifier.profiles.local);
    expect(config.drafting).toBe(base.drafting);
  });

  it("reuses a profile with the same URL and only changes its model", () => {
    const first = applyDiscoveredServer(DEFAULT_APP_CONFIG, ollama, "llama3.2:3b", "classification");
    const second = applyDiscoveredServer(first.config, { ...ollama, classifier_url: `${ollama.classifier_url}/` }, "qwen2.5:7b", "classification");
    expect(second.profileId).toBe("ollama-mac");
    expect(Object.keys(second.config.classifier.profiles).filter((id) => id.startsWith("ollama"))).toEqual(["ollama-mac"]);
    expect(second.config.classifier.profiles["ollama-mac"].model).toBe("qwen2.5:7b");
  });

  it("picks a fresh id when the name is taken by another URL", () => {
    const first = applyDiscoveredServer(DEFAULT_APP_CONFIG, lanLlama, "clef-flash", "classification");
    expect(first.profileId).toBe("llamacpp-lan");
    const other = { ...lanLlama, classifier_url: "http://192.0.2.11:8081/v1/chat/completions" };
    const second = applyDiscoveredServer(first.config, other, "clef-flash", "classification");
    expect(second.profileId).toBe("llamacpp-lan-2");
  });

  it("adds an OpenAI-compatible drafting profile, reusing the stock one on the same URL", () => {
    // The stock drafting profile `local` already points at Ollama's /v1.
    const reused = applyDiscoveredServer(DEFAULT_APP_CONFIG, ollama, "llama3.2:3b", "drafting");
    expect(reused.profileId).toBe("local");
    expect(reused.config.drafting.active).toBe("local");
    expect(reused.config.drafting.profiles.local.model).toBe("llama3.2:3b");

    const { config, profileId } = applyDiscoveredServer(DEFAULT_APP_CONFIG, lanLlama, "clef-flash", "drafting");
    expect(profileId).toBe("llamacpp-lan");
    expect(config.drafting.active).toBe("llamacpp-lan");
    expect(config.drafting.profiles["llamacpp-lan"]).toEqual({
      kind: "openai_compatible",
      base_url: "http://192.0.2.10:8081/v1",
      model: "clef-flash",
      keychain_item: null,
    });
    expect(config.classifier).toBe(DEFAULT_APP_CONFIG.classifier);
  });

  it("rejects unknown models and cloud servers", () => {
    expect(() => applyDiscoveredServer(DEFAULT_APP_CONFIG, ollama, "gpt-9", "drafting")).toThrow(/does not list/);
    const cloud = { ...ollama, badge: { ...macBadge, scope: "external_host" as const, is_cloud: true } };
    expect(() => applyDiscoveredServer(DEFAULT_APP_CONFIG, cloud, "qwen2.5:7b", "drafting")).toThrow(/local network/);
  });

  it("pre-selects the model already in use, else the first", () => {
    // Stock drafting `local` uses qwen2.5:7b on Ollama.
    expect(defaultModelFor(DEFAULT_APP_CONFIG, ollama)).toBe("qwen2.5:7b");
    const switched = applyDiscoveredServer(DEFAULT_APP_CONFIG, ollama, "llama3.2:3b", "classification").config;
    expect(defaultModelFor(switched, ollama)).toBe("llama3.2:3b");
    expect(defaultModelFor(DEFAULT_APP_CONFIG, { ...lanLlama, models: ["a", "b"] })).toBe("a");
    expect(defaultModelFor(DEFAULT_APP_CONFIG, emptyServer)).toBeNull();
  });

  it("keeps the discovered profile when the wizard applies its mode", () => {
    const { config } = applyDiscoveredServer(DEFAULT_APP_CONFIG, ollama, "qwen2.5:7b", "classification");
    expect(profileForMode(config, "this_mac")).toBe("ollama-mac");
    expect(applyAiMode(config, "this_mac", true).classifier.active).toBe("ollama-mac");
    expect(profileForMode(config, "network")).toBeNull();
    const mdnsLan: DiscoveredAiServer = {
      ...lanLlama,
      base_url: "http://studio.local:8081",
      classifier_url: "http://studio.local:8081/v1/chat/completions",
      drafting_url: "http://studio.local:8081/v1",
    };
    const { config: withLan } = applyDiscoveredServer(config, mdnsLan, "clef-flash", "classification");
    expect(profileForMode(withLan, "network")).toBe("llamacpp-lan");
  });

  afterEach(() => {
    setPlatformOverrideForTest(null);
  });

  it("summarises the scan using deviceNoun() on Windows while keeping Mac unchanged", () => {
    expect(describeDiscovery(result)).toBe("Found 2 AI servers on this Mac.");
    expect(
      describeDiscovery({ host: "127.0.0.1", badge: macBadge, probed: ["127.0.0.1:11434"], servers: [] }),
    ).toContain("No AI servers found on this Mac (tried 1 port)");
    expect(
      describeDiscovery({ host: "192.0.2.10", badge: lanBadge, probed: ["192.0.2.10:8081"], servers: [] }),
    ).toContain("No AI servers found on 192.0.2.10 (tried 1 port)");

    setPlatformOverrideForTest("windows");
    expect(describeDiscovery(result)).toBe("Found 2 AI servers on this PC.");
    expect(
      describeDiscovery({ host: "127.0.0.1", badge: macBadge, probed: ["127.0.0.1:11434"], servers: [] }),
    ).toContain("No AI servers found on this PC (tried 1 port)");
    expect(describeDiscovery(result)).not.toContain("this Mac");

    const winHtml = renderToStaticMarkup(
      <AiServerDiscovery
        config={DEFAULT_APP_CONFIG}
        onApply={() => {}}
        api={browserAiDiscoveryApi}
        initialResult={{ host: "127.0.0.1", badge: macBadge, probed: ["127.0.0.1:11434"], servers: [] }}
      />,
    );
    expect(winHtml).toContain("Scan this PC");
    expect(winHtml).toContain("No AI servers found on this PC");
    expect(winHtml).not.toContain("this Mac");
  });
});

describe("AI server discovery: rendering", () => {
  it("scans only on click and lists servers with privacy badges and models", () => {
    const idle = renderToStaticMarkup(
      <AiServerDiscovery config={DEFAULT_APP_CONFIG} onApply={() => {}} api={browserAiDiscoveryApi} />,
    );
    expect(idle).toContain("Scan this Mac");
    expect(idle).toContain("Scan host");
    expect(idle).not.toContain("hearth-ai-server-row");

    const html = renderToStaticMarkup(
      <AiServerDiscovery
        config={DEFAULT_APP_CONFIG}
        onApply={() => {}}
        api={browserAiDiscoveryApi}
        initialResult={result}
      />,
    );
    expect(html).toContain("Found 2 AI servers on this Mac.");
    expect(html).toContain("Ollama");
    expect(html).toContain("Stays on this Mac");
    expect(html).toContain("qwen2.5:7b");
    expect(html).toContain("Use for sorting");
    expect(html).toContain("Use for drafting");
    expect(html).toContain("no models are loaded");
  });

  it("appears in Accounts & Connections and in the wizard's AI step", () => {
    const settings = renderToStaticMarkup(
      <AccountsConnectionsSettings
        accounts={[]}
        gmailSetupApi={browserGmailSetupApi}
        initialClientStatus={EMPTY_GMAIL_CLIENT_STATUS}
        config={DEFAULT_APP_CONFIG}
        onConfigChange={() => {}}
        aiDiscoveryApi={browserAiDiscoveryApi}
      />,
    );
    expect(settings).toContain("AI servers on this Mac &amp; your network");
    expect(settings).toContain("Scan this Mac");

    const wizard = renderToStaticMarkup(
      <FirstRunWizard
        config={{
          ...DEFAULT_APP_CONFIG,
          classifier: { ...DEFAULT_APP_CONFIG.classifier, active: "local" },
          privacy: { ...DEFAULT_APP_CONFIG.privacy, local_only_mode: true },
        }}
        initialStep="classifier"
        accounts={[]}
        onSaveConfig={async (c) => c}
        onFinish={() => {}}
        onExploreDemo={() => {}}
        gmailSetupApi={browserGmailSetupApi}
        aiDiscoveryApi={browserAiDiscoveryApi}
      />,
    );
    expect(wizard).toContain("Find an AI server");
    expect(wizard).toContain("Scan this Mac");
  });
});
