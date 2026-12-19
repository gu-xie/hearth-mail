import { useEffect, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type ClassifyBacklogResult,
  type SmartRule,
} from "../../contracts";

const SMART_RULE_COLORS = [
  "#6366F1",
  "#059669",
  "#D97706",
  "#DC2626",
  "#0284C7",
  "#9333EA",
];

const SENSITIVITY_OPTIONS = [
  { label: "Broad (55%)", value: 0.55 },
  { label: "Balanced (70%)", value: 0.7 },
  { label: "Strict (85%)", value: 0.85 },
] as const;

const STARTER_TEMPLATES = [
  {
    id: "legal",
    name: "Legal & NDAs",
    description: "NDAs, vendor contracts, legal redlines, or compliance review",
    color: SMART_RULE_COLORS[1],
  },
  {
    id: "taxes",
    name: "Taxes & Finance",
    description: "W-2, 1099, K-1, CPA correspondence, or tax filings",
    color: SMART_RULE_COLORS[2],
  },
  {
    id: "travel",
    name: "Travel & Trips",
    description: "Flight confirmations, hotel bookings, itineraries, or car rentals",
    color: SMART_RULE_COLORS[4],
  },
  {
    id: "recruiters",
    name: "Recruiters",
    description: "Job outreach, recruiter messages, or interview scheduling",
    color: SMART_RULE_COLORS[5],
  },
] as const;

function notifySmartRulesChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("hearth:smart-rules-changed"));
  }
}

function sensitivityLabel(minConfidence: number): string {
  if (minConfidence >= 0.8) return "Strict";
  if (minConfidence <= 0.6) return "Broad";
  return "Balanced";
}

interface Props {
  config: AppConfig;
  initialRules?: SmartRule[];
  onListRules?: () => Promise<SmartRule[]>;
  onCreateRule?: (req: {
    name: string;
    description: string;
    color: string;
    min_confidence: number;
  }) => Promise<SmartRule>;
  onUpdateRule?: (req: {
    id: string;
    enabled?: boolean;
    name?: string;
    description?: string;
    color?: string;
    min_confidence?: number;
  }) => Promise<SmartRule>;
  onDeleteRule?: (ruleId: string) => Promise<void>;
  onRunOnInbox?: () => Promise<ClassifyBacklogResult>;
}

