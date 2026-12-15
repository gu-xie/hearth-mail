// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { PopoutHost } from "../PopoutHost";
import { hearthApi } from "../../../contracts";
import type {
  Account,
  ContactSuggestion,
  FetchedThread,
} from "../../../contracts/types";

const nativeWindow = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  setTitle: vi.fn().mockResolvedValue(undefined),
  onCloseRequested: vi.fn().mockResolvedValue(() => {}),
  close: vi.fn().mockResolvedValue(undefined),
  startDragging: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => nativeWindow,
}));
vi.mock("../../../windowMetrics", () => ({ useWindowMetrics: vi.fn() }));
vi.mock("../../../contracts/commands", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../contracts/commands")>();
  return {
    ...actual,
    hearthApi: {
      ...actual.hearthApi,
      getThread: vi.fn(),
      listAccounts: vi.fn(),
      listCategories: vi.fn().mockResolvedValue([]),
      getConfig: vi.fn().mockRejectedValue(null),
      setZoom: vi.fn().mockResolvedValue(undefined),
      searchContacts: vi.fn(),
      forgetContact: vi.fn(),
    },
  };
});
vi.mock("../../../contracts/events", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../contracts/events")>();
  return {
    ...actual,
    listenHearthEvent: vi.fn().mockResolvedValue(() => {}),
  };
});

const ACCOUNTS: Account[] = [
  {
    id: "acc-work",
    provider: "gmail",
    email: "me.work@example.com",
    display_name: "Work",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
  {
    id: "acc-personal",
    provider: "gmail",
    email: "me.personal@example.com",
    display_name: "Personal",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  },
];

const SUGGESTIONS: ContactSuggestion[] = [
  {
    email: "dana@example.com",
    display_name: "Dana Example",
    primary_account_id: "acc-work",
    primary_account_email: "me.work@example.com",
    score: 10,
    match_tier: "prefix",
    source: "mail",
  },
  {
    email: "devon.home@example.com",
    display_name: "Devon Home",
    primary_account_id: "acc-personal",
    primary_account_email: "me.personal@example.com",
    score: 6,
    match_tier: "prefix",
    source: "mail",
  },
];

async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

async function typeText(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    "value",
  )!.set!;
  await act(async () => {
    input.focus();
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function pressKey(target: HTMLElement, key: string) {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.mocked(hearthApi.listAccounts).mockResolvedValue(ACCOUNTS);
  vi.mocked(hearthApi.searchContacts).mockResolvedValue(SUGGESTIONS);
  vi.mocked(hearthApi.forgetContact).mockResolvedValue(true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("PopoutHost recipient autocomplete wiring", () => {
  it("supports recipient typeahead, source account badge, chips, and Forget in compose pop-outs", async () => {
    await act(async () => {
      root.render(
        <PopoutHost
          route={{
            kind: "compose",
            id: "pop-compose-1",
            accountId: "acc-work",
          }}
        />,
      );
    });
    await settle();

    const toInput = container.querySelector<HTMLInputElement>("#compose-to")!;
    await typeText(toInput, "d");

    expect(hearthApi.searchContacts).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "d",
        from_account_id: "acc-work",
        limit: 8,
      }),
    );

    const rows = Array.from(container.querySelectorAll('[role="option"]'));
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".recipient-suggestion-account")).toBeNull();
    expect(
      rows[1].querySelector(".recipient-suggestion-account")?.textContent,
    ).toContain("me.personal@example.com");

    // Accept second suggestion via ↓, ↓, Enter
    await pressKey(toInput, "ArrowDown");
    await pressKey(toInput, "ArrowDown");
    await pressKey(toInput, "Enter");

    const toField = toInput.closest<HTMLElement>(".recipient-field")!;
    expect(toField.dataset.recipientValue).toBe(
      "Devon Home <devon.home@example.com>",
    );

    // Forget Dana from Cc field in the compose pop-out (reveal collapsed Cc first)
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const ccInput = container.querySelector<HTMLInputElement>("#compose-cc")!;
    await typeText(ccInput, "d");
    const forgetBtn = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Forget dana@example.com"]',
    )!;
    await act(async () => {
      forgetBtn.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(hearthApi.forgetContact).toHaveBeenCalledWith("dana@example.com");
  });

  it("supports recipient typeahead and chips in reply/forward pop-outs", async () => {
    const fetched: FetchedThread = {
      thread: {
        id: "thr-pop-1",
        account_id: "acc-work",
        provider_thread_id: "pt-1",
        subject: "Popout Reply Subject",
        snippet: "Hello there",
        participants: [{ name: "Sam", email: "sam@example.com" }],
        is_unread: false,
        is_starred: false,
        is_archived: false,
        is_trashed: false,
        last_message_at: "2026-12-14T10:00:00Z",
        message_count: 1,
        label_ids: ["INBOX"],
        created_at: "2026-12-14T10:00:00Z",
        updated_at: "2026-12-14T10:00:00Z",
      },
      labels: [],
      messages: [
        {
          id: "msg-pop-1",
          thread_id: "thr-pop-1",
          account_id: "acc-work",
          provider_message_id: "pm-1",
          from_addr: { name: "Sam", email: "sam@example.com" },
          to_addrs: [{ email: "me.work@example.com" }],
          cc_addrs: [],
          bcc_addrs: [],
          subject: "Popout Reply Subject",
          snippet: "Hello there",
          body_text: "Hello there",
          body_html: null,
          sent_at: "2026-12-14T10:00:00Z",
          is_unread: false,
          is_draft: false,
          has_attachments: false,
          headers_json: null,
          label_ids: ["INBOX"],
          created_at: "2026-12-14T10:00:00Z",
        },
      ],
    };
    vi.mocked(hearthApi.getThread).mockResolvedValue(fetched);

    await act(async () => {
      root.render(
        <PopoutHost
          route={{
            kind: "reply",
            id: "thr-pop-1",
            accountId: "acc-work",
          }}
        />,
      );
    });
    await settle();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-cc"]')!.click();
    });
    const ccInput = container.querySelector<HTMLInputElement>("#reply-Cc")!;
    await typeText(ccInput, "d");

    expect(hearthApi.searchContacts).toHaveBeenCalledWith(
      expect.objectContaining({
        query: "d",
        from_account_id: "acc-work",
        limit: 8,
      }),
    );

    await pressKey(ccInput, "ArrowDown");
    await pressKey(ccInput, "Enter");

    const ccField = ccInput.closest<HTMLElement>(".recipient-field")!;
    expect(ccField.dataset.recipientValue).toBe(
      "Dana Example <dana@example.com>",
    );
  });
});
