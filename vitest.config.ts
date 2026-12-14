import { defineConfig } from "vitest/config";

const nodeFlags = process.allowedNodeEnvironmentFlags.has("--no-experimental-webstorage")
  ? ["--no-experimental-webstorage"]
  : [];

export default defineConfig({
  test: {
    environment: "node",
    environmentOptions: {
      jsdom: {
        url: "http://localhost/",
      },
    },
    poolOptions: {
      threads: { execArgv: nodeFlags },
      forks: { execArgv: nodeFlags },
    },
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "scripts/**/*.test.ts",
    ],
  },
});
