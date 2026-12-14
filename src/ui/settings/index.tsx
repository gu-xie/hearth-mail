import type { AppConfig } from "../../contracts";

export interface SettingsViewProps {
  config?: AppConfig | null;
}

export function SettingsView({ config }: SettingsViewProps) {
  return (
    <section aria-label="Settings">
      <h2>Settings (Phase 1E)</h2>
      <p>
        Active classifier:{" "}
        {config ? config.classifier.active : "loading config.toml..."}
      </p>
    </section>
  );
}
