import {
  GOOGLE_LIMITED_USE_POLICY_URL,
  PRIVACY_POLICY_URL,
  openGoogleLimitedUsePolicy,
  openPrivacyPolicy,
} from "../privacy/privacyBadge";
import { GoogleGLogo } from "../shared/Icon";
import "./googleSignIn.css";

export const GOOGLE_SIGNIN_DISCLOSURE_HEADING = "Connect your Google account";

export const GOOGLE_SIGNIN_DISCLOSURE_TEXT =
  "Connect your Google account. Hearth Mail requests Gmail access to read, organize, compose, and send email. You can optionally allow: Google Contacts — Suggest recipients from your saved contacts. Google Calendar — Display your calendars and create, update, or delete events. Your account data is stored locally on your device. AI features are optional. If you enable a cloud AI provider, relevant content may be sent to that provider to perform the features you enable. Hearth Mail does not sell your Google user data. Hearth Mail's use and transfer of information received from Google APIs adheres to the Google API Services User Data Policy, including the Limited Use requirements.";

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
    <div
      className={`hearth-google-disclosure${className ? ` ${className}` : ""}`}
      data-testid={testId}
    >
      <div className="hearth-google-disclosure-title">
        {GOOGLE_SIGNIN_DISCLOSURE_HEADING}
      </div>
      <p className="hearth-google-disclosure-p">
        Hearth Mail requests Gmail access to read, organize, compose, and send
        email.
      </p>
      <div className="hearth-google-disclosure-optional">
        <p className="hearth-google-disclosure-p">You can optionally allow:</p>
        <ul className="hearth-google-disclosure-list">
          <li>
            <strong>Google Contacts</strong> — Suggest recipients from your
            saved contacts.
          </li>
          <li>
            <strong>Google Calendar</strong> — Display your calendars and
            create, update, or delete events.
          </li>
        </ul>
      </div>
      <p className="hearth-google-disclosure-p">
        Your account data is stored locally on your device.
      </p>
      <p className="hearth-google-disclosure-p">
        AI features are optional. If you enable a cloud AI provider, relevant
        content may be sent to that provider to perform the features you enable.
      </p>
      <p className="hearth-google-disclosure-p">
        Hearth Mail does not sell your Google user data.
      </p>
      <p className="hearth-google-disclosure-p">
        Hearth Mail&apos;s use and transfer of information received from Google
        APIs adheres to the{" "}
        <a
          href={GOOGLE_LIMITED_USE_POLICY_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="hearth-google-disclosure-link"
          onClick={(e) => {
            e.preventDefault();
            void openGoogleLimitedUsePolicy(onOpenExternalUrl).catch(() => {});
          }}
        >
          Google API Services User Data Policy
        </a>
        , including the Limited Use requirements.
      </p>
      <div className="hearth-google-disclosure-footer">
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
      </div>
    </div>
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
