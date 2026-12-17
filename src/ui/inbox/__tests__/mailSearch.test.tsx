// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SplitInboxView } from "../SplitInboxView";
import { MailSearch } from "../MailSearch";
import type { Account, Thread } from "../../../contracts";

const thread = (i: number, overrides: Partial<Thread> = {}): Thread => ({
  id: String(i),
  account_id: "a",
  provider_thread_id: String(i),
  subject: `Synthetic ${i}`,
  snippet: "",
  participants: [],
  is_unread: false,
  is_starred: false,
  is_archived: false,
  is_trashed: false,
  last_message_at: "2026-01-01T00:00:00Z",
  message_count: 1,
  label_ids: [],
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
});

const account = (id: string, email: string, displayName?: string): Account => ({
  id,
  provider: "gmail",
  email,
  display_name: displayName ?? null,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
});

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.replaceChildren();
});

it("pages local results and opens the 101st without losing the result list", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  const selected = vi.fn();
  const search = vi.fn(async (query) =>
    !query.before ? Array.from({ length: 100 }, (_, i) => thread(i)) : [thread(100)],
  );
  act(() =>
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={search}
        incomplete
        selectedId={null}
        onSelect={selected}
        onClose={vi.fn()}
      />,
    ),
  );
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });
  expect(document.body.textContent).toContain("Sync is incomplete");
  const load = Array.from(document.querySelectorAll("button")).find(
    (button) => button.textContent === "Load more results",
  )!;
  await act(async () => {
    load.click();
  });
  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({
      before: [thread(99).last_message_at, "99"],
      limit: 100,
    }),
  );
  const result = Array.from(document.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Synthetic 100"),
  )!;
  act(() => result.click());
  expect(selected).toHaveBeenCalledWith(expect.objectContaining({ id: "100" }));
  expect(document.body.textContent).toContain("101 loaded results");
});

it("returns to the same search row and offset after a refresh in narrow reader mode", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 640);
  vi.useFakeTimers();
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    fn(0);
    return 1;
  });
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const search = vi.fn(async () => Array.from({ length: 60 }, (_, i) => thread(i)));
  const api = { enqueueOp: vi.fn(), undoOp: vi.fn() };
  const render = (rows: Thread[]) =>
    act(() =>
      root.render(
        <SplitInboxView threads={rows} categories={[]} searchThreads={search} api={api} />,
      ),
    );
  render([thread(0)]);
  const open = document.querySelector<HTMLButtonElement>('button[aria-label="Search mail"]')!;
  act(() => open.click());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  const results = document.querySelector<HTMLElement>(".mail-search-results")!;
  results.scrollTop = 731;
  const row = results.querySelectorAll("button")[32];
  act(() => row.click());
  expect(document.querySelector(".classification-move")).toBeNull();
  render([thread(99), thread(0)]);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  expect(search).toHaveBeenCalledTimes(1);
  act(() => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });
  expect(document.activeElement).toBe(row);
  expect(document.querySelector(".mail-search-results")?.scrollTop).toBe(731);
});

it("supports ArrowDown, ArrowUp, Enter, and Escape keyboard navigation in MailSearch", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const search = vi.fn(async () => [thread(0), thread(1), thread(2)]);

  act(() => {
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={search}
        incomplete={false}
        selectedId={null}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  const input = document.querySelector<HTMLInputElement>(".mail-search-main-input")!;
  expect(
    document.querySelectorAll(".mail-search-row")[0]?.getAttribute("data-active"),
  ).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(
    document.querySelectorAll(".mail-search-row")[1]?.getAttribute("data-active"),
  ).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(
    document.querySelectorAll(".mail-search-row")[2]?.getAttribute("data-active"),
  ).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  expect(
    document.querySelectorAll(".mail-search-row")[1]?.getAttribute("data-active"),
  ).toBe("true");

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: "1" }));

  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it("dismisses when clicking .mail-search-backdrop or .mail-search-close, but not inside the dialog", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);
  const onClose = vi.fn();

  act(() => {
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={vi.fn(async () => [thread(0)])}
        incomplete={false}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={onClose}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  const dialog = document.querySelector<HTMLElement>(".mail-search")!;
  expect(dialog.getAttribute("role")).toBe("dialog");
  expect(dialog.getAttribute("aria-modal")).toBe("false");
  expect(dialog.getAttribute("aria-label")).toBe("Search mail");

  act(() => {
    dialog.click();
  });
  expect(onClose).not.toHaveBeenCalled();

  const backdrop = document.querySelector<HTMLElement>(".mail-search-backdrop")!;
  act(() => {
    backdrop.click();
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  act(() => {
    backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    backdrop.click();
  });
  expect(onClose).toHaveBeenCalledTimes(2);

  const closeButton = document.querySelector<HTMLButtonElement>(".mail-search-close")!;
  act(() => {
    closeButton.click();
  });
  expect(onClose).toHaveBeenCalledTimes(3);
});

it("parses inline from:, has:attachment, is:archived, is:unread, and is:starred tokens", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);

  const archivedMatch = thread(1, {
    subject: "Q4 Budget",
    is_archived: true,
    is_unread: true,
    is_starred: true,
    participants: [{ name: "Alice", email: "alice@example.com" }],
  });
  const unarchived = thread(2, {
    subject: "Q4 Budget Draft",
    is_archived: false,
    is_unread: false,
    is_starred: false,
  });
  const search = vi.fn(async () => [archivedMatch, unarchived]);

  act(() => {
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={search}
        incomplete={false}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  const input = document.querySelector<HTMLInputElement>(".mail-search-main-input")!;
  act(() => {
    setInputValue(input, "from:alice has:attachment budget");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sender: "alice",
      has_attachments: true,
      text: "budget",
    }),
  );

  act(() => {
    setInputValue(input, "from:alice has:files is:archived is:unread is:starred budget");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sender: "alice",
      has_attachments: true,
      text: "budget",
    }),
  );

  const rows = document.querySelectorAll(".mail-search-row");
  expect(rows).toHaveLength(1);
  expect(rows[0].textContent).toContain("Q4 Budget");
  expect(rows[0].textContent).toContain("Archived");

  const clearBtn = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Clear search query"]',
  )!;
  expect(clearBtn).not.toBeNull();
  act(() => {
    clearBtn.click();
  });
  expect(input.value).toBe("");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  expect(document.querySelectorAll(".mail-search-row")).toHaveLength(2);
});

