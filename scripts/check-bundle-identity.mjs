#!/usr/bin/env node
// Verifies that Hearth Mail's macOS bundle identity stays fixed across releases.
//
// Changing CFBundleIdentifier (or the .app bundle name) breaks macOS Dock pins,
// Keychain access groups, and in-place updates. Run in CI on every PR and in
// release.yml before and after building the macOS .app bundle.
//
// Usage:
//   node scripts/check-bundle-identity.mjs
//   node scripts/check-bundle-identity.mjs --dir /path/to/repo
//   node scripts/check-bundle-identity.mjs --app "/path/to/Hearth Mail.app"

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const EXPECTED_BUNDLE_IDENTIFIER = "com.hearthmail.app";
export const EXPECTED_PRODUCT_NAME = "Hearth Mail";
export const EXPECTED_EXECUTABLE_NAME = "hearth-mail";
export const EXPECTED_APPLE_TEAM_ID = "9XEWRZS44Q";

/**
 * Validates `src-tauri/tauri.conf.json` identity fields.
 * @param {Record<string, any>} config
 * @returns {string[]} List of validation errors (empty when valid).
 */
export function validateTauriConfigIdentity(config) {
  const errors = [];
  if (!config || typeof config !== "object") {
    return ["tauri.conf.json must be a JSON object"];
  }

  if (config.identifier !== EXPECTED_BUNDLE_IDENTIFIER) {
    errors.push(
      `Bundle identifier drifted: expected "${EXPECTED_BUNDLE_IDENTIFIER}", got ${JSON.stringify(config.identifier)}. ` +
        "Changing CFBundleIdentifier breaks macOS Dock pins and Keychain identity."
    );
  }

  if (config.productName !== EXPECTED_PRODUCT_NAME) {
    errors.push(
      `Product name drifted: expected "${EXPECTED_PRODUCT_NAME}", got ${JSON.stringify(config.productName)}. ` +
        "Changing productName changes the .app bundle path in /Applications and breaks Dock pins."
    );
  }

  if (config.bundle?.active !== true) {
    errors.push("bundle.active must remain true in src-tauri/tauri.conf.json");
  }

  if (config.bundle?.createUpdaterArtifacts !== true) {
    errors.push("bundle.createUpdaterArtifacts must remain true in src-tauri/tauri.conf.json");
  }

  const nsisInstallMode = config.bundle?.windows?.nsis?.installMode;
  if (nsisInstallMode !== undefined && nsisInstallMode !== "currentUser") {
    errors.push(
      `Windows NSIS installMode drifted: expected "currentUser", got ${JSON.stringify(nsisInstallMode)}`
    );
  }

  return errors;
}

/**
 * Validates an optional `src-tauri/tauri.windows.conf.json` overlay so it cannot
 * accidentally override bundle identity, updater artifacts, or NSIS installMode.
 * @param {Record<string, any>} winConfig
 * @returns {string[]}
 */
export function validateWindowsTauriConfigOverlay(winConfig) {
  const errors = [];
  if (!winConfig || typeof winConfig !== "object") {
    return ["tauri.windows.conf.json must be a JSON object"];
  }

  if (winConfig.identifier !== undefined && winConfig.identifier !== EXPECTED_BUNDLE_IDENTIFIER) {
    errors.push(
      `Windows overlay identifier drifted: expected "${EXPECTED_BUNDLE_IDENTIFIER}", got ${JSON.stringify(winConfig.identifier)}`
    );
  }

  if (winConfig.productName !== undefined && winConfig.productName !== EXPECTED_PRODUCT_NAME) {
    errors.push(
      `Windows overlay productName drifted: expected "${EXPECTED_PRODUCT_NAME}", got ${JSON.stringify(winConfig.productName)}`
    );
  }

  if (winConfig.bundle?.active === false) {
    errors.push("bundle.active must not be disabled in src-tauri/tauri.windows.conf.json");
  }

  if (winConfig.bundle?.createUpdaterArtifacts === false) {
    errors.push(
      "bundle.createUpdaterArtifacts must not be disabled in src-tauri/tauri.windows.conf.json"
    );
  }

  const nsisInstallMode = winConfig.bundle?.windows?.nsis?.installMode;
  if (nsisInstallMode !== undefined && nsisInstallMode !== "currentUser") {
    errors.push(
      `Windows overlay NSIS installMode drifted: expected "currentUser", got ${JSON.stringify(nsisInstallMode)}`
    );
  }

  return errors;
}

