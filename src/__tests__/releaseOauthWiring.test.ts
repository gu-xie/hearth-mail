import { describe, expect, it } from "vitest";

interface OAuthReleaseWiringResult {
  ok: boolean;
  checkedWorkflows: string[];
  checkedFilesCount: number;
  errors: string[];
}

interface OAuthReleaseWiringModule {
  checkOAuthReleaseWiring: (options?: { dir?: string }) => OAuthReleaseWiringResult;
  validateReleaseWorkflow: (yamlText: string) => string[];
  validateOtherWorkflow: (filename: string, yamlText: string) => string[];
  scanSourceForOAuthCredentials: (relPath: string, content: string) => string[];
  validateTrademarksDoc: (markdownText: string) => string[];
}

async function loadChecker(): Promise<OAuthReleaseWiringModule> {
  const modulePath = "../../scripts/check-oauth-release-wiring.mjs";
  return (await import(/* @vite-ignore */ modulePath)) as OAuthReleaseWiringModule;
}

function repoRootPath(): string {
  const url = new URL("../..", import.meta.url);
  return decodeURIComponent(url.pathname).replace(/\/$/, "");
}

describe("OAuth release wiring and credential hygiene", () => {
  it("passes on the real repository", async () => {
    const { checkOAuthReleaseWiring } = await loadChecker();
    const result = checkOAuthReleaseWiring({ dir: repoRootPath() });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checkedWorkflows).toContain(".github/workflows/release.yml");
    expect(result.checkedWorkflows).toContain(".github/workflows/ci.yml");
    expect(result.checkedWorkflows).toContain(".github/workflows/pages.yml");
    expect(result.checkedFilesCount).toBeGreaterThan(0);
  });

  it("rejects release workflows missing vars/secrets wiring or echoing OAuth env vars", async () => {
    const { validateReleaseWorkflow } = await loadChecker();

    const validYaml = [
      "name: Release",
      "jobs:",
      "  release-macos:",
      "    steps:",
      "      - name: Build signed macOS .app bundle (Hardened Runtime)",
      "        env:",
      "          HEARTH_GOOGLE_CLIENT_ID: ${{ vars.HEARTH_GOOGLE_CLIENT_ID }}",
      "          HEARTH_GOOGLE_CLIENT_SECRET: ${{ secrets.HEARTH_GOOGLE_CLIENT_SECRET }}",
      "        run: cargo tauri build --ci --bundles app",
    ].join("\n");
    expect(validateReleaseWorkflow(validYaml)).toEqual([]);

    const missingEnvYaml = [
      "name: Release",
      "jobs:",
      "  release-macos:",
      "    steps:",
      "      - name: Build signed macOS .app bundle (Hardened Runtime)",
      "        run: cargo tauri build --ci --bundles app",
    ].join("\n");
    expect(validateReleaseWorkflow(missingEnvYaml)).toHaveLength(2);

    const wrongContextYaml = [
      "name: Release",
      "jobs:",
      "  release-macos:",
      "    steps:",
      "      - name: Build signed macOS .app bundle (Hardened Runtime)",
      "        env:",
      "          HEARTH_GOOGLE_CLIENT_ID: ${{ secrets.HEARTH_GOOGLE_CLIENT_ID }}",
      "          HEARTH_GOOGLE_CLIENT_SECRET: ${{ vars.HEARTH_GOOGLE_CLIENT_SECRET }}",
      "        run: cargo tauri build --ci --bundles app",
    ].join("\n");
    expect(validateReleaseWorkflow(wrongContextYaml)).toHaveLength(2);

    const echoingYaml = [
      "name: Release",
      "jobs:",
      "  release-macos:",
      "    steps:",
      "      - name: Build signed macOS .app bundle (Hardened Runtime)",
      "        env:",
      "          HEARTH_GOOGLE_CLIENT_ID: ${{ vars.HEARTH_GOOGLE_CLIENT_ID }}",
      "          HEARTH_GOOGLE_CLIENT_SECRET: ${{ secrets.HEARTH_GOOGLE_CLIENT_SECRET }}",
      "        run: |",
      "          echo $HEARTH_GOOGLE_CLIENT_ID",
      "          cargo tauri build --ci --bundles app",
    ].join("\n");
    expect(validateReleaseWorkflow(echoingYaml).some((e) => e.includes("echoes"))).toBe(true);

    const leakedToOtherStepYaml = [
      "name: Release",
      "jobs:",
      "  release-macos:",
      "    steps:",
      "      - name: Run tests",
      "        env:",
      "          HEARTH_GOOGLE_CLIENT_ID: ${{ vars.HEARTH_GOOGLE_CLIENT_ID }}",
      "        run: pnpm test",
      "      - name: Build signed macOS .app bundle (Hardened Runtime)",
      "        env:",
      "          HEARTH_GOOGLE_CLIENT_ID: ${{ vars.HEARTH_GOOGLE_CLIENT_ID }}",
      "          HEARTH_GOOGLE_CLIENT_SECRET: ${{ secrets.HEARTH_GOOGLE_CLIENT_SECRET }}",
      "        run: cargo tauri build --ci --bundles app",
    ].join("\n");
    expect(
      validateReleaseWorkflow(leakedToOtherStepYaml).some((e) => e.includes("non-build step"))
    ).toBe(true);
  });

  it("rejects non-release workflows that pass OAuth env vars", async () => {
    const { validateOtherWorkflow } = await loadChecker();

    const cleanCi = [
      "name: CI",
      "# HEARTH_GOOGLE_CLIENT_ID is intentionally omitted in CI",
      "jobs:",
      "  test:",
      "    steps:",
      "      - run: pnpm test",
    ].join("\n");
    expect(validateOtherWorkflow(".github/workflows/ci.yml", cleanCi)).toEqual([]);

    const dirtyCi = [
      "name: CI",
      "jobs:",
      "  test:",
      "    env:",
      "      HEARTH_GOOGLE_CLIENT_ID: ${{ vars.HEARTH_GOOGLE_CLIENT_ID }}",
      "    steps:",
      "      - run: pnpm test",
    ].join("\n");
    expect(validateOtherWorkflow(".github/workflows/ci.yml", dirtyCi)).toHaveLength(1);
  });

  it("detects hardcoded Google OAuth client IDs and secrets while allowing synthetic test fixtures", async () => {
    const { scanSourceForOAuthCredentials } = await loadChecker();

    const googleDomain = [".apps.google", "usercontent.com"].join("");
    const realLookingId = `847291038472-k9m2p5q8r1s4t7v0w3x6y9z2a5b8c1d4${googleDomain}`;
    const syntheticId = `000000000000-synthetictestclient${googleDomain}`;
    const realLookingSecret = ["GOC", "SPX-", "AbCdEfGhIjKlMnOpQrStUvWx"].join("");

    // Real-looking IDs are rejected everywhere, even in test files.
    expect(
      scanSourceForOAuthCredentials("crates/mail-gmail/src/client_config.rs", `const ID: &str = "${realLookingId}";`)
    ).toHaveLength(1);
    expect(
      scanSourceForOAuthCredentials("src/__tests__/example.test.ts", `const id = "${realLookingId}";`)
    ).toHaveLength(1);

    // Synthetic IDs are rejected in production code...
    expect(
      scanSourceForOAuthCredentials("src/contracts/commands.ts", `const id = "${syntheticId}";`)
    ).toHaveLength(1);
    expect(
      scanSourceForOAuthCredentials(
        "crates/mail-gmail/src/client_config.rs",
        `const PROD_ID: &str = "${syntheticId}";\n#[cfg(test)]\nmod tests {}`
      )
    ).toHaveLength(1);

    // ...and allowed in test files and Rust #[cfg(test)] sections.
    expect(
      scanSourceForOAuthCredentials("src/__tests__/example.test.ts", `const id = "${syntheticId}";`)
    ).toEqual([]);
    expect(
      scanSourceForOAuthCredentials(
        "crates/mail-gmail/src/client_config.rs",
        `pub fn foo() {}\n\n#[cfg(test)]\nmod tests {\n  const FAKE: &str = "${syntheticId}";\n}`
      )
    ).toEqual([]);

    // Real-looking client secrets are rejected everywhere.
    expect(
      scanSourceForOAuthCredentials("src/__tests__/example.test.ts", `const s = "${realLookingSecret}";`)
    ).toHaveLength(1);
  });

  it("validates TRADEMARKS.md fork OAuth policy", async () => {
    const { validateTrademarksDoc } = await loadChecker();

    expect(validateTrademarksDoc("")).toHaveLength(1);
    expect(validateTrademarksDoc("# Trademarks\nHearth Mail is open source.")).toHaveLength(3);
    expect(
      validateTrademarksDoc(
        "Forks must not ship Hearth Mail's Google OAuth client ID and must configure their own Google OAuth client."
      )
    ).toEqual([]);
  });
});
