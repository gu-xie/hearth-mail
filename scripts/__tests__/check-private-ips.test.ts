import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_ALLOWLIST,
  buildAllowlistMap,
  checkPrivateIps,
  findPrivateIpsInText,
  isBinaryBuffer,
} from "../check-private-ips.mjs";

const tempDirs: string[] = [];

// Construct test IPv4 strings programmatically so this test file contains no
// literal RFC 1918 addresses and needs no allowlist entry.
function ip(...octets: number[]): string {
  return octets.join(".");
}

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-private-ips-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  return dir;
}

function writeFiles(dir: string, files: Record<string, string | Buffer>, stage = true): void {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (Buffer.isBuffer(content)) {
      fs.writeFileSync(full, content);
    } else {
      fs.writeFileSync(full, content, "utf8");
    }
  }
  if (stage) {
    execFileSync("git", ["add", "-A"], { cwd: dir });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("check-private-ips", () => {
  describe("findPrivateIpsInText", () => {
    it("detects all three RFC 1918 private IPv4 ranges across common formats", () => {
      const aStart = ip(10, 0, 0, 0);
      const aMid = ip(10, 42, 7, 19);
      const aEnd = ip(10, 255, 255, 255);
      const bStart = ip(172, 16, 0, 0);
      const bMid = ip(172, 24, 100, 5);
      const bEnd = ip(172, 31, 255, 255);
      const cStart = ip(192, 168, 0, 0);
      const cMid = ip(192, 168, 1, 50);
      const cEnd = ip(192, 168, 255, 255);

      const sample = [
        `cidr=${aStart}/8 and url=http://${aMid}:11434/api/tags`,
        `boundary="${aEnd}"`,
        `b-range ${bStart} ${bMid} (${bEnd})`,
        `c-range [${cStart}] https://${cMid}/v1 ${cEnd}`,
      ].join("\n");

      const result = findPrivateIpsInText(sample);
      expect(result.allowlistedCount).toBe(0);
      expect(result.violations.map((v) => v.ip)).toEqual([
        aStart,
        aMid,
        aEnd,
        bStart,
        bMid,
        bEnd,
        cStart,
        cMid,
        cEnd,
      ]);
      expect(result.violations[0]).toEqual({ line: 1, column: 6, ip: aStart });
      expect(result.violations[3]).toEqual({ line: 3, column: 9, ip: bStart });
    });

    it("ignores non-private IPs, RFC 5737 TEST-NET ranges, invalid octets, and boundary lookalikes", () => {
      const safe = [
        // Just outside each RFC 1918 range
        ip(9, 255, 255, 255),
        ip(11, 0, 0, 0),
        ip(172, 15, 255, 255),
        ip(172, 32, 0, 0),
        ip(192, 167, 255, 255),
        ip(192, 169, 0, 0),
        // Loopback, public, and RFC 5737 documentation ranges
        ip(127, 0, 0, 1),
        ip(8, 8, 8, 8),
        ip(192, 0, 2, 10),
        ip(198, 51, 100, 42),
        ip(203, 0, 113, 7),
        // Out-of-range octets (> 255)
        ip(10, 256, 0, 1),
        ip(172, 16, 300, 1),
        ip(192, 168, 1, 999),
        // Leading-zero octets
        `${ip(10, 0, 0)}.01`,
        `${ip(192, 168)}.01.1`,
        // Adjacent digits or extra dotted segments (versions / OIDs)
        `1.${ip(10, 0, 0, 1)}`,
        `${ip(10, 0, 0, 1)}.2`,
        `1${ip(10, 0, 0, 1)}`,
        `${ip(10, 0, 0, 1)}000`,
        `2.${ip(192, 168, 1, 1)}.9`,
      ].join("\n");

      const result = findPrivateIpsInText(safe);
      expect(result.violations).toEqual([]);
      expect(result.allowlistedCount).toBe(0);
    });

    it("enforces tight IP-level allowlists within an allowlisted file", () => {
      const allowedIp = ip(192, 168, 1, 1);
      const disallowedIp = ip(192, 168, 99, 42);
      const map = buildAllowlistMap([
        {
          path: "crates\\core\\src\\privacy.rs",
          ips: [allowedIp],
          reason: "RFC 1918 unit test",
        },
      ]);

      const allowedSet = map.get("crates/core/src/privacy.rs");
      expect(allowedSet).toBeDefined();

      const res = findPrivateIpsInText(`ok=${allowedIp}\nleak=${disallowedIp}\n`, {
        allowedIps: allowedSet,
      });
      expect(res.allowlistedCount).toBe(1);
      expect(res.violations).toEqual([{ line: 2, column: 6, ip: disallowedIp }]);
    });
  });

  describe("isBinaryBuffer", () => {
    it("treats NUL-containing buffers as binary and plain UTF-8 text as non-binary", () => {
      expect(isBinaryBuffer(Buffer.from("plain text\n", "utf8"))).toBe(false);
      expect(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a]))).toBe(true);
    });
  });

  describe("end-to-end temp git repository and CLI checks", () => {
    const scriptPath = fileURLToPath(new URL("../check-private-ips.mjs", import.meta.url));

    it("passes on a clean tracked repository and skips binary and untracked files", () => {
      const dir = createTempRepo();
      const leakedInBinary = ip(10, 1, 2, 3);
      const leakedInUntracked = ip(192, 168, 5, 6);

      writeFiles(dir, {
        "README.md": `Local endpoint: http://localhost:11434 or http://${ip(192, 0, 2, 10)}:11434\n`,
        "assets/icon.bin": Buffer.concat([
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
          Buffer.from(leakedInBinary, "utf8"),
        ]),
      });
      // Untracked file should not be scanned by `git ls-files -z`.
      writeFiles(dir, { "scratch.tmp": `endpoint=${leakedInUntracked}\n` }, false);

      const res = checkPrivateIps({ dir, allowlist: [] });
      expect(res.ok).toBe(true);
      expect(res.scannedFiles).toBe(1);
      expect(res.binarySkipped).toBe(1);
      expect(res.violations).toEqual([]);

      const cli = spawnSync(process.execPath, [scriptPath, "--dir", dir], {
        encoding: "utf8",
      });
      expect(cli.status).toBe(0);
      expect(cli.stdout).toContain("Private IP check OK");
    });

    it("fails with exit code 1 when a tracked file introduces a private IPv4 address", () => {
      const dir = createTempRepo();
      const leakedIp = ip(192, 168, 42, 7);

      writeFiles(dir, {
        "src/config.ts": `export const DEFAULT_URL = "http://${leakedIp}:11434";\n`,
      });

      const res = checkPrivateIps({ dir, allowlist: [] });
      expect(res.ok).toBe(false);
      expect(res.violations).toEqual([
        { file: "src/config.ts", line: 1, column: 36, ip: leakedIp },
      ]);

      const cli = spawnSync(process.execPath, [scriptPath, "--dir", dir], {
        encoding: "utf8",
      });
      expect(cli.status).toBe(1);
      expect(cli.stderr).toContain(`src/config.ts:1:36  ${leakedIp}`);
    });

    it("allows only the exact allowlisted IP in the allowlisted file and rejects it elsewhere", () => {
      const dir = createTempRepo();
      const textbookIp = ip(10, 0, 0, 1);

      writeFiles(dir, {
        "crates/core/src/privacy.rs": `const TEST_IP: &str = "${textbookIp}";\n`,
        "docs/guide.md": `Server: ${textbookIp}\n`,
      });

      const res = checkPrivateIps({
        dir,
        allowlist: [
          {
            path: "crates/core/src/privacy.rs",
            ips: [textbookIp],
            reason: "RFC 1918 detection test",
          },
        ],
      });
      expect(res.ok).toBe(false);
      expect(res.allowlistedMatches).toBe(1);
      expect(res.violations).toEqual([{ file: "docs/guide.md", line: 1, column: 9, ip: textbookIp }]);
    });

    it("keeps scripts/check-private-ips.mjs and this test file clean under DEFAULT_ALLOWLIST", () => {
      const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
      const res = checkPrivateIps({
        dir: repoRoot,
        allowlist: DEFAULT_ALLOWLIST,
        files: [
          "scripts/check-private-ips.mjs",
          "scripts/__tests__/check-private-ips.test.ts",
        ],
      });
      expect(res.ok).toBe(true);
      expect(res.violations).toEqual([]);
    });
  });
});
