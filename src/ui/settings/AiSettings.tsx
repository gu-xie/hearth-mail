import { useRef, useState, type KeyboardEvent } from "react";
import type { AppConfig } from "../../contracts";
import { PrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import {
  getClassifierProfilePrivacyBadge,
  getDraftProfilePrivacyBadge,
  offlinePrivacyBadge,
} from "../privacy/privacyBadge";
import { Icon } from "../shared/Icon";
import {
  AiClassifierSettings,
  type ClassifierConnectionTestResult,
} from "./AiClassifierSettings";
import {
  AiDraftingSettings,
  type DraftConnectionTestResult,
  type GhostTextTestResult,
} from "./AiDraftingSettings";

export type AiSubtabId = "classifier" | "general";

export interface AiSettingsProps {
  config: AppConfig;
  onChange: (nextConfig: AppConfig) => void;
  /** Initial subtab when uncontrolled. Defaults to `"classifier"`. */
  initialSubtab?: AiSubtabId;
  /** Controlled subtab value. */
  subtab?: AiSubtabId;
  onSubtabChange?: (subtab: AiSubtabId) => void;
  onTestClassifierConnection?: (
    profileId: string,
  ) => Promise<ClassifierConnectionTestResult>;
  onTestDraftingConnection?: (
    profileId: string,
  ) => Promise<DraftConnectionTestResult>;
  onTestDraftingGhostText?: (
    profileId: string,
  ) => Promise<GhostTextTestResult>;
}

const AI_SUBTABS: ReadonlyArray<{
  id: AiSubtabId;
  label: string;
  tabId: string;
  panelId: string;
}> = [
  {
    id: "classifier",
    label: "Classifier",
    tabId: "ai-tab-classifier",
    panelId: "ai-panel-classifier",
  },
  {
    id: "general",
    label: "General Intelligence",
    tabId: "ai-tab-general",
    panelId: "ai-panel-general",
  },
];

/**
 * Unified AI settings page combining `[classifier]` and `[drafting]` under one
 * navigable section while keeping their config sections separate.
 */
export function AiSettings({
  config,
  onChange,
  initialSubtab = "classifier",
  subtab,
  onSubtabChange,
  onTestClassifierConnection,
  onTestDraftingConnection,
  onTestDraftingGhostText,
}: AiSettingsProps) {
  const [internalSubtab, setInternalSubtab] =
    useState<AiSubtabId>(initialSubtab);
  const tabRefs = useRef<Record<AiSubtabId, HTMLButtonElement | null>>({
    classifier: null,
    general: null,
  });

  const activeSubtab = subtab ?? internalSubtab;

  function selectSubtab(next: AiSubtabId) {
    if (subtab === undefined) {
      setInternalSubtab(next);
    }
    onSubtabChange?.(next);
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    const currentIndex = AI_SUBTABS.findIndex((t) => t.id === activeSubtab);
    let nextIndex: number | null = null;

    if (e.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % AI_SUBTABS.length;
    } else if (e.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + AI_SUBTABS.length) % AI_SUBTABS.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = AI_SUBTABS.length - 1;
    }

    if (nextIndex !== null) {
      e.preventDefault();
      const target = AI_SUBTABS[nextIndex];
      selectSubtab(target.id);
      tabRefs.current[target.id]?.focus();
    }
  }

  const activeMeta =
    AI_SUBTABS.find((t) => t.id === activeSubtab) ?? AI_SUBTABS[0];

  const activeClassifierProfile =
    config.classifier.profiles[config.classifier.active];
  const classifierBadge = activeClassifierProfile
    ? getClassifierProfilePrivacyBadge(activeClassifierProfile) ??
      offlinePrivacyBadge()
    : offlinePrivacyBadge();

  const activeDraftingProfile = config.drafting.profiles[config.drafting.active];
  const draftingBadge = activeDraftingProfile
    ? getDraftProfilePrivacyBadge(activeDraftingProfile) ??
      offlinePrivacyBadge()
    : offlinePrivacyBadge();

  return (
    <div>
      <div className="hearth-page-head">
        <div>
          <h1 className="hearth-page-h1">AI</h1>
          <p className="hearth-page-sub">
            Configure fast email classification and general intelligence models for
            drafting and summaries. Privacy badges are computed strictly from each
            endpoint URL—never user-selected.
          </p>
        </div>
        {config.privacy.local_only_mode && (
          <div className="hearth-page-actions">
            <span className="hearth-badge badge-mac">
              <Icon name="lock" size={12} />
              <span>Local-Only Mode Active</span>
            </span>
          </div>
        )}
      </div>

      <div
        className="hearth-posture-grid is-two-col hearth-section-gap"
        data-testid="ai-posture-strip"
      >
        <button
          type="button"
          className={`hearth-posture-tile is-interactive${
            activeSubtab === "classifier" ? " is-selected" : ""
          }`}
          data-testid="ai-posture-classifier"
          onClick={() => selectSubtab("classifier")}
        >
          <div className="hearth-posture-tile-head">
            <span className="hearth-posture-label">
              <Icon name="sparkle" size={12} />
              <span>Classifier</span>
            </span>
            <PrivacyBadge badge={classifierBadge} />
          </div>
          <div className="hearth-posture-value">
            <span className="hearth-mono">{config.classifier.active}</span>
            {activeClassifierProfile?.model
              ? ` · ${activeClassifierProfile.model}`
              : ""}
          </div>
        </button>

        <button
          type="button"
          className={`hearth-posture-tile is-interactive${
            activeSubtab === "general" ? " is-selected" : ""
          }`}
          data-testid="ai-posture-drafting"
          onClick={() => selectSubtab("general")}
        >
          <div className="hearth-posture-tile-head">
            <span className="hearth-posture-label">
              <Icon name="pen" size={12} />
              <span>General Intelligence</span>
            </span>
            <PrivacyBadge badge={draftingBadge} />
          </div>
          <div className="hearth-posture-value">
            <span className="hearth-mono">{config.drafting.active}</span>
            {activeDraftingProfile?.model
              ? ` · ${activeDraftingProfile.model}`
              : ""}
          </div>
        </button>
      </div>

      <div
        className="hearth-ai-tablist"
        role="tablist"
        aria-label="AI capabilities"
      >
        {AI_SUBTABS.map((item) => {
          const isSelected = activeSubtab === item.id;
          const activeProfile =
            item.id === "classifier"
              ? config.classifier.active
              : config.drafting.active;

          return (
            <button
              key={item.id}
              ref={(el) => {
                tabRefs.current[item.id] = el;
              }}
              type="button"
              role="tab"
              id={item.tabId}
              aria-selected={isSelected}
              aria-controls={item.panelId}
              tabIndex={isSelected ? 0 : -1}
              className={`hearth-ai-tab ${isSelected ? "active" : ""}`}
              onClick={() => selectSubtab(item.id)}
              onKeyDown={handleTabKeyDown}
            >
              <span>{item.label}</span>
              <span className="hearth-count-pill">{activeProfile}</span>
            </button>
          );
        })}
      </div>

      <div
        key={activeSubtab}
        role="tabpanel"
        id={activeMeta.panelId}
        aria-labelledby={activeMeta.tabId}
        className="hearth-ai-tabpanel"
      >
        {activeSubtab === "classifier" ? (
          <AiClassifierSettings
            config={config}
            onChange={onChange}
            onTestConnection={onTestClassifierConnection}
            embedded
          />
        ) : (
          <AiDraftingSettings
            config={config}
            onChange={onChange}
            onTestConnection={onTestDraftingConnection}
            onTestGhostText={onTestDraftingGhostText}
            embedded
          />
        )}
      </div>
    </div>
  );
}
