import { useEffect, useId, useRef, useState } from "react";
import { Icon, type IconName } from "../shared/Icon";
import { deviceNoun, staysOnDeviceLabel } from "../shared/platform";
import type { PrivacyBadge } from "../../contracts/types";
import { resolvePrivacyBadge } from "./helpers";

export interface PrivacyBadgePillProps {
  badge?: PrivacyBadge | null;
  leavesDevice?: boolean;
  detail?: string | null;
  /** Compact footer/bar mode: "Stays on this Mac" | "Stays on your network" | "External Cloud" | "Local AI offline". */
  compact?: boolean;
  offline?: boolean;
  /** Renders pill as interactive button opening a read-only destination popover with "Open AI settings…". Never toggles External Cloud. */
  onOpenAiSettings?: () => void;
}

function resolveCompactLabel(
  scope: "on_this_mac" | "on_your_network" | "external_host",
): string {
  switch (scope) {
    case "on_this_mac":
      return staysOnDeviceLabel();
    case "on_your_network":
      return "Stays on your network";
    case "external_host":
      return "External Cloud";
  }
}

function resolveDestinationDescription(
  scope: "on_this_mac" | "on_your_network" | "external_host",
  offline: boolean,
): string {
  if (offline) {
    return "Local AI isn't responding. AI actions are paused and will not fall back to External Cloud.";
  }
  switch (scope) {
    case "on_this_mac":
      return `AI prompts and draft text stay on this ${deviceNoun()}.`;
    case "on_your_network":
      return "AI prompts and draft text stay on your local network.";
    case "external_host":
      return "AI prompts and draft text are sent to External Cloud because External Cloud is enabled in AI settings.";
  }
}

export function PrivacyBadgePill({
  badge,
  leavesDevice,
  detail,
  compact = false,
  offline = false,
  onOpenAiSettings,
}: PrivacyBadgePillProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (
        wrapRef.current &&
        event.target instanceof Node &&
        !wrapRef.current.contains(event.target)
      ) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen]);

  const resolved = resolvePrivacyBadge(badge, leavesDevice);
  const isOffline = Boolean(offline);

  const icon: IconName = isOffline
    ? "warning"
    : resolved.scope === "external_host"
      ? "warning"
      : resolved.scope === "on_this_mac"
        ? "lock"
        : "server";

  const scopeClass = isOffline ? "badge-offline" : resolved.className;
  const scopeAttr = isOffline ? "offline" : resolved.scope;
  const label = isOffline
    ? "Local AI offline"
    : compact
      ? resolveCompactLabel(resolved.scope)
      : resolved.label;

  const hostDetail =
    badge?.host && !label.includes(badge.host) ? badge.host : null;
  const metaDetail = compact || isOffline ? null : detail?.trim() || hostDetail;
  const tooltip = isOffline
    ? "Local AI offline"
    : badge?.host
      ? `${label} (${badge.host})`
      : label;

  const pillClasses = `badge privacy-pill ${scopeClass}${compact ? " privacy-pill-compact" : ""}`;
  const offlineStyle = isOffline
    ? {
        background: "var(--red-soft)",
        color: "var(--red)",
        borderColor: "var(--red-outline)",
      }
    : undefined;

  if (!onOpenAiSettings) {
    return (
      <span
        className={pillClasses}
        data-privacy-scope={scopeAttr}
        data-ai-offline={isOffline ? "true" : undefined}
        title={tooltip}
        style={offlineStyle}
      >
        <Icon name={icon} size={14} />
        <span className="privacy-pill-label">{label}</span>
        {metaDetail && (
          <span className="privacy-pill-detail tabular">{metaDetail}</span>
        )}
      </span>
    );
  }

  return (
    <span
      ref={wrapRef}
      className="privacy-pill-anchor"
      style={{ position: "relative", display: "inline-flex" }}
    >
      <button
        ref={buttonRef}
        type="button"
        className={`${pillClasses} privacy-pill-button`}
        data-privacy-scope={scopeAttr}
        data-ai-offline={isOffline ? "true" : undefined}
        aria-haspopup="dialog"
        aria-expanded={menuOpen}
        aria-controls={menuOpen ? popoverId : undefined}
        title={tooltip}
        style={{ cursor: "pointer", ...offlineStyle }}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <Icon name={icon} size={14} />
        <span className="privacy-pill-label">{label}</span>
        {metaDetail && (
          <span className="privacy-pill-detail tabular">{metaDetail}</span>
        )}
      </button>

      {menuOpen && (
        <div
          id={popoverId}
          role="dialog"
          aria-label="AI destination details"
          data-testid="privacy-destination-popover"
          className="privacy-pill-popover"
          style={{
            position: "absolute",
            bottom: "calc(100% + 6px)",
            right: 0,
            zIndex: 50,
            width: "260px",
            padding: "var(--space-2-5) var(--space-3)",
            borderRadius: "var(--radius-md)",
            border: "var(--hairline) solid var(--border-strong)",
            background: "var(--bg-elevated)",
            color: "var(--text-primary)",
            boxShadow: "var(--shadow-popover)",
            textAlign: "left",
          }}
        >
          <div
            className="privacy-pill-popover-title"
            style={{
              fontSize: "var(--text-sm)",
              fontWeight: 600,
              marginBottom: "var(--space-1)",
              color: "var(--text-primary)",
            }}
          >
            {label}
          </div>
          <p
            className="privacy-pill-popover-copy"
            style={{
              margin: "0 0 var(--space-2)",
              fontSize: "var(--text-sm)",
              lineHeight: "var(--leading-normal)",
              color: "var(--text-secondary)",
            }}
          >
            {resolveDestinationDescription(resolved.scope, isOffline)}
          </p>
          {badge?.host && (
            <div
              className="privacy-pill-popover-host tabular"
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: "var(--text-xs)",
                color: "var(--text-muted)",
                marginBottom: "var(--space-2)",
              }}
            >
              Endpoint: {badge.host}
            </div>
          )}
          <div
            className="privacy-pill-popover-actions"
            style={{
              display: "flex",
              justifyContent: "flex-end",
              paddingTop: "var(--space-1-5)",
              borderTop: "var(--hairline) solid var(--border-hairline)",
            }}
          >
            <button
              type="button"
              className="btn-triage privacy-pill-settings-btn"
              data-testid="privacy-open-ai-settings"
              onClick={() => {
                setMenuOpen(false);
                onOpenAiSettings();
              }}
            >
              Open AI settings…
            </button>
          </div>
        </div>
      )}
    </span>
  );
}
