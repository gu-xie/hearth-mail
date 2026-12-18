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
    label: "Sorter",
    tabId: "ai-tab-classifier",
    panelId: "ai-panel-classifier",
  },
  {
    id: "general",
    label: "Drafting",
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
            Configure fast email sorting and drafting models for replies and
            summaries. Privacy badges are computed strictly from each endpoint
            URL—never user-selected.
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
        role="tablist"
        aria-label="AI capabilities"
        data-testid="ai-posture-strip"
      >
        {AI_SUBTABS.map((item) => {
          const isSelected = activeSubtab === item.id;
          const isSorter = item.id === "classifier";
          const activeProfileId = isSorter
            ? config.classifier.active
            : config.drafting.active;
          const activeModel = isSorter
            ? activeClassifierProfile?.model
            : activeDraftingProfile?.model;
          const badge = isSorter ? classifierBadge : draftingBadge;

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
              className={`hearth-posture-tile is-interactive${
                isSelected ? " is-selected" : ""
              }`}
              data-testid={isSorter ? "ai-posture-classifier" : "ai-posture-drafting"}
              onClick={() => selectSubtab(item.id)}
              onKeyDown={handleTabKeyDown}
            >
              <div className="hearth-posture-tile-head">
                <span className="hearth-posture-label">
                  <Icon name={isSorter ? "sparkle" : "pen"} size={12} />
                  <span>{item.label}</span>
                </span>
                <PrivacyBadge badge={badge} />
              </div>
              <div className="hearth-posture-value">
                <span className="hearth-mono">{activeProfileId}</span>
                {activeModel ? ` · ${activeModel}` : ""}
              </div>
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