export function SmartRulesSettings({
  config,
  initialRules,
  onListRules,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
  onRunOnInbox,
}: Props) {
  const [rules, setRules] = useState<SmartRule[]>(initialRules ?? []);
  const [loading, setLoading] = useState(!initialRules);
  const [error, setError] = useState<string | null>(null);
  const [editorMode, setEditorMode] = useState<"closed" | "add" | "edit">("closed");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState(SMART_RULE_COLORS[0]);
  const [minConfidence, setMinConfidence] = useState(0.7);
  const [saving, setSaving] = useState(false);
  const [runningInbox, setRunningInbox] = useState(false);
  const [runStatus, setRunStatus] = useState<string | null>(null);
  const [suggestApply, setSuggestApply] = useState(false);

  const activeProfile = config.classifier.profiles[config.classifier.active];
  const supportsMultiPass =
    activeProfile?.kind === "gemini_decision" || activeProfile?.kind === "jev";
  const supportsBatch = activeProfile?.kind === "gemini_decision";

  useEffect(() => {
    if (initialRules) return;
    let cancelled = false;
    const loader = onListRules ?? (() => hearthApi.listSmartRules());
    loader()
      .then((list) => {
        if (!cancelled) {
          if (Array.isArray(list)) setRules(list);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialRules, onListRules]);

  function openAddForm() {
    setError(null);
    setEditingId(null);
    setName("");
    setDescription("");
    setColor(SMART_RULE_COLORS[0]);
    setMinConfidence(0.7);
    setEditorMode("add");
  }

  function openEditForm(rule: SmartRule) {
    setError(null);
    setEditingId(rule.id);
    setName(rule.name);
    setDescription(rule.description);
    setColor(rule.color);
    setMinConfidence(rule.min_confidence);
    setEditorMode("edit");
  }

  async function createRulePayload(payload: {
    name: string;
    description: string;
    color: string;
    min_confidence: number;
  }) {
    setSaving(true);
    setError(null);
    try {
      const creator =
        onCreateRule ??
        ((req) =>
          hearthApi.createSmartRule({
            name: req.name,
            description: req.description,
            color: req.color,
            enabled: true,
            min_confidence: req.min_confidence,
          }));
      const created = await creator(payload);
      setRules((prev) => [...prev, created]);
      notifySmartRulesChanged();
      setEditorMode("closed");
      setEditingId(null);
      setSuggestApply(supportsMultiPass);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (!trimmedName || !trimmedDesc) {
      setError("Enter both a rule name and plain-English criteria.");
      return;
    }

    if (editorMode === "edit" && editingId) {
      setSaving(true);
      setError(null);
      try {
        const updater = onUpdateRule ?? ((req) => hearthApi.updateSmartRule(req));
        const updated = await updater({
          id: editingId,
          name: trimmedName,
          description: trimmedDesc,
          color,
          min_confidence: minConfidence,
        });
        setRules((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
        notifySmartRulesChanged();
        setEditorMode("closed");
        setEditingId(null);
        setSuggestApply(supportsMultiPass);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
      return;
    }

    await createRulePayload({
      name: trimmedName,
      description: trimmedDesc,
      color,
      min_confidence: minConfidence,
    });
  }

  async function handleToggle(rule: SmartRule) {
    setError(null);
    try {
      const updater = onUpdateRule ?? ((req) => hearthApi.updateSmartRule(req));
      const updated = await updater({ id: rule.id, enabled: !rule.enabled });
      setRules((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      notifySmartRulesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleDelete(ruleId: string) {
    setError(null);
    try {
      const deleter = onDeleteRule ?? ((id) => hearthApi.deleteSmartRule(id));
      await deleter(ruleId);
      setRules((prev) => prev.filter((r) => r.id !== ruleId));
      notifySmartRulesChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleRunOnInbox() {
    setRunningInbox(true);
    setError(null);
    setRunStatus(null);
    const t0 = performance.now();
    try {
      const runner =
        onRunOnInbox ??
        (() =>
          hearthApi.classifyBacklog({
            reclassify_all: true,
            limit: 60,
          }));
      const res = await runner();
      const elapsedSec = Math.max(0.1, (performance.now() - t0) / 1000).toFixed(1);
      setSuggestApply(false);
      setRunStatus(
        res.failed > 0
          ? `Updated ${res.classified} threads (${res.failed} failed) in ${elapsedSec}s.`
          : `Updated ${res.classified} inbox threads in ${elapsedSec}s.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningInbox(false);
    }
  }

  const existingNames = new Set(rules.map((r) => r.name.toLowerCase()));
  const availableTemplates = STARTER_TEMPLATES.filter(
    (tpl) => !existingNames.has(tpl.name.toLowerCase()),
  );

  return (
    <div
      className="hearth-section-card"
      data-setting-id="ai-smart-rules"
      data-testid="smart-rules-section"
    >
      <div className="hearth-section-head">
        <div>
          <span className="hearth-section-title">
            Natural-Language Smart Rules
          </span>
          <div className="hearth-toggle-desc">
            Describe topics in plain English (for example, &ldquo;NDAs,
            contracts, or legal review&rdquo;). Evaluated in the same single
            decision pass alongside inbox triage, then filterable right from
            your inbox.
          </div>
        </div>
        <div style={{ display: "flex", gap: "var(--space-2)", flexShrink: 0 }}>
          {supportsMultiPass && rules.some((r) => r.enabled) && (
            <button
              type="button"
              className="hearth-btn small"
              data-testid="smart-rules-run-inbox-btn"
              disabled={runningInbox}
              onClick={() => void handleRunOnInbox()}
              title={
                supportsBatch
                  ? "Batch-tag your recent inbox threads in ~1 second with Decision 2"
                  : "Apply Smart Rules to your recent inbox threads"
              }
            >
              {runningInbox ? "Applying…" : "Run on Inbox Now"}
            </button>
          )}
          {editorMode === "closed" && (
            <button
              type="button"
              className="hearth-btn small"
              data-testid="smart-rule-add-btn"
              onClick={openAddForm}
            >
              + Add Smart Rule
            </button>
          )}
        </div>
      </div>

      {!supportsMultiPass && (
        <div className="hearth-alert-banner hearth-section-gap-sm">
          Active classifier profile{" "}
          <code className="hearth-mono">{config.classifier.active}</code> does
          not run multi-question passes. Select a{" "}
          <strong>Gemini Decision 2</strong> or <strong>Jev</strong> profile to
          evaluate Smart Rules automatically during sync.
        </div>
      )}

      {suggestApply && (
        <div
          className="hearth-alert-banner hearth-section-gap-sm"
          data-testid="smart-rules-apply-prompt"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "var(--space-2)",
          }}
        >
          <span>
            Rule saved. Want to tag your existing inbox threads now?
          </span>
          <button
            type="button"
            className="hearth-btn small primary"
            data-testid="smart-rules-apply-now-btn"
            disabled={runningInbox}
            onClick={() => void handleRunOnInbox()}
          >
            {runningInbox ? "Applying…" : "Apply to Inbox"}
          </button>
        </div>
      )}

      {runStatus && (
        <div
          className="hearth-alert-banner hearth-section-gap-sm"
          role="status"
          data-testid="smart-rules-run-status"
        >
          {runStatus}
        </div>
      )}

      {error && (
        <div
          className="hearth-alert-banner red hearth-section-gap-sm"
          role="alert"
        >
          {error}
        </div>
      )}

      {editorMode !== "closed" && (
        <form
          className="hearth-section-gap-sm"
          data-testid="smart-rule-form"
          onSubmit={handleSubmit}
        >
          <div className="hearth-config-grid">
            <div className="hearth-config-field">
              <label
                htmlFor="smart-rule-name"
                className="hearth-config-field-label"
              >
                Rule name
              </label>
              <input
                id="smart-rule-name"
                type="text"
                className="hearth-input"
                placeholder="Legal & Contracts"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="hearth-config-field">
              <label
                htmlFor="smart-rule-sensitivity"
                className="hearth-config-field-label"
              >
                Match sensitivity
              </label>
              <select
                id="smart-rule-sensitivity"
                className="hearth-select"
                value={String(minConfidence)}
                onChange={(e) => setMinConfidence(Number(e.target.value))}
              >
                {SENSITIVITY_OPTIONS.map((opt) => (
                  <option key={opt.value} value={String(opt.value)}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="hearth-config-field hearth-config-field-full">
              <label
                htmlFor="smart-rule-description"
                className="hearth-config-field-label"
              >
                Plain-English criteria
              </label>
              <input
                id="smart-rule-description"
                type="text"
                className="hearth-input"
                placeholder="NDAs, vendor contracts, legal redlines, or compliance review"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="hearth-config-field hearth-config-field-full">
              <span className="hearth-config-field-label">Tag color</span>
              <div
                style={{
                  display: "flex",
                  gap: "var(--space-2)",
                  alignItems: "center",
                  minHeight: "32px",
                }}
              >
                {SMART_RULE_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    aria-label={`Select color ${swatch}`}
                    aria-pressed={color === swatch}
                    onClick={() => setColor(swatch)}
                    style={{
                      width: "20px",
                      height: "20px",
                      borderRadius: "999px",
                      background: swatch,
                      border:
                        color === swatch
                          ? "2px solid var(--text-primary)"
                          : "1px solid transparent",
                      cursor: "pointer",
                      padding: 0,
                    }}
                  />
                ))}
              </div>
            </div>
          </div>

          <div className="hearth-btn-row-end hearth-section-gap-sm">
            <button
              type="button"
              className="hearth-btn"
              onClick={() => {
                setEditorMode("closed");
                setEditingId(null);
                setError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="hearth-btn primary"
              data-testid="smart-rule-save-btn"
              disabled={saving}
            >
              {saving
                ? "Saving…"
                : editorMode === "edit"
                  ? "Update Rule"
                  : "Save Rule"}
            </button>
          </div>
        </form>
      )}

      {loading ? (
        <div className="hearth-toggle-desc hearth-section-gap-sm">
          Loading Smart Rules...
        </div>
      ) : rules.length === 0 ? (
        <div
          className="hearth-section-gap-sm"
          data-testid="smart-rules-empty"
        >
          <div className="hearth-toggle-desc">
            No Smart Rules yet. Pick a 1-click starter below or add your own:
          </div>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "var(--space-2)",
              marginTop: "var(--space-2)",
            }}
          >
            {availableTemplates.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="hearth-btn small"
                data-testid={`smart-rule-template-${tpl.id}`}
                disabled={saving}
                onClick={() =>
                  void createRulePayload({
                    name: tpl.name,
                    description: tpl.description,
                    color: tpl.color,
                    min_confidence: 0.7,
                  })
                }
              >
                + {tpl.name}
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div
          className="hearth-section-gap-sm"
          style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}
        >
          {rules.map((rule) => (
            <div
              key={rule.id}
              data-testid={`smart-rule-row-${rule.id}`}
              className="hearth-toggle-row"
              style={{ alignItems: "center" }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "var(--space-2-5)",
                  minWidth: 0,
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    width: "10px",
                    height: "10px",
                    borderRadius: "999px",
                    background: rule.color,
                    marginTop: "var(--space-1)",
                    flexShrink: 0,
                  }}
                />
                <div style={{ minWidth: 0 }}>
                  <div className="hearth-toggle-title">
                    {rule.name}{" "}
                    <span className="hearth-toggle-desc">
                      · {sensitivityLabel(rule.min_confidence)}
                    </span>
                  </div>
                  <div className="hearth-toggle-desc">{rule.description}</div>
                </div>
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "var(--space-2)",
                  flexShrink: 0,
                }}
              >
                <button
                  type="button"
                  role="switch"
                  aria-checked={rule.enabled}
                  aria-label={`Toggle Smart Rule ${rule.name}`}
                  className={`hearth-switch ${rule.enabled ? "on" : ""}`}
                  onClick={() => void handleToggle(rule)}
                />
                <button
                  type="button"
                  className="hearth-btn small"
                  aria-label={`Edit Smart Rule ${rule.name}`}
                  data-testid={`smart-rule-edit-${rule.id}`}
                  onClick={() => openEditForm(rule)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="hearth-btn small"
                  aria-label={`Delete Smart Rule ${rule.name}`}
                  onClick={() => void handleDelete(rule.id)}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
          {availableTemplates.length > 0 && editorMode === "closed" && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                alignItems: "center",
                gap: "var(--space-1-5)",
                marginTop: "var(--space-1)",
              }}
            >
              <span className="hearth-toggle-desc">Quick add:</span>
              {availableTemplates.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className="hearth-btn small"
                  data-testid={`smart-rule-template-${tpl.id}`}
                  disabled={saving}
                  onClick={() =>
                    void createRulePayload({
                      name: tpl.name,
                      description: tpl.description,
                      color: tpl.color,
                      min_confidence: 0.7,
                    })
                  }
                >
                  + {tpl.name}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
