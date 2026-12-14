import { useMemo, useState } from "react";
import "./connectionMotion.css";
import {
  hearthApi,
  type AppConfig,
  type ClassifierProfile,
  type ClassifierProfileKind,
  type DecisionResponse,
  type ProviderHealth,
} from "../../contracts";
import { PrivacyBadge, UrlPrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import {
  DEFAULT_JEV_BASE_URL,
  getClassifierProfileEffectiveUrl,
  getClassifierProfilePrivacyBadge,
} from "../privacy/privacyBadge";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { KeychainSecretControl } from "./KeychainSecretControl";
import {
  defaultKeychainItemForProfile,
  deleteClassifierProfile,
  duplicateClassifierProfile,
  isClassifierProfileBlockedByLocalOnly,
  normalizeProfileId,
  sanitizeClassifierProfile,
  upsertClassifierProfile,
} from "./configUtils";

export interface ClassifierConnectionTestResult {
  profileId: string;
  health: ProviderHealth;
  sampleDecision?: DecisionResponse | null;
  error?: string | null;
}

export interface AiClassifierSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  /** Optional custom test runner for dependency injection / previews. */
  onTestConnection?: (
    profileId: string,
  ) => Promise<ClassifierConnectionTestResult>;
  /** True when rendered inside the unified `AiSettings` wrapper. */
  embedded?: boolean;
}

interface EditorState {
  mode: "add" | "edit";
  originalId?: string;
  id: string;
  kind: ClassifierProfileKind;
  base_url: string;
  model: string;
  keychain_item: string;
}

const CLASSIFIER_KINDS: ReadonlyArray<{
  value: ClassifierProfileKind;
  label: string;
}> = [
  { value: "jev", label: "jev (Jev Cloud API)" },
  { value: "jev_compatible", label: "jev_compatible (Clef / Ollama / LAN)" },
  { value: "logprob", label: "logprob (OpenAI Logprobs)" },
  { value: "off", label: "off (Local Rule Fallback)" },
];

