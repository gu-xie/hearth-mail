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
  fallback: readonly string[];
  availableProfiles: readonly FallbackProfileMeta[];
  onChange: (nextFallback: string[]) => void;
}

export function FallbackChainEditor({
  title = "Fallback Chain Order",
  fallback,
  availableProfiles,
  onChange,
}: FallbackChainEditorProps) {
  const [dragIndex, setDragIndex] = useState<number | null>(null);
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
    <div className="hearth-section-card">
      <div className="hearth-section-head">
        <span className="hearth-section-title">{title}</span>
        <span style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}>
          Drag rows or use Move Up / Move Down
        </span>
      </div>

      {fallback.length === 0 ? (
        <div
          style={{
            padding: "var(--space-2) var(--space-3)",
            borderRadius: "var(--radius-sm)",
            border: "1px dashed var(--border-strong)",
            color: "var(--text-muted)",
            fontSize: "var(--text-md)",
            marginBottom: "var(--space-2)",
          }}
        >
          No fallback providers configured.
        </div>
      ) : (
        <div>
          {fallback.map((profileId, idx) => {
            const meta = profileMap.get(profileId);
            return (
              <div
                key={profileId}
                className="hearth-chain-item"
                draggable
                onDragStart={() => setDragIndex(idx)}
                onDragOver={(e) => e.preventDefault()}
                onDrop={() => {
                  if (dragIndex !== null && dragIndex !== idx) {
                    onChange(reorderFallbackList(fallback, dragIndex, idx));
                  }
                  setDragIndex(null);
                }}
                onDragEnd={() => setDragIndex(null)}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "var(--space-2)",
                    flexWrap: "wrap",
                  }}
                >
                  <span
                    className="hearth-mono hearth-tabular"
                    style={{ fontSize: "var(--text-sm)", color: "var(--text-muted)" }}
                  >
                    #{idx + 1}
                  </span>
                  <strong className="hearth-mono" style={{ fontSize: "var(--text-md)" }}>
                    {profileId}
                  </strong>
                  {meta?.model && (
                    <span className="hearth-badge hearth-badge-neutral">
                      {meta.model}
                    </span>
                  )}
                  {meta?.badge && <PrivacyBadge badge={meta.badge} />}
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "var(--space-1)",
                  }}
                >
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
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: "var(--space-2)",
            marginTop: "var(--space-2)",
          }}
        >
          <select
            className="hearth-select"
            style={{ maxWidth: "240px" }}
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
