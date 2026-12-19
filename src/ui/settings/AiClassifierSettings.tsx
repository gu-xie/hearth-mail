import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import "./connectionMotion.css";
import {
  hearthApi,
  type Account,
  type AccountTabSource,
  type AppConfig,
  type Category,
  type ClassifierProfile,
  type ClassifierProfileKind,
  type ClassifyBacklogResult,
  type DecisionResponse,
  type ProviderHealth,
  type SenderRule,
} from "../../contracts";
import {
  DEFAULT_SPLIT_CATEGORIES,
  SPAM_CATEGORY,
  isTopLevelTabRef,
  resolveCategories,
  resolveThreadCategory,
  resolveUpdatesSubCategories,
} from "../inbox/inboxState";
import { PrivacyBadge, UrlPrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import {
  DEFAULT_GEMINI_BASE_URL,
  DEFAULT_JEV_BASE_URL,
  DEFAULT_OPENAI_BASE_URL,
  cloudProviderDisplayName,
  getClassifierProfileEffectiveUrl,
  getClassifierProfilePrivacyBadge,
  safeClassifyEndpointPrivacy,
} from "../privacy/privacyBadge";
import { FallbackChainEditor } from "./FallbackChainEditor";
import { ClassifierTestLab } from "./ClassifierTestLab";
import { SmartRulesSettings } from "./SmartRulesSettings";
import { KeychainSecretControl } from "./KeychainSecretControl";
import {
  deviceNoun,
  secretStoreName,
  secretStoreShortName,
  staysOnDeviceLabel,
  whatLeftMyDeviceTitle,
} from "../shared/platform";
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

export interface ClassifierBackfillContextValue {
  isClassifying?: boolean;
  lastClassifyResult?: ClassifyBacklogResult | null;
  classifyNotice?: string | null;
  classifyError?: string | null;
  unclassifiedCount?: number;
  onClassifyBacklog?: (options?: {
    reclassifyAll?: boolean;
  }) => Promise<ClassifyBacklogResult | null | void> | void;
  onOpenNetworkLog?: () => void;
  accounts?: readonly Account[];
  accountTabSources?: Record<string, AccountTabSource>;
  categories?: readonly Category[];
  senderRules?: readonly SenderRule[];
  onDeleteSenderRule?: (ruleId: string) => Promise<void>;
}

export const ClassifierBackfillContext =
  createContext<ClassifierBackfillContextValue | null>(null);

export interface AiClassifierSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  /** Optional custom test runner for dependency injection / previews. */
  onTestConnection?: (
    profileId: string,
  ) => Promise<ClassifierConnectionTestResult>;
  /** True when rendered inside the unified `AiSettings` wrapper. */
  embedded?: boolean;
  isClassifying?: boolean;
  lastClassifyResult?: ClassifyBacklogResult | null;
  classifyNotice?: string | null;
  classifyError?: string | null;
  unclassifiedCount?: number;
  onClassifyBacklog?: (options?: {
    reclassifyAll?: boolean;
  }) => Promise<ClassifyBacklogResult | null | void> | void;
  onOpenNetworkLog?: () => void;
  accounts?: readonly Account[];
  accountTabSources?: Record<string, AccountTabSource>;
  categories?: readonly Category[];
  senderRules?: readonly SenderRule[];
  onDeleteSenderRule?: (ruleId: string) => Promise<void>;
}

interface EditorState {
  mode: "add" | "edit";
  originalId?: string;
  id: string;
  kind: ClassifierProfileKind;
  base_url: string;
  model: string;
  keychain_item: string;
  api_key: string;
  customModel: boolean;
}

const CLASSIFIER_KINDS: ReadonlyArray<{
  value: ClassifierProfileKind;
  label: string;
}> = [
  { value: "jev", label: "jev (Jev Cloud API)" },
  { value: "jev_compatible", label: "jev_compatible (Clef / Ollama / LAN)" },
  { value: "gemini_decision", label: "gemini_decision (Gemini Decision 2)" },
  { value: "openai_decision", label: "openai_decision (OpenAI Decisions — gpt-6-luna)" },
  { value: "logprob", label: "logprob (OpenAI Logprobs)" },
  { value: "off", label: "off (Local Rule Fallback)" },
];

const CLASSIFIER_PRESETS: Partial<
  Record<
    ClassifierProfileKind,
    { id: string; base_url: string; model: string; keychain_item: string }
  >
> = {
  jev: {
    id: "jev",
    base_url: DEFAULT_JEV_BASE_URL,
    model: "jev-latest",
    keychain_item: "hearth.jev",
  },
  jev_compatible: {
    id: "",
    base_url: "http://127.0.0.1:11434",
    model: "clef-flash",
    keychain_item: "",
  },
  gemini_decision: {
    id: "gemini",
    base_url: DEFAULT_GEMINI_BASE_URL,
    model: "gemini-decision-2",
    keychain_item: "hearth.gemini",
  },
  openai_decision: {
    id: "openai",
    base_url: DEFAULT_OPENAI_BASE_URL,
    model: "gpt-6-luna",
    keychain_item: "hearth.openai",
  },
};

