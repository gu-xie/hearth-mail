import { useState } from "react";
import type {
  AiDiscoveryResult,
  AppConfig,
  DiscoveredAiServer,
} from "../../contracts";
import { badgeClassForScope } from "../privacy/PrivacyBadge.tsx";
import { Icon } from "../shared/Icon";
import {
  deviceNoun,
  staysOnDeviceLabel,
  whatLeftMyDeviceTitle,
} from "../shared/platform";
import {
  applyDiscoveredServer,
  defaultAiDiscoveryApi,
  defaultModelFor,
  describeDiscovery,
  type AiDiscoveryApi,
  type DiscoveryUse,
} from "./aiDiscovery";
import { errorMessage } from "./gmailSetup";
import "./onboarding.css";

export interface AiServerDiscoveryProps {
  config: AppConfig;
  /** Receives the updated config after "Use for sorting / drafting"; persist it here. */
  onApply: (next: AppConfig, use: DiscoveryUse, profileId: string) => Promise<unknown> | void;
  api?: AiDiscoveryApi;
  /** Results to show initially (tests / SSR). */
  initialResult?: AiDiscoveryResult;
  /** Restricts the per-server action button to one role (e.g. inside a wizard step). */
  useFilter?: DiscoveryUse;
}

/**
 * Finds Ollama, LM Studio, llama.cpp and vLLM servers on this Mac or one LAN host, only when the
 * user clicks Scan, and lets them pick a model for sorting or drafting in one click.
 */
export function AiServerDiscovery({
  config,
  onApply,
  api = defaultAiDiscoveryApi(),
  initialResult,
  useFilter,
}: AiServerDiscoveryProps) {
  const [host, setHost] = useState("");
  const [scanning, setScanning] = useState<"mac" | "host" | null>(null);
  const [result, setResult] = useState<AiDiscoveryResult | null>(initialResult ?? null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scan = async (target: "mac" | "host") => {
    setScanning(target);
    setError(null);
    setNotice(null);
    try {
      setResult(await api.discover(target === "mac" ? null : host));
    } catch (err) {
      setResult(null);
      setError(errorMessage(err));
    } finally {
      setScanning(null);
    }
  };

  const use = async (server: DiscoveredAiServer, model: string, what: DiscoveryUse) => {
    setError(null);
    setNotice(null);
    try {
      const applied = applyDiscoveredServer(config, server, model, what);
      await onApply(applied.config, what, applied.profileId);
      setNotice(
        `${what === "classification" ? "Sorting" : "Drafting"} now uses ${model} on ${
          server.label
        } (profile “${applied.profileId}”).`,
      );
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="hearth-ai-discovery">
      <div className="hearth-ai-discovery-controls">
        <button
          type="button"
          className="hearth-btn small primary"
          disabled={scanning !== null}
          onClick={() => void scan("mac")}
        >
          {scanning === "mac" ? "Scanning…" : `Scan this ${deviceNoun()}`}
        </button>
        <form
          className="hearth-ai-discovery-host"
          onSubmit={(e) => {
            e.preventDefault();
            if (host.trim()) void scan("host");
          }}
        >
          <input
            className="hearth-input hearth-mono"
            type="text"
            value={host}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="LAN host, e.g. 10.110.30.99 or studio.local:8081"
            aria-label="LAN host to scan"
            onChange={(e) => setHost(e.target.value)}
          />
          <button
            type="submit"
            className="hearth-btn small"
            disabled={scanning !== null || !host.trim()}
          >
            {scanning === "host" ? "Scanning…" : "Scan host"}
          </button>
        </form>
      </div>
      <p className="hearth-toggle-desc">
        Checks Ollama (11434), LM Studio (1234), llama.cpp (8080, 8081) and vLLM (8000) only when
        you click. Public hosts are never scanned; each probe shows in {whatLeftMyDeviceTitle()}.
      </p>

      {error && (
        <div role="alert" className="hearth-alert-banner red">
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="hearth-alert-banner green">
          {notice}
        </div>
      )}
      {result && (
        <>
          <p className="hearth-ai-discovery-summary" role="status">
            {describeDiscovery(result)}
          </p>
          <ul className="hearth-ai-server-list">
            {result.servers.map((server) => (
              <ServerRow
                key={server.base_url}
                server={server}
                initialModel={defaultModelFor(config, server)}
                useFilter={useFilter}
                onUse={(model, what) => void use(server, model, what)}
              />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ServerRow({
  server,
  initialModel,
  useFilter,
  onUse,
}: {
  server: DiscoveredAiServer;
  initialModel: string | null;
  useFilter?: DiscoveryUse;
  onUse: (model: string, use: DiscoveryUse) => void;
}) {
  const [model, setModel] = useState<string>(initialModel ?? "");
  const hasModels = server.models.length > 0;
  const showSorting = !useFilter || useFilter === "classification";
  const showDrafting = !useFilter || useFilter === "drafting";

  return (
    <li className="hearth-ai-server-row">
      <div className="hearth-ai-server-head">
        <span className="hearth-ai-server-identity">
          <span className="hearth-ai-server-icon" aria-hidden="true">
            <Icon name="server" size={14} />
          </span>
          <span className="hearth-ai-server-name">{server.label}</span>
        </span>
        <span className={`hearth-badge ${badgeClassForScope(server.badge.scope, server.badge.host)}`}>
          {server.badge.scope === "on_this_mac" && server.badge.label === "Stays on this Mac"
            ? staysOnDeviceLabel()
            : server.badge.label}
        </span>
        <span className="hearth-ai-server-url hearth-mono tabular">
          {server.base_url} · {server.latency_ms} ms
        </span>
      </div>
      {hasModels ? (
        <div className="hearth-ai-server-actions">
          <select
            className="hearth-select hearth-mono"
            aria-label={`Model on ${server.label}`}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          >
            {server.models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
          {showSorting && (
            <button
              type="button"
              className="hearth-btn small"
              disabled={!model}
              onClick={() => onUse(model, "classification")}
            >
              Use for sorting
            </button>
          )}
          {showDrafting && (
            <button
              type="button"
              className="hearth-btn small"
              disabled={!model}
              onClick={() => onUse(model, "drafting")}
            >
              Use for drafting
            </button>
          )}
        </div>
      ) : (
        <p className="hearth-toggle-desc">
          Running, but no models are loaded. Pull or load a model, then scan again.
        </p>
      )}
    </li>
  );
}
