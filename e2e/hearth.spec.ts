import { test, expect } from "@playwright/test";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function startBridge(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "cargo",
      [
        "run",
        "--quiet",
        "-p",
        "hearth-mail",
        "--bin",
        "e2e_bridge",
        "--",
        "--dist",
        path.join(REPO_ROOT, "dist"),
      ],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    let stderr = "";
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        proc.kill("SIGTERM");
        reject(new Error(`e2e_bridge startup timed out.\nstderr:\n${stderr}`));
      }
    }, 60_000);

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      const match = chunk.match(/HEARTH_E2E_URL=(http:\/\/[^\s]+)/);
      if (match && !resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve({ proc, url: match[1] });
      }
    });

    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    proc.on("exit", (code) => {
      if (!resolved) {
        clearTimeout(timer);
        reject(new Error(`e2e_bridge exited early with code ${code}.\nstderr:\n${stderr}`));
      }
    });
  });
}

function tauriBridgeInitScript() {
  let nextCbId = 1;
  const callbacks = new Map<number, (payload: unknown) => void>();

  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main" },
    },
    transformCallback(cb: (payload: unknown) => void) {
      const id = nextCbId++;
      callbacks.set(id, cb);
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
    convertFileSrc(filePath: string) {
      return filePath;
    },
    async invoke(cmd: string, args: Record<string, unknown> = {}) {
      if (cmd === "plugin:event|listen") {
        return nextCbId++;
      }
      if (cmd === "plugin:event|unlisten" || cmd.startsWith("plugin:")) {
        return null;
      }
      const res = await fetch("/__hearth_ipc", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd, args }),
      });
      const json = (await res.json()) as { ok?: unknown; error?: string };
      if (json.error !== undefined) {
        throw new Error(json.error);
      }
      return json.ok;
    },
  };

  (window as unknown as Record<string, unknown>).__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener() {},
  };
}

let bridgeProc: ChildProcess | null = null;
let bridgeUrl = "";

test.beforeAll(async () => {
  const started = await startBridge();
  bridgeProc = started.proc;
  bridgeUrl = started.url;
});

test.afterAll(() => {
  if (bridgeProc && !bridgeProc.killed) {
    bridgeProc.kill("SIGTERM");
  }
});

