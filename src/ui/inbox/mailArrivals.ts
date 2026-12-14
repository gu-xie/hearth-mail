import type { Thread } from "../../contracts";

// Compare unfiltered sync snapshots. A changed split, undo or local read toggle
// must never look like delivery. Older rows can enter the bounded list on refresh.
export function mailArrivals(previous: Thread[] | null, current: Thread[]): Set<string> {
  const arrivals = new Set<string>();
  if (!previous) return arrivals;

  const known = new Map<string, Thread>();
  const newest = new Map<string, number>();
  for (const thread of previous) {
    known.set(thread.id, thread);
    const time = Date.parse(thread.last_message_at);
    if (Number.isFinite(time)) {
      newest.set(thread.account_id, Math.max(newest.get(thread.account_id) ?? 0, time));
    }
  }
  for (const thread of current) {
    if (!thread.is_unread || thread.is_archived || thread.is_trashed) continue;
    const old = known.get(thread.id);
    const time = Date.parse(thread.last_message_at);
    if (!Number.isFinite(time)) continue;
    if (old
      ? time > Date.parse(old.last_message_at) ||
        (time === Date.parse(old.last_message_at) && thread.message_count > old.message_count)
      : time >= (newest.get(thread.account_id) ?? 0)
    ) {
      arrivals.add(thread.id);
    }
  }
  return arrivals;
}
