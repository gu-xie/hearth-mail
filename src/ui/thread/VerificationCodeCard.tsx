import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "../shared/Icon";
import { copyTextToClipboard } from "../shared/clipboard";

export interface VerificationCodeCardProps {
  code: string;
  onCopied?: (code: string) => void;
}

const COPIED_RESET_MS = 2000;

export function VerificationCodeCard({ code, onCopied }: VerificationCodeCardProps) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    setStatus("idle");
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [code]);

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    const ok = await copyTextToClipboard(code);
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus(ok ? "copied" : "failed");
    if (ok) {
      onCopied?.(code);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setStatus("idle");
    }, COPIED_RESET_MS);
  }, [code, onCopied]);

  return (
    <div
      className="thread-otp-banner"
      role="region"
      aria-label="Verification code"
      data-testid="thread-otp-banner"
    >
      <div className="thread-otp-info">
        <span className="thread-otp-icon" aria-hidden="true">
          <Icon name="key" size={14} />
        </span>
        <div className="thread-otp-text">
          <span className="thread-otp-label">Verification code</span>
          <button
            type="button"
            className="thread-otp-code-btn"
            data-testid="thread-otp-code"
            title={`Click to copy ${code}`}
            aria-label={`Copy verification code ${code}`}
            onClick={() => void handleCopy()}
          >
            <code className="thread-otp-value tabular">{code}</code>
          </button>
        </div>
      </div>

      <button
        type="button"
        className={`thread-otp-copy-btn${status === "copied" ? " is-copied" : ""}${
          status === "failed" ? " is-failed" : ""
        }`}
        data-testid="thread-otp-copy-btn"
        aria-label={
          status === "copied"
            ? `Copied verification code ${code}`
            : `Copy verification code ${code}`
        }
        onClick={() => void handleCopy()}
      >
        <Icon name={status === "copied" ? "check" : "copy"} size={14} />
        <span>
          {status === "copied"
            ? "Copied"
            : status === "failed"
              ? "Copy failed"
              : "Copy code"}
        </span>
      </button>

      <span className="thread-otp-sr-only" role="status" aria-live="polite">
        {status === "copied"
          ? `Copied verification code ${code}`
          : status === "failed"
            ? "Could not copy verification code"
            : ""}
      </span>
    </div>
  );
}