export function AiClassifierSettings({
  config,
  onChange,
  onTestConnection,
  embedded = false,
}: AiClassifierSettingsProps) {
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] =
    useState<ClassifierConnectionTestResult | null>(null);
  const [showCompareAdvanced, setShowCompareAdvanced] = useState<boolean>(
    Boolean(config.classifier.compare?.enabled),
  );

  const profileEntries = useMemo(
    () => Object.entries(config.classifier.profiles),
    [config.classifier.profiles],
  );

  const fallbackMeta = useMemo(
    () =>
      profileEntries.map(([id, profile]) => ({
        id,
        model: profile.model,
        badge: getClassifierProfilePrivacyBadge(profile),
      })),
    [profileEntries],
  );

  function openAddEditor() {
    setEditorError(null);
    setEditor({
      mode: "add",
      id: "",
      kind: "jev_compatible",
      base_url: "http://127.0.0.1:11434",
      model: "clef-flash",
      keychain_item: "",
    });
  }

  function openEditEditor(id: string, profile: ClassifierProfile) {
    setEditorError(null);
    setEditor({
      mode: "edit",
      originalId: id,
      id,
      kind: profile.kind,
      base_url: profile.base_url ?? "",
      model: profile.model ?? "",
      keychain_item: profile.keychain_item ?? "",
    });
  }

  function handleSaveEditor(e: React.FormEvent) {
    e.preventDefault();
    if (!editor) return;

    const normalizedId = normalizeProfileId(editor.id);
    if (!normalizedId) {
      setEditorError("Profile ID is required (lowercase letters, digits, - or _).");
      return;
    }
    if (
      (editor.mode === "add" || editor.originalId !== normalizedId) &&
      normalizedId in config.classifier.profiles
    ) {
      setEditorError(`Profile '${normalizedId}' already exists.`);
      return;
    }

    const requiresUrl =
      editor.kind === "jev_compatible" || editor.kind === "logprob";
    const trimmedUrl = editor.base_url.trim();
    if (requiresUrl && !trimmedUrl) {
      setEditorError(`base_url is required for kind '${editor.kind}'.`);
      return;
    }

    const candidateProfile = sanitizeClassifierProfile({
      kind: editor.kind,
      base_url: trimmedUrl || null,
      model: editor.model.trim() || null,
      keychain_item: editor.keychain_item.trim() || null,
    });

    if (
      candidateProfile.kind !== "off" &&
      !getClassifierProfilePrivacyBadge(candidateProfile)
    ) {
      setEditorError("Enter a valid URL (e.g., http://127.0.0.1:11434 or https://api.jev.ai).");
      return;
    }

    const next = upsertClassifierProfile(
      config,
      normalizedId,
      candidateProfile,
      editor.originalId,
    );
    onChange(next);
    setEditor(null);
    setEditorError(null);
  }

  async function handleTestConnection(profileId: string) {
    setTestingId(profileId);
    setTestResult(null);
    try {
      if (onTestConnection) {
        const result = await onTestConnection(profileId);
        setTestResult(result);
        return;
      }

      const health = await hearthApi.checkClassifierHealth(profileId);
      let sampleDecision: DecisionResponse | null = null;
      if (health.status !== "unavailable") {
        try {
          sampleDecision = await hearthApi.classifyThread({
            thread_id: "settings-health-sample",
            subject: "Your receipt from Hearth Cloud #1042",
            body_excerpt: "Total charged: $12.00. View your invoice online.",
            labels: [
              "important",
              "needs-reply",
              "newsletters",
              "receipts",
              "notifications",
            ],
            profile_id: profileId,
          });
        } catch {
          sampleDecision = null;
        }
      }
      setTestResult({ profileId, health, sampleDecision });
    } catch (err) {
      setTestResult({
        profileId,
        health: {
          provider_id: profileId,
          status: "unavailable",
          latency_ms: null,
          message: err instanceof Error ? err.message : String(err),
          checked_at: new Date().toISOString(),
        },
        sampleDecision: null,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingId(null);
    }
  }

  const compare = config.classifier.compare ?? {
    enabled: false,
    primary: config.classifier.active,
    secondary:
      profileEntries.find(([id]) => id !== config.classifier.active)?.[0] ??
      config.classifier.active,
  };

  return (
    <div>
      {embedded ? (
        <div className="hearth-ai-subhead">
          <h2 className="hearth-section-title">Classifier</h2>
          <p className="hearth-toggle-desc">
            Fast email triage &amp; category classification. Privacy badges are
            computed strictly from each endpoint URL—never user-selected. Mirrors{" "}
            <code className="hearth-mono">[classifier]</code> in{" "}
            <code className="hearth-mono">config.toml</code>.
          </p>
        </div>
      ) : (
        <>
          <h1 className="hearth-page-h1">AI Classification</h1>
          <p className="hearth-page-sub">
            Configure classifier providers, fallback order, confidence thresholds, and
            Keychain credentials. Privacy badges are computed strictly from each
            endpoint URL—never user-selected. Mirrors{" "}
            <code className="hearth-mono">[classifier]</code> in{" "}
            <code className="hearth-mono">config.toml</code>.
          </p>
        </>
      )}

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <div>
            <span className="hearth-section-title">Active Provider &amp; Parameters</span>
          </div>
          <span className="hearth-badge hearth-badge-neutral">
            Keychain: com.hearthmail.app
          </span>
        </div>

        <div className="hearth-config-grid" style={{ marginBottom: "var(--space-3)" }}>
          <div className="hearth-config-field">
            <label
              htmlFor="classifier-active-select"
              className="hearth-config-field-label"
            >
              active
            </label>
            <select
              id="classifier-active-select"
              className="hearth-select"
              value={config.classifier.active}
              onChange={(e) =>
                onChange({
                  ...config,
                  classifier: {
                    ...config.classifier,
                    active: e.target.value,
                  },
                })
              }
            >
              {profileEntries.map(([id, prof]) => {
                const blocked = isClassifierProfileBlockedByLocalOnly(
                  config,
                  prof,
                );
                return (
                  <option key={id} value={id} disabled={blocked}>
                    {id} ({prof.kind}
                    {prof.model ? ` · ${prof.model}` : ""})
                    {blocked ? " [Blocked by Local-Only]" : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="classifier-timeout-input"
              className="hearth-config-field-label"
            >
              timeout_ms
            </label>
            <input
              id="classifier-timeout-input"
              type="number"
              min={100}
              max={60000}
              step={100}
              className="hearth-input hearth-tabular"
              value={config.classifier.timeout_ms}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  onChange({
                    ...config,
                    classifier: {
                      ...config.classifier,
                      timeout_ms: Math.round(parsed),
                    },
                  });
                }
              }}
            />
          </div>

          <div
            className="hearth-config-field"
            style={{ gridColumn: "1 / -1" }}
          >
            <label
              htmlFor="classifier-min-confidence-range"
              className="hearth-config-field-label"
            >
              min_confidence ({Math.round(config.classifier.min_confidence * 100)}%)
            </label>
            <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
              <input
                id="classifier-min-confidence-range"
                type="range"
                min={0}
                max={1}
                step={0.05}
                style={{ flex: 1 }}
                value={config.classifier.min_confidence}
                onChange={(e) =>
                  onChange({
                    ...config,
                    classifier: {
                      ...config.classifier,
                      min_confidence: Number(e.target.value),
                    },
                  })
                }
              />
              <input
                type="number"
                aria-label="min_confidence numeric value"
                min={0}
                max={1}
                step={0.05}
                className="hearth-input hearth-tabular"
                style={{ width: "86px" }}
                value={config.classifier.min_confidence}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 0 && v <= 1) {
                    onChange({
                      ...config,
                      classifier: {
                        ...config.classifier,
                        min_confidence: v,
                      },
                    });
                  }
                }}
              />
            </div>
          </div>
        </div>

        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">
              Ask before falling back to cloud
            </div>
            <div className="hearth-toggle-desc">
              Prompts before escalating classification from local/LAN profiles to
              an external host such as <code className="hearth-mono">api.jev.ai</code>.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.classifier.ask_before_cloud_fallback}
            aria-label="Ask before falling back to cloud for classification"
            className={`hearth-switch ${
              config.classifier.ask_before_cloud_fallback ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                classifier: {
                  ...config.classifier,
                  ask_before_cloud_fallback:
                    !config.classifier.ask_before_cloud_fallback,
                },
              })
            }
          />
        </div>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Classifier Profiles ({profileEntries.length})
          </span>
          <button
            type="button"
            className="hearth-btn primary"
            onClick={openAddEditor}
          >
            + Add Profile
          </button>
        </div>

        {profileEntries.map(([id, profile]) => {
          const isActive = config.classifier.active === id;
          const badge = getClassifierProfilePrivacyBadge(profile);
          const blocked = isClassifierProfileBlockedByLocalOnly(config, profile);
          const effectiveUrl = getClassifierProfileEffectiveUrl(profile);

          return (
            <div
              key={id}
              className={`hearth-profile-row ${isActive ? "active" : ""}`}
            >
              <div className="hearth-profile-top">
                <div className="hearth-profile-info">
                  <div className="hearth-profile-title-line">
                    <span className="hearth-profile-id">{id}</span>
                    <span className="hearth-badge hearth-badge-neutral hearth-mono">
                      {profile.kind}
                    </span>
                    {profile.model && (
                      <span className="hearth-badge hearth-badge-neutral">
                        {profile.model}
                      </span>
                    )}
                    {badge && <PrivacyBadge badge={badge} />}
                    {isActive && (
                      <span className="hearth-badge badge-mac">Active</span>
                    )}
                    {blocked && (
                      <span className="hearth-badge badge-cloud">
                        Blocked by Local-Only
                      </span>
                    )}
                  </div>
                  <div className="hearth-profile-url">
                    {effectiveUrl
                      ? `${effectiveUrl}${
                          profile.kind === "jev" && !profile.base_url
                            ? " (default)"
                            : ""
                        }`
                      : "local-rules (no network requests)"}
                  </div>
                </div>

                <div className="hearth-profile-actions">
                  <button
                    type="button"
                    className="hearth-btn small"
                    disabled={testingId === id}
                    onClick={() => void handleTestConnection(id)}
                  >
                    {testingId === id ? "Testing..." : "Test connection"}
                  </button>
                  <button
                    type="button"
                    className={`hearth-btn small ${isActive ? "" : "primary"}`}
                    disabled={isActive || blocked}
                    onClick={() =>
                      onChange({
                        ...config,
                        classifier: { ...config.classifier, active: id },
                      })
                    }
                  >
                    {isActive ? "Selected" : "Use Active"}
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => openEditEditor(id, profile)}
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small"
                    onClick={() => {
                      const dup = duplicateClassifierProfile(config, id);
                      onChange(dup.config);
                    }}
                  >
                    Duplicate
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small danger"
                    disabled={profileEntries.length <= 1}
                    onClick={() =>
                      onChange(deleteClassifierProfile(config, id))
                    }
                  >
                    Delete
                  </button>
                </div>
              </div>

              {profile.kind !== "off" && (
                <KeychainSecretControl
                  itemKey={profile.keychain_item}
                  suggestedItemKey={defaultKeychainItemForProfile(
                    "classifier",
                    id,
                  )}
                  onAssignItemKey={(newItemKey) =>
                    onChange(
                      upsertClassifierProfile(config, id, {
                        ...profile,
                        keychain_item: newItemKey,
                      }),
                    )
                  }
                />
              )}
            </div>
          );
        })}

        {testResult && (
          <div className="hearth-test-box hearth-connection-result" role="status">
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: "var(--space-2)",
                flexWrap: "wrap",
                marginBottom: "var(--space-1)",
              }}
            >
              <span
                style={{
                  color:
                    testResult.health.status === "healthy"
                      ? "var(--green)"
                      : testResult.health.status === "unavailable"
                        ? "var(--red)"
                        : "var(--amber)",
                }}
              >
                [{testResult.profileId}] status={testResult.health.status}
                {testResult.health.latency_ms !== null &&
                testResult.health.latency_ms !== undefined
                  ? ` · ${testResult.health.latency_ms}ms`
                  : ""}
              </span>
              <span style={{ color: "var(--text-muted)" }}>
                {testResult.health.checked_at}
              </span>
            </div>

            {testResult.health.message && (
              <div style={{ color: "var(--text-secondary)" }}>
                {testResult.health.message}
              </div>
            )}

            {testResult.sampleDecision && (
              <div style={{ color: "var(--text-secondary)", marginTop: "var(--space-1)" }}>
                Sample DecisionResponse → label=
                <strong>
                  "{testResult.sampleDecision.label ?? "none"}"
                </strong>{" "}
                · confidence=
                <strong className="hearth-tabular">
                  {Math.round(testResult.sampleDecision.confidence * 100)}%
                </strong>{" "}
                · latency=
                <strong className="hearth-tabular">
                  {testResult.sampleDecision.latency_ms}ms
                </strong>{" "}
                · leaves_device=
                <strong>
                  {String(testResult.sampleDecision.leaves_device)}
                </strong>
              </div>
            )}
          </div>
        )}

        {editor && (
          <form className="hearth-editor-box" onSubmit={handleSaveEditor}>
            <div className="hearth-section-head">
              <span className="hearth-section-title">
                {editor.mode === "add"
                  ? "New Classifier Profile"
                  : `Edit Classifier Profile (${editor.originalId})`}
              </span>
              <UrlPrivacyBadge
                url={
                  editor.kind === "off"
                    ? null
                    : editor.kind === "jev"
                      ? editor.base_url.trim() || DEFAULT_JEV_BASE_URL
                      : editor.base_url
                }
                fallbackLabel={
                  editor.kind === "off"
                    ? "Stays on this Mac"
                    : "Enter endpoint URL to compute badge"
                }
              />
            </div>

            <div className="hearth-config-grid" style={{ marginBottom: "var(--space-2)" }}>
              <div className="hearth-config-field">
                <label
                  htmlFor="clf-edit-id"
                  className="hearth-config-field-label"
                >
                  profile_id
                </label>
                <input
                  id="clf-edit-id"
                  type="text"
                  className="hearth-input hearth-mono"
                  placeholder="e.g. strix"
                  value={editor.id}
                  onChange={(e) =>
                    setEditor({ ...editor, id: e.target.value })
                  }
                />
              </div>

              <div className="hearth-config-field">
                <label
                  htmlFor="clf-edit-kind"
                  className="hearth-config-field-label"
                >
                  kind
                </label>
                <select
                  id="clf-edit-kind"
                  className="hearth-select"
                  value={editor.kind}
                  onChange={(e) =>
                    setEditor({
                      ...editor,
                      kind: e.target.value as ClassifierProfileKind,
                    })
                  }
                >
                  {CLASSIFIER_KINDS.map((k) => (
                    <option key={k.value} value={k.value}>
                      {k.label}
                    </option>
                  ))}
                </select>
              </div>

              {editor.kind !== "off" && (
                <>
                  <div className="hearth-config-field">
                    <label
                      htmlFor="clf-edit-url"
                      className="hearth-config-field-label"
                    >
                      base_url (privacy badge computed strictly from URL)
                    </label>
                    <input
                      id="clf-edit-url"
                      type="url"
                      className="hearth-input hearth-mono"
                      placeholder={
                        editor.kind === "jev"
                          ? DEFAULT_JEV_BASE_URL
                          : "http://127.0.0.1:11434"
                      }
                      value={editor.base_url}
                      onChange={(e) =>
                        setEditor({ ...editor, base_url: e.target.value })
                      }
                    />
                  </div>

                  <div className="hearth-config-field">
                    <label
                      htmlFor="clf-edit-model"
                      className="hearth-config-field-label"
                    >
                      model
                    </label>
                    <input
                      id="clf-edit-model"
                      type="text"
                      className="hearth-input hearth-mono"
                      placeholder="clef-flash"
                      value={editor.model}
                      onChange={(e) =>
                        setEditor({ ...editor, model: e.target.value })
                      }
                    />
                  </div>

                  <div
                    className="hearth-config-field"
                    style={{ gridColumn: "1 / -1" }}
                  >
                    <label
                      htmlFor="clf-edit-keychain"
                      className="hearth-config-field-label"
                    >
                      keychain_item (macOS Keychain reference only — never an API key)
                    </label>
                    <input
                      id="clf-edit-keychain"
                      type="text"
                      className="hearth-input hearth-mono"
                      placeholder={`hearth.${normalizeProfileId(editor.id) || "provider"}`}
                      value={editor.keychain_item}
                      onChange={(e) =>
                        setEditor({
                          ...editor,
                          keychain_item: e.target.value,
                        })
                      }
                    />
                  </div>
                </>
              )}
            </div>

            {editorError && (
              <div className="hearth-alert-banner red" role="alert">
                {editorError}
              </div>
            )}

            <div style={{ display: "flex", gap: "var(--space-2)", justifyContent: "flex-end" }}>
              <button
                type="button"
                className="hearth-btn"
                onClick={() => setEditor(null)}
              >
                Cancel
              </button>
              <button type="submit" className="hearth-btn primary">
                Save Profile
              </button>
            </div>
          </form>
        )}
      </div>

      <FallbackChainEditor
        title="Classifier Fallback Chain Order"
        fallback={config.classifier.fallback}
        availableProfiles={fallbackMeta}
        onChange={(nextFallback) =>
          onChange({
            ...config,
            classifier: {
              ...config.classifier,
              fallback: nextFallback,
            },
          })
        }
      />

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <div>
            <span className="hearth-section-title">
              Advanced: Compare Mode
            </span>
          </div>
          <button
            type="button"
            className="hearth-btn small"
            aria-expanded={showCompareAdvanced}
            onClick={() => setShowCompareAdvanced((prev) => !prev)}
          >
            {showCompareAdvanced ? "Hide Advanced" : "Show Advanced"}
          </button>
        </div>

        {showCompareAdvanced && (
          <div>
            <div className="hearth-toggle-row">
              <div>
                <div className="hearth-toggle-title">
                  Enable shadow compare mode
                </div>
                <div className="hearth-toggle-desc">
                  Runs secondary classifier alongside primary for side-by-side
                  accuracy benchmarking. Mirrors{" "}
                  <code className="hearth-mono">[classifier.compare]</code>.
                </div>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={compare.enabled}
                aria-label="Enable classifier compare mode"
                className={`hearth-switch ${compare.enabled ? "on" : ""}`}
                onClick={() =>
                  onChange({
                    ...config,
                    classifier: {
                      ...config.classifier,
                      compare: {
                        ...compare,
                        enabled: !compare.enabled,
                      },
                    },
                  })
                }
              />
            </div>

            <div className="hearth-config-grid" style={{ marginTop: "var(--space-2)" }}>
              <div className="hearth-config-field">
                <label
                  htmlFor="classifier-compare-primary"
                  className="hearth-config-field-label"
                >
                  compare.primary
                </label>
                <select
                  id="classifier-compare-primary"
                  className="hearth-select"
                  value={compare.primary}
                  onChange={(e) =>
                    onChange({
                      ...config,
                      classifier: {
                        ...config.classifier,
                        compare: {
                          ...compare,
                          primary: e.target.value,
                        },
                      },
                    })
                  }
                >
                  {profileEntries.map(([id]) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>

              <div className="hearth-config-field">
                <label
                  htmlFor="classifier-compare-secondary"
                  className="hearth-config-field-label"
                >
                  compare.secondary
                </label>
                <select
                  id="classifier-compare-secondary"
                  className="hearth-select"
                  value={compare.secondary}
                  onChange={(e) =>
                    onChange({
                      ...config,
                      classifier: {
                        ...config.classifier,
                        compare: {
                          ...compare,
                          secondary: e.target.value,
                        },
                      },
                    })
                  }
                >
                  {profileEntries.map(([id]) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
