import { useSyncExternalStore } from "react";
import type { AppConfig, DraftRequest } from "../../contracts/types";
import { getDraftProfilePrivacyBadge } from "../privacy/privacyBadge";
import {
  defaultKeychainItemForProfile,
  isDraftProfileBlockedByLocalOnly,
} from "../settings/configUtils";
import { isCloudBlockedError, isDraftCancelledError } from "./aiStatus";
import { createDraftRequestId } from "./helpers";

export type GhostErrorCategory =
  | "timeout"
  | "connection_refused"
  | "privacy_blocked"
  | "http_error"
  | "empty_suggestion"
  | "disabled"
  | "unknown";

export interface GhostErrorSummary {
  category: GhostErrorCategory;
  label: string;
  detail: string;
  rawMessage: string;
  recordedAt: string;
}

export type GhostAvailabilityState =
  | "ready"
  | "off_setting"
  | "drafting_off"
  | "blocked_privacy"
  | "missing_key"
  | "endpoint_error";

export interface GhostAvailabilityStatus {
  state: GhostAvailabilityState;
  available: boolean;
  title: string;
  detail: string;
}

function extractRawErrorMessage(err: unknown): string {
  if (typeof err === "string") return err.trim();
  if (err instanceof Error) return err.message.trim();
  if (typeof err === "object" && err !== null) {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === "string") return rec.message.trim();
    if (typeof rec.error === "string") return rec.error.trim();
    try {
      return JSON.stringify(rec);
    } catch {
      return String(err);
    }
  }
  return "";
}

/**
 * Classifies a ghost-text drafting failure into a clear user-facing category and message.
 */
export function classifyGhostError(err: unknown): GhostErrorSummary {
  const rawMessage = extractRawErrorMessage(err) || "Unknown drafting error";
  const lower = rawMessage.toLowerCase();
  const recordedAt = new Date().toISOString();

  if (
    lower.includes("set to 'off'") ||
    lower.includes("drafting is off") ||
    lower.includes("drafting disabled") ||
    lower.includes("is disabled")
  ) {
    return {
      category: "disabled",
      label: "Drafting disabled",
      detail: "AI drafting is set to 'off'. Select a local or LAN drafting profile to enable ghost text.",
      rawMessage,
      recordedAt,
    };
  }

  if (isCloudBlockedError(err)) {
    return {
      category: "privacy_blocked",
      label: "Blocked by privacy settings",
      detail: `Blocked by privacy settings (${rawMessage}). Automatic ghost text stays on local/LAN endpoints without cloud fallback.`,
      rawMessage,
      recordedAt,
    };
  }

  if (lower.includes("timed out") || lower.includes("timeout")) {
    return {
      category: "timeout",
      label: "Timed out",
      detail: `Ghost-text request timed out (${rawMessage}). Increase timeout_ms or verify your model server is loaded.`,
      rawMessage,
      recordedAt,
    };
  }

  if (
    lower.includes("connection refused") ||
    lower.includes("connection failed") ||
    lower.includes("econnrefused") ||
    lower.includes("econnreset") ||
    lower.includes("ehostunreach") ||
    lower.includes("enetunreach") ||
    lower.includes("enotfound") ||
    lower.includes("could not connect") ||
    lower.includes("connect error") ||
    lower.includes("failed to fetch") ||
    lower.includes("unreachable")
  ) {
    return {
      category: "connection_refused",
      label: "Connection refused",
      detail: `Could not connect to the active drafting endpoint (${rawMessage}). Verify the server is running and reachable.`,
      rawMessage,
      recordedAt,
    };
  }

  const httpMatch = /\bhttp\s+([45]\d{2})\b/i.exec(rawMessage);
  if (
    httpMatch ||
    lower.includes("invalid openai response json") ||
    lower.includes("redirect was not followed")
  ) {
    const code = httpMatch?.[1];
    return {
      category: "http_error",
      label: code ? `HTTP ${code} bad response` : "Bad endpoint response",
      detail: `The drafting endpoint returned a bad response (${rawMessage}).`,
      rawMessage,
      recordedAt,
    };
  }

  if (
    lower.includes("no draft choices") ||
    lower.includes("empty suggestion") ||
    lower.includes("spent max_tokens on reasoning")
  ) {
    return {
      category: "empty_suggestion",
      label: "Empty suggestion",
      detail: `The drafting endpoint returned an empty suggestion (${rawMessage}). Reasoning models may need more tokens or a non-reasoning model for inline ghost text.`,
      rawMessage,
      recordedAt,
    };
  }

  return {
    category: "unknown",
    label: "Ghost text error",
    detail: rawMessage,
    rawMessage,
    recordedAt,
  };
}