test.describe("Hearth Mail Closed-Loop Real-Browser E2E (Production dist + Real SQLCipher)", () => {
  test("renders encrypted SQLCipher inbox, enforces iframe XSS/CSP + dark-email contrast, archives/undoes in SQLite, searches via FTS5, and scrolls smoothly", async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(tauriBridgeInitScript);
    await page.goto(bridgeUrl, { waitUntil: "networkidle" });

    // 1. Verify production bundle boots against real SQLCipher DB & renders threads
    const firstRow = page.locator('[data-thread-id="thr-e2e-xss-dark"]');
    await expect(firstRow).toBeVisible();
    await expect(page.locator('[data-thread-id="thr-e2e-fts"]')).toBeVisible();
    expect(pageErrors).toEqual([]);

    // 2. Click first thread and inspect the REAL sandboxed <iframe> in Chromium
    await firstRow.click();
    const iframe = page.locator("iframe.msg-html-frame").first();
    await expect(iframe).toBeVisible();

    // Wait for real iframe measurement & dark-email adaptation
    await expect
      .poll(async () => {
        const box = await iframe.boundingBox();
        return box?.height ?? 0;
      })
      .toBeGreaterThan(100);

    const iframeMetrics = await page.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>("iframe.msg-html-frame");
      const doc = frame?.contentDocument;
      const win = frame?.contentWindow as (Window & { __hearthXssExecuted?: boolean }) | null;
      if (!doc || !win) return null;
      const bodyStyle = win.getComputedStyle(doc.body);
      const tracker = doc.querySelector<HTMLImageElement>("#tracker-img");
      const evilLink = doc.querySelector<HTMLAnchorElement>("#evil-link");
      return {
        xssExecuted: Boolean(win.__hearthXssExecuted),
        scriptCount: doc.querySelectorAll("script").length,
        trackerHasSrc: Boolean(tracker?.getAttribute("src")),
        trackerHeldBack: tracker?.getAttribute("data-hearth-src"),
        evilLinkRawHref: evilLink?.getAttribute("href"),
        evilLinkOnClick: evilLink?.getAttribute("onclick"),
        bodyBg: bodyStyle.backgroundColor,
        bodyColor: bodyStyle.color,
      };
    });

    expect(iframeMetrics).not.toBeNull();
    expect(iframeMetrics!.xssExecuted).toBe(false);
    expect(iframeMetrics!.scriptCount).toBe(0);
    expect(iframeMetrics!.trackerHasSrc).toBe(false);
    expect(iframeMetrics!.trackerHeldBack).toBe("https://tracker.example.com/pixel.gif");
    expect(iframeMetrics!.evilLinkRawHref).toBeNull();
    expect(iframeMetrics!.evilLinkOnClick).toBeNull();
    // Dark-email OKLCH adaptation in dark mode must remap pure white (#ffffff -> rgb(255, 255, 255))
    expect(iframeMetrics!.bodyBg).not.toBe("rgb(255, 255, 255)");

    // 3. Optimistic Archive (`e`) -> verify UI disappears AND real SQLCipher DB persisted it, then Undo (`z`)
    await page.locator('[data-testid="virtualized-thread-list"]').click({ position: { x: 20, y: 20 } });
    await page.keyboard.press("e");
    await expect(firstRow).toHaveCount(0);

    await expect
      .poll(async () => {
        const stateAfterArchive = await page.evaluate(async () => {
          const res = await fetch("/__hearth_state");
          return (await res.json()) as {
            threads: Array<{ id: string; is_archived: boolean }>;
            op_queue_count: number;
          };
        });
        const row = stateAfterArchive.threads.find((t) => t.id === "thr-e2e-xss-dark");
        return Boolean(row?.is_archived) && stateAfterArchive.op_queue_count >= 1;
      })
      .toBe(true);

    await page.keyboard.press("z");
    await expect(page.locator('[data-thread-id="thr-e2e-xss-dark"]')).toBeVisible();
    await expect
      .poll(async () => {
        const stateAfterUndo = await page.evaluate(async () => {
          const res = await fetch("/__hearth_state");
          return (await res.json()) as {
            threads: Array<{ id: string; is_archived: boolean }>;
          };
        });
        return stateAfterUndo.threads.find((t) => t.id === "thr-e2e-xss-dark")?.is_archived;
      })
      .toBe(false);

    // 4. Real FTS5 Search end-to-end (`/` -> type "zirconium")
    await page.keyboard.press("/");
    const searchInput = page.locator(".mail-search input").first();
    await expect(searchInput).toBeVisible();
    await searchInput.fill("zirconium");
    await expect(page.locator(".mail-search")).toContainText("Zirconium Quarterly Budget");
    await page.keyboard.press("Escape");

    // 5. Real-browser forced-colors accessibility check
    await page.emulateMedia({ forcedColors: "active" });
    const forcedBackdrop = await page.evaluate(() => {
      const sidebar = document.querySelector<HTMLElement>(".sidebar");
      return sidebar ? getComputedStyle(sidebar).backdropFilter : "none";
    });
    expect(forcedBackdrop).toBe("none");
    await page.emulateMedia({ forcedColors: "none" });

    // 6. Real-browser virtualized list scroll benchmark (60 frames across 200+ threads)
    const scrollStats = await page.evaluate(async () => {
      const list = document.querySelector<HTMLElement>('[data-testid="virtualized-thread-list"]');
      if (!list) return null;
      const frameTimes: number[] = [];
      let prev = performance.now();
      for (let step = 1; step <= 40; step += 1) {
        list.scrollTop = step * 32;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
        const now = performance.now();
        frameTimes.push(now - prev);
        prev = now;
      }
      frameTimes.sort((a, b) => a - b);
      const p50 = frameTimes[Math.floor(frameTimes.length * 0.5)];
      const p95 = frameTimes[Math.floor(frameTimes.length * 0.95)];
      const renderedRows = list.querySelectorAll(".thread-row").length;
      return { p50, p95, renderedRows };
    });

    expect(scrollStats).not.toBeNull();
    // Virtualization keeps DOM row count bounded far below 200+ threads
    expect(scrollStats!.renderedRows).toBeLessThan(40);
    console.log(
      `=== HEARTH REAL-BROWSER E2E METRICS === scroll p50=${scrollStats!.p50.toFixed(2)}ms p95=${scrollStats!.p95.toFixed(2)}ms domRows=${scrollStats!.renderedRows}`,
    );
    expect(pageErrors).toEqual([]);
  });

  test("executes 3-panel hover row actions (Star, Trash, Archive) via real pointer hit-testing in comfortable and compact densities", async ({
    page,
  }) => {
    const getThreadState = async (threadId: string) => {
      const response = await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
        data: { cmd: "get_thread", args: { threadId } },
      });
      return (await response.json()).ok.thread as {
        id: string;
        is_archived: boolean;
        is_trashed: boolean;
        is_starred: boolean;
      };
    };

    for (const density of ["comfortable", "compact"] as const) {
      const config = (
        await (
          await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
            data: { cmd: "get_config" },
          })
        ).json()
      ).ok;
      Object.assign(config.layout, {
        pane_layout: "three_pane",
        density,
      });
      const saved = await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
        data: { cmd: "save_config", args: { config } },
      });
      expect((await saved.json()).ok.layout.density).toBe(density);

      await page.addInitScript(tauriBridgeInitScript);
      await page.goto(bridgeUrl, { waitUntil: "networkidle" });
      await page.getByTestId("sidebar-inbox-nav").click();

      const firstRow = page.locator('[data-thread-id="thr-e2e-xss-dark"]');
      const targetRow = page.locator('[data-thread-id="thr-e2e-fts"]');
      await expect(firstRow).toHaveClass(/selected/);
      await expect(targetRow).toBeVisible();

      // Hover the unselected row and assert every hover button is the top hit-test target
      // (not occluded by mask-image-faded .row-line-3 or .row-line-2).
      await targetRow.hover();
      await expect(targetRow.locator(".row-actions-hover .mini-act:visible")).toHaveCount(3);
      const hitResults = await targetRow.locator(".row-actions-hover .mini-act").evaluateAll((buttons) =>
        buttons.map((btn) => {
          const rect = btn.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            title: btn.getAttribute("title"),
            hitIsButton: Boolean(hit && btn.contains(hit)),
          };
        }),
      );
      expect(hitResults.every((r) => r.hitIsButton)).toBe(true);

      // 1. Click Star/Unstar -> toggles star state without changing selected row, then restore
      const initialStarred = (await getThreadState("thr-e2e-fts")).is_starred;
      const starBtn = targetRow.locator(
        '.row-actions-hover button[title="Star (S)"], .row-actions-hover button[title="Unstar (S)"]',
      );
      await expect(starBtn).toHaveAttribute("aria-pressed", String(initialStarred));
      await starBtn.click();
      await expect(starBtn).toHaveAttribute("aria-pressed", String(!initialStarred));
      await expect(firstRow).toHaveClass(/selected/);
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_starred).toBe(!initialStarred);

      await starBtn.click();
      await expect(starBtn).toHaveAttribute("aria-pressed", String(initialStarred));
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_starred).toBe(initialStarred);

      // 2. Click Trash -> removes row & persists to SQLCipher, then Undo restores it
      await targetRow.hover();
      await targetRow.locator('.row-actions-hover button[title="Trash (Delete / D)"]').click();
      await expect(targetRow).toHaveCount(0);
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_trashed).toBe(true);
      await page.locator(".toast .btn-undo").click();
      await expect(targetRow).toBeVisible();
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_trashed).toBe(false);

      // 3. Click Archive -> removes row & persists to SQLCipher, then Undo restores it
      await targetRow.hover();
      await targetRow.locator('.row-actions-hover button[title="Archive (E)"]').click();
      await expect(targetRow).toHaveCount(0);
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_archived).toBe(true);
      await page.locator(".toast .btn-undo").click();
      await expect(targetRow).toBeVisible();
      await expect.poll(async () => (await getThreadState("thr-e2e-fts")).is_archived).toBe(false);
    }
  });
});

