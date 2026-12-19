import { useEffect, useState } from "react";
import {
  hearthApi,
  type AppConfig,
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
  }) => Promise<SmartRule>;
  onDeleteRule?: (ruleId: string) => Promise<void>;
}

export function SmartRulesSettings({
  config,
  initialRules,
  onListRules,
  onCreateRule,
  onUpdateRule,
  onDeleteRule,
}: Props) {
  const [rules, setRules] = useState<SmartRule[]>(initialRules ?? []);
  const [loading, setLoading] = useState(!initialRules);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [color, setColor] = useState(SMART_RULE_COLORS[0]);
  const [saving, setSaving] = useState(false);

  const activeProfile = config.classifier.profiles[config.classifier.active];
  const supportsMultiPass =
    activeProfile?.kind === "gemini_decision" || activeProfile?.kind === "jev";

  useEffect(() => {
    if (initialRules) return;
    let cancelled = false;
    const loader = onListRules ?? (() => hearthApi.listSmartRules());
    loader()
      .then((list) => {
        if (!cancelled) {
          setRules(list);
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

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    const trimmedName = name.trim();
    const trimmedDesc = description.trim();
    if (!trimmedName || !trimmedDesc) {
      setError("Enter both a rule name and plain-English criteria.");
      return;
    }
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
      const created = await creator({
        name: trimmedName,
        description: trimmedDesc,
        color,
        min_confidence: 0.7,
      });
      setRules((prev) => [...prev, created]);
      setName("");
      setDescription("");
      setColor(SMART_RULE_COLORS[0]);
      setAdding(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleToggle(rule: SmartRule) {
    setError(null);
    try {
      const updater =
        onUpdateRule ??
        ((req) => hearthApi.updateSmartRule(req));
      const updated = await updater({ id: rule.id, enabled: !rule.enabled });
      setRules((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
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
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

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
            decision pass alongside inbox triage with zero extra round-trips.
          </div>
        </div>
        {!adding && (
          <button
            type="button"
            className="hearth-btn small"
            data-testid="smart-rule-add-btn"
            onClick={() => {
              setError(null);
              setAdding(true);
            }}
          >
            + Add Smart Rule
          </button>
        )}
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

      {error && (
        <div
          className="hearth-alert-banner red hearth-section-gap-sm"
          role="alert"
        >
          {error}
        </div>
      )}

      {adding && (
        <form
          className="hearth-section-gap-sm"
          data-testid="smart-rule-form"
          onSubmit={handleCreate}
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
              <span className="hearth-config-field-label">Tag color</span>
              <div
                style={{ display: "flex", gap: "var(--space-2)", alignItems: "center", minHeight: "32px" }}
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
                          ? "2px solid var(--text-primary, #fff)"
                          : "1px solid transparent",
                      cursor: "pointer",
                      padding: 0,
                    }}
                  />
                ))}
              </div>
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
          </div>

          <div className="hearth-btn-row-end hearth-section-gap-sm">
            <button
              type="button"
              className="hearth-btn"
              onClick={() => {
                setAdding(false);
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
              {saving ? "Saving..." : "Save Rule"}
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
          className="hearth-toggle-desc hearth-section-gap-sm"
          data-testid="smart-rules-empty"
        >
          No Smart Rules yet. Add one to tag matching threads automatically
          without writing brittle sender or subject filters.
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
              <div style={{ display: "flex", alignItems: "flex-start", gap: "var(--space-2-5)", minWidth: 0 }}>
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
                  <div className="hearth-toggle-title">{rule.name}</div>
                  <div className="hearth-toggle-desc">{rule.description}</div>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "var(--space-2)", flexShrink: 0 }}>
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
                  aria-label={`Delete Smart Rule ${rule.name}`}
                  onClick={() => void handleDelete(rule.id)}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
