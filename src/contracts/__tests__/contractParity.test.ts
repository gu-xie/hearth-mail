import { describe, expect, it } from "vitest";
import { HEARTH_COMMANDS } from "../commands";
import { HEARTH_EVENTS } from "../events";

async function readWorkspaceFile(relPath: string): Promise<string> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (filePath: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...parts: string[]) => string;
  };
  return readFileSync(resolve(relPath), "utf8");
}

async function extractRustCommandNames(): Promise<string[]> {
  const libRs = await readWorkspaceFile("src-tauri/src/lib.rs");
  const match = libRs.match(/pub const ALL_COMMAND_NAMES:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/);
  if (!match) {
    throw new Error("Could not find ALL_COMMAND_NAMES in src-tauri/src/lib.rs");
  }
  const names: string[] = [];
  for (const m of match[1].matchAll(/"([a-z0-9_]+)"/g)) {
    names.push(m[1]);
  }
  return names;
}

async function extractRustEventNames(): Promise<string[]> {
  const eventsRs = await readWorkspaceFile("src-tauri/src/events.rs");
  const libRs = await readWorkspaceFile("src-tauri/src/lib.rs");
  const attachmentsRs = await readWorkspaceFile("src-tauri/src/attachments.rs");
  const found = new Set<string>();
  for (const m of eventsRs.matchAll(/pub const EVENT_[A-Z0-9_]+:\s*&str\s*=\s*"([^"]+)";/g)) {
    found.add(m[1]);
  }
  for (const m of libRs.matchAll(/const EVENT_[A-Z0-9_]+:\s*&str\s*=\s*"([^"]+)";/g)) {
    found.add(m[1]);
  }
  for (const m of libRs.matchAll(/"(hearth:\/\/[a-z0-9-]+)"/g)) {
    found.add(m[1]);
  }
  if (attachmentsRs.includes('"attachment-progress"')) {
    found.add("attachment-progress");
  }
  return [...found].sort();
}

describe("Rust <-> TypeScript IPC contract parity", () => {
  it("matches every command in HEARTH_COMMANDS 1:1 with Rust ALL_COMMAND_NAMES", async () => {
    const rustCommands = (await extractRustCommandNames()).sort();
    const tsCommands: string[] = [...Object.values(HEARTH_COMMANDS)].sort();

    expect(new Set(rustCommands).size).toBe(rustCommands.length);
    expect(new Set(tsCommands).size).toBe(tsCommands.length);

    const rustSet = new Set<string>(rustCommands);
    const tsSet = new Set<string>(tsCommands);
    const missingInTs = rustCommands.filter((cmd) => !tsSet.has(cmd));
    const missingInRust = tsCommands.filter((cmd) => !rustSet.has(cmd));

    expect(missingInTs, "Rust commands missing from HEARTH_COMMANDS").toEqual([]);
    expect(missingInRust, "TS HEARTH_COMMANDS missing from Rust ALL_COMMAND_NAMES").toEqual([]);
    expect(tsCommands).toEqual(rustCommands);
  });

  it("matches every event in HEARTH_EVENTS 1:1 with Rust emitted event names", async () => {
    const rustEvents = await extractRustEventNames();
    const tsEvents: string[] = [...Object.values(HEARTH_EVENTS)].sort();

    const rustSet = new Set<string>(rustEvents);
    const tsSet = new Set<string>(tsEvents);
    const missingInTs = rustEvents.filter((ev) => !tsSet.has(ev));
    const missingInRust = tsEvents.filter((ev) => !rustSet.has(ev));

    expect(missingInTs, "Rust events missing from HEARTH_EVENTS").toEqual([]);
    expect(missingInRust, "TS HEARTH_EVENTS missing from Rust event constants").toEqual([]);
    expect(tsEvents).toEqual(rustEvents);
  });
});
