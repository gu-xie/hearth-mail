// @vitest-environment jsdom
import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SPLIT_CATEGORIES,
  computeCategoryCounts,
  computeUpdatesSubCategoryCounts,
  filterInboxThreads,
} from "../ui/inbox/inboxState";
import { extractCidReferences, prepareEmailHtml } from "../ui/thread/htmlEmail";
import { VirtualizedThreadList } from "../ui/inbox/VirtualizedThreadList";
import { App } from "../App";
import { HEARTH_EVENTS, hearthApi, type Thread } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";

const handlers = vi.hoisted(() => new Map<string, Array<(event: { payload: unknown }) => void>>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    const list = handlers.get(name) ?? [];
    list.push(handler);
    handlers.set(name, list);
    return () => {
      const current = handlers.get(name) ?? [];
      handlers.set(name, current.filter((h) => h !== handler));
    };
  },
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "main", listen: async () => () => {} }),
}));

function emitEvent(name: string, payload: unknown) {
  for (const fn of [...(handlers.get(name) ?? [])]) {
    fn({ payload });
  }
}

function makeThreads(count: number): Thread[] {
  const base = Date.parse("2026-06-01T00:00:00Z");
  const cats = ["cat-primary", "cat-social", "cat-promotions", "cat-updates"];
  const subs = ["cat-receipts", "cat-shipping", "cat-security", "cat-notifications"];
  const out: Thread[] = [];
  for (let i = 0; i < count; i++) {
    const cat = cats[i % cats.length];
    const ts = new Date(base - i * 60_000).toISOString();
    out.push({
      id: `thr-bench-${i}`,
      account_id: i % 2 === 0 ? "acc-1" : "acc-2",
      provider_thread_id: `p-${i}`,
      subject: `Quarterly &amp; Weekly Update #${i} &mdash; Project Alpha`,
      snippet: `Hi team, quick check-in on milestone #${i} with synthetic preview text for list rendering.`,
      participants: [
        { name: `Sender ${i % 100}`, email: `sender${i % 100}@example.com` },
      ],
      category_id: cat,
      sub_category_id: cat === "cat-updates" ? subs[i % subs.length] : null,
      needs_reply: i % 11 === 0,
      is_unread: i % 3 === 0,
      is_starred: i % 17 === 0,
      is_archived: i % 5 === 0,
      is_trashed: false,
      snoozed_until: null,
      last_message_at: ts,
      message_count: (i % 4) + 1,
      label_ids: ["INBOX"],
      ai_confidence: 0.9,
      ai_provider_id: "rules",
      created_at: ts,
      updated_at: ts,
    });
  }
  return out;
}

const SAMPLE_CID_EMAIL_HTML = `<!doctype html><html><head><style>
  body { font-family: Arial, sans-serif; color: #222; background: #fff; }
  .card { padding: 16px; border: 1px solid #ddd; }
</style></head><body>
  <div class="card">
    <img src="cid:logo@example.com" alt="Logo" width="120" height="32" />
    ${Array.from({ length: 40 }, (_, i) =>
      `<p>Paragraph ${i}: Please review <a href="https://example.com/item/${i}">item #${i}</a> and check <img src="https://cdn.example.com/pic-${i}.png" />.</p>`,
    ).join("")}
  </div>
