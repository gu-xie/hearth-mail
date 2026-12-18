import { PRIVACY_POLICY_URL, openPrivacyPolicy } from "../privacy/privacyBadge";
import { GoogleGLogo } from "../shared/Icon";
import "./googleSignIn.css";

export const GOOGLE_SIGNIN_DISCLOSURE_TEXT =
  "Hearth Mail will ask Google for Gmail access (read, organize and send mail) and, optionally, read-only access to your contacts for autocomplete and Google Calendar access for two-way sync. You can uncheck optional permissions on Google's consent screen. Your mail, contacts and calendars are saved only on this device. Hearth has no servers and does not sell or share Google data. Hearth Mail's use of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.";

export interface GoogleSignInDisclosureProps {
  /** Opens external URLs in the user's default browser (e.g. `gmailSetupApi.openUrl`). */
  onOpenExternalUrl?: (url: string) => Promise<void>;
  className?: string;
  testId?: string;
}

/**
 * Pre-consent Google API data disclosure placed directly above the "Sign in with Google" button.
 */
export function GoogleSignInDisclosure({
  onOpenExternalUrl,
  className,
  testId = "google-signin-disclosure",
}: GoogleSignInDisclosureProps) {
  return (
    <p
      className={`hearth-google-disclosure${className ? ` ${className}` : ""}`}
      data-testid={testId}
    >
      {GOOGLE_SIGNIN_DISCLOSURE_TEXT}{" "}
      <a
        href={PRIVACY_POLICY_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="hearth-google-disclosure-link"
        onClick={(e) => {
          e.preventDefault();
          void openPrivacyPolicy(onOpenExternalUrl).catch(() => {});
        }}
      >
        Privacy Policy
      </a>
    </p>
  );
}

export interface GoogleSignInButtonProps {
  onClick: () => void;
  disabled?: boolean;
  /** Current status label; defaults to Google's approved "Sign in with Google". */
  label?: string;
  fullWidth?: boolean;
  className?: string;
  testId?: string;
}

/**
 * Google-branded "Sign in with Google" button following Google's Sign-In branding guidelines
 * (official 4-color Google "G" mark, approved text, colors, typography, and padding;
 * supports both dark and light themes).
 */
export function GoogleSignInButton({
  onClick,
  disabled = false,
  label = "Sign in with Google",
  fullWidth = false,
  className,
  testId,
}: GoogleSignInButtonProps) {
  return (
    <button
      type="button"
      className={`hearth-google-signin-btn${fullWidth ? " is-full-width" : ""}${className ? ` ${className}` : ""}`}
      data-testid={testId}
      data-google-branded="true"
      disabled={disabled}
      onClick={onClick}
    >
      <span className="hearth-google-signin-icon" aria-hidden="true">
        <GoogleGLogo />
      </span>
      <span className="hearth-google-signin-label">{label}</span>
    </button>
  );
}
