import type { Category, Thread } from "../../contracts";

export interface InboxViewProps {
  categories: Category[];
  threads: Thread[];
}

export function InboxView({ categories, threads }: InboxViewProps) {
  return (
    <section aria-label="Split Inbox">
      <h2>Split Inbox (Phase 1C)</h2>
      <p>
        {categories.length} categories, {threads.length} threads loaded.
      </p>
    </section>
  );
}
