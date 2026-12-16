import { useCallback, useMemo, useState } from "react";
import "./connectionMotion.css";
import {
  hearthApi,
  type AppConfig,
  type DraftProfile,
  type DraftProfileKind,
  type DraftResponse,
  type ProviderHealth,
} from "../../contracts";
import { PrivacyBadge, UrlPrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import {
  cloudProviderDisplayName,
  getDraftProfilePrivacyBadge,
} from "../privacy/privacyBadge";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { KeychainSecretControl } from "./KeychainSecretControl";
import {
  deviceNoun,
  secretStoreName,
  secretStoreShortName,
  staysOnDeviceLabel,
} from "../shared/platform";
import {
  defaultKeychainItemForProfile,
  deleteDraftProfile,
  duplicateDraftProfile,
  isDraftProfileBlockedByLocalOnly,
  normalizeProfileId,
  sanitizeDraftProfile,
  upsertDraftProfile,
} from "./configUtils";
import {
  buildGhostTestRequest,
  classifyGhostError,
  clearGhostRuntimeError,
  describeGhostAvailability,
  recordGhostRuntimeError,
  useGhostRuntimeError,
  type GhostErrorCategory,
} from "../compose/ghostDiagnostics";

export interface DraftConnectionTestResult {
  profileId: string;
  health: ProviderHealth;
  model?: string | null;
  sampleDraft?: DraftResponse | null;
  error?: string | null;
}

export interface GhostTextTestResult {
  profileId: string;
  status: "ok" | "error";
  latencyMs?: number | null;
  model?: string | null;
  suggestionPreview?: string | null;
  errorCategory?: GhostErrorCategory;
  message: string;
  checkedAt: string;
}

export interface AiDraftingSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  /** Optional custom test runner for dependency injection / previews. */
  onTestConnection?: (
    profileId: string,
  ) => Promise<DraftConnectionTestResult>;
  /** Optional custom ghost-text test runner for dependency injection / tests. */
  onTestGhostText?: (profileId: string) => Promise<GhostTextTestResult>;
  /** True when rendered inside the unified `AiSettings` wrapper. */
  embedded?: boolean;
}

interface DraftEditorState {
  mode: "add" | "edit";
  originalId?: string;
  id: string;
  kind: DraftProfileKind;
  base_url: string;
  model: string;
  keychain_item: string;
}