function formatRuleTimestamp(epochSeconds: number | null | undefined): string {
  if (!epochSeconds || !Number.isFinite(epochSeconds)) return "Never";
  const ms = epochSeconds > 1e12 ? epochSeconds : epochSeconds * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "Never";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

function isRuleInactiveForGmail(
  rule: SenderRule,
  accounts: readonly Account[],
  tabSources: Record<string, AccountTabSource>,
): boolean {
  if (!isTopLevelTabRef(rule.category_id)) {
    return false;
  }
  if (rule.account_id) {
    return tabSources[rule.account_id] === "gmail";
  }
  if (accounts.length === 0) return false;
  return accounts.every((acct) => tabSources[acct.id] === "gmail");
}

export function AiClassifierSettings({
  config,
  onChange,
  onTestConnection,
  embedded = false,
  isClassifying,
  lastClassifyResult,
  classifyNotice,
  classifyError,
  unclassifiedCount,
  onClassifyBacklog,
  onOpenNetworkLog,
  accounts,
  accountTabSources,
  categories,
  senderRules,
  onDeleteSenderRule,
}: AiClassifierSettingsProps) {
  const backfillCtx = useContext(ClassifierBackfillContext);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorModels, setEditorModels] = useState<string[]>([]);
  const [editorValidating, setEditorValidating] = useState(false);
  const [editorValidationMsg, setEditorValidationMsg] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] =
    useState<ClassifierConnectionTestResult | null>(null);
  const [localClassifying, setLocalClassifying] = useState(false);
  const [localClassifyResult, setLocalClassifyResult] =
    useState<ClassifyBacklogResult | null>(null);
  const [localClassifyError, setLocalClassifyError] = useState<string | null>(
    null,
  );
  const [showCompareAdvanced, setShowCompareAdvanced] = useState<boolean>(
    Boolean(config.classifier.compare?.enabled),
  );
  const [localRules, setLocalRules] = useState<SenderRule[]>([]);
  const [localAccounts, setLocalAccounts] = useState<Account[]>([]);
  const [localTabSources, setLocalTabSources] = useState<
    Record<string, AccountTabSource>
  >({});
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [deletingRuleId, setDeletingRuleId] = useState<string | null>(null);
  const [secretStatusByItem, setSecretStatusByItem] = useState<Record<string, boolean>>({});
  const handleSecretStatusChange = useCallback((itemKey: string, hasSecret: boolean) => {
    setSecretStatusByItem((prev) =>
      prev[itemKey] === hasSecret ? prev : { ...prev, [itemKey]: hasSecret },
    );
  }, []);

  const effectiveOnClassify = onClassifyBacklog ?? backfillCtx?.onClassifyBacklog;
  const effectiveIsClassifying =
    isClassifying ?? backfillCtx?.isClassifying ?? localClassifying;
  const effectiveResult =
    lastClassifyResult ?? backfillCtx?.lastClassifyResult ?? localClassifyResult;
  const effectiveNotice = classifyNotice ?? backfillCtx?.classifyNotice ?? null;
  const effectiveError =
    classifyError ?? backfillCtx?.classifyError ?? localClassifyError;
  const effectiveUnclassifiedCount =
    unclassifiedCount ?? backfillCtx?.unclassifiedCount;
  const effectiveOpenNetworkLog =
    onOpenNetworkLog ?? backfillCtx?.onOpenNetworkLog;

  const providedAccounts = accounts ?? backfillCtx?.accounts;
  const effectiveAccounts = providedAccounts ?? localAccounts;
  const providedTabSources = accountTabSources ?? backfillCtx?.accountTabSources;
  const effectiveTabSources = providedTabSources ?? localTabSources;

  const providedRules = senderRules ?? backfillCtx?.senderRules;
  const effectiveRules = providedRules ?? localRules;
  const effectiveDeleteRule =
    onDeleteSenderRule ?? backfillCtx?.onDeleteSenderRule;

  const rawCategories = useMemo(() => {
    const raw = categories ?? backfillCtx?.categories;
    return raw && raw.length > 0 ? [...raw] : DEFAULT_SPLIT_CATEGORIES;
  }, [categories, backfillCtx?.categories]);

  const visibleCategories = useMemo(
    () => resolveCategories(rawCategories),
    [rawCategories],
  );

  const updatesSubCategories = useMemo(
    () => resolveUpdatesSubCategories(rawCategories),
    [rawCategories],
  );

  const allResolvableCategories = useMemo(
    () => [...visibleCategories, ...updatesSubCategories],
    [visibleCategories, updatesSubCategories],
  );

  const allDisplayCategories = useMemo(
    () => [...visibleCategories, SPAM_CATEGORY],
    [visibleCategories],
  );

  useEffect(() => {
    if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
      return;
    }
    let active = true;
    if (providedRules === undefined) {
      void hearthApi
        .listSenderRules()
        .then((rows) => {
          if (active) setLocalRules(rows);
        })
        .catch(() => {});
    }
    if (providedAccounts === undefined) {
      void hearthApi
        .listAccounts()
        .then((rows) => {
          if (active) setLocalAccounts(rows);
        })
        .catch(() => {});
    }
    if (providedTabSources === undefined) {
      void hearthApi
        .listAccountTabSources()
        .then((rows) => {
          if (!active) return;
          const map: Record<string, AccountTabSource> = {};
          for (const item of rows) {
            map[item.account_id] = item.tab_source;
          }
          setLocalTabSources(map);
        })
        .catch(() => {});
    }
    return () => {
      active = false;
    };
  }, [providedRules, providedAccounts, providedTabSources]);

  const learnedRules = useMemo(
    () => effectiveRules.filter((rule) => rule.source === "correction"),
    [effectiveRules],
  );

  async function handleDeleteRule(ruleId: string) {
    setDeletingRuleId(ruleId);
    setRuleError(null);
    try {
      if (effectiveDeleteRule) {
        await effectiveDeleteRule(ruleId);
      } else {
        await hearthApi.deleteSenderRule(ruleId);
        setLocalRules((prev) => prev.filter((r) => r.id !== ruleId));
      }
    } catch (err) {
      setRuleError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingRuleId(null);
    }
  }

  const activeProfile = config.classifier.profiles[config.classifier.active];
  const activeProfileBadge = activeProfile
    ? getClassifierProfilePrivacyBadge(activeProfile)
    : null;
  const activeIsCloud = Boolean(activeProfileBadge?.is_cloud);

  async function handleRunBackfill(reclassifyAll: boolean) {
    if (effectiveOnClassify) {
      await effectiveOnClassify({ reclassifyAll });
      return;
    }
    setLocalClassifying(true);
    setLocalClassifyError(null);
    setLocalClassifyResult(null);
    try {
      const result = await hearthApi.classifyBacklog({
        reclassify_all: reclassifyAll,
        profile_id: config.classifier.active,
      });
      setLocalClassifyResult(result);
      if (result.last_error && result.classified === 0 && result.failed > 0) {
        setLocalClassifyError(result.last_error);
      }
    } catch (err) {
      setLocalClassifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setLocalClassifying(false);
    }
  }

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
    setEditorModels([]);
    setEditorValidationMsg(null);
    setEditor({
      mode: "add",
      id: "",
      kind: "jev_compatible",
      base_url: "http://127.0.0.1:11434",
      model: "clef-flash",
      keychain_item: "",
      api_key: "",
      customModel: false,
    });
  }

  function openEditEditor(id: string, profile: ClassifierProfile) {
    setEditorError(null);
    setEditorModels([]);
    setEditorValidationMsg(null);
    setEditor({
      mode: "edit",
      originalId: id,
      id,
      kind: profile.kind,
      base_url: profile.base_url ?? "",
      model: profile.model ?? "",
      keychain_item: profile.keychain_item ?? "",
      api_key: "",
      customModel: false,
    });
  }

  function handleEditorKindChange(nextKind: ClassifierProfileKind) {
    setEditor((prev) => {
      if (!prev) return prev;
      const preset = CLASSIFIER_PRESETS[nextKind];
      const next: EditorState = {
        ...prev,
        kind: nextKind,
        customModel: false,
      };
      if (prev.mode === "add" && preset) {
        next.base_url = preset.base_url;
        next.model = preset.model;
        next.keychain_item = preset.keychain_item;
        const prevPresetIds = Object.values(CLASSIFIER_PRESETS)
          .map((p) => p?.id)
          .filter(Boolean);
        if (!prev.id.trim() || prevPresetIds.includes(prev.id.trim())) {
          next.id = preset.id;
        }
      }
      return next;
    });
    setEditorModels([]);
    setEditorValidationMsg(null);
    setEditorError(null);
  }

  async function handleValidateEditorModels() {
    if (!editor || editor.kind === "off") return;
    setEditorValidating(true);
    setEditorValidationMsg(null);
    setEditorError(null);
    try {
      const normalizedId = normalizeProfileId(editor.id);
      const effectiveKeychain =
        editor.keychain_item.trim() ||
        (normalizedId ? defaultKeychainItemForProfile("classifier", normalizedId) : "");
      const res = await hearthApi.fetchAiProviderModels({
        role: "classifier",
        kind: editor.kind,
        base_url: editor.base_url.trim() || null,
        keychain_item: effectiveKeychain || null,
        api_key: editor.api_key.trim() || null,
      });
      setEditorValidationMsg({ ok: res.ok, text: res.message });
      if (res.ok && res.models.length > 0) {
        setEditorModels(res.models);
        setEditor((prev) => {
          if (!prev) return prev;
          const keepCurrent = prev.model.trim() && res.models.includes(prev.model.trim());
          return {
            ...prev,
            model: keepCurrent ? prev.model.trim() : res.models[0],
            customModel: false,
          };
        });
      }
    } catch (err) {
      setEditorValidationMsg({
        ok: false,
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setEditorValidating(false);
    }
  }

  async function handleSaveEditor(e: React.FormEvent) {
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

    const trimmedApiKey = editor.api_key.trim();
    const resolvedKeychainItem =
      editor.keychain_item.trim() ||
      (trimmedApiKey ? defaultKeychainItemForProfile("classifier", normalizedId) : "");

    const candidateProfile = sanitizeClassifierProfile({
      kind: editor.kind,
      base_url: trimmedUrl || null,
      model: editor.model.trim() || null,
      keychain_item: resolvedKeychainItem || null,
    });

    if (
      candidateProfile.kind !== "off" &&
      !getClassifierProfilePrivacyBadge(candidateProfile)
    ) {
      setEditorError("Enter a valid URL (e.g., http://127.0.0.1:11434 or https://api.typesafe.ai).");
      return;
    }

    if (trimmedApiKey && resolvedKeychainItem) {
      try {
        await hearthApi.setProviderSecret(resolvedKeychainItem, trimmedApiKey);
        handleSecretStatusChange(resolvedKeychainItem, true);
      } catch (err) {
        setEditorError(
          `Could not save API key to ${secretStoreShortName()}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
    }

    const next = upsertClassifierProfile(
      config,
      normalizedId,
      candidateProfile,
      editor.originalId,
    );
    onChange(next);
    setEditor(null);
    setEditorModels([]);
    setEditorValidationMsg(null);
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
            labels: ["receipts", "shipping", "security", "notifications"],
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
          <h2 className="hearth-section-title">Sorter</h2>
          <p className="hearth-toggle-desc">
            Hearth hosts no classifier. Fast email triage defaults to a local
            model on this {deviceNoun()} or your LAN. Optional cloud AI activates only once
            you enter your own API key. Privacy badges are computed strictly
            from each endpoint URL—never user-selected.
          </p>
        </div>
      ) : (
        <>
          <h1 className="hearth-page-h1">AI Classification</h1>
          <p className="hearth-page-sub">
            Hearth hosts no classifier. Classification defaults to a local model
            on this {deviceNoun()} or your LAN; optional cloud AI activates only after you
            enter your own API key. Privacy badges are computed strictly from
            each endpoint URL—never user-selected.
          </p>
        </>
      )}

      <div
        className="hearth-section-card"
        data-setting-id="ai-classifier-active"
      >
        <div className="hearth-section-head">
          <div>
            <span className="hearth-section-title">Active Provider &amp; Parameters</span>
          </div>
          <span className="hearth-badge hearth-badge-neutral">
            {secretStoreShortName()}: com.hearthmail.app
          </span>
        </div>

        <div className="hearth-config-grid hearth-section-gap">
          <div className="hearth-config-field">
            <label
              htmlFor="classifier-active-select"
              className="hearth-config-field-label"
            >
              Active profile
            </label>
            <select
              id="classifier-active-select"
              className="hearth-select"
              value={config.classifier.active}
              onChange={(e) => {
                const nextId = e.target.value;
                const nextProf = config.classifier.profiles[nextId];
                if (nextProf) {
                  const nextBadge = getClassifierProfilePrivacyBadge(nextProf);
                  const nextKey =
                    nextProf.keychain_item?.trim() ||
                    defaultKeychainItemForProfile("classifier", nextId);
                  if (
                    nextBadge?.is_cloud &&
                    !secretStatusByItem[nextKey] &&
                    nextId !== config.classifier.active
                  ) {
                    return;
                  }
                }
                onChange({
                  ...config,
                  classifier: {
                    ...config.classifier,
                    active: nextId,
                  },
                });
              }}
            >
              {profileEntries.map(([id, prof]) => {
                const blocked = isClassifierProfileBlockedByLocalOnly(
                  config,
                  prof,
                );
                const profBadge = getClassifierProfilePrivacyBadge(prof);
                const profKey =
                  prof.keychain_item?.trim() ||
                  defaultKeychainItemForProfile("classifier", id);
                const missingKey =
                  Boolean(profBadge?.is_cloud) &&
                  !secretStatusByItem[profKey] &&
                  id !== config.classifier.active;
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
              htmlFor="classifier-timeout-input"
              className="hearth-config-field-label"
            >
              Request timeout (ms)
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
            className="hearth-config-field hearth-config-field-full"
            data-testid="classifier-confidence-field"
          >
            <div className="hearth-slider-head">
              <label
                htmlFor="classifier-confidence-input"
                className="hearth-config-field-label"
              >
                Confidence threshold
              </label>
              <span
                className="hearth-badge hearth-badge-neutral hearth-tabular"
                data-testid="classifier-confidence-badge"
              >
                {Math.round(config.classifier.min_confidence * 100)}%
              </span>
            </div>
            <div className="hearth-slider-row">
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                aria-label="Confidence threshold slider"
                data-testid="classifier-confidence-slider"
                className="hearth-slider"
                value={config.classifier.min_confidence}
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
                    onChange({
                      ...config,
                      classifier: {
                        ...config.classifier,
                        min_confidence: Math.round(parsed * 100) / 100,
                      },
                    });
                  }
                }}
              />
              <input
                id="classifier-confidence-input"
                type="number"
                min={0}
                max={1}
                step={0.05}
                data-testid="classifier-confidence-input"
                className="hearth-input hearth-tabular hearth-slider-num"
                value={config.classifier.min_confidence}
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
                    onChange({
                      ...config,
                      classifier: {
                        ...config.classifier,
                        min_confidence: Math.round(parsed * 100) / 100,
                      },
                    });
                  }
                }}
              />
            </div>
            <div className="hearth-toggle-desc">
              Minimum model certainty required before filing mail out of the
              default view.
            </div>
          </div>
        </div>

        {activeProfile?.kind === "gemini_decision" && (
          <div
            className="hearth-toggle-desc hearth-section-gap-sm"
            data-testid="gemini-decision-2-capabilities-hint"
          >
            <strong>Gemini Decision 2 active:</strong> 30-email single-pass
            batching, Urgency &amp; Phishing alerts, Natural-Language Smart
            Rules, and AI Search are enabled.
          </div>
        )}

        {!activeIsCloud && (
          <div className="hearth-toggle-row">
            <div>
              <div className="hearth-toggle-title">
                Ask before falling back to cloud
              </div>
              <div className="hearth-toggle-desc">
                Prompts before escalating classification from local/LAN profiles
                to a third-party cloud host such as{" "}
                <code className="hearth-mono">api.openai.com</code>.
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
        )}
      </div>

      <div
        className="hearth-section-card"
        data-setting-id="ai-classifier-backfill"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Classify Existing Mail &amp; Live Status
          </span>
          <div className="hearth-btn-row">
            {effectiveUnclassifiedCount !== undefined &&
              effectiveUnclassifiedCount > 0 && (
                <span className="hearth-badge hearth-badge-neutral hearth-tabular">
                  {effectiveUnclassifiedCount} unclassified
                </span>
              )}
            <span
              className={`hearth-badge ${
                activeProfile && getClassifierProfilePrivacyBadge(activeProfile)?.is_cloud
                  ? "badge-cloud"
                  : activeProfile &&
                      getClassifierProfilePrivacyBadge(activeProfile)?.scope === "on_your_network"
                    ? "badge-lan"
                    : "badge-mac"
              }`}
            >
              Active: {config.classifier.active}
              {activeProfile?.model ? ` (${activeProfile.model})` : ""}
            </span>
          </div>
        </div>

        <p className="hearth-section-copy">
          New mail is classified automatically during sync using deterministic
          local rules first and your active model for ambiguous messages.{" "}
          <strong>Manually moved threads are always preserved</strong> when you
          re-classify loaded mail.
        </p>

        <div className="hearth-btn-row hearth-section-gap">
          <button
            type="button"
            className="hearth-btn primary"
            disabled={effectiveIsClassifying}
            onClick={() => void handleRunBackfill(false)}
          >
            {effectiveIsClassifying
              ? "Classifying…"
              : "Classify Unclassified Mail"}
          </button>
          <button
            type="button"
            className="hearth-btn"
            disabled={effectiveIsClassifying}
            onClick={() => void handleRunBackfill(true)}
          >
            Re-classify Loaded Inbox
          </button>
        </div>

        {effectiveIsClassifying && (
          <div className="hearth-alert-banner hearth-section-gap-sm" role="status">
            Classifying conversations with {config.classifier.active}…
          </div>
        )}

        {effectiveError && (
          <div className="hearth-alert-banner red hearth-section-gap-sm" role="alert">
            {effectiveError}
          </div>
        )}

        {effectiveResult ? (
          <div className="hearth-alert-banner green hearth-section-gap-sm" role="status">
            [{effectiveResult.active_profile}] {effectiveResult.classified}{" "}
            classified · {effectiveResult.categorized} categorized
            {effectiveResult.left_in_other > 0
              ? ` · ${effectiveResult.left_in_other} in Other`
              : ""}{" "}
            · {effectiveResult.failed} failed (of{" "}
            {effectiveResult.total_candidates} candidates)
            {effectiveResult.last_error ? ` · ${effectiveResult.last_error}` : ""}
          </div>
        ) : (
          effectiveNotice && (
            <div className="hearth-alert-banner green hearth-section-gap-sm" role="status">
              {effectiveNotice}
            </div>
          )
        )}

        <div className="hearth-toggle-desc">
          <strong>Verify it is working:</strong>{" "}
          1) Run <em>Test connection</em> below for a live{" "}
          <code className="hearth-mono">DecisionResponse</code>. 2) Check Split
          Inbox tabs and Updates sub-labels update cleanly (undecided Updates
          mail falls back to <code className="hearth-mono">Notifications</code>). 3)
          Inspect every <code className="hearth-mono">classify</code> request in{" "}
          <em>{whatLeftMyDeviceTitle()}</em> (Gmail-tabbed mail outside Updates and
          rule-decided mail make zero network calls)
          {effectiveOpenNetworkLog && (
            <>
              {" "}
              <button
                type="button"
                className="hearth-btn small"
                onClick={effectiveOpenNetworkLog}
              >
                Open Network Log
              </button>
            </>
          )}
          .
        </div>
      </div>

      <div
        className="hearth-section-card"
        data-testid="account-tab-sources-card"
        data-setting-id="ai-classifier-sources"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Inbox Tab Source by Account
          </span>
          <span className="hearth-section-meta">Local read-only · zero Gmail write-back</span>
        </div>
        <p className="hearth-section-copy">
          Gmail accounts with inbox categories enabled inherit Gmail&apos;s top-level
          tabs locally without writing back to Gmail; Hearth only splits{" "}
          <strong>Updates</strong> into four sub-labels and flags{" "}
          <strong>Needs Reply</strong> on your {deviceNoun()}. Non-Gmail accounts (or Gmail
          with categories turned off) have their tabs sorted locally by Hearth.
        </p>

        {effectiveAccounts.length === 0 ? (
          <div className="hearth-chain-empty">
            No accounts connected yet. Connect Gmail or IMAP to see how tabs are
            assigned per account.
          </div>
        ) : (
          <div className="hearth-rule-list" role="list" aria-label="Account tab sources">
            {effectiveAccounts.map((acct) => {
              const source: AccountTabSource =
                effectiveTabSources[acct.id] ?? "hearth";
              const isGmail = source === "gmail";
              return (
                <div
                  key={acct.id}
                  role="listitem"
                  className="hearth-rule-row"
                  data-testid={`account-tab-source-${acct.id}`}
                >
                  <div className="hearth-rule-info">
                    <div className="hearth-rule-primary">
                      <span>{acct.display_name || acct.email}</span>
                      <code className="hearth-mono hearth-rule-sender">
                        {acct.email}
                      </code>
                    </div>
                  </div>
                  <span
                    className={`hearth-badge ${isGmail ? "badge-mac" : "hearth-badge-neutral"}`}
                    data-tab-source={source}
                  >
                    {isGmail ? "Tabs from Gmail" : "Tabs by Hearth"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div
        className="hearth-section-card"
        data-testid="learned-sender-rules-section"
        data-setting-id="ai-classifier-rules"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Learned Sender Rules ({learnedRules.length})
          </span>
          <span className="hearth-section-meta">Local SQLite · beats AI &amp; rules</span>
        </div>
        <p className="hearth-section-copy">
          Moving a thread inside <strong>Updates</strong> with{" "}
          <code className="hearth-mono">V</code> teaches Hearth Mail a local
          sender rule so future Updates mail from that sender is filed
          immediately without calling a model. Delete any rule that goes stale.
        </p>

        {ruleError && (
          <div className="hearth-alert-banner red hearth-section-gap-sm" role="alert">
            {ruleError}
          </div>
        )}

        {learnedRules.length === 0 ? (
          <div className="hearth-chain-empty">
            No learned sender rules yet. Press <code className="hearth-mono">V</code>{" "}
            on a thread in Updates to teach Hearth Mail where a sender belongs.
          </div>
        ) : (
          <div className="hearth-rule-list" role="list" aria-label="Learned sender rules">
            {learnedRules.map((rule) => {
              const cat = resolveThreadCategory(rule.category_id, allResolvableCategories);
              const inactive = isRuleInactiveForGmail(
                rule,
                effectiveAccounts,
                effectiveTabSources,
              );
              return (
                <div
                  key={rule.id}
                  role="listitem"
                  className="hearth-rule-row"
                  data-testid={`learned-rule-${rule.id}`}
                >
                  <div className="hearth-rule-info">
                    <div className="hearth-rule-primary">
                      <code className="hearth-mono hearth-rule-sender">
                        {rule.sender_key}
                      </code>
                      <span className="hearth-badge hearth-badge-neutral">
                        {cat && (
                          <span
                            className="hearth-rule-cat-dot"
                            style={{ background: cat.color ?? "var(--accent)" }}
                            aria-hidden="true"
                          />
                        )}
                        {cat?.name ?? rule.category_id}
                      </span>
                      {inactive && (
                        <span
                          className="hearth-badge badge-cloud"
                          data-testid={`rule-inactive-badge-${rule.id}`}
                        >
                          Not used: Gmail decides this tab
                        </span>
                      )}
                    </div>
                    <div className="hearth-rule-meta">
                      {rule.subject_pattern && (
                        <span>
                          Subject: <code className="hearth-mono">{rule.subject_pattern}</code>
                        </span>
                      )}
                      <span className="hearth-tabular">
                        {rule.hit_count} {rule.hit_count === 1 ? "hit" : "hits"}
                      </span>
                      <span>Last used: {formatRuleTimestamp(rule.last_used_at)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="hearth-btn small danger"
                    disabled={deletingRuleId === rule.id}
                    aria-label={`Delete sender rule for ${rule.sender_key}`}
                    onClick={() => void handleDeleteRule(rule.id)}
                  >
                    Delete
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div
        className="hearth-section-card"
        data-testid="classifier-categories-card"
        data-setting-id="ai-classifier-categories"
      >
        <div className="hearth-section-head">
          <span className="hearth-section-title">
            Inbox Tabs &amp; Updates Sub-labels
          </span>
          <span className="hearth-section-meta">Gmail tabs + 4 local Updates sub-labels</span>
        </div>
        <div className="hearth-cat-criteria-list" data-testid="classifier-top-level-tabs-list">
          {allDisplayCategories.map((cat) => (
            <div key={cat.id} className="hearth-cat-criteria-row">
              <span className="hearth-cat-criteria-name">
                <span
                  className="hearth-rule-cat-dot"
                  style={{ background: cat.color ?? "var(--text-muted)" }}
                  aria-hidden="true"
                />
                <span>{cat.name}</span>
              </span>
              <span className="hearth-cat-criteria-desc">
                {cat.description ?? ""}
              </span>
            </div>
          ))}
        </div>

        <div className="hearth-section-head hearth-section-head-spaced hearth-section-gap">
          <span className="hearth-section-title">
            Updates Sub-labels ({updatesSubCategories.length})
          </span>
          <span className="hearth-section-meta">Local split inside Updates only</span>
        </div>
        <div className="hearth-cat-criteria-list" data-testid="classifier-updates-sublabels-list">
          {updatesSubCategories.map((sub) => (
            <div key={sub.id} className="hearth-cat-criteria-row">
              <span className="hearth-cat-criteria-name">
                <span
                  className="hearth-rule-cat-dot"
                  style={{ background: sub.color ?? "var(--text-muted)" }}
                  aria-hidden="true"
                />
                <span>{sub.name}</span>
              </span>
              <span className="hearth-cat-criteria-desc">
                {sub.description ?? ""}
              </span>
            </div>
          ))}
        </div>
      </div>

      <div
        className="hearth-section-card"
        data-setting-id="ai-classifier-profiles"
      >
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
          const isCloud = Boolean(badge?.is_cloud);
          const keychainKey =
            profile.keychain_item?.trim() ||
            defaultKeychainItemForProfile("classifier", id);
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
                    {effectiveUrl
                      ? `${effectiveUrl}${
                          (profile.kind === "jev" ||
                            profile.kind === "gemini_decision" ||
                            profile.kind === "openai_decision") &&
                          !profile.base_url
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
                    disabled={isActive || blocked || missingCloudKey}
                    onClick={() => {
                      if (missingCloudKey) return;
                      onChange({
                        ...config,
                        classifier: { ...config.classifier, active: id },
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

              {isCloud && providerName && badge && (
                <div
                  className="hearth-alert-banner hearth-section-gap-sm"
                  data-testid={`cloud-classifier-disclosure-${id}`}
                >
                  <strong>Cloud AI opt-in ({providerName}):</strong> Hearth hosts
                  no classifier. Cloud AI activates only once you enter your own
                  API key below. Mail then goes straight from your {deviceNoun()} to{" "}
                  {providerName} (<code className="hearth-mono">{badge.host}</code>).
                  What {providerName} receives per classified message: subject
                  plus up to 1,200 body characters, sender domain, and bulk flag.
                </div>
              )}

              {profile.kind !== "off" && (
                <KeychainSecretControl
                  itemKey={profile.keychain_item}
                  suggestedItemKey={defaultKeychainItemForProfile(
                    "classifier",
                    id,
                  )}
                  onSecretStatusChange={handleSecretStatusChange}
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

            {testResult.health.message && (
              <div className="hearth-test-detail">
                {testResult.health.message}
              </div>
            )}

            {testResult.sampleDecision && (
              <div className="hearth-test-sample">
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
                url={getClassifierProfileEffectiveUrl({
                  kind: editor.kind,
                  base_url: editor.base_url.trim() || null,
                  model: editor.model.trim() || null,
                  keychain_item: editor.keychain_item.trim() || null,
                })}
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
                    handleEditorKindChange(e.target.value as ClassifierProfileKind)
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
                          : editor.kind === "gemini_decision"
                            ? DEFAULT_GEMINI_BASE_URL
                            : editor.kind === "openai_decision"
                              ? DEFAULT_OPENAI_BASE_URL
                              : "http://127.0.0.1:11434"
                      }
                      value={editor.base_url}
                      onChange={(e) =>
                        setEditor({ ...editor, base_url: e.target.value })
                      }
                    />
                  </div>

                  <div className="hearth-config-field hearth-config-field-full">
                    <label
                      htmlFor="clf-edit-apikey"
                      className="hearth-config-field-label"
                    >
                      API key (optional — saved to {secretStoreShortName()}, never in config.toml)
                    </label>
                    <div className="hearth-keychain-form">
                      <input
                        id="clf-edit-apikey"
                        type="password"
                        className="hearth-input compact"
                        autoComplete="off"
                        placeholder={
                          editor.mode === "edit"
                            ? `Paste new key or leave blank to use saved ${secretStoreShortName()} key`
                            : `Paste API key (${secretStoreShortName()} only)`
                        }
                        value={editor.api_key}
                        onChange={(e) =>
                          setEditor({ ...editor, api_key: e.target.value })
                        }
                      />
                      <button
                        type="button"
                        className="hearth-btn small"
                        data-testid="clf-edit-validate-btn"
                        disabled={editorValidating}
                        onClick={() => void handleValidateEditorModels()}
                      >
                        {editorValidating ? "Validating…" : "Validate & load models"}
                      </button>
                    </div>
                    {editorValidationMsg && (
                      <div
                        role={editorValidationMsg.ok ? "status" : "alert"}
                        className={`hearth-toggle-desc ${editorValidationMsg.ok ? "hearth-test-status-ok" : "hearth-test-status-error"}`}
                        data-testid="clf-edit-validation-msg"
                      >
                        {editorValidationMsg.text}
                      </div>
                    )}
                  </div>

                  <div className="hearth-config-field">
                    <label
                      htmlFor="clf-edit-model"
                      className="hearth-config-field-label"
                    >
                      model
                    </label>
                    {editorModels.length > 0 && !editor.customModel ? (
                      <select
                        id="clf-edit-model"
                        className="hearth-select hearth-mono"
                        data-testid="clf-edit-model-select"
                        value={editor.model}
                        onChange={(e) => {
                          if (e.target.value === "__custom__") {
                            setEditor({ ...editor, customModel: true });
                          } else {
                            setEditor({ ...editor, model: e.target.value });
                          }
                        }}
                      >
                        {editor.model && !editorModels.includes(editor.model) && (
                          <option value={editor.model}>{editor.model}</option>
                        )}
                        {editorModels.map((m) => (
                          <option key={m} value={m}>
                            {m}
                          </option>
                        ))}
                        <option value="__custom__">Custom model ID…</option>
                      </select>
                    ) : (
                      <input
                        id="clf-edit-model"
                        type="text"
                        className="hearth-input hearth-mono"
                        placeholder={
                          editor.kind === "gemini_decision"
                            ? "gemini-decision-2"
                            : editor.kind === "openai_decision"
                              ? "gpt-6-luna"
                              : "clef-flash"
                        }
                        value={editor.model}
                        onChange={(e) =>
                          setEditor({ ...editor, model: e.target.value })
                        }
                      />
                    )}
                  </div>

                  <div className="hearth-config-field hearth-config-field-full">
                    <label
                      htmlFor="clf-edit-keychain"
                      className="hearth-config-field-label"
                    >
                      keychain_item ({secretStoreName()} reference only — never an API key)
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

            {(() => {
              const editorUrl = getClassifierProfileEffectiveUrl({
                kind: editor.kind,
                base_url: editor.base_url.trim() || null,
                model: editor.model.trim() || null,
                keychain_item: editor.keychain_item.trim() || null,
              });
              const editorBadge = editorUrl
                ? safeClassifyEndpointPrivacy(editorUrl)
                : null;
              if (!editorBadge?.is_cloud) return null;
              const editorProvider = cloudProviderDisplayName(
                editorBadge.host,
                editor.kind,
              );
              return (
                <div
                  className="hearth-alert-banner hearth-section-gap-sm"
                  data-testid="cloud-classifier-editor-disclosure"
                >
                  <strong>Cloud AI opt-in ({editorProvider}):</strong> Hearth
                  hosts no classifier. This cloud profile activates only once you
                  save your own API key in {secretStoreShortName()}. Mail then goes straight from
                  your {deviceNoun()} to {editorProvider} (
                  <code className="hearth-mono">{editorBadge.host}</code>): subject
                  plus up to 1,200 body characters, sender domain, and bulk flag.
                </div>
              );
            })()}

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
        title="Classifier Fallback Chain Order"
        settingId="ai-classifier-fallback"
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

      <SmartRulesSettings config={config} />

      <ClassifierTestLab
        config={config}
        onOpenNetworkLog={effectiveOpenNetworkLog}
      />

      <div
        className="hearth-section-card"
        data-setting-id="ai-classifier-compare"
      >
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
                  accuracy benchmarking.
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

            <div className="hearth-config-grid hearth-compare-grid">
              <div className="hearth-config-field">
                <label
                  htmlFor="classifier-compare-primary"
                  className="hearth-config-field-label"
                >
                  Primary profile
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
                  Secondary profile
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