it("supports account, Has attachments, Archived, and Unread filter pills", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);

  const accounts = [
    account("a1", "work@example.com", "Work"),
    account("a2", "personal@example.com", "Personal"),
  ];
  const rows = [
    thread(1, { account_id: "a1", subject: "Work unread archived", is_unread: true, is_archived: true }),
    thread(2, { account_id: "a1", subject: "Work read", is_unread: false, is_archived: false }),
    thread(3, { account_id: "a2", subject: "Personal unread", is_unread: true, is_archived: false }),
  ];
  const search = vi.fn(async (query) =>
    rows.filter((r) => !query.account_id || r.account_id === query.account_id),
  );

  act(() => {
    root.render(
      <MailSearch
        accounts={accounts}
        threads={[]}
        search={search}
        incomplete={false}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });

  const pillButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".mail-search-pills .mail-search-pill"),
  );
  const byLabel = (label: string) =>
    pillButtons.find((btn) => btn.textContent?.trim() === label)!;

  expect(byLabel("All")).toBeDefined();
  expect(byLabel("Work")).toBeDefined();
  expect(byLabel("Personal")).toBeDefined();

  act(() => {
    byLabel("Work").click();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ account_id: "a1" }));
  expect(document.querySelectorAll(".mail-search-row")).toHaveLength(2);

  act(() => {
    byLabel("Has attachments").click();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({ account_id: "a1", has_attachments: true }),
  );

  act(() => {
    byLabel("Archived").click();
  });
  expect(document.querySelectorAll(".mail-search-row")).toHaveLength(1);
  expect(document.querySelector(".mail-search-row")?.textContent).toContain("Work unread archived");

  act(() => {
    byLabel("Archived").click();
    byLabel("Unread").click();
  });
  expect(document.querySelectorAll(".mail-search-row")).toHaveLength(1);
  expect(document.querySelector(".mail-search-row")?.textContent).toContain("Work unread archived");

  act(() => {
    byLabel("All").click();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(160);
  });
  expect(document.querySelectorAll(".mail-search-row")).toHaveLength(2);
});

it("parses to:, subject:, in:, category:, after:, before:, newer_than:, older_than:, quotes, negation, and forwards DB-level filters", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-07-15T12:00:00Z"));
  document.body.innerHTML = '<div id="app"></div>';
  root = createRoot(document.getElementById("app")!);

  const matched = thread(10, {
    subject: "Q3 Austin Flight Invoice",
    snippet: "Boarding pass and receipt attached",
    is_starred: true,
    is_unread: false,
  });
  const search = vi.fn(async () => [matched]);

  act(() => {
    root.render(
      <MailSearch
        accounts={[]}
        threads={[]}
        search={search}
        incomplete={false}
        selectedId={null}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });

  const input = document.querySelector<HTMLInputElement>(".mail-search-main-input")!;
  act(() => {
    setInputValue(
      input,
      'from:billing to:finance@example.com subject:"Austin Flight" in:receipts is:read is:starred after:2026-06-01 before:2026-07-01 "boarding pass" -newsletter',
    );
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });

  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({
      sender: "billing",
      recipient: "finance@example.com",
      subject: "Austin Flight",
      category_id: "receipts",
      is_unread: false,
      is_starred: true,
      after: "2026-06-01",
      before_date: "2026-07-01",
      text: '"boarding pass" -newsletter',
    }),
  );

  // Matched terms are highlighted in subject/snippet.
  const highlights = Array.from(document.querySelectorAll("mark.mail-search-highlight")).map(
    (el) => el.textContent?.toLowerCase(),
  );
  expect(highlights).toContain("austin flight");
  expect(highlights).toContain("boarding pass");

  // Relative date operators `newer_than:` / `older_than:` resolve cleanly against UTC today.
  act(() => {
    setInputValue(input, "newer_than:7d older_than:1d invoice");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(search).toHaveBeenLastCalledWith(
    expect.objectContaining({
      after: "2026-07-08",
      before_date: "2026-07-14",
      text: "invoice",
    }),
  );

  // Starred filter pill forwards `is_starred: true` to DB query.
  const starredPill = Array.from(
    document.querySelectorAll<HTMLButtonElement>(".mail-search-pills .mail-search-pill"),
  ).find((btn) => btn.textContent?.trim() === "Starred")!;
  expect(starredPill).toBeDefined();
  act(() => {
    starredPill.click();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100);
  });
  expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ is_starred: true }));
});
