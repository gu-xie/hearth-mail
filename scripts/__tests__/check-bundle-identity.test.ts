import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  EXPECTED_APPLE_TEAM_ID,
  EXPECTED_BUNDLE_IDENTIFIER,
  EXPECTED_EXECUTABLE_NAME,
  EXPECTED_PRODUCT_NAME,
  checkBundleIdentity,
  validateInfoPlistIdentity,
  validateTauriConfigIdentity,
  validateWindowsTauriConfigOverlay,
} from "../check-bundle-identity.mjs";

describe("check-bundle-identity", () => {
  it("passes on the repository's real src-tauri/tauri.conf.json", () => {
    const repoRoot = path.resolve(new URL("../..", import.meta.url).pathname);
    const result = checkBundleIdentity({ dir: repoRoot });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.identifier).toBe("com.hearthmail.app");
    expect(result.productName).toBe("Hearth Mail");
    expect(result.teamId).toBe("9XEWRZS44Q");
  });

  it("fails if identifier changes in tauri.conf.json", () => {
    const errors = validateTauriConfigIdentity({
      identifier: "com.hearthmail.app.v2",
      productName: EXPECTED_PRODUCT_NAME,
      bundle: { active: true, createUpdaterArtifacts: true },
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("Bundle identifier drifted");
    expect(errors[0]).toContain(EXPECTED_BUNDLE_IDENTIFIER);
  });

  it("fails if productName changes or updater artifacts are disabled", () => {
    const errors = validateTauriConfigIdentity({
      identifier: EXPECTED_BUNDLE_IDENTIFIER,
      productName: "Hearth Mail 2",
      bundle: { active: true, createUpdaterArtifacts: false },
    });
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain("Product name drifted");
    expect(errors[1]).toContain("createUpdaterArtifacts");
  });

  it("validates Info.plist CFBundleIdentifier, CFBundleName, and CFBundleExecutable", () => {
    expect(
      validateInfoPlistIdentity({
        CFBundleIdentifier: EXPECTED_BUNDLE_IDENTIFIER,
        CFBundleName: EXPECTED_PRODUCT_NAME,
        CFBundleExecutable: EXPECTED_EXECUTABLE_NAME,
      })
    ).toEqual([]);

    const errors = validateInfoPlistIdentity({
      CFBundleIdentifier: "com.example.other",
      CFBundleName: "Hearth",
      CFBundleExecutable: "other-bin",
    });
    expect(errors).toHaveLength(3);
    expect(EXPECTED_APPLE_TEAM_ID).toBe("9XEWRZS44Q");
  });

  it("validates Windows NSIS installMode and optional tauri.windows.conf.json overlay", () => {
    expect(
      validateTauriConfigIdentity({
        identifier: EXPECTED_BUNDLE_IDENTIFIER,
        productName: EXPECTED_PRODUCT_NAME,
        bundle: {
          active: true,
          createUpdaterArtifacts: true,
          windows: { nsis: { installMode: "currentUser" } },
        },
      })
    ).toEqual([]);

    const badInstallMode = validateTauriConfigIdentity({
      identifier: EXPECTED_BUNDLE_IDENTIFIER,
      productName: EXPECTED_PRODUCT_NAME,
      bundle: {
        active: true,
        createUpdaterArtifacts: true,
        windows: { nsis: { installMode: "perMachine" } },
      },
    });
    expect(badInstallMode).toHaveLength(1);
    expect(badInstallMode[0]).toContain("currentUser");

    expect(
      validateWindowsTauriConfigOverlay({
        bundle: { targets: ["nsis"] },
      })
    ).toEqual([]);

    const badOverlay = validateWindowsTauriConfigOverlay({
      identifier: "com.example.wrong",
      productName: "Other",
      bundle: {
        active: false,
        createUpdaterArtifacts: false,
        windows: { nsis: { installMode: "both" } },
      },
    });
    expect(badOverlay).toHaveLength(5);
  });
});
