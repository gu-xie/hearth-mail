import { describe, expect, it } from "vitest";
import { BROWSER_DEMO_CATEGORIES, BROWSER_DEMO_THREADS } from "../../../demoFallback";
import { ALL_ACCOUNT_ID, ALL_CATEGORY_ID, OTHER_CATEGORY_ID, computeCategoryCounts, createInitialInboxState, filterInboxThreads, inboxReducer, resolveCategories } from "../inboxState";

const first = BROWSER_DEMO_THREADS[0];
const thread = (id: string, category_id: string | null, is_unread = true) => ({ ...first, id, category_id, is_unread });
const categories = resolveCategories(BROWSER_DEMO_CATEGORIES);

describe("category landing and unread counts", () => {
  it("lands on an unread split with demo data", () => {
    const state = createInitialInboxState({ threads: BROWSER_DEMO_THREADS, categories });
    expect(state.selectedThreadId).not.toBeNull();
    expect(state.categoryId).not.toBe(ALL_CATEGORY_ID);
    expect(BROWSER_DEMO_THREADS.find((item) => item.id === state.selectedThreadId)?.is_unread).toBe(true);
  });

  it("hides Important and Other from resolved categories while keeping null/unknown inbox threads reachable in All", () => {
    expect(categories.some((c) => c.slug === "important" || c.id === OTHER_CATEGORY_ID)).toBe(false);
    const threads = [thread("unknown", "retired-id"), thread("null", null), thread("read", null, false), thread("known", "needs-reply"), { ...thread("archived", null), is_archived: true }];
    const allInbox = filterInboxThreads(threads, { accountId: ALL_ACCOUNT_ID, categoryId: ALL_CATEGORY_ID, categories });
    expect(allInbox.map((item) => item.id)).toEqual(["unknown", "null", "read", "known"]);
    const other = filterInboxThreads(threads, { accountId: ALL_ACCOUNT_ID, categoryId: OTHER_CATEGORY_ID, categories });
    expect(other.map((item) => item.id)).toEqual(["unknown", "null", "read"]);
    const counts = computeCategoryCounts(threads, categories, ALL_ACCOUNT_ID);
    expect(counts[OTHER_CATEGORY_ID]).toBe(2);
    expect(counts["needs-reply"]).toBe(1);
    expect(counts[ALL_CATEGORY_ID]).toBe(3);
    expect(createInitialInboxState({ threads, categories }).categoryId).toBe(ALL_CATEGORY_ID);
  });

  it("chooses a landing view when data arrives but respects an explicit selection", () => {
    const initial = createInitialInboxState({ threads: [], categories });
    const incoming = [thread("next", "needs-reply")];
    const loaded = inboxReducer(initial, { type: "SET_THREADS", threads: incoming, categories });
    expect(loaded.categoryId).toBe("needs-reply");
    expect(loaded.selectedThreadId).toBe("next");
    const selected = inboxReducer(initial, { type: "SET_CATEGORY", categoryId: "receipts", categories });
    expect(inboxReducer(selected, { type: "SET_THREADS", threads: incoming, categories }).categoryId).toBe("receipts");
  });
});