export function AiDraftingSettings({
  config,
  onChange,
  onTestConnection,
  onTestGhostText,
  embedded = false,
}: AiDraftingSettingsProps) {
  const [editor, setEditor] = useState<DraftEditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] =
    useState<DraftConnectionTestResult | null>(null);
  const [testingGhostId, setTestingGhostId] = useState<string | null>(null);
  const [ghostTestResult, setGhostTestResult] =
    useState<GhostTextTestResult | null>(null);
  const [secretStatusByItem, setSecretStatusByItem] = useState<Record<string, boolean>>({});
  const lastGhostRuntimeError = useGhostRuntimeError();
  const handleSecretStatusChange = useCallback((itemKey: string, hasSecret: boolean) => {
    setSecretStatusByItem((prev) =>
      prev[itemKey] === hasSecret ? prev : { ...prev, [itemKey]: hasSecret },
    );
  }, []);

  const ghostAvailability = useMemo(
    () =>
      describeGhostAvailability({
        config,
        secretStatusByItem,
        lastRuntimeError: lastGhostRuntimeError,
      }),
    [config, secretStatusByItem, lastGhostRuntimeError],
  );

  const profileEntries = useMemo(
    () => Object.entries(config.drafting.profiles),
    [config.drafting.profiles],
  );

  const fallbackMeta = useMemo(
    () =>
      profileEntries.map(([id, profile]) => ({
        id,
        model: profile.model,
        badge: getDraftProfilePrivacyBadge(profile),
      })),
    [profileEntries],
  );

  function openAddEditor() {
    setEditorError(null);
    setEditor({
      mode: "add",
      id: "",
      kind: "openai_compatible",
      base_url: "http://127.0.0.1:11434/v1",
      model: "qwen2.5:7b",
      keychain_item: "",
    });
  }

  function openEditEditor(id: string, profile: DraftProfile) {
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
      normalizedId in config.drafting.profiles
    ) {
      setEditorError(`Drafting profile '${normalizedId}' already exists.`);
      return;
    }

    const trimmedUrl = editor.base_url.trim();
    if (editor.kind === "openai_compatible" && !trimmedUrl) {
      setEditorError("base_url is required for openai_compatible drafting profiles.");
      return;
    }

    const candidate = sanitizeDraftProfile({
      kind: editor.kind,
      base_url: trimmedUrl || null,
      model: editor.model.trim() || null,
      keychain_item: editor.keychain_item.trim() || null,
    });

    if (
      candidate.kind !== "off" &&
      !getDraftProfilePrivacyBadge(candidate)
    ) {
      setEditorError("Enter a valid endpoint URL (e.g., http://10.110.30.99:8081/v1).");
      return;
    }

    onChange(
      upsertDraftProfile(config, normalizedId, candidate, editor.originalId),
    );
    clearGhostRuntimeError();
    setGhostTestResult(null);
    setEditor(null);
    setEditorError(null);
  }

  async function handleTestGhostText(profileId: string) {
    setTestingGhostId(profileId);
    setGhostTestResult(null);
    try {
      if (onTestGhostText) {
        const result = await onTestGhostText(profileId);
        if (result.status === "ok") {
          clearGhostRuntimeError();
        }
        setGhostTestResult(result);
        return;
      }

      const profile = config.drafting.profiles[profileId];
      if (!profile || profile.kind === "off") {
        setGhostTestResult({
          profileId,
          status: "error",
          errorCategory: "disabled",
          message: "AI drafting is set to 'off'. Select a local or LAN profile first.",
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      if (isDraftProfileBlockedByLocalOnly(config, profile)) {
        const blockedMsg =
          "Blocked by privacy settings (privacy.local_only_mode). Automatic ghost text stays on local/LAN endpoints.";
        setGhostTestResult({
          profileId,
          status: "error",
          errorCategory: "privacy_blocked",
          message: blockedMsg,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      const sampleGhost = await hearthApi.generateDraft(buildGhostTestRequest());
      const trimmed = sampleGhost.body_text?.trim() ?? "";
      if (!trimmed) {
        const emptyErr = new Error(
          "Empty suggestion returned by the drafting endpoint",
        );
        const classified = recordGhostRuntimeError(emptyErr) ?? classifyGhostError(emptyErr);
        setGhostTestResult({
          profileId,
          status: "error",
          latencyMs: sampleGhost.latency_ms,
          model: sampleGhost.model,
          errorCategory: classified.category,
          message: `${classified.label}: ${classified.detail}`,
          checkedAt: new Date().toISOString(),
        });
        return;
      }

      clearGhostRuntimeError();
      setGhostTestResult({
        profileId,
        status: "ok",
        latencyMs: sampleGhost.latency_ms,
        model: sampleGhost.model,
        suggestionPreview: trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed,
        message: `OK — model ${sampleGhost.model} returned a ghost-text continuation`,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      const classified = recordGhostRuntimeError(err) ?? classifyGhostError(err);
      setGhostTestResult({
        profileId,
        status: "error",
        errorCategory: classified.category,
        message: `${classified.label}: ${classified.detail}`,
        checkedAt: new Date().toISOString(),
      });
    } finally {
      setTestingGhostId(null);
    }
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

      const profile = config.drafting.profiles[profileId];
      if (profile && isDraftProfileBlockedByLocalOnly(config, profile)) {
        const blockedMsg = "Blocked by privacy.local_only_mode";
        setTestResult({
          profileId,
          health: {
            provider_id: profileId,
            status: "unavailable",
            latency_ms: null,
            message: blockedMsg,
            checked_at: new Date().toISOString(),
          },
          sampleDraft: null,
          error: blockedMsg,
        });
        return;
      }

      const sampleDraft = await hearthApi.generateDraft({
        request_id: `settings-health-${Date.now()}`,
        account_id: "settings-health-sample",
        prompt: "Confirm endpoint readiness in one short sentence.",
        thread_context: null,
        tone: "concise",
      });
      setTestResult({
        profileId,
        model: sampleDraft.model,
        sampleDraft,
        health: {
          provider_id: sampleDraft.provider_id || profileId,
          status: "healthy",
          latency_ms: sampleDraft.latency_ms,
          message: `Model ${sampleDraft.model} responded`,
          checked_at: new Date().toISOString(),
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setTestResult({
        profileId,
        health: {
          provider_id: profileId,
          status: "unavailable",
          latency_ms: null,
          message,
          checked_at: new Date().toISOString(),
        },
        sampleDraft: null,
        error: message,
      });
    } finally {
      setTestingId(null);
    }
  }

  return (
    <div>
      {embedded ? (
        <div className="hearth-ai-subhead">
          <h2 className="hearth-section-title">General Intelligence</h2>
          <p className="hearth-toggle-desc">
            Drafting, summaries, and general LLM tasks via OpenAI-compatible
            endpoints and {secretStoreShortName()} credentials. Mirrors{" "}
            <code className="hearth-mono">[drafting]</code> in{" "}
            <code className="hearth-mono">config.toml</code>.
          </p>
        </div>
      ) : (
        <>
          <h1 className="hearth-page-h1">AI Drafting</h1>
          <p className="hearth-page-sub">
            Configure OpenAI-compatible reply drafting endpoints and {secretStoreShortName()}
            {" "}credentials. Mirrors <code className="hearth-mono">[drafting]</code> in{" "}
            <code className="hearth-mono">config.toml</code>.
          </p>
        </>
      )}

      <div className="hearth-alert-banner amber">
        <strong>Manual Send Only (Hard Rule #1):</strong> AI-generated drafts
        are strictly review-only and never auto-sent. Sending happens only when
        you explicitly click Send.
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Active Drafting Profile &amp; Timeout</span>
          <span className="hearth-badge hearth-badge-neutral">
            {secretStoreShortName()}: com.hearthmail.app
          </span>
        </div>

        <div className="hearth-config-grid hearth-section-gap">
          <div className="hearth-config-field">
            <label
              htmlFor="drafting-active-select"
              className="hearth-config-field-label"
            >
              active
            </label>
            <select
              id="drafting-active-select"
              className="hearth-select"
              value={config.drafting.active}
              onChange={(e) => {
                const nextId = e.target.value;
                const nextProf = config.drafting.profiles[nextId];
                if (nextProf) {
                  const nextBadge = getDraftProfilePrivacyBadge(nextProf);
                  const nextKey =
                    nextProf.keychain_item?.trim() ||
                    defaultKeychainItemForProfile("drafting", nextId);
                  if (
                    nextBadge?.is_cloud &&
                    !secretStatusByItem[nextKey] &&
                    nextId !== config.drafting.active
                  ) {
                    return;
                  }
                }
                clearGhostRuntimeError();
                setGhostTestResult(null);
                onChange({
                  ...config,
                  drafting: {
                    ...config.drafting,
                    active: nextId,
                  },
                });
              }}
            >
              {profileEntries.map(([id, prof]) => {
                const blocked = isDraftProfileBlockedByLocalOnly(config, prof);
                const profBadge = getDraftProfilePrivacyBadge(prof);
                const profKey =
                  prof.keychain_item?.trim() ||
                  defaultKeychainItemForProfile("drafting", id);
                const missingKey =
                  Boolean(profBadge?.is_cloud) &&
                  !secretStatusByItem[profKey] &&
                  id !== config.drafting.active;
                return (
                  <option key={id} value={id} disabled={blocked || missingKey}>
                    {id} ({prof.kind}
                    {prof.model ? ` · ${prof.model}` : ""})
                    {blocked
                      ? " [Blocked by Local-Only]"
                      : missingKey
                        ? " [API key required]"
                        : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="drafting-timeout-input"
              className="hearth-config-field-label"
            >
              timeout_ms
            </label>
            <input
              id="drafting-timeout-input"
              type="number"
              min={500}
              max={120000}
              step={250}
              className="hearth-input hearth-tabular"
              value={config.drafting.timeout_ms}
              onChange={(e) => {
                const parsed = Number(e.target.value);
                if (Number.isFinite(parsed) && parsed >= 0) {
                  onChange({
                    ...config,
                    drafting: {
                      ...config.drafting,
                      timeout_ms: Math.round(parsed),
                    },
                  });
                }
              }}
            />
          </div>
        </div>

        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">
              Auto-suggest ghost replies
            </div>
            <div className="hearth-toggle-desc">
              Automatically suggest context-aware ghost replies when opening
              Reply, Reply All, or Forward, plus inline continuations as you
              pause while typing (press Tab to accept, Esc to dismiss).
              Prompt-intensive; turn off to draft on demand.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.drafting.auto_draft_on_reply ?? false}
            aria-label="Auto-suggest ghost replies"
            className={`hearth-switch ${
              (config.drafting.auto_draft_on_reply ?? false) ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                drafting: {
                  ...config.drafting,
                  auto_draft_on_reply: !(
                    config.drafting.auto_draft_on_reply ?? false
                  ),
                },
              })
            }
          />
        </div>

        <div
          className={`hearth-alert-banner hearth-section-gap-sm${
            ghostAvailability.state === "endpoint_error"
              ? " red"
              : !ghostAvailability.available
                ? " amber"
                : ""
          }`}
          role="status"
          data-testid="ghost-status-banner"
          data-ghost-status={ghostAvailability.state}
        >
          <strong>{ghostAvailability.title}:</strong> {ghostAvailability.detail}
        </div>

        <div className="hearth-toggle-row">
          <div>
            <div className="hearth-toggle-title">
              Ask before falling back to cloud
            </div>
            <div className="hearth-toggle-desc">
              Requires explicit confirmation before escalating drafting from
              local/LAN models to an external host.
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.drafting.ask_before_cloud_fallback}
            aria-label="Ask before falling back to cloud for drafting"
            className={`hearth-switch ${
              config.drafting.ask_before_cloud_fallback ? "on" : ""
            }`}
            onClick={() =>
              onChange({
                ...config,
                drafting: {
                  ...config.drafting,
                  ask_before_cloud_fallback:
                    !config.drafting.ask_before_cloud_fallback,
                },
              })
            }
          />
        </div>
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Drafting Profiles ({profileEntries.length})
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
          const isActive = config.drafting.active === id;
          const badge = getDraftProfilePrivacyBadge(profile);
          const blocked = isDraftProfileBlockedByLocalOnly(config, profile);
          const isCloud = Boolean(badge?.is_cloud);
          const keychainKey =
            profile.keychain_item?.trim() ||
            defaultKeychainItemForProfile("drafting", id);
          const missingCloudKey = isCloud && !secretStatusByItem[keychainKey];
          const providerName = isCloud
            ? cloudProviderDisplayName(badge?.host, profile.kind)
            : null;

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
                    {profile.base_url
                      ? profile.base_url
                      : "off (AI drafting disabled)"}
                  </div>
                </div>

                <div className="hearth-profile-actions">
                  {profile.kind === "openai_compatible" && (
                    <button
                      type="button"
                      className="hearth-btn small"
                      disabled={testingId === id}
                      onClick={() => void handleTestConnection(id)}
                    >
                      {testingId === id ? "Testing..." : "Test connection"}
                    </button>
                  )}
                  {profile.kind === "openai_compatible" && isActive && (
                    <button
                      type="button"
                      className="hearth-btn small"
                      data-testid="test-ghost-text-btn"
                      disabled={testingGhostId === id}
                      onClick={() => void handleTestGhostText(id)}
                    >
                      {testingGhostId === id
                        ? "Testing ghost..."
                        : "Test ghost text"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`hearth-btn small ${isActive ? "" : "primary"}`}
                    disabled={isActive || blocked || missingCloudKey}
                    onClick={() => {
                      if (missingCloudKey) return;
                      clearGhostRuntimeError();
                      setGhostTestResult(null);
                      onChange({
                        ...config,
                        drafting: { ...config.drafting, active: id },
                      });
                    }}
                  >
                    {isActive
                      ? "Selected"
                      : missingCloudKey
                        ? "API key required"
                        : "Use Active"}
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
                      const dup = duplicateDraftProfile(config, id);
                      onChange(dup.config);
                    }}
                  >
                    Duplicate
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small danger"
                    disabled={profileEntries.length <= 1}
                    onClick={() => onChange(deleteDraftProfile(config, id))}
                  >
                    Delete
                  </button>
                </div>
              </div>

              {isCloud && providerName && badge && (
                <div
                  className="hearth-alert-banner hearth-section-gap-sm"
                  data-testid={`cloud-drafting-disclosure-${id}`}
                >
                  <strong>Cloud AI opt-in ({providerName}):</strong> Hearth hosts
                  no AI model. Cloud drafting activates only once you enter your
                  own API key below; mail context then goes straight from your
                  {deviceNoun()} to {providerName} (
                  <code className="hearth-mono">{badge.host}</code>).
                </div>
              )}

              {profile.kind !== "off" && (
                <KeychainSecretControl
                  itemKey={profile.keychain_item}
                  suggestedItemKey={defaultKeychainItemForProfile(
                    "drafting",
                    id,
                  )}
                  onSecretStatusChange={handleSecretStatusChange}
                  onAssignItemKey={(newItemKey) =>
                    onChange(
                      upsertDraftProfile(config, id, {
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
            <div className="hearth-test-box-head">
              <span
                className={
                  testResult.health.status === "healthy"
                    ? "hearth-test-status-ok"
                    : testResult.health.status === "unavailable"
                      ? "hearth-test-status-error"
                      : "hearth-test-status-warn"
                }
              >
                [{testResult.profileId}] status={testResult.health.status}
                {testResult.health.latency_ms !== null &&
                testResult.health.latency_ms !== undefined
                  ? ` · ${testResult.health.latency_ms}ms`
                  : ""}
              </span>
              <span className="hearth-test-checked">
                {testResult.health.checked_at}
              </span>
            </div>

            {(testResult.health.message || testResult.error) && (
              <div className="hearth-test-detail">
                {testResult.health.message ?? testResult.error}
              </div>
            )}

            {(testResult.sampleDraft || testResult.model) && (
              <div className="hearth-test-sample">
                {testResult.sampleDraft ? (
                  <>
                    Sample DraftResponse → model=
                    <strong>{testResult.sampleDraft.model}</strong>{" "}
                    · latency=
                    <strong className="hearth-tabular">
                      {testResult.sampleDraft.latency_ms}ms
                    </strong>{" "}
                    · leaves_device=
                    <strong>
                      {String(testResult.sampleDraft.leaves_device)}
                    </strong>
                  </>
                ) : (
                  <>
                    Model: <strong>{testResult.model}</strong>
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {ghostTestResult && (
          <div
            className="hearth-test-box hearth-connection-result"
            role="status"
            data-testid="ghost-test-result"
          >
            <div className="hearth-test-box-head">
              <span
                className={
                  ghostTestResult.status === "ok"
                    ? "hearth-test-status-ok"
                    : "hearth-test-status-error"
                }
              >
                [{ghostTestResult.profileId}] ghost-text=
                {ghostTestResult.status === "ok" ? "OK" : "error"}
                {ghostTestResult.latencyMs !== null &&
                ghostTestResult.latencyMs !== undefined
                  ? ` · ${ghostTestResult.latencyMs}ms`
                  : ""}
              </span>
              <span className="hearth-test-checked">
                {ghostTestResult.checkedAt}
              </span>
            </div>

            <div className="hearth-test-detail">{ghostTestResult.message}</div>

            {(ghostTestResult.model || ghostTestResult.suggestionPreview) && (
              <div className="hearth-test-sample">
                {ghostTestResult.model && (
                  <>
                    Model: <strong>{ghostTestResult.model}</strong>
                  </>
                )}
                {ghostTestResult.model && ghostTestResult.suggestionPreview
                  ? " · "
                  : ""}
                {ghostTestResult.suggestionPreview && (
                  <>
                    Preview: &ldquo;{ghostTestResult.suggestionPreview}&rdquo;
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {editor && (
          <form className="hearth-editor-box" onSubmit={handleSaveEditor}>
            <div className="hearth-section-head">
              <span className="hearth-section-title">
                {editor.mode === "add"
                  ? "New Drafting Profile"
                  : `Edit Drafting Profile (${editor.originalId})`}
              </span>
              <UrlPrivacyBadge
                url={editor.kind === "off" ? null : editor.base_url}
                fallbackLabel={
                  editor.kind === "off"
                    ? staysOnDeviceLabel()
                    : "Enter endpoint URL to compute badge"
                }
              />
            </div>

            <div className="hearth-config-grid hearth-section-gap-sm">
              <div className="hearth-config-field">
                <label
                  htmlFor="draft-edit-id"
                  className="hearth-config-field-label"
                >
                  profile_id
                </label>
                <input
                  id="draft-edit-id"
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
                  htmlFor="draft-edit-kind"
                  className="hearth-config-field-label"
                >
                  kind
                </label>
                <select
                  id="draft-edit-kind"
                  className="hearth-select"
                  value={editor.kind}
                  onChange={(e) =>
                    setEditor({
                      ...editor,
                      kind: e.target.value as DraftProfileKind,
                    })
                  }
                >
                  <option value="openai_compatible">
                    openai_compatible (Ollama / vLLM / OpenAI API)
                  </option>
                  <option value="off">off (Disabled)</option>
                </select>
              </div>

              {editor.kind !== "off" && (
                <>
                  <div className="hearth-config-field">
                    <label
                      htmlFor="draft-edit-url"
                      className="hearth-config-field-label"
                    >
                      base_url (privacy badge computed strictly from URL)
                    </label>
                    <input
                      id="draft-edit-url"
                      type="url"
                      className="hearth-input hearth-mono"
                      placeholder="http://127.0.0.1:11434/v1"
                      value={editor.base_url}
                      onChange={(e) =>
                        setEditor({ ...editor, base_url: e.target.value })
                      }
                    />
                  </div>

                  <div className="hearth-config-field">
                    <label
                      htmlFor="draft-edit-model"
                      className="hearth-config-field-label"
                    >
                      model
                    </label>
                    <input
                      id="draft-edit-model"
                      type="text"
                      className="hearth-input hearth-mono"
                      placeholder="qwen2.5-14b-instruct"
                      value={editor.model}
                      onChange={(e) =>
                        setEditor({ ...editor, model: e.target.value })
                      }
                    />
                  </div>

                  <div className="hearth-config-field hearth-config-field-full">
                    <label
                      htmlFor="draft-edit-keychain"
                      className="hearth-config-field-label"
                    >
                      keychain_item ({secretStoreName()} reference only — never an API key)
                    </label>
                    <input
                      id="draft-edit-keychain"
                      type="text"
                      className="hearth-input hearth-mono"
                      placeholder={`hearth.draft.${normalizeProfileId(editor.id) || "provider"}`}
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

            <div className="hearth-btn-row-end">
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
        title="Drafting Fallback Chain Order"
        fallback={config.drafting.fallback}
        availableProfiles={fallbackMeta}
        onChange={(nextFallback) =>
          onChange({
            ...config,
            drafting: {
              ...config.drafting,
              fallback: nextFallback,
            },
          })
        }
      />
    </div>
  );
}
