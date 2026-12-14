import type { FetchedThread } from "../../contracts";

export interface ThreadViewProps {
  thread?: FetchedThread | null;
}

export function ThreadView({ thread }: ThreadViewProps) {
  return (
    <section aria-label="Thread Reader">
      <h2>Thread Reader (Phase 1C)</h2>
      <p>{thread ? thread.thread.subject : "Select a thread to read."}</p>
    </section>
  );
}