/**
 * Validates an extracted macOS `Info.plist` dictionary.
 * @param {Record<string, any>} infoPlist
 * @returns {string[]} List of validation errors (empty when valid).
 */
export function validateInfoPlistIdentity(infoPlist) {
  const errors = [];
  if (!infoPlist || typeof infoPlist !== "object") {
    return ["Info.plist must decode to a dictionary"];
  }

  if (infoPlist.CFBundleIdentifier !== EXPECTED_BUNDLE_IDENTIFIER) {
    errors.push(
      `CFBundleIdentifier mismatch: expected "${EXPECTED_BUNDLE_IDENTIFIER}", got ${JSON.stringify(infoPlist.CFBundleIdentifier)}`
    );
  }

  if (infoPlist.CFBundleName !== EXPECTED_PRODUCT_NAME) {
    errors.push(
      `CFBundleName mismatch: expected "${EXPECTED_PRODUCT_NAME}", got ${JSON.stringify(infoPlist.CFBundleName)}`
    );
  }

  if (infoPlist.CFBundleExecutable !== EXPECTED_EXECUTABLE_NAME) {
    errors.push(
      `CFBundleExecutable mismatch: expected "${EXPECTED_EXECUTABLE_NAME}", got ${JSON.stringify(infoPlist.CFBundleExecutable)}`
    );
  }

  return errors;
}

/**
 * Reads a macOS `.app/Contents/Info.plist` as JSON using `plutil`.
 * @param {string} appPath
 */
export function readAppInfoPlist(appPath) {
  const plistPath = path.join(appPath, "Contents", "Info.plist");
  if (!fs.existsSync(plistPath)) {
    throw new Error(`Info.plist not found at ${plistPath}`);
  }
  const json = execFileSync("plutil", ["-convert", "json", "-o", "-", plistPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(json);
}

/**
 * Runs bundle identity checks against the repo's `src-tauri/tauri.conf.json`
 * and optionally a built `.app` bundle.
 * @param {{ dir?: string, appPath?: string }} [options]
 */
export function checkBundleIdentity({ dir = process.cwd(), appPath } = {}) {
  const tauriConfPath = path.join(dir, "src-tauri", "tauri.conf.json");
  const config = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"));
  const errors = [...validateTauriConfigIdentity(config)];

  const winConfPath = path.join(dir, "src-tauri", "tauri.windows.conf.json");
  if (fs.existsSync(winConfPath)) {
    const winConfig = JSON.parse(fs.readFileSync(winConfPath, "utf8"));
    errors.push(...validateWindowsTauriConfigOverlay(winConfig));
  }

  if (appPath) {
    const resolvedApp = path.resolve(appPath);
    const baseName = path.basename(resolvedApp);
    if (baseName !== `${EXPECTED_PRODUCT_NAME}.app`) {
      errors.push(
        `App bundle filename mismatch: expected "${EXPECTED_PRODUCT_NAME}.app", got "${baseName}"`
      );
    }
    const plist = readAppInfoPlist(resolvedApp);
    errors.push(...validateInfoPlistIdentity(plist));
  }

  return {
    ok: errors.length === 0,
    identifier: EXPECTED_BUNDLE_IDENTIFIER,
    productName: EXPECTED_PRODUCT_NAME,
    teamId: EXPECTED_APPLE_TEAM_ID,
    errors,
  };
}

function parseCliArgs(argv) {
  const opts = { dir: process.cwd(), appPath: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i]);
    } else if (arg === "--app" && argv[i + 1]) {
      opts.appPath = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function detectCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (detectCliEntrypoint()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = checkBundleIdentity(opts);
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `Bundle identity OK: identifier=${result.identifier}, productName="${result.productName}", teamId=${result.teamId}`
  );
}