</body></html>`;

describe("Frontend Performance Benchmark", () => {
  it("measures filter, DOMPurify, scroll re-renders, and network-log render storms", async () => {
    const threads2k = makeThreads(2000);

    // 1. Filter + counts benchmark (2,000 threads x 50 iterations)
    const tFilter0 = performance.now();
    for (let i = 0; i < 50; i++) {
      filterInboxThreads(threads2k, {
        accountId: "all",
        categoryId: "cat-primary",
        categories: DEFAULT_SPLIT_CATEGORIES,
        folder: "inbox",
      });
      computeCategoryCounts(threads2k, DEFAULT_SPLIT_CATEGORIES, "all");
      computeUpdatesSubCategoryCounts(threads2k, DEFAULT_SPLIT_CATEGORIES, "all");
    }
    const filterMs = performance.now() - tFilter0;

    // 2. HTML email prepare + CID extraction (30 iterations simulating opening 30 emails)
    const tHtml0 = performance.now();
    for (let i = 0; i < 30; i++) {
      const cids = extractCidReferences(SAMPLE_CID_EMAIL_HTML);
      const prep = prepareEmailHtml(SAMPLE_CID_EMAIL_HTML, { allowRemoteImages: false });
      if (cids.length === 0 || !prep.document) throw new Error("unexpected");
    }
    const htmlEmailMs = performance.now() - tHtml0;

    // 3. VirtualizedThreadList scroll re-render benchmark (40 pixel-scroll steps within same window)
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const listContainer = document.createElement("div");
    document.body.appendChild(listContainer);
    const listRoot = createRoot(listContainer);
    let listRenders = 0;
    const threads500 = makeThreads(500);

    await act(async () => {
      listRoot.render(
        <Profiler id="list" onRender={() => { listRenders++; }}>
          <VirtualizedThreadList
            threads={threads500}
            categories={DEFAULT_SPLIT_CATEGORIES}
            accounts={BROWSER_DEMO_ACCOUNTS}
            selectedThreadId={threads500[0].id}
            activeCategoryName="Primary"
            onSelectThread={() => {}}
            onArchiveThread={() => {}}
            onToggleStarThread={() => {}}
          />
        </Profiler>,
      );
    });
    const listRendersBeforeScroll = listRenders;
    const scroller = listContainer.querySelector('[data-testid="virtualized-thread-list"]') as HTMLElement;
    const tScroll0 = performance.now();
    for (let px = 1; px <= 40; px++) {
      await act(async () => {
        scroller.scrollTop = px;
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
    }
    const scrollMs = performance.now() - tScroll0;
    const scrollRenders = listRenders - listRendersBeforeScroll;
    await act(async () => listRoot.unmount());
    listContainer.remove();

    // 4. App re-render storm from 25 hearth://network-logged events
    handlers.clear();
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(BROWSER_DEMO_CONFIG);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSpaces").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getActiveSpace").mockResolvedValue(null);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listScheduledSends").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getStorageStatus").mockResolvedValue({
      status: "ready",
      encrypted: true,
      show_progress: false,
      message: null,
      unlock_error_reason: null,
      detail: null,
    });
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({ hearth_oauth_available: true });
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: { hearth_oauth_available: true },
      classifier: null,
      drafting: null,
      demo_mode: false,
      checked_at: "2026-12-18T00:00:00Z",
    });
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);

    const appDiv = document.createElement("div");
    document.body.appendChild(appDiv);
    const appRoot = createRoot(appDiv);
    let appRenders = 0;
    await act(async () => {
      appRoot.render(
        <Profiler id="app" onRender={() => { appRenders++; }}>
          <App />
        </Profiler>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    const rendersBeforeNet = appRenders;
    const tNet0 = performance.now();
    for (let i = 0; i < 25; i++) {
      await act(async () => {
        emitEvent(HEARTH_EVENTS.NETWORK_LOGGED, {
          entry: {
            id: `net-${i}`,
            purpose: "mail_sync",
            provider_id: "gmail",
            method: "GET",
            host: "gmail.googleapis.com",
            path: "/gmail/v1/users/me/history",
            status_code: 200,
            bytes_sent: 0,
            bytes_received: 512,
            duration_ms: 42,
            user_approved: false,
            error: null,
            created_at: new Date().toISOString(),
          },
        });
      });
    }
    const netStormMs = performance.now() - tNet0;
    const netStormRenders = appRenders - rendersBeforeNet;

    await act(async () => appRoot.unmount());
    appDiv.remove();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    console.log("=== HEARTH FRONTEND PERF BENCH ===");
    console.log(`filter+counts (2,000 threads x50): ${filterMs.toFixed(2)}ms (${(filterMs / 50).toFixed(2)}ms/pass)`);
    console.log(`htmlEmail cid+prepare (x30):       ${htmlEmailMs.toFixed(2)}ms (${(htmlEmailMs / 30).toFixed(2)}ms/email)`);
    console.log(`list scroll 40px (same window):    ${scrollMs.toFixed(2)}ms, renders=${scrollRenders}`);
    console.log(`25x NETWORK_LOGGED events:         ${netStormMs.toFixed(2)}ms, App renders=${netStormRenders}`);

    // Deterministic render-storm regression guards (independent of CPU speed):
    expect(scrollRenders).toBeLessThanOrEqual(4);
    expect(netStormRenders).toBe(0);
  });
});
