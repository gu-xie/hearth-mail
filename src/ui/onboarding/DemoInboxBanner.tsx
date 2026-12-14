import "./onboarding.css";

export interface DemoInboxBannerProps {
  onSetUp: () => void;
}

/** Shown while the demo inbox is open: sample mail only, nothing is synced or saved. */
export function DemoInboxBanner({ onSetUp }: DemoInboxBannerProps) {
  return (
    <div className="hearth-demo-banner" role="status">
      <span className="hearth-demo-banner-text">
        Demo inbox: sample mail, nothing is synced or sent.
      </span>
      <button type="button" className="hearth-demo-banner-action" onClick={onSetUp}>
        Set up Hearth Mail
      </button>
    </div>
  );
}
