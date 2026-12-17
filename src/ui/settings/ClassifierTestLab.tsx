import { useEffect, useMemo, useState } from "react";
import {
  hearthApi,
  type AppConfig,
  type ClassifierLabProfileResult,
  type TestClassifySampleRequest,
  type TestClassifySampleResult,
} from "../../contracts";
import { PrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import { whatLeftMyDeviceTitle } from "../shared/platform";

export interface ClassifierLabSamplePreset {
  id: string;
  label: string;
  from_address: string;
  subject: string;
  body_excerpt: string;
}

/**
 * Built-in synthetic @example.com email samples for the Classifier Test Area.
 * Real inbox mail is never read or used unless explicitly pasted by the user.
 */
export const CLASSIFIER_LAB_PRESETS: readonly ClassifierLabSamplePreset[] = [
  {
    id: "personal",
    label: "Personal follow-up",
    from_address: "alex.rivera@example.com",
    subject: "Quick question about Thursday's launch checklist",
    body_excerpt:
      "Hey — could you double-check the release notes before 3 PM tomorrow? Let me know if you want to pair on the final pass.",
  },
  {
    id: "receipt",
    label: "Order receipt",
    from_address: "billing@shop.example.com",
    subject: "Your receipt for order #4821 — $42.00",
    body_excerpt:
      "Thanks for your purchase. Total charged: $42.00 on Visa ending in 4242. View your invoice and itemized receipt online.",
  },
  {
    id: "shipping",
    label: "Package shipped",
    from_address: "shipping@parcel.example.com",
    subject: "Your package is out for delivery today",
    body_excerpt:
      "Tracking #1Z999AA10123456784 is on the delivery truck and scheduled to arrive between 1:00 PM and 5:00 PM.",
  },
  {
    id: "security",
    label: "Security alert",
    from_address: "security@accounts.example.com",
    subject: "New sign-in detected on your account",
    body_excerpt:
      "We noticed a new sign-in from a desktop browser. If this was you, no action is needed. Otherwise reset your password immediately.",
  },
  {
    id: "promo",
    label: "Marketing promo",
    from_address: "deals@store.example.com",
    subject: "Weekend flash sale: 30% off everything",
    body_excerpt:
      "Limited-time offer ends Sunday at midnight. Use code SAVE30 at checkout. Unsubscribe from promotional emails at any time.",
  },
  {
    id: "forum",
    label: "Mailing list",
    from_address: "digest@lists.example.com",
    subject: "[dev-list] Weekly RFC summary and release schedule",
    body_excerpt:
      "This week's mailing list thread covers the upcoming protocol draft, contributor notes, and open review items.",
  },
];

export interface ClassifierTestLabProps {
  config: AppConfig;
  onOpenNetworkLog?: () => void;
  /** Optional runner override for unit tests or previews. */
  onRunSampleTest?: (
    req: TestClassifySampleRequest,
  ) => Promise<TestClassifySampleResult>;
}

function formatCategoryLabel(category: string | null): string {
  if (!category) return "Unassigned";
  return category
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatLatencyDelta(deltaMs: number): string {
  if (deltaMs === 0) return "Same speed (0 ms)";
  return deltaMs > 0
    ? `Secondary +${deltaMs} ms slower`
    : `Secondary ${Math.abs(deltaMs)} ms faster`;
}

function LabResultCard({
  heading,
  result,
}: {
  heading: string;
  result: ClassifierLabProfileResult;
}) {
  const confidencePct = Math.round(
    Math.max(0, Math.min(1, result.confidence)) * 100,
  );
  const topScores = useMemo(
    () =>
      [...result.scores]
        .sort((a, b) => b.probability - a.probability)
        .slice(0, 4),
    [result.scores],
  );

  return (
    <div
      className="hearth-lab-result-card"
      data-testid={`classifier-lab-result-${heading.toLowerCase()}`}
    >
      <div className="hearth-lab-result-head">
        <div>
          <span className="hearth-lab-result-role">{heading}</span>
          <span className="hearth-lab-result-profile hearth-mono">
            {result.profile_id}
          </span>
          {result.model && (
            <span className="hearth-lab-result-model hearth-mono">
              ({result.model})
            </span>
          )}
        </div>
        <PrivacyBadge badge={result.privacy_badge} />
      </div>

      {result.error ? (
        <div className="hearth-alert-banner red" role="alert">
          {result.error}
        </div>
      ) : (
        <>
          <div className="hearth-lab-metrics">
            <div className="hearth-lab-metric">
              <span className="hearth-lab-metric-label">Category</span>
              <span className="hearth-lab-metric-value">
                <span className="hearth-badge hearth-badge-neutral">
                  {formatCategoryLabel(result.category)}
                </span>
                {result.sub_category && (
                  <span className="hearth-badge badge-mac">
                    {formatCategoryLabel(result.sub_category)}
                  </span>
                )}
              </span>
            </div>

            <div className="hearth-lab-metric">
              <span className="hearth-lab-metric-label">Confidence</span>
              <span className="hearth-lab-metric-value hearth-tabular">
                {confidencePct}%
                {result.below_min_confidence && (
                  <span className="hearth-badge hearth-badge-warn">Below threshold</span>
                )}
              </span>
            </div>

            <div className="hearth-lab-metric">
              <span className="hearth-lab-metric-label">Response time</span>
              <span className="hearth-lab-metric-value hearth-tabular">
                {result.latency_ms} ms
              </span>
            </div>

            <div className="hearth-lab-metric">
              <span className="hearth-lab-metric-label">Source</span>
              <span className="hearth-lab-metric-value hearth-mono">
                {result.source}
              </span>
            </div>
          </div>

          {topScores.length > 0 && (
            <div className="hearth-lab-scores">
              {topScores.map((score) => (
                <span
                  key={score.label}
                  className="hearth-chip hearth-tabular"
                >
                  {score.label}: {Math.round(score.probability * 100)}%
                </span>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function ClassifierTestLab({
  config,
  onOpenNetworkLog,
  onRunSampleTest,
}: ClassifierTestLabProps) {
  const profileIds = useMemo(
    () => Object.keys(config.classifier.profiles),
    [config.classifier.profiles],
  );

  const [selectedPresetId, setSelectedPresetId] = useState<string>(
    CLASSIFIER_LAB_PRESETS[0].id,
  );
  const [fromAddress, setFromAddress] = useState<string>(
    CLASSIFIER_LAB_PRESETS[0].from_address,
  );
  const [subject, setSubject] = useState<string>(
    CLASSIFIER_LAB_PRESETS[0].subject,
  );
  const [bodyExcerpt, setBodyExcerpt] = useState<string>(
    CLASSIFIER_LAB_PRESETS[0].body_excerpt,
  );

  const [primaryProfileId, setPrimaryProfileId] = useState<string>(
    config.classifier.active,
  );
  const [compareEnabled, setCompareEnabled] = useState<boolean>(false);
  const [secondaryProfileId, setSecondaryProfileId] = useState<string>(() => {
    const configured = config.classifier.compare?.secondary;
    if (configured && configured in config.classifier.profiles) {
      return configured;
    }
    return (
      profileIds.find((id) => id !== config.classifier.active) ??
      config.classifier.active
    );
  });

  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<TestClassifySampleResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Keep selected profile IDs valid if profiles are added/removed/renamed.
  useEffect(() => {
    if (!(primaryProfileId in config.classifier.profiles)) {
      setPrimaryProfileId(config.classifier.active);
    }
    if (!(secondaryProfileId in config.classifier.profiles)) {
      const nextAlt =
        profileIds.find((id) => id !== config.classifier.active) ??
        config.classifier.active;
      setSecondaryProfileId(nextAlt);
    }
  }, [
    config.classifier.active,
    config.classifier.profiles,
    primaryProfileId,
    secondaryProfileId,
    profileIds,
  ]);

  function applyPreset(preset: ClassifierLabSamplePreset) {
    setSelectedPresetId(preset.id);
    setFromAddress(preset.from_address);
    setSubject(preset.subject);
    setBodyExcerpt(preset.body_excerpt);
    setResult(null);
    setError(null);
  }

  async function handleRunTest(e: React.FormEvent) {
    e.preventDefault();
    setRunning(true);
    setError(null);
    try {
      const req: TestClassifySampleRequest = {
        from_address: fromAddress.trim(),
        subject: subject.trim(),
        body_excerpt: bodyExcerpt.trim(),
        profile_id: primaryProfileId,
        compare_profile_id: compareEnabled ? secondaryProfileId : null,
      };
      const res = onRunSampleTest
        ? await onRunSampleTest(req)
        : await hearthApi.testClassifySample(req);
      setResult(res);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div
      className="hearth-section-card"
      data-testid="classifier-test-lab"
      data-setting-id="ai-classifier-lab"
    >
      <div className="hearth-section-head">
        <span className="hearth-section-title">Classifier Test Area</span>
        <span className="hearth-badge hearth-badge-neutral">
          Synthetic &amp; Pasted Only
        </span>
      </div>
      <p className="hearth-section-copy">
        Try a built-in synthetic sample or paste text to test your active
        profile—or compare two profiles side by side. Real inbox mail is never
        read or modified, and every remote model call is logged in{" "}
        {whatLeftMyDeviceTitle()}.
      </p>

      <div
        className="hearth-lab-presets"
        role="group"
        aria-label="Built-in synthetic email samples"
      >
        {CLASSIFIER_LAB_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={`hearth-btn small ${
              selectedPresetId === preset.id ? "primary" : ""
            }`}
            aria-pressed={selectedPresetId === preset.id}
            onClick={() => applyPreset(preset)}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <form className="hearth-lab-form" onSubmit={(e) => void handleRunTest(e)}>
        <div className="hearth-config-grid">
          <div className="hearth-config-field">
            <label
              htmlFor="classifier-lab-from"
              className="hearth-config-field-label"
            >
              From (optional)
            </label>
            <input
              id="classifier-lab-from"
              type="text"
              className="hearth-input hearth-mono"
              placeholder="sender@example.com"
              value={fromAddress}
              onChange={(e) => {
                setSelectedPresetId("custom");
                setFromAddress(e.target.value);
              }}
            />
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="classifier-lab-subject"
              className="hearth-config-field-label"
            >
              Subject
            </label>
            <input
              id="classifier-lab-subject"
              type="text"
              className="hearth-input"
              placeholder="Enter or paste an email subject"
              value={subject}
              onChange={(e) => {
                setSelectedPresetId("custom");
                setSubject(e.target.value);
              }}
            />
          </div>

          <div className="hearth-config-field hearth-config-field-full">
            <label
              htmlFor="classifier-lab-body"
              className="hearth-config-field-label"
            >
              Body excerpt
            </label>
            <textarea
              id="classifier-lab-body"
              className="hearth-textarea"
              rows={3}
              placeholder="Paste a short message body to test..."
              value={bodyExcerpt}
              onChange={(e) => {
                setSelectedPresetId("custom");
                setBodyExcerpt(e.target.value);
              }}
            />
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="classifier-lab-primary-profile"
              className="hearth-config-field-label"
            >
              Profile to test
            </label>
            <select
              id="classifier-lab-primary-profile"
              className="hearth-select"
              value={primaryProfileId}
              onChange={(e) => setPrimaryProfileId(e.target.value)}
            >
              {profileIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                  {id === config.classifier.active ? " (active)" : ""}
                </option>
              ))}
            </select>
          </div>

          <div className="hearth-config-field">
            <label
              htmlFor="classifier-lab-secondary-profile"
              className="hearth-config-field-label"
            >
              Compare with
            </label>
            <select
              id="classifier-lab-secondary-profile"
              className="hearth-select"
              disabled={!compareEnabled}
              value={secondaryProfileId}
              onChange={(e) => setSecondaryProfileId(e.target.value)}
            >
              {profileIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                  {id === config.classifier.active ? " (active)" : ""}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="hearth-lab-actions">
          <label className="hearth-lab-compare-toggle">
            <input
              type="checkbox"
              checked={compareEnabled}
              onChange={(e) => setCompareEnabled(e.target.checked)}
            />
            <span>Compare two profiles side by side</span>
          </label>

          <button
            type="submit"
            className="hearth-btn primary"
            disabled={running || (!subject.trim() && !bodyExcerpt.trim())}
          >
            {running
              ? "Running..."
              : compareEnabled
                ? "Run Side-by-Side Compare"
                : "Run Test"}
          </button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="hearth-alert-banner red hearth-section-gap-sm"
          data-testid="classifier-lab-error"
        >
          {error}
        </div>
      )}

      {result && (
        <div className="hearth-lab-output" data-testid="classifier-lab-output">
          {result.secondary && (
            <div className="hearth-lab-compare-banner">
              <span
                className={`hearth-badge ${
                  result.agreed ? "badge-mac" : "hearth-badge-error"
                }`}
                data-testid="classifier-lab-agreement"
              >
                {result.agreed ? "Agreed" : "Disagreed"}
              </span>
              {result.latency_delta_ms !== null &&
                result.latency_delta_ms !== undefined && (
                  <span className="hearth-lab-muted hearth-tabular">
                    {formatLatencyDelta(result.latency_delta_ms)}
                  </span>
                )}
              {result.needs_reply && (
                <span className="hearth-badge hearth-badge-neutral">
                  Needs Reply flagged
                </span>
              )}
            </div>
          )}

          <div
            className={`hearth-lab-results-grid ${
              result.secondary ? "is-compare" : ""
            }`}
          >
            <LabResultCard
              heading={result.secondary ? "Primary" : "Result"}
              result={result.primary}
            />
            {result.secondary && (
              <LabResultCard heading="Secondary" result={result.secondary} />
            )}
          </div>

          <div className="hearth-lab-footer">
            <span className="hearth-lab-muted">
              {result.network_entries_logged > 0
                ? `Logged ${result.network_entries_logged} remote request${
                    result.network_entries_logged === 1 ? "" : "s"
                  } in ${whatLeftMyDeviceTitle()}.`
                : "Ran locally with zero network requests."}
              {!result.secondary && result.needs_reply
                ? " Also flagged as Needs Reply."
                : ""}
            </span>
            {onOpenNetworkLog && result.network_entries_logged > 0 && (
              <button
                type="button"
                className="hearth-btn small"
                onClick={onOpenNetworkLog}
              >
                Inspect in {whatLeftMyDeviceTitle()}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
