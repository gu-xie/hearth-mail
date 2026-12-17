import { useState } from "react";
import type { PrivacyBadge as PrivacyBadgeType } from "../../contracts";
import { PrivacyBadge } from "../privacy/PrivacyBadge.tsx";
import {
  addFallbackItem,
  moveFallbackItem,
  removeFallbackItem,
  reorderFallbackList,
} from "./configUtils";

export interface FallbackProfileMeta {
  id: string;
  model?: string | null;
  badge: PrivacyBadgeType | null;
}

export interface FallbackChainEditorProps {
  title?: string;
  settingId?: string;
  fallback: readonly string[];
  availableProfiles: readonly FallbackProfileMeta[];
  onChange: (nextFallback: string[]) => void;
}

export function FallbackChainEditor({
  title = "Fallback Chain Order",
  settingId,
  fallback,
  availableProfiles,
  onChange,
}: FallbackChainEditorProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const addableProfiles = availableProfiles.filter(
    (p) => !fallback.includes(p.id),
  );
  const [selectedToAdd, setSelectedToAdd] = useState<string>(
    addableProfiles[0]?.id ?? "",
  );

  const effectiveAddId = addableProfiles.some((p) => p.id === selectedToAdd)
    ? selectedToAdd
    : (addableProfiles[0]?.id ?? "");

  const profileMap = new Map(availableProfiles.map((p) => [p.id, p]));

  return (
    <div className="hearth-section-card" data-setting-id={settingId}>
      <div className="hearth-section-head">
        <span className="hearth-section-title">{title}</span>
        <span className="hearth-section-meta">
          Drag rows or use Move Up / Move Down
        </span>
      </div>

      {fallback.length === 0 ? (
        <div className="hearth-chain-empty">
          No fallback providers configured.
        </div>
      ) : (
        <div>
          {fallback.map((profileId, idx) => {
            const meta = profileMap.get(profileId);
            return (
              <div
                key={profileId}
                className={`hearth-chain-item${dragIndex === idx ? " is-dragging" : ""}${dragOverIndex === idx && dragIndex !== idx ? " is-drag-over" : ""}`}
                draggable
                onDragStart={() => setDragIndex(idx)}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragOverIndex !== idx) setDragOverIndex(idx);
                }}
                onDragLeave={() => {
                  if (dragOverIndex === idx) setDragOverIndex(null);
                }}
                onDrop={() => {
                  if (dragIndex !== null && dragIndex !== idx) {
                    onChange(reorderFallbackList(fallback, dragIndex, idx));
                  }
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
                onDragEnd={() => {
                  setDragIndex(null);
                  setDragOverIndex(null);
                }}
              >
                <div className="hearth-chain-item-info">
                  <span className="hearth-mono hearth-tabular hearth-chain-rank">
                    #{idx + 1}
                  </span>
                  <strong className="hearth-mono hearth-chain-id">
                    {profileId}
                  </strong>
                  {meta?.model && (
                    <span className="hearth-badge hearth-badge-neutral">
                      {meta.model}
                    </span>
                  )}
                  {meta?.badge && <PrivacyBadge badge={meta.badge} />}
                </div>

                <div className="hearth-chain-actions">
                  <button
                    type="button"
                    className="hearth-btn small"
                    aria-label={`Move ${profileId} up`}
                    disabled={idx === 0}
                    onClick={() => onChange(moveFallbackItem(fallback, idx, -1))}
                  >
                    Move Up
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small"
                    aria-label={`Move ${profileId} down`}
                    disabled={idx === fallback.length - 1}
                    onClick={() => onChange(moveFallbackItem(fallback, idx, 1))}
                  >
                    Move Down
                  </button>
                  <button
                    type="button"
                    className="hearth-btn small danger"
                    aria-label={`Remove ${profileId} from fallback`}
                    onClick={() => onChange(removeFallbackItem(fallback, idx))}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {addableProfiles.length > 0 && (
        <div className="hearth-chain-add-row">
          <select
            className="hearth-select compact"
            aria-label="Add fallback provider"
            value={effectiveAddId}
            onChange={(e) => setSelectedToAdd(e.target.value)}
          >
            {addableProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id}
                {p.model ? ` (${p.model})` : ""}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="hearth-btn"
            disabled={!effectiveAddId}
            onClick={() => onChange(addFallbackItem(fallback, effectiveAddId))}
          >
            Add Fallback
          </button>
        </div>
      )}
    </div>
  );
}
