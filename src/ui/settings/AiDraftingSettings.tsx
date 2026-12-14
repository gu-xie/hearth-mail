import { useMemo, useState } from "react";
import type {
  AppConfig,
  DraftProfile,
  DraftProfileKind,
} from "../../contracts";
import { PrivacyBadge, UrlPrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import { getDraftProfilePrivacyBadge } from "../privacy/privacyBadge";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { KeychainSecretControl } from "./KeychainSecretControl";
import {
  defaultKeychainItemForProfile,
  deleteDraftProfile,
  duplicateDraftProfile,
  isDraftProfileBlockedByLocalOnly,
  normalizeProfileId,
  sanitizeDraftProfile,
  upsertDraftProfile,
} from "./configUtils";

export interface AiDraftingSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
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
}: AiDraftingSettingsProps) {
  const [editor, setEditor] = useState<DraftEditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);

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
    setEditor(null);
    setEditorError(null);
  }

  return (
    <div>
      <h1 className="hearth-page-h1">AI Drafting</h1>
      <p className="hearth-page-sub">
        Configure OpenAI-compatible reply drafting endpoints and Keychain
        credentials. Mirrors <code className="hearth-mono">[drafting]</code> in{" "}
        <code className="hearth-mono">config.toml</code>.
      </p>

      <div className="hearth-alert-banner amber">
        <strong>Manual Send Only (Hard Rule #1):</strong> AI-generated drafts
        are strictly review-only and never auto-sent. Sending happens only when
        you explicitly click Send.
      </div>

      <div className="hearth-section-card">
        <div className="hearth-section-head">
          <span className="hearth-section-title">Active Drafting Profile &amp; Timeout</span>
          <span className="hearth-badge hearth-badge-neutral">
            Keychain: com.hearthmail.app
          </span>
        </div>

        <div className="hearth-config-grid" style={{ marginBottom: "var(--space-3)" }}>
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
              onChange={(e) =>
                onChange({
                  ...config,
                  drafting: {
                    ...config.drafting,
                    active: e.target.value,
                  },
                })
              }
            >
              {profileEntries.map(([id, prof]) => {
                const blocked = isDraftProfileBlockedByLocalOnly(config, prof);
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
                  <button
                    type="button"
                    className={`hearth-btn small ${isActive ? "" : "primary"}`}
                    disabled={isActive || blocked}
                    onClick={() =>
                      onChange({
                        ...config,
                        drafting: { ...config.drafting, active: id },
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

              {profile.kind !== "off" && (
                <KeychainSecretControl
                  itemKey={profile.keychain_item}
                  suggestedItemKey={defaultKeychainItemForProfile(
                    "drafting",
                    id,
                  )}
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
                    ? "Stays on this Mac"
                    : "Enter endpoint URL to compute badge"
                }
              />
            </div>

            <div className="hearth-config-grid" style={{ marginBottom: "var(--space-2)" }}>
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

                  <div
                    className="hearth-config-field"
                    style={{ gridColumn: "1 / -1" }}
                  >
                    <label
                      htmlFor="draft-edit-keychain"
                      className="hearth-config-field-label"
                    >
                      keychain_item (macOS Keychain reference only — never an API key)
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
