import { Icon } from "../shared/Icon";
import "./onboarding.css";

export interface DemoInboxBannerProps {
  onSetUp: () => void;
}

/** Shown while the demo inbox is open: sample mail only, nothing is synced or saved. */
export function DemoInboxBanner({ onSetUp }: DemoInboxBannerProps) {
  return (
    <div className="hearth-demo-banner" role="status">
      <span className="hearth-demo-banner-dot" aria-hidden="true" />
      <span className="hearth-demo-banner-text">
        Demo inbox: sample mail, nothing is synced or sent.
      </span>
      <button type="button" className="hearth-demo-banner-action" onClick={onSetUp}>
        <span>Set up Hearth Mail</span>
        <Icon name="forward" size={14} />
      </button>
    </div>
  );
}