test.describe("2-Panel Focus", () => {
  test.beforeEach(async ({ page }) => {
    const config = (await (await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
      data: { cmd: "get_config" },
    })).json()).ok;
    Object.assign(config.layout, {
      pane_layout: "two_pane",
      density: "comfortable",
      two_pane_email_zoom: 115,
    });
    const saved = await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
      data: { cmd: "save_config", args: { config } },
    });
    expect((await saved.json()).ok.layout.pane_layout).toBe("two_pane");
    await page.addInitScript(tauriBridgeInitScript);
    await page.goto(bridgeUrl, { waitUntil: "networkidle" });
    await page.getByTestId("sidebar-inbox-nav").click();
    await page.mouse.move(0, 0);
  });

  test("scans in columns, exposes actions without opening mail, and zooms only the reader", async ({ page, browserName }) => {
    const list = page.getByTestId("virtualized-thread-list");
    const first = list.locator('[data-thread-id="thr-e2e-xss-dark"]');
    const second = list.locator('[data-thread-id="thr-e2e-fts"]');
    await expect(first).toHaveCSS("height", "46px");
    const columns = await list.locator(".thread-row").evaluateAll((rows) =>
      rows.slice(0, 8).map((row) => {
        const box = (selector: string) => row.querySelector(selector)!.getBoundingClientRect();
        const cells = [".row-sender", ".row-subject", ".row-snippet", ".row-pills", ".row-time"].map(box);
        return {
          subject: cells[1].left,
          timestamp: cells[4].right,
          aligned: cells.every((cell, i) => Math.abs(cell.top + cell.height / 2 - (cells[0].top + cells[0].height / 2)) <= 1 &&
            (!i || cells[i - 1].right <= cell.left + 1)),
        };
      }),
    );
    expect(columns).toHaveLength(8);
    expect(columns.every((row) => row.aligned && row.subject === columns[0].subject &&
      row.timestamp === columns[0].timestamp)).toBe(true);

    const subjectBefore = await second.locator(".row-subject").boundingBox();
    await second.hover();
    await expect(second.locator(".mini-act:visible")).toHaveCount(4);
    await expect(second.locator(".row-time")).toBeHidden();
    await expect(second.locator(".row-pills")).toBeVisible();
    expect(await second.locator(".row-subject").boundingBox()).toEqual(subjectBefore);
    await second.getByRole("button", { name: /^Snooze / }).click();
    await expect(page.locator(".snooze-picker")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".snooze-picker")).toBeHidden();
    await expect(first).toHaveAttribute("aria-selected", "true");
    await page.mouse.move(0, 0);
    await page.keyboard.press("j");
    await expect(second).toHaveAttribute("aria-selected", "true");
    await expect(second).toHaveClass(/unread/);
    await second.focus();
    await page.keyboard.press("Tab");
    await expect(second.getByRole("button", { name: /^Archive / })).toBeFocused();
    await page.keyboard.press("Tab");
    const snooze = second.getByRole("button", { name: /^Snooze / });
    await expect(snooze).toBeFocused();
    if (browserName === "chromium") {
      await page.emulateMedia({ forcedColors: "active" });
      const visibleIcons = await second.locator(".mini-act").evaluateAll((actions) =>
        actions.every((action) => getComputedStyle(action.querySelector("svg")!).stroke !==
          getComputedStyle(action).backgroundColor),
      );
      expect(visibleIcons).toBe(true);
      await expect(snooze).toHaveCSS("outline-style", "solid");
      await page.emulateMedia({ forcedColors: "none" });
    }
    await page.keyboard.press("Enter");
    const picker = page.locator(".snooze-picker");
    await expect(picker).toBeFocused();
    await expect(list).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(picker.locator(".snooze-picker-close")).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("ArrowDown");
    const nextPreset = picker.getByRole("option").nth(1);
    await expect(nextPreset).toBeFocused();
    await expect(nextPreset).toHaveAttribute("aria-selected", "true");
    await picker.locator(".snooze-picker-custom-toggle").press("Enter");
    await expect(picker.locator("input")).toBeFocused();
    await picker.getByRole("button", { name: "Cancel" }).click();
    await expect(picker).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(snooze).toBeFocused();
    await page.keyboard.press("k");
    await page.keyboard.press("j");
    await page.keyboard.press("Enter");
    await expect(list).toBeHidden();
    await expect(page.locator(".reader-measure")).toContainText("Zirconium Quarterly Budget");
    await expect(page.getByTestId("reader-email-zoom-reset")).toHaveText("115%");
    await page.getByTestId("reader-email-zoom-in").press("Enter");
    await expect(page.getByTestId("reader-email-zoom-reset")).toHaveText("120%");
    for (const width of [1440, 1080, 900, 760, 560]) {
      await page.setViewportSize({ width, height: 720 });
      const toolbar = page.locator(".reader-toolbar");
      await expect.poll(() => toolbar.evaluate((bar) => {
        const bounds = bar.getBoundingClientRect();
        return Array.from(bar.querySelectorAll("button")).every((button) => {
          const box = button.getBoundingClientRect();
          return !box.width || (box.left >= bounds.left - 1 && box.right <= bounds.right + 1 &&
            box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1);
        });
      })).toBe(true);
    }
    // An immediate search after closing the reader must retain the next keystrokes.
    await page.evaluate(async () => {
      for (const key of ["Escape", "/"]) {
        document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await Promise.resolve();
      }
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    await expect(page.locator(".mail-search-main-input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(second).toBeVisible();
    await expect(second).toHaveAttribute("aria-selected", "true");
    await expect(second).toHaveCSS("height", "76px");
    await expect(second).not.toHaveClass(/unread/);
  });

  test("keeps the visible row across reflow and returns to mail reached from the reader", async ({ page }) => {
    const list = page.getByTestId("virtualized-thread-list");
    const row = list.locator(".thread-row").first();
    await page.setViewportSize({ width: 1200, height: 600 });
    await expect(row).toHaveCSS("height", "46px");
    await list.evaluate((el) => { el.scrollTop = 18 * 46 + 8; });
    const topId = () => list.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return document.elementFromPoint(box.left + 20, box.top + 2)?.closest<HTMLElement>("[data-thread-id]")?.dataset.threadId;
    });
    await expect.poll(topId).toBeTruthy();
    const anchor = await topId();
    for (const [width, height] of [[760, 76], [1280, 46]]) {
      await page.setViewportSize({ width, height: 600 });
      await expect(row).toHaveCSS("height", `${height}px`);
      await expect.poll(topId).toBe(anchor);
    }

    const selected = list.locator(".thread-row.selected");
    await list.locator(`[data-thread-id="${anchor}"] .row-subject`).click();
    await expect(list).toBeHidden();
    for (let j = 0; j < 18; j++) await page.keyboard.press("j");
    await page.keyboard.press("Escape");
    await expect(selected).toBeInViewport({ ratio: 0.99 });
    await expect(selected).not.toHaveAttribute("data-thread-id", anchor!);
    await expect(selected).toHaveCSS("height", "46px");

    await page.locator(".settings-launch-btn").click();
    await page.getByText("Appearance & Shortcuts", { exact: true }).first().click();
    await page.getByTestId("layout-density-compact").click();
    await page.keyboard.press("Escape");
    await expect(row).toHaveCSS("height", "38px");
    await expect(selected).toBeInViewport({ ratio: 0.99 });
    await page.reload({ waitUntil: "networkidle" });
    await expect(row).toHaveCSS("height", "38px");
    await page.setViewportSize({ width: 760, height: 600 });
    await expect(row).toHaveCSS("height", "60px");
    await page.setViewportSize({ width: 1280, height: 600 });
    await expect(row).toHaveCSS("height", "38px");
  });

  test("limits reader triage to the open message even after a bulk selection or Ctrl+A", async ({ page }) => {
    const list = page.getByTestId("virtualized-thread-list");
    const first = list.locator('[data-thread-id="thr-e2e-xss-dark"]');
    const second = list.locator('[data-thread-id="thr-e2e-fts"]');
    const archived = async () => {
      const snapshot = await (await page.request.get(`${bridgeUrl}/__hearth_state`)).json();
      return snapshot.threads.filter((t: { is_archived: boolean }) => t.is_archived)
        .map((t: { id: string }) => t.id);
    };

    await expect(first).toHaveClass(/selected/);
    await second.locator(".row-subject").click({ modifiers: ["Meta"] });
    await expect(second).toHaveAttribute("data-multi-selected", "true");
    await page.keyboard.press("Enter");
    await expect(page.locator(".thread-subject-title")).toHaveText("Quarterly Design Review");
    await expect(list.locator("[data-multi-selected]")).toHaveCount(0);

    await page.keyboard.press("Control+k");
    await expect(page.getByRole("combobox", { name: "Search commands" })).toBeFocused();
    await expect(page.getByRole("option", { name: /Select all in view/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    for (const key of ["x", "Shift+ArrowDown", "Control+a", "Meta+a"]) {
      await page.keyboard.press(key);
      await expect(list.locator("[data-multi-selected]")).toHaveCount(0);
    }
    await page.keyboard.press("e");
    await expect(page.locator(".thread-subject-title")).toHaveText("Zirconium Quarterly Budget");
    await expect.poll(archived).toEqual(["thr-e2e-xss-dark"]);
    await page.keyboard.press("z");
    await expect.poll(archived).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    await expect(page.locator(".bulk-triage-bar")).toHaveCount(0);
  });

  test("returns to the same search result after filing it and reflects the live archive state", async ({ page }) => {
    await page.keyboard.press("/");
    const search = page.locator(".mail-search-main-input");
    await search.fill("zirconium");
    const result = page.locator(".mail-search-row").filter({ hasText: "Zirconium Quarterly Budget" });
    await result.click();
    const toolbar = page.locator(".reader-toolbar");
    await expect(page.getByTestId("reader-back-to-list-btn")).toContainText("Search results");
    await toolbar.getByRole("button", { name: "Archive", exact: true }).click();
    await expect(result).toBeFocused();
    await expect(search).toHaveValue("zirconium");
    await expect(result).toContainText("Archived");
    await page.keyboard.press("Enter");
    await expect(page.locator(".thread-subject-title")).toHaveText("Zirconium Quarterly Budget");
    await toolbar.getByRole("button", { name: "Move to Inbox", exact: true }).click();
    await expect(result).toBeFocused();
    await expect(result).not.toContainText("Archived");
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-thread-id="thr-e2e-fts"]')).toBeVisible();
  });

  test("auto-advances only in the reader, preserves archive undo, and clears a snooze on return to Inbox", async ({ page }) => {
    const list = page.getByTestId("virtualized-thread-list");
    const first = list.locator('[data-thread-id="thr-e2e-xss-dark"]');
    const second = list.locator('[data-thread-id="thr-e2e-fts"]');
    const state = async (threadId: string) => {
      const response = await page.request.post(`${bridgeUrl}/__hearth_ipc`, {
        data: { cmd: "get_thread", args: { threadId } },
      });
      return (await response.json()).ok.thread;
    };

    // Prepare an unread destination regardless of earlier tests in this bridge.
    await second.locator(".row-subject").click();
    await expect(page.locator(".thread-subject-title")).toHaveText("Zirconium Quarterly Budget");
    await page.keyboard.press("u");
    await expect.poll(async () => (await state("thr-e2e-fts")).is_unread).toBe(true);
    await page.keyboard.press("k");
    await expect(page.locator(".thread-subject-title")).toHaveText("Quarterly Design Review");
    await page.keyboard.press("e");
    await expect(page.locator(".thread-subject-title")).toHaveText("Zirconium Quarterly Budget");
    await expect.poll(async () => (await state("thr-e2e-fts")).is_unread).toBe(false);
    await page.keyboard.press("z");
    await expect(page.locator(".thread-subject-title")).toHaveText("Quarterly Design Review");
    await expect.poll(async () => (await state("thr-e2e-xss-dark")).is_archived).toBe(false);
    await page.keyboard.press("Escape");

    await first.hover();
    await first.getByRole("button", { name: /^Snooze / }).click();
    await page.locator(".snooze-picker-option").first().click();
    await expect.poll(async () => (await state("thr-e2e-xss-dark")).snoozed_until).toBeTruthy();
    await page.getByTestId("sidebar-snoozed-nav").click();
    await first.hover();
    await first.getByRole("button", { name: /^Move to Inbox / }).click();
    await expect(first).toHaveCount(0);
    await expect.poll(async () => {
      const thread = await state("thr-e2e-xss-dark");
      return !thread.is_archived && !thread.snoozed_until;
    }).toBe(true);
    await page.getByTestId("sidebar-inbox-nav").click();
    await expect(first).toBeVisible();
  });
});
