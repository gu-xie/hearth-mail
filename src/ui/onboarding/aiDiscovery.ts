import {
  hearthApi,
  type AiDiscoveryResult,
  type AiServerKind,
  type AppConfig,
  type DiscoveredAiServer,
} from "../../contracts";
import { isTauriRuntime } from "./gmailSetup";
import { deviceNoun } from "../shared/platform";

/** What a discovered model is used for. */
export type DiscoveryUse = "classification" | "drafting";

export interface AiDiscoveryApi {
  /** Scans this Mac (no host) or one LAN host. */
  discover: (host?: string | null) => Promise<AiDiscoveryResult>;
}

export const tauriAiDiscoveryApi: AiDiscoveryApi = {
  discover: (host) => hearthApi.discoverAiServers(host),
};

export const browserAiDiscoveryApi: AiDiscoveryApi = {
  discover: () =>
    Promise.reject(new Error("AI server discovery is available in the Hearth Mail desktop app.")),
};

export function defaultAiDiscoveryApi(): AiDiscoveryApi {
  return isTauriRuntime() ? tauriAiDiscoveryApi : browserAiDiscoveryApi;
}

const KIND_SLUG: Record<AiServerKind, string> = {
  ollama: "ollama",
  lm_studio: "lmstudio",
  llama_cpp: "llamacpp",
  vllm: "vllm",
  openai_compatible: "openai",
};

function normalizeUrl(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "").toLowerCase();
}

/** `ollama-mac`, `llamacpp-lan`, … with `-2`, `-3` added when the id is taken. */
function newProfileId(existing: Iterable<string>, server: DiscoveredAiServer): string {
  const taken = new Set(existing);
  const where = server.badge.scope === "on_this_mac" ? "mac" : "lan";
  const base = `${KIND_SLUG[server.kind]}-${where}`;
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

/**
 * Points sorting or drafting at a discovered model. Reuses a profile that already has the same
 * URL (updating its model) or adds a new one, then makes it active. Never stores secrets and
 * never touches other profiles.
 */
export function applyDiscoveredServer(
  config: AppConfig,
  server: DiscoveredAiServer,
  model: string,
  use: DiscoveryUse,
): { config: AppConfig; profileId: string } {
  if (!server.models.includes(model)) {
    throw new Error(`${server.label} at ${server.base_url} does not list the model “${model}”.`);
  }
  if (server.badge.is_cloud) {
    throw new Error(`Discovered servers must be on this ${deviceNoun()} or your local network.`);
  }

  if (use === "classification") {
    const url = server.classifier_url;
    const profiles = config.classifier.profiles;
    const reuse = Object.keys(profiles)
      .sort()
      .find(
        (id) =>
          profiles[id].kind === "jev_compatible" &&
          normalizeUrl(profiles[id].base_url) === normalizeUrl(url),
      );
    const profileId = reuse ?? newProfileId(Object.keys(profiles), server);
    return {
      profileId,
      config: {
        ...config,
        classifier: {
          ...config.classifier,
          active: profileId,
          fallback: config.classifier.fallback.filter((id) => id !== profileId),
          profiles: {
            ...profiles,
            [profileId]: {
              kind: "jev_compatible",
              base_url: url,
              model,
              keychain_item: profiles[profileId]?.keychain_item ?? null,
            },
          },
        },
      },
    };
  }

  const url = server.drafting_url;
  const profiles = config.drafting.profiles;
  const reuse = Object.keys(profiles)
    .sort()
    .find(
      (id) =>
        profiles[id].kind === "openai_compatible" &&
        normalizeUrl(profiles[id].base_url) === normalizeUrl(url),
    );
  const profileId = reuse ?? newProfileId(Object.keys(profiles), server);
  return {
    profileId,
    config: {
      ...config,
      drafting: {
        ...config.drafting,
        active: profileId,
        fallback: config.drafting.fallback.filter((id) => id !== profileId),
        profiles: {
          ...profiles,
          [profileId]: {
            kind: "openai_compatible",
            base_url: url,
            model,
            keychain_item: profiles[profileId]?.keychain_item ?? null,
          },
        },
      },
    },
  };
}

/** Pre-selects the model a profile already uses on this server, else the first one listed. */
export function defaultModelFor(config: AppConfig, server: DiscoveredAiServer): string | null {
  const current = [
    ...Object.values(config.classifier.profiles).filter(
      (p) => normalizeUrl(p.base_url) === normalizeUrl(server.classifier_url),
    ),
    ...Object.values(config.drafting.profiles).filter(
      (p) => normalizeUrl(p.base_url) === normalizeUrl(server.drafting_url),
    ),
  ]
    .map((p) => p.model)
    .find((m): m is string => Boolean(m && server.models.includes(m)));
  return current ?? server.models[0] ?? null;
}

export function describeDiscovery(result: AiDiscoveryResult): string {
  const n = result.servers.length;
  const where = result.badge.scope === "on_this_mac" ? `this ${deviceNoun()}` : result.host;
  if (n === 0) {
    return `No AI servers found on ${where} (tried ${result.probed.length} ${
      result.probed.length === 1 ? "port" : "ports"
    }). Start Ollama, LM Studio or llama.cpp and scan again.`;
  }
  return `Found ${n} AI ${n === 1 ? "server" : "servers"} on ${where}.`;
}
