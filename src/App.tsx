import { InboxView } from "./ui/inbox";
import { ThreadView } from "./ui/thread";
import { SettingsView } from "./ui/settings";
import { PrivacyView } from "./ui/privacy";
import { ComposeView } from "./ui/compose";

export function App() {
  return (
    <main style={{ fontFamily: "system-ui, sans-serif", padding: "1.5rem" }}>
      <h1>Hearth Mail</h1>
      <p>Phase 0 architectural shell — contracts and modules ready.</p>
      <InboxView categories={[]} threads={[]} />
      <ThreadView />
      <ComposeView />
      <SettingsView />
      <PrivacyView />
    </main>
  );
}

export default App;
