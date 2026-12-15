import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { PrivacyBadge } from "../../contracts/types";
import { Icon } from "../shared/Icon";
import { KeyboardHint } from "../shared/KeyboardHint";
import { enterKeyLabel } from "../shared/platform";
import type { AiRewriteAction } from "./aiStatus";
import { PrivacyBadgePill } from "./PrivacyBadgePill";

export interface AskAiBarProps {
  open: boolean;
  scope: "selection" | "whole" | "empty";
  privacyBadge?: PrivacyBadge | null;
  aiOffline?: boolean;
  onOpenAiSettings?: () => void;
  onSubmit: (instruction: string, quickAction?: AiRewriteAction | "draft") => void;
  onClose: () => void;
}

interface QuickChip {
  label: string;
  instruction: string;
  action: AiRewriteAction | "draft";
}

function getScopeLabel(scope: AskAiBarProps["scope"]): string {
  switch (scope) {
    case "selection":
      return "Selection";
    case "whole":
      return "Whole message";
    case "empty":
      return "New text";
  }
}

function getPlaceholder(scope: AskAiBarProps["scope"]): string {
  switch (scope) {
    case "selection":
      return "Rewrite the selection… e.g. shorter, friendlier";
    case "whole":
      return "Ask AI to rewrite, shorten, or continue this message…";
    case "empty":
      return "Ask AI to write… e.g. confirm the timeline and share next steps";
  }
}

function getQuickChips(scope: AskAiBarProps["scope"]): QuickChip[] {
  if (scope === "empty") {
    return [
      { label: "Draft reply", instruction: "", action: "draft" },
      {
        label: "Follow up",
        instruction: "Write a polite follow-up checking on status.",
        action: "draft",
      },
      {
        label: "Decline politely",
        instruction: "Politely decline and thank them for reaching out.",
        action: "draft",
      },
    ];
  }
  return [
    { label: "Shorten", instruction: "Shorten", action: "shorten" },
    { label: "Friendlier", instruction: "Friendlier", action: "friendlier" },
    { label: "Fix grammar", instruction: "Fix grammar", action: "grammar" },
    {
      label: "Bullet points",
      instruction: "Organize this into concise bullet points.",
      action: "custom",
    },
  ];
}

export function AskAiBar({
  open,
  scope,
  privacyBadge,
  aiOffline = false,
  onOpenAiSettings,
  onSubmit,
  onClose,
}: AskAiBarProps) {
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setValue("");
      return;
    }
    const focusInput = () => {
      inputRef.current?.focus();
    };
    focusInput();
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame(focusInput)
        : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [open]);

  if (!open) return null;

  const scopeLabel = getScopeLabel(scope);
  const quickChips = getQuickChips(scope);
  const submitLabel = scope === "empty" ? "Draft" : "Rewrite";

  const triggerSubmit = () => {
    if (aiOffline) return;
    const trimmed = value.trim();
    if (scope === "empty") {
      onSubmit(trimmed, "draft");
      return;
    }
    if (!trimmed) return;
    onSubmit(trimmed, "custom");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey
    ) {
      if (event.target === inputRef.current) {
        event.preventDefault();
        event.stopPropagation();
        triggerSubmit();
      }
    }
  };

  const submitDisabled = aiOffline || (scope !== "empty" && !value.trim());

  return (
    <div
      className="ask-ai-bar"
      role="region"
      aria-label="Ask AI"
      data-testid="ask-ai-bar"
      data-ask-scope={scope}
      onKeyDown={handleKeyDown}
    >
      <div className="ask-ai-row">
        <span className="ask-ai-spark" aria-hidden="true">
          <Icon name="sparkle" size={14} />
        </span>
        <input
          ref={inputRef}
          type="text"
          className="ask-ai-input"
          aria-label="Ask AI"
          placeholder={getPlaceholder(scope)}
          value={value}
          disabled={aiOffline}
          onChange={(e) => setValue(e.target.value)}
        />
        <span className="ask-ai-scope" data-testid="ask-ai-scope">
          {scopeLabel}
        </span>
        <PrivacyBadgePill
          badge={privacyBadge}
          compact
          offline={aiOffline}
          onOpenAiSettings={onOpenAiSettings}
        />
        <button
          type="button"
          className="ask-ai-submit"
          data-testid="ask-ai-submit"
          disabled={submitDisabled}
          onClick={triggerSubmit}
        >
          <span>{submitLabel}</span>
          <KeyboardHint>{enterKeyLabel()}</KeyboardHint>
        </button>
      </div>

      <div className="ask-ai-chips" aria-label="Quick AI suggestions">
        {quickChips.map((chip) => (
          <button
            key={chip.label}
            type="button"
            className="ask-ai-chip"
            disabled={aiOffline}
            onClick={() => onSubmit(chip.instruction, chip.action)}
          >
            {chip.label}
          </button>
        ))}
      </div>
    </div>
  );
}
