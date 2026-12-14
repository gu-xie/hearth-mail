export interface ComposeViewProps {
  accountId?: string | null;
}

export function ComposeView({ accountId }: ComposeViewProps) {
  return (
    <section aria-label="Compose">
      <h2>Compose &amp; AI Drafting (Phase 1F)</h2>
      <p>
        Account: {accountId ?? "none"} — Email is sent only when you press Send.
      </p>
    </section>
  );
}
