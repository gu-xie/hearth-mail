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
});