/**
 * Builds the canonical synthetic `continuation_ghost` test request sent from Settings
 * through the Rust `generate_draft` path. Never includes real mail content.
 */
export function buildGhostTestRequest(requestId?: string): DraftRequest {
  return {
    request_id: requestId ?? `settings-ghost-test-${createDraftRequestId()}`,
    account_id: "settings-ghost-test",
    thread_id: null,
    prompt: "",
    thread_context: null,
    tone: "concise",
    reply_mode: "compose",
    to: ["colleague@example.com"],
    cc: [],
    subject: "Quick check-in",
    self_address: "user@example.com",
    category: null,
    suggestion_kind: "continuation_ghost",
    typed_prefix: "Thanks for the update, ",
  };
}

let lastRuntimeError: GhostErrorSummary | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Isolate listener errors.
    }
  }
}

export function recordGhostRuntimeError(err: unknown): GhostErrorSummary | null {
  if (!err || isDraftCancelledError(err)) {
    return null;
  }
  const summary = classifyGhostError(err);
  lastRuntimeError = summary;
  notifyListeners();
  return summary;
}

export function clearGhostRuntimeError(): void {
  if (lastRuntimeError === null) return;
  lastRuntimeError = null;
  notifyListeners();
}

export function getLastGhostRuntimeError(): GhostErrorSummary | null {
  return lastRuntimeError;
}

export function subscribeGhostRuntimeError(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useGhostRuntimeError(): GhostErrorSummary | null {
  return useSyncExternalStore(
    subscribeGhostRuntimeError,
    getLastGhostRuntimeError,
    getLastGhostRuntimeError,
  );
}

/**
 * Summarizes why ghost text is available or unavailable for the current config and
 * last runtime error so Settings > AI Drafting never hides a disabled or failing state.
 */
export function describeGhostAvailability(params: {
  config: AppConfig;
  secretStatusByItem?: Record<string, boolean>;
  lastRuntimeError?: GhostErrorSummary | null;
}): GhostAvailabilityStatus {
  const { config, secretStatusByItem = {}, lastRuntimeError = null } = params;
  const activeId = config.drafting.active;
  const activeProfile = config.drafting.profiles[activeId];

  if (!activeProfile || activeProfile.kind === "off") {
    return {
      state: "drafting_off",
      available: false,
      title: "Ghost text unavailable — AI drafting is off",
      detail:
        "Select a local or LAN drafting profile below and turn on Auto-suggest ghost replies to show inline suggestions in Compose.",
    };
  }

  if (isDraftProfileBlockedByLocalOnly(config, activeProfile)) {
    return {
      state: "blocked_privacy",
      available: false,
      title: `Ghost text unavailable — profile '${activeId}' is blocked by Local-only mode`,
      detail:
        "Switch the active drafting profile to a local or LAN endpoint, or disable Local-only mode in Privacy settings.",
    };
  }

  const badge = getDraftProfilePrivacyBadge(activeProfile);
  const keychainKey =
    activeProfile.keychain_item?.trim() ||
    defaultKeychainItemForProfile("drafting", activeId);
  if (badge?.is_cloud && secretStatusByItem[keychainKey] === false) {
    return {
      state: "missing_key",
      available: false,
      title: `Ghost text unavailable — profile '${activeId}' is missing its API key`,
      detail:
        "Enter an API key for this cloud profile or switch to a local/LAN endpoint for offline ghost suggestions.",
    };
  }

  if (!(config.drafting.auto_draft_on_reply ?? false)) {
    return {
      state: "off_setting",
      available: false,
      title: 'Ghost text is off — "Auto-suggest ghost replies" is disabled',
      detail:
        "Ask AI (Ctrl+J / ⌘J) still works on demand. Turn on Auto-suggest ghost replies above to see ghost suggestions while composing.",
    };
  }

  if (lastRuntimeError) {
    return {
      state: "endpoint_error",
      available: false,
      title: `Ghost text failed on '${activeId}': ${lastRuntimeError.label}`,
      detail: lastRuntimeError.detail,
    };
  }

  const modelSuffix = activeProfile.model ? ` (${activeProfile.model})` : "";
  return {
    state: "ready",
    available: true,
    title: `Ghost text enabled via '${activeId}'${modelSuffix}`,
    detail: badge?.is_cloud
      ? "Automatic ghost suggestions never fall back from local/LAN profiles to external cloud. Use Test ghost text below to verify this endpoint."
      : "Compose will suggest replies and inline continuations automatically (Tab to accept, Esc to dismiss). Use Test ghost text below to verify.",
  };
}
